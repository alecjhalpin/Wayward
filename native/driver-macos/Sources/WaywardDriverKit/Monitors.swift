// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import WaywardXPC

/// System observers that turn into driver events. Started once on the main thread.
final class Monitors {
    private let emit: (String, Any) -> Void
    private var tokens: [NSObjectProtocol] = []
    private var memorySource: DispatchSourceMemoryPressure?
    private var permissionTimer: Timer?
    private var lastPermissions: [String: Bool]?
    private var lastSession: String?
    private var screenLocked = false

    init(emit: @escaping (String, Any) -> Void) {
        self.emit = emit
    }

    func start() {
        let ws = NSWorkspace.shared.notificationCenter
        tokens.append(ws.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            guard let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self?.emit("appActivated", appInfo(app))
        })
        tokens.append(ws.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            self?.session("sleep")
        })
        tokens.append(ws.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.session("wake")
        })
        tokens.append(ws.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { [weak self] _ in
            self?.session("sleep")
        })
        tokens.append(ws.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.session("wake")
        })
        tokens.append(ws.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.session("switchedOut")
        })
        tokens.append(ws.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            self?.session("switchedIn")
        })

        let dnc = DistributedNotificationCenter.default()
        tokens.append(dnc.addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
            self?.screenLocked = true
            self?.session("locked")
        })
        tokens.append(dnc.addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
            self?.screenLocked = false
            self?.session("unlocked")
        })
        tokens.append(dnc.addObserver(forName: .init("com.apple.screensaver.didstart"), object: nil, queue: .main) { [weak self] _ in
            self?.session("locked")
        })
        tokens.append(dnc.addObserver(forName: .init("com.apple.screensaver.didstop"), object: nil, queue: .main) { [weak self] _ in
            // Only report unlocked if no real lock happened; otherwise screenIsUnlocked will follow.
            guard let self, !self.screenLocked else { return }
            self.session("unlocked")
        })

        tokens.append(NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            self?.emit("displays", Screens.displays())
        })

        let mem = DispatchSource.makeMemoryPressureSource(eventMask: [.normal, .warning, .critical], queue: .main)
        mem.setEventHandler { [weak self, weak mem] in
            guard let ev = mem?.data else { return }
            let level = ev.contains(.critical) ? "critical" : ev.contains(.warning) ? "warning" : "normal"
            self?.emit("memoryPressure", ["level": level])
        }
        mem.resume()
        memorySource = mem

        lastPermissions = Permissions.status() as? [String: Bool]
        schedulePermissionPoll()
    }

    private func session(_ state: String) {
        guard state != lastSession else { return }
        lastSession = state
        emit("session", ["state": state])
        if ["locked", "sleep", "switchedOut"].contains(state) { onSessionAway?() }
    }

    /// Called when the user goes away (lock, sleep, switch): release anything held.
    var onSessionAway: (() -> Void)?

    /// Polls every 2 s while any grant is missing (10 s otherwise, to notice revocation).
    /// Each tick also asks a fresh process (see `Permissions`): the only way to see a grant
    /// given or removed since this process started.
    private func schedulePermissionPoll() {
        let missing = lastPermissions?.values.contains(false) ?? true
        permissionTimer?.invalidate()
        permissionTimer = Timer.scheduledTimer(withTimeInterval: missing ? 2 : 10, repeats: false) { [weak self] _ in
            guard let self else { return }
            self.publishPermissions()
            self.checkFreshPermissions()
            self.schedulePermissionPoll()
        }
    }

    private func publishPermissions() {
        let now = Permissions.status() as? [String: Bool]
        if let now, now != lastPermissions {
            lastPermissions = now
            emit("permissions", now)
        }
    }

    private var checkingFresh = false
    private func checkFreshPermissions() {
        guard !checkingFresh else { return }
        checkingFresh = true
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let fresh = Permissions.fresh()
            DispatchQueue.main.async {
                guard let self else { return }
                self.checkingFresh = false
                guard let fresh else { return }
                self.publishPermissions()
                Permissions.restartIfStale(fresh)
            }
        }
    }
}

/// Listen-only session event tap reporting *real* user input during a task.
/// Events carrying our eventSourceUserData tag are ignored. Throttled to 4/s.
final class UserActivityMonitor {
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var lastEmit: CFAbsoluteTime = 0
    var onActivity: ((String) -> Void)?
    private(set) var active = false

    /// Main thread.
    func start() {
        guard tap == nil else { return }
        let mouse: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .leftMouseDragged, .rightMouseDragged]
        let key: [CGEventType] = [.keyDown]
        let scroll: [CGEventType] = [.scrollWheel]
        func mask(_ types: [CGEventType]) -> CGEventMask { types.reduce(0) { $0 | (CGEventMask(1) << $1.rawValue) } }

        let callback: CGEventTapCallBack = { _, type, event, refcon in
            guard let refcon else { return Unmanaged.passUnretained(event) }
            let me = Unmanaged<UserActivityMonitor>.fromOpaque(refcon).takeUnretainedValue()
            me.handle(type: type, event: event)
            return Unmanaged.passUnretained(event)
        }
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        var t = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                  eventsOfInterest: mask(mouse + key + scroll), callback: callback, userInfo: refcon)
        if t == nil {
            // Without Input Monitoring a key tap is refused; mouse and scroll still tell us the user is back.
            t = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                  eventsOfInterest: mask(mouse + scroll), callback: callback, userInfo: refcon)
            if t != nil { Log.task.notice("user-activity tap: keyboard unavailable (Input Monitoring not granted)") }
        }
        guard let t else {
            Log.task.error("user-activity tap could not be created")
            return
        }
        tap = t
        let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, t, 0)
        source = src
        CFRunLoopAddSource(CFRunLoopGetMain(), src, .commonModes)
        CGEvent.tapEnable(tap: t, enable: true)
        active = true
    }

    /// Main thread.
    func stop() {
        if let t = tap { CGEvent.tapEnable(tap: t, enable: false) }
        if let s = source { CFRunLoopRemoveSource(CFRunLoopGetMain(), s, .commonModes) }
        if let t = tap { CFMachPortInvalidate(t) }
        tap = nil
        source = nil
        active = false
    }

    private func handle(type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let t = tap { CGEvent.tapEnable(tap: t, enable: true) }
            return
        }
        if event.getIntegerValueField(.eventSourceUserData) == WaywardIdentity.eventTag { return }
        let kind: String
        switch type {
        case .keyDown: kind = "key"
        case .scrollWheel: kind = "scroll"
        default: kind = "mouse"
        }
        let now = CFAbsoluteTimeGetCurrent()
        guard now - lastEmit >= 0.25 else { return }
        lastEmit = now
        onActivity?(kind)
    }
}

/// Persists AX flags the driver set on other apps, so a crash can't leave Chrome in
/// enhanced-UI mode forever. ~/Library/Application Support/Wayward/driver-state.json
struct AXFlagRecord: Codable, Equatable {
    var pid: Int32
    var bundleId: String
    var attribute: String
}

final class StateStore {
    private struct State: Codable {
        var axFlags: [AXFlagRecord]
    }

    let url: URL = {
        let dir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/Wayward", isDirectory: true)
        return dir.appendingPathComponent("driver-state.json")
    }()

    func load() -> [AXFlagRecord] {
        guard let d = try? Data(contentsOf: url), let s = try? JSONDecoder().decode(State.self, from: d) else { return [] }
        return s.axFlags
    }

    func save(_ flags: [AXFlagRecord]) {
        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        if !fm.fileExists(atPath: dir.path) {
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        }
        if flags.isEmpty {
            try? fm.removeItem(at: url)
            return
        }
        if let d = try? JSONEncoder().encode(State(axFlags: flags)) {
            try? d.write(to: url, options: [.atomic])
        }
    }
}
