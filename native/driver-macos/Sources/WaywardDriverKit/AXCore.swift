// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import ApplicationServices
import Foundation
import WaywardLogic

// MARK: Attribute helpers

enum AX {
    static let systemWide = AXUIElementCreateSystemWide()

    /// AX messaging timeout for snapshot/read paths (PLAN §5.2).
    static let readTimeout: Float = 0.25
    /// Longer timeout for actions, which may legitimately take a moment.
    static let actionTimeout: Float = 1.5

    static func requireTrusted() throws {
        guard AXIsProcessTrusted() else {
            throw DriverError.notPermitted("Accessibility permission is not granted to WaywardDriver")
        }
    }

    static func app(_ pid: pid_t) -> AXUIElement {
        let el = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(el, readTimeout)
        return el
    }

    static func raw(_ el: AXUIElement, _ name: String) -> (CFTypeRef?, AXError) {
        var v: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(el, name as CFString, &v)
        return (err == .success ? v : nil, err)
    }

    static func attr(_ el: AXUIElement, _ name: String) -> CFTypeRef? { raw(el, name).0 }

    static func string(_ el: AXUIElement, _ name: String) -> String? { stringValue(attr(el, name)) }

    static func bool(_ el: AXUIElement, _ name: String) -> Bool? {
        guard let v = attr(el, name) else { return nil }
        if CFGetTypeID(v) == CFBooleanGetTypeID() { return CFBooleanGetValue((v as! CFBoolean)) }
        if let n = v as? NSNumber { return n.boolValue }
        return nil
    }

    static func element(_ el: AXUIElement, _ name: String) -> AXUIElement? { elementValue(attr(el, name)) }

    static func elements(_ el: AXUIElement, _ name: String) -> [AXUIElement] {
        guard let v = attr(el, name), CFGetTypeID(v) == CFArrayGetTypeID() else { return [] }
        let arr = v as! [CFTypeRef]
        return arr.compactMap { elementValue($0) }
    }

    /// Fetches up to `max` children (or rows…) without copying giant arrays.
    static func elements(_ el: AXUIElement, _ name: String, max: Int) -> (items: [AXUIElement], total: Int) {
        var count: CFIndex = 0
        guard AXUIElementGetAttributeValueCount(el, name as CFString, &count) == .success, count > 0 else { return ([], 0) }
        var v: CFArray?
        guard AXUIElementCopyAttributeValues(el, name as CFString, 0, min(count, max), &v) == .success, let v else {
            return ([], count)
        }
        let arr = v as [AnyObject]
        return (arr.compactMap { elementValue($0) }, count)
    }

    static func elementValue(_ v: CFTypeRef?) -> AXUIElement? {
        guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
        return (v as! AXUIElement)
    }

    static func stringValue(_ v: CFTypeRef?) -> String? {
        guard let v else { return nil }
        let t = CFGetTypeID(v)
        if t == CFStringGetTypeID() { return (v as! String) }
        if t == CFAttributedStringGetTypeID() { return (v as! NSAttributedString).string }
        if t == CFURLGetTypeID() { return (v as! URL).absoluteString }
        return nil
    }

    static func cgPoint(_ v: CFTypeRef?) -> CGPoint? {
        guard let v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
        let ax = v as! AXValue
        var p = CGPoint.zero
        return AXValueGetType(ax) == .cgPoint && AXValueGetValue(ax, .cgPoint, &p) ? p : nil
    }

    static func cgSize(_ v: CFTypeRef?) -> CGSize? {
        guard let v, CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
        let ax = v as! AXValue
        var s = CGSize.zero
        return AXValueGetType(ax) == .cgSize && AXValueGetValue(ax, .cgSize, &s) ? s : nil
    }

    static func frame(_ el: AXUIElement) -> CGRect? {
        guard let p = cgPoint(attr(el, kAXPositionAttribute)), let s = cgSize(attr(el, kAXSizeAttribute)) else { return nil }
        return CGRect(origin: p, size: s)
    }

    static func pid(_ el: AXUIElement) -> pid_t {
        var pid: pid_t = 0
        AXUIElementGetPid(el, &pid)
        return pid
    }

    static func actionNames(_ el: AXUIElement) -> [String] {
        var names: CFArray?
        guard AXUIElementCopyActionNames(el, &names) == .success, let names else { return [] }
        return (names as? [String]) ?? []
    }

    /// Batched read; missing attributes come back as nil. Also reports whether the element is dead or the app hung.
    static func multi(_ el: AXUIElement, _ attrs: [String]) -> (values: [CFTypeRef?], error: AXError) {
        var out: CFArray?
        let err = AXUIElementCopyMultipleAttributeValues(el, attrs as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &out)
        guard err == .success, let out else { return (Array(repeating: nil, count: attrs.count), err) }
        let arr = out as [AnyObject]
        var values: [CFTypeRef?] = []
        values.reserveCapacity(attrs.count)
        for i in 0..<attrs.count {
            guard i < arr.count else {
                values.append(nil)
                continue
            }
            let v = arr[i] as CFTypeRef
            if CFGetTypeID(v) == AXValueGetTypeID(), AXValueGetType(v as! AXValue) == .axError {
                values.append(nil)
            } else {
                values.append(v)
            }
        }
        return (values, .success)
    }

    static func isDescendant(_ el: AXUIElement, of ancestor: AXUIElement, maxSteps: Int = 40) -> Bool {
        var cur: AXUIElement? = el
        var steps = 0
        while let c = cur, steps < maxSteps {
            if CFEqual(c, ancestor) { return true }
            cur = element(c, kAXParentAttribute)
            steps += 1
        }
        return false
    }

    static func errorName(_ e: AXError) -> String {
        switch e {
        case .success: return "success"
        case .failure: return "failure"
        case .illegalArgument: return "illegal argument"
        case .invalidUIElement: return "invalid element"
        case .invalidUIElementObserver: return "invalid observer"
        case .cannotComplete: return "cannot complete (app busy or timed out)"
        case .attributeUnsupported: return "attribute unsupported"
        case .actionUnsupported: return "action unsupported"
        case .notificationUnsupported: return "notification unsupported"
        case .notImplemented: return "not implemented"
        case .notificationAlreadyRegistered: return "already registered"
        case .notificationNotRegistered: return "not registered"
        case .apiDisabled: return "accessibility API disabled"
        case .noValue: return "no value"
        case .parameterizedAttributeUnsupported: return "parameterized attribute unsupported"
        case .notEnoughPrecision: return "not enough precision"
        @unknown default: return "error \(e.rawValue)"
        }
    }
}

// MARK: Element info

/// Attributes read in one batched call per element.
enum NodeAttrs {
    static let list: [String] = [
        kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, "AXLabelValue",
        kAXTitleUIElementAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute, kAXValueAttribute,
        kAXIdentifierAttribute, kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute,
        kAXPositionAttribute, kAXSizeAttribute, kAXURLAttribute,
    ]
    static let role = 0, subrole = 1, title = 2, desc = 3, labelValue = 4, titleUI = 5, help = 6, placeholder = 7
    static let value = 8, ident = 9, enabled = 10, focused = 11, selected = 12, position = 13, size = 14, url = 15
    /// The same list plus AXChildren, for tree walks: one IPC per node instead of three
    /// (the batch, then a count and a copy of the children).
    static let listWithChildren: [String] = list + [kAXChildrenAttribute]
    static let children = 16
}

struct ElementInfo {
    var role = "AXUnknown"
    var subrole: String?
    var label: String?
    var value: String?
    var checked: Int?
    var placeholder: String?
    var ident: String?
    var enabled = true
    var focused = false
    var selected: Bool?
    var frame: CGRect?
    var url: String?
    var secure = false
    /// AXChildren, when read with `children: true` (empty if the element has none); nil otherwise.
    var children: [AXUIElement]?
    /// Set when the element no longer exists.
    var invalid = false
    /// Set when the app did not answer within the messaging timeout.
    var timedOut = false

    static let maxText = 200

    static func clean(_ s: String?) -> String? {
        guard var s else { return nil }
        if s.contains(where: { $0.isNewline || $0 == "\t" }) {
            s = s.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
        }
        s = s.trimmingCharacters(in: .whitespacesAndNewlines)
        // Drop private-use glyphs (icon fonts) that carry no meaning.
        s = String(String.UnicodeScalarView(s.unicodeScalars.filter { !(0xE000...0xF8FF).contains($0.value) }))
        s = s.trimmingCharacters(in: .whitespaces)
        if s.isEmpty { return nil }
        if s.count > maxText { s = String(s.prefix(maxText - 1)) + "…" }
        return s
    }

    static let checkRoles: Set<String> = ["AXCheckBox", "AXRadioButton", "AXSwitch", "AXToggle", "AXMenuItemCheckbox"]

    /// Reads one element with a single batched call (plus AXTitleUIElement when needed).
    static func read(_ el: AXUIElement, children: Bool = false) -> ElementInfo {
        var info = ElementInfo()
        let (v, err) = AX.multi(el, children ? NodeAttrs.listWithChildren : NodeAttrs.list)
        if err != .success {
            if err == .invalidUIElement { info.invalid = true } else if err == .cannotComplete { info.timedOut = true } else {
                // Some elements reject the batch call; fall back to the role alone.
                if let role = AX.string(el, kAXRoleAttribute) { info.role = role } else { info.invalid = true }
            }
            return info
        }
        info.role = AX.stringValue(v[NodeAttrs.role]) ?? "AXUnknown"
        info.subrole = AX.stringValue(v[NodeAttrs.subrole])
        info.secure = info.subrole == "AXSecureTextField"

        var label = clean(AX.stringValue(v[NodeAttrs.title]))
            ?? clean(AX.stringValue(v[NodeAttrs.desc]))
            ?? clean(AX.stringValue(v[NodeAttrs.labelValue]))
        if label == nil, let tui = AX.elementValue(v[NodeAttrs.titleUI]) {
            label = clean(AX.string(tui, kAXValueAttribute)) ?? clean(AX.string(tui, kAXTitleAttribute))
        }
        if label == nil { label = clean(AX.stringValue(v[NodeAttrs.help])) }
        info.label = label
        info.placeholder = clean(AX.stringValue(v[NodeAttrs.placeholder]))
        info.ident = clean(AX.stringValue(v[NodeAttrs.ident]))

        if !info.secure, let raw = v[NodeAttrs.value] {
            let t = CFGetTypeID(raw)
            if t == CFBooleanGetTypeID() {
                let b = CFBooleanGetValue((raw as! CFBoolean))
                if checkRoles.contains(info.role) || checkRoles.contains(info.subrole ?? "") { info.checked = b ? 1 : 0 } else { info.value = b ? "true" : "false" }
            } else if t == CFNumberGetTypeID() {
                let n = raw as! NSNumber
                if checkRoles.contains(info.role) || checkRoles.contains(info.subrole ?? "") {
                    info.checked = max(0, min(2, n.intValue))
                } else {
                    let d = n.doubleValue
                    info.value = d.rounded() == d && abs(d) < 1e15 ? String(Int(d)) : String(format: "%.4g", d)
                }
            } else if let s = AX.stringValue(raw) {
                info.value = clean(s)
            }
        }
        if info.value != nil, info.value == info.label { info.value = nil }

        if let e = v[NodeAttrs.enabled], CFGetTypeID(e) == CFBooleanGetTypeID() { info.enabled = CFBooleanGetValue((e as! CFBoolean)) }
        if let f = v[NodeAttrs.focused], CFGetTypeID(f) == CFBooleanGetTypeID() { info.focused = CFBooleanGetValue((f as! CFBoolean)) }
        if let s = v[NodeAttrs.selected], CFGetTypeID(s) == CFBooleanGetTypeID() { info.selected = CFBooleanGetValue((s as! CFBoolean)) }
        if let p = AX.cgPoint(v[NodeAttrs.position]), let s = AX.cgSize(v[NodeAttrs.size]) { info.frame = CGRect(origin: p, size: s) }
        if let u = v[NodeAttrs.url] { info.url = AX.stringValue(u) }
        if let u = info.url, u.count > 500 { info.url = String(u.prefix(500)) }
        if children {
            if let raw = v[NodeAttrs.children], CFGetTypeID(raw) == CFArrayGetTypeID() {
                info.children = (raw as! [CFTypeRef]).compactMap { AX.elementValue($0) }
            } else {
                info.children = []
            }
        }
        return info
    }
}

/// Roles whose action lists we never need (saves one IPC per node).
let rolesWithoutActions: Set<String> = [
    "AXStaticText", "AXScrollArea", "AXSplitGroup", "AXSplitter", "AXLayoutArea", "AXLayoutItem", "AXMatte",
    "AXRuler", "AXRulerMarker", "AXGrowArea", "AXValueIndicator", "AXColumn", "AXUnknown", "AXList", "AXTable",
    "AXOutline", "AXBrowser", "AXWindow", "AXApplication", "AXMenuBar", "AXToolbar", "AXHeading",
]

/// Action names without the AX prefix; drops noise and custom actions.
func cleanActions(_ names: [String]) -> [String] {
    var out: [String] = []
    for n in names {
        if n.contains("\n") || n.hasPrefix("Name:") { continue }
        let bare = n.hasPrefix("AX") ? String(n.dropFirst(2)) : n
        if ["ScrollToVisible", "ShowAlternateUI", "ShowDefaultUI"].contains(bare) { continue }
        if !out.contains(bare) { out.append(bare) }
    }
    return out
}

// MARK: Registry

/// Maps stable integer ids to AXUIElements. The same element (CFEqual) keeps its id across snapshots
/// for the life of the driver process.
final class ElementRegistry {
    struct Entry {
        let element: AXUIElement
        let pid: pid_t
        /// Roles of ancestors (from the application down), captured when the element was last observed.
        var ancestorRoles: [String]
        var lastSeen: UInt64
    }

    private var byId: [Int: Entry] = [:]
    private var buckets: [UInt: [Int]] = [:]
    private var nextId = 1
    private(set) var generation: UInt64 = 0
    static let maxEntries = 30_000

    func beginGeneration() -> UInt64 {
        generation += 1
        return generation
    }

    func lookup(_ el: AXUIElement) -> Int? {
        let h = CFHash(el)
        guard let ids = buckets[h] else { return nil }
        for id in ids {
            if let e = byId[id], CFEqual(e.element, el) { return id }
        }
        return nil
    }

    /// Returns the element's id, registering it if new, and refreshes its path.
    @discardableResult
    func id(for el: AXUIElement, pid: pid_t, ancestorRoles: [String]) -> Int {
        if let id = lookup(el) {
            byId[id]?.ancestorRoles = ancestorRoles
            byId[id]?.lastSeen = generation
            return id
        }
        let id = nextId
        nextId += 1
        byId[id] = Entry(element: el, pid: pid, ancestorRoles: ancestorRoles, lastSeen: generation)
        buckets[CFHash(el), default: []].append(id)
        if byId.count > Self.maxEntries { evictOldest(byId.count - Self.maxEntries + 1000) }
        return id
    }

    func entry(_ id: Int) -> Entry? { byId[id] }

    func remove(_ id: Int) {
        guard let e = byId.removeValue(forKey: id) else { return }
        let h = CFHash(e.element)
        buckets[h]?.removeAll { $0 == id }
        if buckets[h]?.isEmpty == true { buckets[h] = nil }
    }

    /// Evicts ids whose elements are gone: dead processes, and (bounded) elements of `pid`
    /// not seen in the current generation that now report kAXErrorInvalidUIElement.
    func sweep(pid: pid_t, maxChecks: Int = 150, budget: Double = 0.05) {
        var checks = 0
        var stop = false
        let deadline = CFAbsoluteTimeGetCurrent() + budget
        let livePids = Set(NSWorkspace.shared.runningApplications.map(\.processIdentifier))
        for (id, e) in byId {
            if !livePids.contains(e.pid) {
                remove(id)
                continue
            }
            guard !stop, e.pid == pid, e.lastSeen != generation, checks < maxChecks else { continue }
            checks += 1
            var v: CFTypeRef?
            switch AXUIElementCopyAttributeValue(e.element, kAXRoleAttribute as CFString, &v) {
            case .invalidUIElement: remove(id)
            case .cannotComplete: stop = true // app is busy; try again next snapshot
            default: break
            }
            if CFAbsoluteTimeGetCurrent() > deadline { stop = true }
        }
    }

    private func evictOldest(_ n: Int) {
        let victims = byId.sorted { $0.value.lastSeen < $1.value.lastSeen }.prefix(n).map(\.key)
        for id in victims { remove(id) }
    }

    var count: Int { byId.count }
}

// MARK: Node output

/// One AXNode (driver.ts) under construction.
struct NodeOut {
    var id: Int
    var parent: Int?
    var depth: Int
    var info: ElementInfo
    var actions: [String]
    var fp: String
    var more = 0

    func json() -> [String: Any] {
        var d: [String: Any] = [
            "id": id,
            "parent": parent.map { $0 as Any } ?? NSNull(),
            "depth": depth,
            "role": info.role,
            "enabled": info.enabled,
            "focused": info.focused,
            "actions": actions,
            "frame": rectJSON(info.frame ?? .zero),
            "fp": fp,
        ]
        if let s = info.subrole { d["subrole"] = s }
        if let l = info.label { d["label"] = l }
        if !info.secure, let v = info.value { d["value"] = v }
        if let p = info.placeholder { d["placeholder"] = p }
        if let i = info.ident { d["ident"] = i }
        if let s = info.selected, s { d["selected"] = true }
        if let c = info.checked { d["checked"] = c }
        if more > 0 { d["more"] = more }
        if info.secure { d["secure"] = true }
        if let u = info.url { d["url"] = u }
        return d
    }
}

// MARK: App info

func appInfo(_ app: NSRunningApplication) -> [String: Any] {
    [
        "pid": Int(app.processIdentifier),
        "bundleId": app.bundleIdentifier ?? "",
        "name": app.localizedName ?? app.executableURL?.lastPathComponent ?? "",
        "active": app.isActive,
        "hidden": app.isHidden,
    ]
}

func appInfo(pid: pid_t) -> [String: Any]? {
    NSRunningApplication(processIdentifier: pid).map(appInfo)
}

/// Executable name of any process (works for agents without an NSRunningApplication).
func processName(_ pid: pid_t) -> String? {
    var buf = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
    let n = proc_pidpath(pid, &buf, UInt32(buf.count))
    guard n > 0 else { return nil }
    return (String(cString: buf) as NSString).lastPathComponent
}
