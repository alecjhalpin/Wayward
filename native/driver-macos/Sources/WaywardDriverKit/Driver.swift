// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import ApplicationServices
import Foundation
import WaywardLogic
import WaywardXPC

/// Anything that can receive events: an XPC connection or the stdio pipe.
public protocol ClientTransport: AnyObject {
    func sendEvent(_ data: Data)
    var transportName: String { get }
}

/// The driver: request routing, client registry, task state and the dead-man switch.
///
/// Threading: AX, input, capture, settle and scripts run on one serial work queue, so actions
/// never interleave. Read-only status methods run on a concurrent queue so they never wait
/// behind a 2.5 s settle. AppKit/Carbon/TIS work hops to the main thread.
public final class Driver {
    public static let shared = Driver()

    let work = DispatchQueue(label: "com.wayward.driver.work", qos: .userInitiated)
    let fast = DispatchQueue(label: "com.wayward.driver.fast", qos: .userInitiated, attributes: .concurrent)

    let registry = ElementRegistry()
    lazy var tree = AXTree(registry: registry)
    let input = InputController.shared
    let store = StateStore()
    let activity = UserActivityMonitor()
    private var monitors: Monitors?

    // Clients (any thread, guarded by clientLock).
    private let clientLock = NSLock()
    private var clients: [Int: ClientTransport] = [:]
    private var clientNames: [Int: String] = [:]
    private var nextClientId = 1

    // Task state (work queue only).
    private var taskId: String?
    private var taskOwner: Int?
    private var axFlags: [AXFlagRecord] = []
    private var flagAttributeCache: [String: String?] = [:]

    /// Bumped by the dead-man switch so a running settle can bail out early.
    private let cancelLock = NSLock()
    private var cancelGeneration = 0

    private typealias Handler = (Params, Int) throws -> Any

    private struct Route {
        let fast: Bool
        let handler: Handler
    }

    private var routes: [String: Route] = [:]

    private init() {
        registerRoutes()
    }

    // MARK: Bootstrap

    /// Main thread. Starts monitors and restores AX flags left over from a crash.
    public func bootstrap() {
        AXUIElementSetMessagingTimeout(AX.systemWide, AX.readTimeout)
        let m = Monitors { [weak self] name, data in self?.broadcast(name, data) }
        m.onSessionAway = { [weak self] in self?.work.async { self?.input.releaseAll() } }
        m.start()
        monitors = m
        activity.onActivity = { [weak self] kind in self?.broadcast("userActivity", ["kind": kind]) }
        HotkeyManager.shared.onEvent = { [weak self] id, phase in self?.broadcast("hotkey", ["id": id, "phase": phase]) }
        work.async { self.restoreLeftoverFlags() }
        Permissions.resumePendingRequest()
        let pin = CodeSigning.shouldPinPeer()
        let me = CodeSigning.selfInfo()
        Log.driver.notice("WaywardDriver \(WaywardIdentity.version, privacy: .public) started pid=\(getpid()) team=\(me.teamID ?? "adhoc", privacy: .public) ax=\(AXIsProcessTrusted()) \(pin.reason, privacy: .public)")
    }

    /// SIGTERM/SIGINT: undo what we changed, then exit.
    public func shutdown(then exitCode: Int32) {
        work.async {
            self.endTaskLocked(reason: "shutdown")
            self.restoreFlags(self.axFlags)
            self.axFlags.removeAll()
            self.store.save([])
            self.input.releaseAll()
            DispatchQueue.main.async { exit(exitCode) }
        }
    }

    // MARK: Clients

    public func addClient(_ c: ClientTransport) -> Int {
        clientLock.lock()
        defer { clientLock.unlock() }
        let id = nextClientId
        nextClientId += 1
        clients[id] = c
        Log.xpc.info("client \(id) connected via \(c.transportName, privacy: .public)")
        return id
    }

    /// Dead-man switch: the client went away.
    public func removeClient(_ id: Int) {
        clientLock.lock()
        let existed = clients.removeValue(forKey: id) != nil
        clientNames[id] = nil
        clientLock.unlock()
        guard existed else { return }
        Log.xpc.info("client \(id) disconnected")
        bumpCancel()
        DispatchQueue.main.async { HotkeyManager.shared.unregisterAll(owner: id) }
        work.async {
            if self.taskOwner == id {
                Log.task.notice("dead-man: owner of task disconnected; ending task")
                self.endTaskLocked(reason: "client disconnected")
            }
            self.input.releaseAll()
        }
    }

    func broadcast(_ event: String, _ data: Any) {
        let payload = JSON.event(event, data)
        clientLock.lock()
        let targets = Array(clients.values)
        clientLock.unlock()
        for c in targets { c.sendEvent(payload) }
    }

    private func bumpCancel() {
        cancelLock.lock()
        cancelGeneration += 1
        cancelLock.unlock()
    }

    private var currentCancelGeneration: Int {
        cancelLock.lock()
        defer { cancelLock.unlock() }
        return cancelGeneration
    }

    // MARK: Requests

    /// Handles one JSON request; `reply` is called exactly once with the encoded response.
    public func handle(_ data: Data, client: Int, reply: @escaping (Data) -> Void) {
        let obj: [String: Any]
        do {
            guard let o = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                reply(JSON.error(id: NSNull(), .badRequest("request must be a JSON object")))
                return
            }
            obj = o
        } catch {
            reply(JSON.error(id: NSNull(), .badRequest("invalid JSON")))
            return
        }
        let id = obj["id"] ?? NSNull()
        guard let method = obj["method"] as? String else {
            reply(JSON.error(id: id, .badRequest("missing method")))
            return
        }
        let params: [String: Any]
        if let p = obj["params"], !(p is NSNull) {
            guard let pd = p as? [String: Any] else {
                reply(JSON.error(id: id, .badRequest("params must be an object")))
                return
            }
            params = pd
        } else {
            params = [:]
        }
        guard let route = routes[method] else {
            reply(JSON.error(id: id, .badRequest("unknown method '\(method)'")))
            return
        }
        (route.fast ? fast : work).async {
            let start = CFAbsoluteTimeGetCurrent()
            do {
                let result = try route.handler(Params(params), client)
                reply(JSON.response(id: id, result: result))
                Log.rpc.debug("\(method, privacy: .public) ok \(ms(since: start))ms")
            } catch let e as DriverError {
                reply(JSON.error(id: id, e))
                Log.rpc.info("\(method, privacy: .public) \(e.code, privacy: .public) \(ms(since: start))ms")
            } catch {
                reply(JSON.error(id: id, .failed(error.localizedDescription)))
                Log.rpc.error("\(method, privacy: .public) threw \(ms(since: start))ms")
            }
        }
    }

    private func route(_ name: String, fast: Bool = false, _ h: @escaping Handler) {
        routes[name] = Route(fast: fast, handler: h)
    }

    private func registerRoutes() {
        let ok: [String: Any] = ["ok": true]

        // Internal liveness probe used by wayward-bridge before relaying.
        route("bridge.ping", fast: true) { _, _ in ["ok": true, "version": WaywardIdentity.version] }

        route("hello", fast: true) { [unowned self] p, client in
            let name = try p.optString("client") ?? "unknown"
            let proto = try p.optInt("protocol") ?? WaywardIdentity.protocolVersion
            self.clientLock.lock()
            self.clientNames[client] = name
            self.clientLock.unlock()
            if proto != WaywardIdentity.protocolVersion {
                Log.rpc.notice("client \(name, privacy: .public) speaks protocol \(proto); driver speaks \(WaywardIdentity.protocolVersion)")
            }
            return [
                "protocol": WaywardIdentity.protocolVersion,
                "version": WaywardIdentity.version,
                "pid": Int(getpid()),
                "permissions": Permissions.status(),
                "system": SystemInfo.info(),
            ] as [String: Any]
        }

        route("permissions.status", fast: true) { _, _ in Permissions.status() }
        route("permissions.request") { p, _ in
            guard let kind = try p.optEnum("kind", Permissions.kinds) else { throw DriverError.badRequest("missing 'kind'") }
            return Permissions.request(kind)
        }
        route("permissions.reset") { p, _ in
            guard let kind = try p.optEnum("kind", Permissions.cached) else { throw DriverError.badRequest("missing 'kind'") }
            return Permissions.reset(kind)
        }
        route("permissions.open", fast: true) { p, _ in
            guard let kind = try p.optEnum("kind", Permissions.kinds) else { throw DriverError.badRequest("missing 'kind'") }
            return ["opened": Permissions.open(kind)]
        }
        route("system.info", fast: true) { _, _ in SystemInfo.info() }

        // Apps
        route("apps.list", fast: true) { _, _ in
            NSWorkspace.shared.runningApplications.filter { $0.activationPolicy == .regular }.map(appInfo)
        }
        route("apps.frontmost", fast: true) { _, _ in
            NSWorkspace.shared.frontmostApplication.map { appInfo($0) as Any } ?? NSNull()
        }
        route("apps.activate") { [unowned self] p, _ in
            let app = try self.findApp(bundleId: try p.optString("bundleId"), pid: try p.optInt("pid"))
            try FloorGuard.check(pid: app.processIdentifier)
            guard self.activate(app, timeout: 2.0) else { throw DriverError.failed("\(app.localizedName ?? "app") did not come to the front") }
            return ok
        }
        route("apps.open") { [unowned self] p, _ in try self.appsOpen(p) }
        route("apps.openURL") { [unowned self] p, _ in try self.openURL(p) }

        // Accessibility
        route("ax.snapshot") { [unowned self] p, _ in
            var o = AXTree.SnapshotOptions()
            o.scope = try p.optEnum("scope", ["window", "app", "menubar"]) ?? "window"
            o.maxNodes = max(1, min(try p.optInt("maxNodes") ?? 400, 5000))
            o.viewportOnly = try p.optBool("viewportOnly") ?? true
            o.maxDepth = max(1, min(try p.optInt("maxDepth") ?? 40, 200))
            try AX.requireTrusted()
            let pid = try self.targetPid(p)
            try FloorGuard.check(pid: pid)
            self.ensureFlags(pid: pid)
            return try self.tree.snapshot(pid: pid, options: o)
        }
        route("ax.find") { [unowned self] p, _ in
            try AX.requireTrusted()
            let query = try p.string("query")
            guard !TextMatch.tokens(query).isEmpty else { throw DriverError.badRequest("query has no searchable words") }
            let pid = try self.targetPid(p)
            try FloorGuard.check(pid: pid)
            self.ensureFlags(pid: pid)
            return try self.tree.find(pid: pid, query: query, role: try p.optString("role"), maxResults: try p.optInt("maxResults") ?? 8)
        }
        route("ax.elementAt") { [unowned self] p, _ in try self.elementAt(p) }
        route("ax.perform") { [unowned self] p, _ in try self.axPerform(p) }
        route("ax.setValue") { [unowned self] p, _ in try self.axSetValue(p) }
        route("ax.focus") { [unowned self] p, _ in try self.axFocus(p) }
        route("ax.select") { [unowned self] p, _ in try self.axSelect(p) }
        route("ax.showMenu") { [unowned self] p, _ in try self.axShowMenu(p) }
        route("ax.menu") { [unowned self] p, _ in try self.axMenu(p) }
        route("ax.menuShortcut") { [unowned self] p, _ in try self.axMenuShortcut(p) }
        route("ax.scroll") { [unowned self] p, _ in try self.axScroll(p) }

        // Input
        route("input.click") { [unowned self] p, _ in
            try InputController.requireTrusted()
            let pt = try p.point()
            let button: CGMouseButton
            switch try p.optEnum("button", ["left", "right", "middle"]) ?? "left" {
            case "right": button = .right
            case "middle": button = .center
            default: button = .left
            }
            let count = max(1, min(try p.optInt("count") ?? 1, 3))
            let mods = try InputController.parseModifiers(try p.optStringArray("modifiers"))
            try FloorGuard.checkPoint(pt)
            self.input.click(at: pt, button: button, count: count, modifiers: mods)
            return ok
        }
        route("input.move") { [unowned self] p, _ in
            try InputController.requireTrusted()
            let pt = try p.point()
            try FloorGuard.checkPoint(pt)
            self.input.move(to: pt)
            return ok
        }
        route("input.drag") { [unowned self] p, _ in
            try InputController.requireTrusted()
            let from = try p.point("from"), to = try p.point("to")
            let steps = try p.optInt("steps") ?? 20
            let mods = try InputController.parseModifiers(try p.optStringArray("modifiers"))
            try FloorGuard.checkPoint(from)
            try FloorGuard.checkPoint(to)
            self.input.drag(from: from, to: to, steps: steps, modifiers: mods)
            return ok
        }
        route("input.scroll") { [unowned self] p, _ in
            try InputController.requireTrusted()
            let pt = try p.point()
            let dx = Int((try p.optDouble("dx") ?? 0).rounded()), dy = Int((try p.optDouble("dy") ?? 0).rounded())
            guard abs(dx) <= 1000, abs(dy) <= 1000 else { throw DriverError.badRequest("dx/dy must be within ±1000 lines") }
            try FloorGuard.checkPoint(pt)
            self.input.scroll(at: pt, dxLines: dx, dyLines: dy)
            return ok
        }
        route("input.keys") { [unowned self] p, _ in
            let comboString = try p.string("combo")
            let combo: KeyCombo
            do { combo = try KeyComboParser.parse(comboString) } catch let e as ComboError { throw DriverError.badRequest(e.description) }
            if combo.key == nil { throw DriverError.badRequest("combo has no key (modifier-only combos cannot be pressed)") }
            let rep = max(1, min(try p.optInt("repeat") ?? 1, 100))
            try InputController.requireTrusted()
            let target = try self.keyboardTarget()
            try SecureInput.checkTyping(targetPid: target)
            try self.input.press(combo, repeat: rep)
            return ok
        }
        route("input.type") { [unowned self] p, _ in
            let text = try p.string("text")
            guard text.count <= 20_000 else { throw DriverError.badRequest("text is longer than 20000 characters") }
            var method = try p.optEnum("method", ["auto", "keys", "paste"]) ?? "auto"
            try InputController.requireTrusted()
            let target = try self.keyboardTarget()
            try SecureInput.checkTyping(targetPid: target)
            if text.isEmpty { return ["ok": true, "method": method == "paste" ? "paste" : "keys"] }
            if method == "auto" {
                let src = KeyboardLayout.shared.sourceInfo()
                let simple = text.count <= 64 && !text.contains(where: { $0.isNewline })
                method = simple && src.asciiCapable && !src.isIME ? "keys" : "paste"
            }
            if method == "keys" { self.input.typeKeys(text) } else { try self.input.paste(text) }
            return ["ok": true, "method": method]
        }

        // Screen
        route("screen.displays", fast: true) { _, _ in Screens.displays() }
        route("screen.capture") { p, _ in try Capture.capture(p) }
        route("screen.settle") { [unowned self] p, _ in
            let timeout = max(50, min(try p.optInt("timeoutMs") ?? 2500, 15000))
            let quiet = max(20, min(try p.optInt("quietMs") ?? 250, timeout))
            let gen = self.currentCancelGeneration
            let r = SettleWatcher.settle(timeoutMs: timeout, quietMs: quiet) { self.currentCancelGeneration != gen }
            return ["settled": r.settled, "elapsedMs": r.elapsedMs]
        }

        // Hotkeys
        route("hotkeys.register") { [unowned self] p, client in
            let id = try p.string("id")
            let combo = try p.string("combo")
            guard !id.isEmpty, id.count <= 100 else { throw DriverError.badRequest("invalid hotkey id") }
            // Hotkeys registered by the task owner while its task runs are task-scoped (Stop, Approve…).
            let taskScoped = self.taskId != nil && self.taskOwner == client
            try onMain { try HotkeyManager.shared.register(id: id, comboString: combo, owner: client, taskScoped: taskScoped) }
            return ok
        }
        route("hotkeys.unregister") { p, _ in
            let id = try p.string("id")
            onMain { _ = HotkeyManager.shared.unregister(id: id) }
            return ok
        }

        // Tasks
        route("task.begin") { [unowned self] p, client in
            let id = try p.string("taskId")
            guard !id.isEmpty else { throw DriverError.badRequest("taskId must not be empty") }
            if self.taskId != nil, self.taskId != id || self.taskOwner != client {
                self.endTaskLocked(reason: "superseded by \(id)")
            }
            self.taskId = id
            self.taskOwner = client
            DispatchQueue.main.async { self.activity.start() }
            if AXIsProcessTrusted(), let front = NSWorkspace.shared.frontmostApplication {
                self.ensureFlags(pid: front.processIdentifier)
            }
            Log.task.info("task begin \(id, privacy: .public) client=\(client)")
            return ok
        }
        route("task.end") { [unowned self] p, _ in
            let id = try p.string("taskId")
            if self.taskId == id { self.endTaskLocked(reason: "task.end") }
            return ok
        }

        // Clipboard
        // Serial with clipboard.set and paste-typing, so a get never overtakes a set.
        route("clipboard.get") { _, _ in
            Log.driver.info("clipboard read")
            return ["text": NSPasteboard.general.string(forType: .string).map { $0 as Any } ?? NSNull()]
        }
        route("clipboard.set") { p, _ in
            let text = try p.string("text")
            Log.driver.info("clipboard write (\(text.count) chars)")
            let pb = NSPasteboard.general
            pb.clearContents()
            guard pb.setString(text, forType: .string) else { throw DriverError.failed("could not write to the pasteboard") }
            return ok
        }

        // Scripts
        route("script.list", fast: true) { _, _ in ScriptLibrary.list() }
        route("script.run") { p, _ in
            let id = try p.string("id")
            let params = try p.optObject("params") ?? [:]
            return try ScriptLibrary.run(id: id, params: params)
        }

        route("secure.status", fast: true) { _, _ in SecureInput.status() }

        // Wayward's windows never take focus, so VoiceOver skips their live regions;
        // an announcement is spoken whichever app is in front.
        route("a11y.announce", fast: true) { p, _ in
            let text = try p.string("text")
            let priority: NSAccessibilityPriorityLevel = (try p.optBool("assertive")) == true ? .high : .medium
            DispatchQueue.main.async {
                NSAccessibility.post(
                    element: NSApplication.shared,
                    notification: .announcementRequested,
                    userInfo: [.announcement: text, .priority: priority.rawValue]
                )
            }
            return ok
        }
    }

    // MARK: Task internals (work queue)

    private func endTaskLocked(reason: String) {
        guard let id = taskId else { return }
        Log.task.info("task end \(id, privacy: .public) (\(reason, privacy: .public))")
        let owner = taskOwner
        restoreFlags(axFlags)
        axFlags.removeAll()
        store.save([])
        input.releaseAll()
        taskId = nil
        taskOwner = nil
        bumpCancel()
        DispatchQueue.main.async {
            self.activity.stop()
            HotkeyManager.shared.unregisterTaskScoped(owner: owner)
        }
    }

    private func restoreLeftoverFlags() {
        let leftovers = store.load()
        guard !leftovers.isEmpty else { return }
        Log.task.notice("restoring \(leftovers.count) AX flag(s) left by a previous run")
        restoreFlags(leftovers)
        store.save([])
    }

    private func restoreFlags(_ records: [AXFlagRecord]) {
        for r in records {
            guard let app = NSRunningApplication(processIdentifier: r.pid), app.bundleIdentifier == r.bundleId else { continue }
            let el = AX.app(r.pid)
            AXUIElementSetAttributeValue(el, r.attribute as CFString, kCFBooleanFalse)
        }
    }

    /// Which flag (if any) turns on a full AX tree for this app: Electron or Chromium.
    private func flagAttribute(for app: NSRunningApplication) -> String? {
        guard let url = app.bundleURL else { return nil }
        let key = url.path
        if let cached = flagAttributeCache[key] { return cached }
        let fw = url.appendingPathComponent("Contents/Frameworks")
        var attr: String?
        let fm = FileManager.default
        if fm.fileExists(atPath: fw.appendingPathComponent("Electron Framework.framework").path) {
            attr = "AXManualAccessibility"
        } else if let items = try? fm.contentsOfDirectory(atPath: fw.path),
                  items.contains(where: { $0.hasSuffix("Framework.framework") && ($0.contains("Chrom") || $0.contains("Edge") || $0.contains("Brave") || $0.contains("Arc") || $0.contains("Vivaldi") || $0.contains("Opera")) }) {
            attr = "AXEnhancedUserInterface"
        } else if let b = app.bundleIdentifier, b.hasPrefix("com.google.Chrome") || b.hasPrefix("com.microsoft.edgemac") || b == "com.brave.Browser" || b == "company.thebrowser.Browser" || b == "org.chromium.Chromium" || b == "com.vivaldi.Vivaldi" || b == "com.operasoftware.Opera" {
            attr = "AXEnhancedUserInterface"
        }
        flagAttributeCache[key] = .some(attr)
        return attr
    }

    /// During a task, turns on the full AX tree for Chromium/Electron targets (never while VoiceOver runs).
    func ensureFlags(pid: pid_t) {
        guard taskId != nil, let app = NSRunningApplication(processIdentifier: pid), let bundle = app.bundleIdentifier,
              let attr = flagAttribute(for: app) else { return }
        if axFlags.contains(where: { $0.pid == pid && $0.attribute == attr }) { return }
        if onMain({ NSWorkspace.shared.isVoiceOverEnabled }) { return }
        let el = AX.app(pid)
        if AX.bool(el, attr) == true { return } // already on (someone else's); leave it alone
        let err = AXUIElementSetAttributeValue(el, attr as CFString, kCFBooleanTrue)
        guard err == .success else { return }
        axFlags.append(AXFlagRecord(pid: pid, bundleId: bundle, attribute: attr))
        store.save(axFlags)
        Log.ax.info("set \(attr, privacy: .public) on \(bundle, privacy: .public)")
        sleepMs(250) // let Chromium build its tree before we read it
    }

    // MARK: Helpers

    private func findApp(bundleId: String?, pid: Int?) throws -> NSRunningApplication {
        if let pid {
            guard let a = NSRunningApplication(processIdentifier: pid_t(pid)) else { throw DriverError.notFound("no app with pid \(pid)") }
            return a
        }
        if let b = bundleId {
            guard let a = NSRunningApplication.runningApplications(withBundleIdentifier: b).first else { throw DriverError.notFound("\(b) is not running") }
            return a
        }
        throw DriverError.badRequest("bundleId or pid is required")
    }

    private func targetPid(_ p: Params) throws -> pid_t {
        if let pid = try p.optInt("pid") {
            guard NSRunningApplication(processIdentifier: pid_t(pid)) != nil else { throw DriverError.notFound("no app with pid \(pid)") }
            return pid_t(pid)
        }
        guard let front = NSWorkspace.shared.frontmostApplication else { throw DriverError.notFound("no frontmost app") }
        return front.processIdentifier
    }

    /// The app that receives keystrokes: frontmost, and the owner of the focused element. Both are floor-checked.
    private func keyboardTarget() throws -> pid_t? {
        try FloorGuard.checkFrontmost()
        var target = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if let focused = SecureInput.focusedElement() {
            let pid = AX.pid(focused)
            if pid > 0 {
                try FloorGuard.check(pid: pid)
                target = pid
            }
        }
        return target
    }

    func waitFrontmost(_ pid: pid_t, seconds: Double) -> Bool {
        let deadline = CFAbsoluteTimeGetCurrent() + seconds
        repeat {
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return true }
            usleep(30000)
        } while CFAbsoluteTimeGetCurrent() < deadline
        return NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
    }

    /// Activation that works from a background agent on macOS 14+ (cooperative activation
    /// ignores plain activate() from inactive apps): AXFrontmost first, then LaunchServices.
    func activate(_ app: NSRunningApplication, timeout: Double) -> Bool {
        let pid = app.processIdentifier
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return true }
        if app.isHidden { app.unhide() }
        if AXIsProcessTrusted() {
            AXUIElementSetAttributeValue(AX.app(pid), kAXFrontmostAttribute as CFString, kCFBooleanTrue)
            if waitFrontmost(pid, seconds: min(0.6, timeout)) { return true }
        }
        _ = app.activate(options: [.activateAllWindows])
        if waitFrontmost(pid, seconds: min(0.5, timeout)) { return true }
        if let url = app.bundleURL {
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = true
            NSWorkspace.shared.openApplication(at: url, configuration: cfg) { _, _ in }
        }
        return waitFrontmost(pid, seconds: timeout)
    }

    private func appsOpen(_ p: Params) throws -> Any {
        let bundleId = try p.string("bundleId")
        let timeout = Double(max(100, min(try p.optInt("timeoutMs") ?? 8000, 60000))) / 1000
        try FloorGuard.checkBundle(bundleId)
        if let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first {
            _ = activate(running, timeout: timeout)
            return appInfo(running)
        }
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId) else {
            throw DriverError.notFound("no app with bundle id \(bundleId) is installed")
        }
        let cfg = NSWorkspace.OpenConfiguration()
        cfg.activates = true
        let sem = DispatchSemaphore(value: 0)
        var launched: NSRunningApplication?
        var failure: Error?
        NSWorkspace.shared.openApplication(at: url, configuration: cfg) { app, err in
            launched = app
            failure = err
            sem.signal()
        }
        if sem.wait(timeout: .now() + timeout) == .timedOut { throw DriverError.timeout("\(bundleId) did not launch in time") }
        if let failure { throw DriverError.failed("could not open \(bundleId): \(failure.localizedDescription)") }
        guard let app = launched ?? NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first else {
            throw DriverError.failed("\(bundleId) did not start")
        }
        if !waitFrontmost(app.processIdentifier, seconds: timeout * 0.6) {
            _ = activate(app, timeout: timeout * 0.4)
        }
        return appInfo(app)
    }

    private func openURL(_ p: Params) throws -> Any {
        let raw = try p.string("url")
        let allowed = try p.optStringArray("allowedSchemes") ?? []
        let url: URL
        switch URLPolicy.check(raw, allowedSchemes: allowed, protectedRoots: FloorGuard.protectedRoots) {
        case let .deny(reason): throw DriverError.floor(reason)
        case let .allow(u): url = u
        }
        let bundleId = try p.optString("bundleId")
        if let b = bundleId { try FloorGuard.checkBundle(b) }
        if bundleId == nil, let handler = NSWorkspace.shared.urlForApplication(toOpen: url),
           let hb = Bundle(url: handler)?.bundleIdentifier, let reason = FloorRules.bundleVerdict(hb) {
            throw DriverError.floor("the app that opens this URL is protected: \(reason)")
        }
        if let b = bundleId {
            guard let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: b) else {
                throw DriverError.notFound("no app with bundle id \(b) is installed")
            }
            let cfg = NSWorkspace.OpenConfiguration()
            cfg.activates = true
            let sem = DispatchSemaphore(value: 0)
            var failure: Error?
            NSWorkspace.shared.open([url], withApplicationAt: appURL, configuration: cfg) { _, err in
                failure = err
                sem.signal()
            }
            if sem.wait(timeout: .now() + 10) == .timedOut { throw DriverError.timeout("opening the URL timed out") }
            if let failure { throw DriverError.failed("could not open URL: \(failure.localizedDescription)") }
        } else {
            guard NSWorkspace.shared.open(url) else { throw DriverError.failed("no app could open the URL") }
        }
        return ["ok": true]
    }
}
