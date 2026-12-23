// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import IOKit.hid
import WaywardXPC

// MARK: system.info

enum SystemInfo {
    static func sysctlString(_ name: String) -> String? {
        var size = 0
        guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 0 else { return nil }
        var buf = [CChar](repeating: 0, count: size)
        guard sysctlbyname(name, &buf, &size, nil, 0) == 0 else { return nil }
        return String(cString: buf)
    }

    static func sysctlInt(_ name: String) -> Int? {
        var value: Int64 = 0
        var size = MemoryLayout<Int64>.size
        guard sysctlbyname(name, &value, &size, nil, 0) == 0 else {
            var v32: Int32 = 0
            var s32 = MemoryLayout<Int32>.size
            guard sysctlbyname(name, &v32, &s32, nil, 0) == 0 else { return nil }
            return Int(v32)
        }
        if size == MemoryLayout<Int32>.size { return Int(Int32(truncatingIfNeeded: value)) }
        return Int(value)
    }

    static func osVersionString() -> String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return v.patchVersion > 0 ? "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)" : "\(v.majorVersion).\(v.minorVersion)"
    }

    static func info() -> [String: Any] {
        var out: [String: Any] = [
            "chip": sysctlString("machdep.cpu.brand_string") ?? "Unknown",
            "memBytes": sysctlInt("hw.memsize") ?? Int(ProcessInfo.processInfo.physicalMemory),
            "osVersion": osVersionString(),
            "cpuCores": sysctlInt("hw.physicalcpu") ?? ProcessInfo.processInfo.processorCount,
        ]
        if let p = sysctlInt("hw.perflevel0.physicalcpu"), p > 0 { out["pCores"] = p }
        return out
    }
}

// MARK: permissions.*

/// The two grants a running process can't read reliably. AXIsProcessTrusted and
/// CGPreflightScreenCaptureAccess cache their answer in-process: a Screen Recording grant
/// only applies to processes started after it, and removing either entry in System
/// Settings (the "−" button) leaves the running driver still reporting "granted", so a
/// later request never prompts and the entry never comes back. A fresh child process
/// (same TCC identity: we are its responsible process) always reads the real state, so:
/// - `status()` reports a grant only when this process and a fresh one agree;
/// - when they disagree, the driver exits with code 75 and launchd's KeepAlive starts a
///   clean one (`restartIfStale`), at most once a minute;
/// - a request made while this process's answer is stale is handed to the next driver
///   (`pendingRequest`), which asks with clean caches, so the prompt shows and the entry
///   is added back.
public enum Permissions {
    static func accessibility() -> Bool { AXIsProcessTrusted() }
    static func screenRecording() -> Bool { CGPreflightScreenCaptureAccess() }
    static func inputMonitoring() -> Bool { IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeGranted }

    /// The kinds whose in-process answer can go stale.
    static let cached = ["accessibility", "screenRecording"]

    /// False when nothing restarts us (`--stdio`): then stale state is only reported, never fixed by exiting.
    public static var canRestart = true

    static func inProcess() -> [String: Bool] {
        ["accessibility": accessibility(), "screenRecording": screenRecording(), "inputMonitoring": inputMonitoring()]
    }

    static func status() -> [String: Any] {
        var s = inProcess()
        if let f = lastFresh {
            for k in cached { s[k] = (s[k] ?? false) && (f[k] ?? false) }
        }
        return s
    }

    // MARK: Fresh-process view

    private static let freshLock = NSLock()
    private static var _lastFresh: [String: Bool]?
    /// The last answer a fresh child gave; nil until one ran.
    static var lastFresh: [String: Bool]? {
        get { freshLock.lock(); defer { freshLock.unlock() }; return _lastFresh }
        set { freshLock.lock(); _lastFresh = newValue; freshLock.unlock() }
    }

    /// `WaywardDriver --preflight`: one line, "<accessibility> <screenRecording>" as 1/0.
    public static func preflightLine() -> String {
        "\(accessibility() ? 1 : 0) \(screenRecording() ? 1 : 0)"
    }

    static func parsePreflight(_ text: String) -> [String: Bool]? {
        let parts = text.split(whereSeparator: { $0 == " " || $0 == "\n" })
        guard parts.count >= 2, let ax = Int(parts[0]), let sr = Int(parts[1]) else { return nil }
        return ["accessibility": ax == 1, "screenRecording": sr == 1]
    }

    /// Runs `WaywardDriver --preflight` and records its answer. Blocks up to 3 s; call off the main thread.
    @discardableResult
    static func fresh() -> [String: Bool]? {
        guard let exe = Bundle.main.executablePath else { return nil }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = ["--preflight"]
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let deadline = Date().addingTimeInterval(3)
        while p.isRunning && Date() < deadline { usleep(20_000) }
        if p.isRunning { p.terminate(); return nil }
        let text = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        guard let f = parsePreflight(text) else { return nil }
        lastFresh = f
        return f
    }

    /// The kinds where this process's cached answer and a fresh process's differ.
    static func staleKinds(_ fresh: [String: Bool]) -> [String] {
        let mine = inProcess()
        return cached.filter { (mine[$0] ?? false) != (fresh[$0] ?? false) }
    }

    private static let lastRestartKey = "permissionRestartAt"
    private static let pendingKey = "pendingPermissionRequest"
    private static let pendingAtKey = "pendingPermissionRequestAt"

    /// Exits (code 75, launchd restarts us) when our cached grants are stale. At most once a minute,
    /// so a disagreement that a restart doesn't cure can't loop; `status()` stays correct meanwhile.
    static func restartIfStale(_ fresh: [String: Bool]) {
        let stale = staleKinds(fresh)
        guard !stale.isEmpty, canRestart else { return }
        let d = UserDefaults.standard
        let now = Date().timeIntervalSince1970
        guard now - d.double(forKey: lastRestartKey) > 60 else { return }
        d.set(now, forKey: lastRestartKey)
        Log.driver.notice("permissions changed (\(stale.joined(separator: ","), privacy: .public)): restarting so they take effect")
        Driver.shared.shutdown(then: 75)
    }

    /// Restarts after the reply has gone out, and has the next driver ask for `kind`.
    private static func restartAndAsk(_ kind: String) {
        let d = UserDefaults.standard
        d.set(kind, forKey: pendingKey)
        d.set(Date().timeIntervalSince1970, forKey: pendingAtKey)
        d.set(Date().timeIntervalSince1970, forKey: lastRestartKey)
        Log.driver.notice("asking for \(kind, privacy: .public) from a fresh driver")
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { Driver.shared.shutdown(then: 75) }
    }

    /// At startup: make a request the previous driver handed over (within the last minute).
    static func resumePendingRequest() {
        let d = UserDefaults.standard
        guard let kind = d.string(forKey: pendingKey) else { return }
        let at = d.double(forKey: pendingAtKey)
        d.removeObject(forKey: pendingKey)
        d.removeObject(forKey: pendingAtKey)
        guard Date().timeIntervalSince1970 - at < 60, cached.contains(kind) else { return }
        // Give the app a moment to reconnect and the session to settle before the prompt.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { _ = prompt(kind) }
    }

    static let kinds = ["accessibility", "screenRecording", "inputMonitoring", "automation", "microphone"]

    static func settingsURL(_ kind: String) -> URL? {
        let anchor: String
        switch kind {
        case "accessibility": anchor = "Privacy_Accessibility"
        case "screenRecording": anchor = "Privacy_ScreenCapture"
        case "inputMonitoring": anchor = "Privacy_ListenEvent"
        case "automation": anchor = "Privacy_Automation"
        case "microphone": anchor = "Privacy_Microphone"
        default: return nil
        }
        return URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)")
    }

    static func open(_ kind: String) -> Bool {
        guard let url = settingsURL(kind) else { return false }
        return onMain { NSWorkspace.shared.open(url) }
    }

    /// Triggers the system prompt where macOS has one; otherwise opens Settings.
    /// Not on the main thread for the cached kinds: it runs a fresh child first.
    static func request(_ kind: String) -> [String: Any] {
        if cached.contains(kind), let f = fresh() {
            if f[kind] == true { return ["opened": true] } // granted; the poll restarts a driver that hasn't caught up
            if inProcess()[kind] == true, canRestart {
                // We still think it's granted (the entry was removed): this process's prompt would be a no-op.
                restartAndAsk(kind)
                return ["opened": true, "restarting": true]
            }
        }
        return ["opened": prompt(kind)]
    }

    /// Removes Wayward's entry for `kind` from the privacy database, then asks again from a fresh
    /// driver. Repairs entries macOS won't let the user turn on (a stale code requirement, a copy
    /// of Wayward that moved) and clears a "Wayward" app entry, which grants the driver nothing.
    /// Only Wayward's own bundle ids, and only these two services.
    static func reset(_ kind: String) -> [String: Any] {
        guard cached.contains(kind) else { return ["reset": false, "restarting": false] }
        let service = kind == "accessibility" ? "Accessibility" : "ScreenCapture"
        let me = Bundle.main.bundleIdentifier ?? WaywardIdentity.driverBundleId
        let ok = tccutilReset(service, me)
        _ = tccutilReset(service, WaywardIdentity.appBundleId) // not registered on some Macs: fine
        Log.driver.notice("reset \(service, privacy: .public) for \(me, privacy: .public): \(ok ? "ok" : "failed", privacy: .public)")
        lastFresh = nil
        if canRestart {
            restartAndAsk(kind)
            return ["reset": ok, "restarting": true]
        }
        return ["reset": ok, "restarting": false, "opened": prompt(kind)]
    }

    private static func tccutilReset(_ service: String, _ bundleId: String) -> Bool {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/tccutil")
        p.arguments = ["reset", service, bundleId]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return false }
        let deadline = Date().addingTimeInterval(5)
        while p.isRunning && Date() < deadline { usleep(20_000) }
        if p.isRunning { p.terminate(); return false }
        return p.terminationStatus == 0
    }

    /// Shows the system prompt (or opens Settings) for `kind`, from this process.
    static func prompt(_ kind: String) -> Bool {
        switch kind {
        case "accessibility":
            if accessibility() { return true }
            let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(opts)
            return true
        case "screenRecording":
            if screenRecording() { return true }
            // Shows the prompt the first time; afterwards macOS only lists the app in Settings.
            if !CGRequestScreenCaptureAccess() { _ = open(kind) }
            return true
        case "inputMonitoring":
            if inputMonitoring() { return true }
            if !IOHIDRequestAccess(kIOHIDRequestTypeListenEvent) { _ = open(kind) }
            return true
        case "automation":
            // Ask for System Events (used by the vetted dark-mode script). Runs off-queue: it can block on the prompt.
            DispatchQueue.global(qos: .userInitiated).async {
                let status = Automation.requestSystemEvents(ask: true)
                if status != noErr { _ = open("automation") }
            }
            return true
        default:
            return open(kind)
        }
    }
}

enum Automation {
    /// AEDeterminePermissionToAutomateTarget against System Events. Launches it if needed.
    static func requestSystemEvents(ask: Bool) -> OSStatus {
        let bundle = "com.apple.systemevents"
        if NSRunningApplication.runningApplications(withBundleIdentifier: bundle).isEmpty,
           let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundle) {
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = false
            let sem = DispatchSemaphore(value: 0)
            NSWorkspace.shared.openApplication(at: url, configuration: cfg) { _, _ in sem.signal() }
            _ = sem.wait(timeout: .now() + 5)
        }
        var addr = AEAddressDesc()
        let bytes = Array(bundle.utf8)
        let created = bytes.withUnsafeBufferPointer { buf in
            AECreateDesc(DescType(typeApplicationBundleID), buf.baseAddress, buf.count, &addr)
        }
        guard created == noErr else { return OSStatus(created) }
        defer { AEDisposeDesc(&addr) }
        return AEDeterminePermissionToAutomateTarget(&addr, AEEventClass(typeWildCard), AEEventID(typeWildCard), ask)
    }
}
