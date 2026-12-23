// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import Carbon
import ApplicationServices
import Foundation
import WaywardLogic
import WaywardXPC

/// Runtime side of the floor (PLAN §5.5): gathers facts about a target app and asks `FloorRules`.
enum FloorGuard {
    static func target(pid: pid_t) -> FloorTarget {
        let app = NSRunningApplication(processIdentifier: pid)
        let bundle = app?.bundleIdentifier
        var titles: [String]? = []
        if let b = bundle?.lowercased(), FloorRules.settingsBundleIds.contains(b) {
            titles = settingsTitles(pid: pid)
        }
        return FloorTarget(bundleId: bundle, processName: app?.localizedName, executableName: processName(pid), windowTitles: titles)
    }

    /// Titles of System Settings windows and their sheets; nil if they can't be read (fail closed).
    static func settingsTitles(pid: pid_t) -> [String]? {
        guard AXIsProcessTrusted() else { return nil }
        let appEl = AX.app(pid)
        let (v, err) = AX.raw(appEl, kAXWindowsAttribute)
        if err == .cannotComplete { return nil }
        guard let v, CFGetTypeID(v) == CFArrayGetTypeID() else { return [] }
        var titles: [String] = []
        for w in (v as! [CFTypeRef]).compactMap({ AX.elementValue($0) }) {
            let (t, terr) = AX.raw(w, kAXTitleAttribute)
            if terr == .cannotComplete { return nil }
            if let s = AX.stringValue(t) { titles.append(s) }
            for child in AX.elements(w, kAXChildrenAttribute) where AX.string(child, kAXRoleAttribute) == "AXSheet" {
                if let s = AX.string(child, kAXTitleAttribute) ?? AX.string(child, kAXDescriptionAttribute) { titles.append(s) }
            }
        }
        return titles
    }

    static func check(pid: pid_t) throws {
        if pid == getpid() { throw DriverError.floor("Wayward cannot act on itself") }
        if let reason = FloorRules.verdict(target(pid: pid)) { throw DriverError.floor(reason) }
    }

    static func checkFrontmost() throws {
        if let front = NSWorkspace.shared.frontmostApplication { try check(pid: front.processIdentifier) }
    }

    static func checkBundle(_ bundleId: String) throws {
        if let reason = FloorRules.bundleVerdict(bundleId) { throw DriverError.floor(reason) }
        if let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId).first {
            try check(pid: running.processIdentifier)
        }
    }

    /// Checks the app that would receive input at `point`, plus the frontmost app.
    static func checkPoint(_ point: CGPoint) throws {
        try checkFrontmost()
        if let pid = ownerPid(at: point) { try check(pid: pid) }
    }

    /// The app owning the topmost thing at `point`. Wayward's own non-interactive overlays
    /// (click-through HUD, agent cursor) are skipped; Wayward's interactive controls are not.
    static func ownerPid(at point: CGPoint) -> pid_t? {
        if AXIsProcessTrusted() {
            var hit: AXUIElement?
            if AXUIElementCopyElementAtPosition(AX.systemWide, Float(point.x), Float(point.y), &hit) == .success, let hit {
                let pid = AX.pid(hit)
                let app = NSRunningApplication(processIdentifier: pid)
                if !FloorRules.isWayward(bundleId: app?.bundleIdentifier, processName: app?.localizedName) { return pid }
                let actions = AX.actionNames(hit)
                if actions.contains(kAXPressAction) || actions.contains(kAXConfirmAction) || actions.contains(kAXPickAction) {
                    return pid // an interactive Wayward control: floored
                }
            }
        }
        return windowOwner(at: point, skipWayward: true)
    }

    /// Topmost on-screen window containing `point` (CGWindowList, front to back).
    static func windowOwner(at point: CGPoint, skipWayward: Bool) -> pid_t? {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return nil }
        for w in list {
            guard let boundsDict = w[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: boundsDict),
                  bounds.contains(point),
                  let pidNum = w[kCGWindowOwnerPID as String] as? NSNumber
            else { continue }
            let alpha = (w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1
            if alpha <= 0.01 { continue }
            let pid = pid_t(pidNum.int32Value)
            if skipWayward {
                let app = NSRunningApplication(processIdentifier: pid)
                if FloorRules.isWayward(bundleId: app?.bundleIdentifier, processName: app?.localizedName ?? w[kCGWindowOwnerName as String] as? String) {
                    continue
                }
            }
            // Skip the menu bar / Dock-level system chrome only when it is not a security agent.
            let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
            if layer >= 24, ["Window Server", "Dock", "Control Center", "SystemUIServer"].contains(owner) { continue }
            return pid
        }
        return nil
    }

    static var protectedRoots: [String] {
        var extra: [String] = []
        // The Wayward.app bundle that contains this driver (Contents/Library/LoginItems/WaywardDriver.app).
        let bundlePath = Bundle.main.bundlePath
        if let range = bundlePath.range(of: ".app/Contents/Library/LoginItems/") {
            extra.append(String(bundlePath[..<range.lowerBound]) + ".app")
        } else if bundlePath.hasSuffix(".app") {
            extra.append(bundlePath)
        }
        return PathPolicy.protectedRoots(extra: extra)
    }
}

/// Secure input (PLAN §5.2): refuse typing when the target holds secure input or the focused field is secure.
enum SecureInput {
    static func ownerPid() -> pid_t? {
        guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return nil }
        if let n = dict["kCGSSessionSecureInputPID"] as? NSNumber, n.int32Value > 0 { return pid_t(n.int32Value) }
        return nil
    }

    static func status() -> [String: Any] {
        let pid = ownerPid()
        return ["secureInput": pid != nil || IsSecureEventInputEnabled(), "pid": pid.map { Int($0) as Any } ?? NSNull()]
    }

    static func focusedElement() -> AXUIElement? {
        guard AXIsProcessTrusted() else { return nil }
        return AX.element(AX.systemWide, kAXFocusedUIElementAttribute)
    }

    static func isSecure(_ el: AXUIElement) -> Bool {
        AX.string(el, kAXSubroleAttribute) == "AXSecureTextField" || AX.string(el, kAXRoleAttribute) == "AXSecureTextField"
    }

    /// Throws secure_input when typing now could land in a secure context.
    static func checkTyping(targetPid: pid_t?) throws {
        let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
        if let owner = ownerPid() {
            if owner == front || owner == targetPid {
                let name = NSRunningApplication(processIdentifier: owner)?.localizedName ?? "pid \(owner)"
                throw DriverError.secureInput("\(name) holds secure input (a password field is active)")
            }
        }
        if let focused = focusedElement(), isSecure(focused) {
            throw DriverError.secureInput("the focused element is a secure (password) field")
        }
    }
}
