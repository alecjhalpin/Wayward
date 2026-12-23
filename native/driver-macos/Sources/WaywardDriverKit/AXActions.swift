// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import ApplicationServices
import Foundation
import WaywardLogic

/// ax.* action handlers. Work queue only.
extension Driver {
    // MARK: ax.elementAt

    func elementAt(_ p: Params) throws -> Any {
        try AX.requireTrusted()
        let pt = try p.point()
        var hit: AXUIElement?
        let err = AXUIElementCopyElementAtPosition(AX.systemWide, Float(pt.x), Float(pt.y), &hit)
        if err == .cannotComplete { throw DriverError.timeout("the app under the point did not answer") }
        guard err == .success, let el = hit else {
            let owner = FloorGuard.windowOwner(at: pt, skipWayward: false)
            if let owner { try FloorGuard.check(pid: owner) }
            return ["node": NSNull(), "app": owner.flatMap { appInfo(pid: $0) } ?? NSNull()] as [String: Any]
        }
        let pid = AX.pid(el)
        try FloorGuard.check(pid: pid)
        let node = tree.node(for: el)
        return ["node": node ?? NSNull(), "app": appInfo(pid: pid) ?? NSNull()] as [String: Any]
    }

    // MARK: ax.perform

    func axPerform(_ p: Params) throws -> Any {
        try AX.requireTrusted()
        let id = try p.int("id")
        let action = try p.optString("action") ?? "Press"
        guard !action.isEmpty, action.count < 80, !action.contains("\n") else { throw DriverError.badRequest("invalid action") }
        let (el, pid, info) = try tree.resolve(id: id, fp: try p.optString("fp"))
        try FloorGuard.check(pid: pid)
        let axName = action.hasPrefix("AX") ? action : "AX" + action
        if try p.optBool("click") == true {
            // Core asks for this after an AXPress that reported success but changed nothing
            // (web content, SwiftUI rows and sidebars often ignore AXPress).
            guard axName == kAXPressAction else { throw DriverError.badRequest("click is only for Press") }
            guard info.enabled else { throw DriverError.failed("element is disabled") }
            try clickCenter(of: el, info: info, button: .left)
            return ["ok": true, "method": "click"]
        }
        AXUIElementSetMessagingTimeout(el, AX.actionTimeout)
        let err = AXUIElementPerformAction(el, axName as CFString)
        switch err {
        case .success:
            return ["ok": true, "method": "ax"]
        case .cannotComplete:
            // Typical when the action opened a modal: the app blocks in its run loop and never answers.
            // The action was delivered; clicking again would double-fire.
            return ["ok": true, "method": "ax", "blocked": true]
        case .invalidUIElement:
            tree.registry.remove(id)
            throw DriverError.stale("element \(id) no longer exists; observe again")
        default:
            guard axName == kAXPressAction else {
                throw DriverError.failed("\(action) failed: \(AX.errorName(err))")
            }
            guard info.enabled else { throw DriverError.failed("element is disabled") }
            try clickCenter(of: el, info: info, button: .left)
            return ["ok": true, "method": "click"]
        }
    }

    /// Occlusion-checked click at the element's frame center: the point must hit the element,
    /// a descendant, or a close ancestor (hit-testing sometimes stops at the container).
    func clickCenter(of el: AXUIElement, info: ElementInfo, button: CGMouseButton) throws {
        try InputController.requireTrusted()
        guard let frame = info.frame ?? AX.frame(el), frame.width >= 1, frame.height >= 1 else {
            throw DriverError.failed("element has no on-screen frame to click")
        }
        let center = CGPoint(x: frame.midX, y: frame.midY)
        guard Screens.unionBounds().contains(center) else { throw DriverError.failed("element is off-screen; scroll it into view first") }
        var hit: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AX.systemWide, Float(center.x), Float(center.y), &hit) == .success, let hit else {
            throw DriverError.failed("hit-test at the element's center failed")
        }
        let ok = CFEqual(hit, el) || AX.isDescendant(hit, of: el, maxSteps: 40) || AX.isDescendant(el, of: hit, maxSteps: 3)
        guard ok else {
            let who = appInfo(pid: AX.pid(hit))?["name"] as? String ?? "something else"
            throw DriverError.failed("element is covered at its center (by \(who)); not clicking")
        }
        try FloorGuard.checkPoint(center)
        input.click(at: center, button: button, count: 1)
    }

    // MARK: ax.setValue

    func axSetValue(_ p: Params) throws -> Any {
        try AX.requireTrusted()
        let id = try p.int("id")
        let value = try p.string("value")
        guard value.count <= 100_000 else { throw DriverError.badRequest("value is too long") }
        let (el, pid, info) = try tree.resolve(id: id, fp: try p.optString("fp"))
        try FloorGuard.check(pid: pid)
        if info.secure { throw DriverError.secureInput("element \(id) is a secure (password) field") }
        if let owner = SecureInput.ownerPid(), owner == pid || owner == NSWorkspace.shared.frontmostApplication?.processIdentifier {
            throw DriverError.secureInput("the target holds secure input")
        }

        AXUIElementSetMessagingTimeout(el, AX.actionTimeout)
        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success, settable.boolValue {
            let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, value as CFString)
            if err == .success {
                sleepMs(60)
                if valueMatches(AX.string(el, kAXValueAttribute), value) { return ["ok": true, "method": "ax"] }
                Log.ax.info("setValue did not stick; falling back to paste")
            }
        }

        // Fallback: bring the app forward, focus, select all, paste.
        try InputController.requireTrusted()
        if let app = NSRunningApplication(processIdentifier: pid), !activate(app, timeout: 1.5) {
            throw DriverError.failed("could not bring the target app to the front")
        }
        AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        sleepMs(80)
        if !isFocused(el, pid: pid) {
            try clickCenter(of: el, info: info, button: .left)
            sleepMs(80)
        }
        guard isFocused(el, pid: pid) else { throw DriverError.failed("could not focus the element") }
        try FloorGuard.checkFrontmost()
        try SecureInput.checkTyping(targetPid: pid)
        let selectAll = KeyCombo(modifiers: [.cmd], key: .named("a", code: KeyboardLayout.shared.shortcutCode("a") ?? 0))
        try input.press(selectAll)
        sleepMs(40)
        if value.isEmpty {
            try input.press(KeyCombo(modifiers: [], key: .named("delete", code: 51)))
        } else {
            try input.paste(value)
        }
        sleepMs(80)
        let after = AX.string(el, kAXValueAttribute)
        if after == nil || valueMatches(after, value) || (after.map { normalize($0).contains(normalize(value)) } ?? false) {
            return ["ok": true, "method": "paste"]
        }
        throw DriverError.failed("the value did not stick (the field may reformat or reject input)")
    }

    private func normalize(_ s: String) -> String {
        s.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: "\u{00A0}", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func valueMatches(_ actual: String?, _ expected: String) -> Bool {
        guard let actual else { return false }
        return normalize(actual) == normalize(expected)
    }

    private func isFocused(_ el: AXUIElement, pid: pid_t) -> Bool {
        if AX.bool(el, kAXFocusedAttribute) == true { return true }
        guard let f = AX.element(AX.app(pid), kAXFocusedUIElementAttribute) else { return false }
        return CFEqual(f, el) || AX.isDescendant(f, of: el, maxSteps: 6)
    }

    // MARK: ax.focus / ax.select / ax.showMenu

    func axFocus(_ p: Params) throws -> Any {
        try AX.requireTrusted()
        let (el, pid, info) = try tree.resolve(id: try p.int("id"), fp: try p.optString("fp"))
        try FloorGuard.check(pid: pid)
        if let app = NSRunningApplication(processIdentifier: pid), !app.isActive { _ = activate(app, timeout: 1.5) }
        AXUIElementSetMessagingTimeout(el, AX.actionTimeout)
        if info.role == "AXWindow" || info.role == "AXSheet" {
            AXUIElementSetAttributeValue(el, kAXMainAttribute as CFString, kCFBooleanTrue)
            let err = AXUIElementPerformAction(el, kAXRaiseAction as CFString)
            guard err == .success || err == .cannotComplete else { throw DriverError.failed("could not raise window: \(AX.errorName(err))") }
            return ["ok": true]
        }
        let err = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        guard err == .success || err == .cannotComplete else { throw DriverError.failed("could not focus: \(AX.errorName(err))") }
        return ["ok": true]
    }

    func axSelect(_ p: Params) throws -> Any {
        try AX.requireTrusted()
        let start = try p.int("start"), length = try p.int("length")
        guard start >= 0, length >= 0 else { throw DriverError.badRequest("start and length must be ≥ 0") }
        let (el, pid, info) = try tree.resolve(id: try p.int("id"), fp: try p.optString("fp"))
        try FloorGuard.check(pid: pid)
        if info.secure { throw DriverError.secureInput("element is a secure field") }
        AXUIElementSetMessagingTimeout(el, AX.actionTimeout)
        AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        var range = CFRange(location: start, length: length)
        guard let v = AXValueCreate(.cfRange, &range) else { throw DriverError.failed("could not build range") }
        let err = AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, v)
        guard err == .success || err == .cannotComplete else {
            throw DriverError.failed("could not select text: \(AX.errorName(err))")
        }
        return ["ok": true]
    }

    func axShowMenu(_ p: Params) throws -> Any {
        try AX.requireTrusted()
        let (el, pid, info) = try tree.resolve(id: try p.int("id"), fp: try p.optString("fp"))
        try FloorGuard.check(pid: pid)
        AXUIElementSetMessagingTimeout(el, AX.actionTimeout)
        let err = AXUIElementPerformAction(el, kAXShowMenuAction as CFString)
        if err == .success || err == .cannotComplete { return ["ok": true] }
        // No AXShowMenu: a right-click at the (occlusion-checked) center does the same.
        try clickCenter(of: el, info: info, button: .right)
        return ["ok": true]
    }

    // MARK: ax.menu

    func axMenu(_ p: Params) throws -> Any {
        try AX.requireTrusted()
        guard let path = try p.optStringArray("path"), !path.isEmpty, path.count <= 8 else {
            throw DriverError.badRequest("path must be 1–8 menu titles")
        }
        let pid: pid_t
        if let given = try p.optInt("pid") { pid = pid_t(given) } else {
            guard let f = NSWorkspace.shared.frontmostApplication else { throw DriverError.notFound("no frontmost app") }
            pid = f.processIdentifier
        }
        try FloorGuard.check(pid: pid)
        let appEl = AX.app(pid)
        guard let bar = AX.element(appEl, kAXMenuBarAttribute) else { throw DriverError.notFound("app has no menu bar") }

        var items = AX.elements(bar, kAXChildrenAttribute)
        var current: AXUIElement?
        for (level, wanted) in path.enumerated() {
            let target = TextMatch.normalizeMenuTitle(wanted)
            var titles: [String] = []
            current = nil
            for item in items {
                guard let t = AX.string(item, kAXTitleAttribute), !t.isEmpty else { continue }
                titles.append(t)
                if TextMatch.normalizeMenuTitle(t) == target {
                    current = item
                    break
                }
            }
            guard let found = current else {
                let avail = titles.prefix(40).joined(separator: ", ")
                throw DriverError.notFound("menu item '\(wanted)' not found at level \(level + 1); available: \(avail)")
            }
            if level < path.count - 1 {
                // Descend: menu bar item / submenu item → its AXMenu → items.
                guard let menu = AX.elements(found, kAXChildrenAttribute).first(where: { AX.string($0, kAXRoleAttribute) == "AXMenu" }) else {
                    throw DriverError.notFound("'\(wanted)' has no submenu")
                }
                items = AX.elements(menu, kAXChildrenAttribute)
            }
        }
        guard let leaf = current else { throw DriverError.notFound("menu item not found") }
        if AX.bool(leaf, kAXEnabledAttribute) == false { throw DriverError.failed("menu item '\(path.last!)' is disabled") }
        AXUIElementSetMessagingTimeout(leaf, AX.actionTimeout)
        let err = AXUIElementPerformAction(leaf, kAXPressAction as CFString)
        guard err == .success || err == .cannotComplete else {
            throw DriverError.failed("could not press menu item: \(AX.errorName(err))")
        }
        return ["ok": true]
    }

    // MARK: ax.menuShortcut

    /// Presses the frontmost app's menu item bound to ⌘<key> (⌘ alone, no other modifier),
    /// found by its key equivalent rather than its title. Used for ⌘Q: Chrome and some other
    /// apps ignore a tapped ⌘Q ("Hold ⌘Q to Quit"), but their Quit menu item always works.
    func axMenuShortcut(_ p: Params) throws -> Any {
        try AX.requireTrusted()
        let key = try p.string("key")
        guard key.count == 1 else { throw DriverError.badRequest("key must be one character") }
        let pid: pid_t
        if let given = try p.optInt("pid") { pid = pid_t(given) } else {
            guard let f = NSWorkspace.shared.frontmostApplication else { throw DriverError.notFound("no frontmost app") }
            pid = f.processIdentifier
        }
        try FloorGuard.check(pid: pid)
        let appEl = AX.app(pid)
        guard let bar = AX.element(appEl, kAXMenuBarAttribute) else { throw DriverError.notFound("app has no menu bar") }
        let wanted = key.uppercased()
        // Menu bar items in order (the app menu comes right after the Apple menu), two levels deep.
        for top in AX.elements(bar, kAXChildrenAttribute) {
            guard let menu = AX.elements(top, kAXChildrenAttribute).first(where: { AX.string($0, kAXRoleAttribute) == "AXMenu" }) else { continue }
            for item in AX.elements(menu, kAXChildrenAttribute) {
                guard let ch = AX.string(item, kAXMenuItemCmdCharAttribute), ch.uppercased() == wanted else { continue }
                // kAXMenuItemCmdModifiersAttribute: 0 is ⌘ alone (1 shift, 2 option, 4 control, 8 no ⌘).
                let mods = (AX.attr(item, kAXMenuItemCmdModifiersAttribute) as? NSNumber)?.intValue ?? -1
                guard mods == 0 else { continue }
                let title = AX.string(item, kAXTitleAttribute) ?? ""
                if AX.bool(item, kAXEnabledAttribute) == false { throw DriverError.failed("menu item '\(title)' is disabled") }
                AXUIElementSetMessagingTimeout(item, AX.actionTimeout)
                let err = AXUIElementPerformAction(item, kAXPressAction as CFString)
                guard err == .success || err == .cannotComplete else {
                    throw DriverError.failed("could not press menu item: \(AX.errorName(err))")
                }
                return ["ok": true, "title": title]
            }
        }
        throw DriverError.notFound("no menu item uses ⌘\(wanted)")
    }

    // MARK: ax.scroll

    /// Scrolls the element by `amount` steps (each 3 lines, like a mouse-wheel notch) with wheel events at its center.
    func axScroll(_ p: Params) throws -> Any {
        try AX.requireTrusted()
        let id = try p.int("id")
        guard let direction = try p.optEnum("direction", ["up", "down", "left", "right"]) else { throw DriverError.badRequest("missing 'direction'") }
        let amount = Int((try p.double("amount")).rounded())
        guard amount >= 1, amount <= 100 else { throw DriverError.badRequest("amount must be 1–100") }
        let (el, pid, info) = try tree.resolve(id: id, fp: try p.optString("fp"))
        try FloorGuard.check(pid: pid)
        try InputController.requireTrusted()
        guard let frame = info.frame ?? AX.frame(el), frame.width >= 1, frame.height >= 1 else {
            throw DriverError.failed("element has no frame")
        }
        let visible = frame.intersection(Screens.unionBounds())
        guard !visible.isNull, visible.width >= 1 else { throw DriverError.failed("element is off-screen") }
        let center = CGPoint(x: visible.midX, y: visible.midY)
        try FloorGuard.checkPoint(center)
        let lines = amount * 3
        switch direction {
        case "up": input.scroll(at: center, dxLines: 0, dyLines: -lines)
        case "down": input.scroll(at: center, dxLines: 0, dyLines: lines)
        case "left": input.scroll(at: center, dxLines: -lines, dyLines: 0)
        default: input.scroll(at: center, dxLines: lines, dyLines: 0)
        }
        return ["ok": true]
    }
}
