// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import ApplicationServices
import Foundation
import WaywardLogic

/// Tree walking for `ax.snapshot` and `ax.find`. All calls happen on the driver's work queue.
final class AXTree {
    let registry: ElementRegistry
    private var snapshotCounter = 0

    init(registry: ElementRegistry) {
        self.registry = registry
    }

    // MARK: Role policy

    static let interactiveRoles: Set<String> = [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXTextField", "AXTextArea", "AXComboBox", "AXPopUpButton",
        "AXMenuButton", "AXSlider", "AXIncrementor", "AXLink", "AXMenuItem", "AXMenuBarItem", "AXDisclosureTriangle",
        "AXColorWell", "AXDateField", "AXTimeField", "AXSegmentedControl", "AXLevelIndicator", "AXStepper",
        "AXDockItem", "AXSwitch", "AXToggle", "AXTabButton", "AXSearchField", "AXHandle",
    ]
    static let structuralRoles: Set<String> = [
        "AXApplication", "AXWindow", "AXSheet", "AXDrawer", "AXPopover", "AXWebArea", "AXTable", "AXOutline",
        "AXList", "AXBrowser", "AXMenu", "AXMenuBar", "AXTabGroup", "AXGrid", "AXDialog", "AXSystemDialog",
    ]
    /// Subtrees that are never useful to the pilot.
    static let skippedRoles: Set<String> = ["AXScrollBar", "AXValueIndicator", "AXGrowArea", "AXMatte", "AXRuler", "AXRulerMarker"]
    static let containerRowRoles: Set<String> = ["AXTable", "AXOutline", "AXList", "AXGrid", "AXBrowser"]
    static let maxRowsPerList = 25

    static func isMeaningful(_ info: ElementInfo, actions: [String]) -> Bool {
        let role = info.role
        if interactiveRoles.contains(role) || structuralRoles.contains(role) { return true }
        if info.focused { return true }
        switch role {
        case "AXStaticText", "AXHeading":
            return info.label != nil || info.value != nil
        case "AXRow":
            return true
        case "AXCell", "AXImage":
            return info.label != nil || info.value != nil
        default:
            break
        }
        if let s = info.subrole, s.hasPrefix("AXLandmark") || s == "AXTabButton" || s == "AXSearchField" { return true }
        if actions.contains("Press") || actions.contains("Confirm") || actions.contains("Pick") { return true }
        // Groups, scroll areas, toolbars and other containers: keep only with a real label.
        return info.label != nil
    }

    // MARK: Snapshot

    struct SnapshotOptions {
        var scope = "window"
        var maxNodes = 400
        var viewportOnly = true
        var maxDepth = 40
    }

    private final class Walk {
        var nodes: [NodeOut] = []
        var emittedIds = Set<Int>()
        var visited = 0
        var timeouts = 0
        var truncated = false
        var aborted = false
        let maxNodes: Int
        let maxDepth: Int
        let maxVisited: Int
        let viewport: CGRect?
        let deadline: CFAbsoluteTime
        let pid: pid_t

        init(maxNodes: Int, maxDepth: Int, viewport: CGRect?, budgetSeconds: Double, pid: pid_t) {
            self.maxNodes = maxNodes
            self.maxDepth = maxDepth
            self.maxVisited = max(2000, maxNodes * 12)
            self.viewport = viewport
            self.deadline = CFAbsoluteTimeGetCurrent() + budgetSeconds
            self.pid = pid
        }

        func addMore(_ n: Int, to index: Int?) {
            guard n > 0, let i = index else { return }
            nodes[i].more += n
        }
    }

    func snapshot(pid: pid_t, options o: SnapshotOptions) throws -> [String: Any] {
        let start = CFAbsoluteTimeGetCurrent()
        guard let app = NSRunningApplication(processIdentifier: pid) else { throw DriverError.notFound("no running app with pid \(pid)") }
        let appEl = AX.app(pid)
        _ = registry.beginGeneration()

        var window: AXUIElement?
        let (fw, fwErr) = AX.raw(appEl, kAXFocusedWindowAttribute)
        if fwErr == .cannotComplete { throw DriverError.timeout("\(app.localizedName ?? "app") did not answer accessibility requests") }
        if fwErr == .apiDisabled { throw DriverError.notPermitted("Accessibility permission is not granted to WaywardDriver") }
        window = AX.elementValue(fw) ?? AX.element(appEl, kAXMainWindowAttribute) ?? AX.elements(appEl, kAXWindowsAttribute).first

        let roots: [(AXUIElement, [String])]
        var viewport: CGRect?
        let screen = Screens.unionBounds()
        switch o.scope {
        case "menubar":
            guard let mb = AX.element(appEl, kAXMenuBarAttribute) else { throw DriverError.notFound("app has no menu bar") }
            roots = [(mb, ["AXApplication"])]
            viewport = nil
        case "app":
            roots = [(appEl, [])]
            viewport = o.viewportOnly ? screen : nil
        default:
            if let w = window {
                roots = [(w, ["AXApplication"])]
                if o.viewportOnly {
                    let wf = AX.frame(w) ?? screen
                    let clipped = wf.intersection(screen)
                    viewport = clipped.isNull ? wf : clipped
                }
            } else {
                roots = [(appEl, [])]
                viewport = o.viewportOnly ? screen : nil
            }
        }

        let walk = Walk(maxNodes: o.maxNodes, maxDepth: o.maxDepth, viewport: viewport, budgetSeconds: 4.0, pid: pid)
        for (root, path) in roots {
            visit(root, walk: walk, rawDepth: 0, ancestorRoles: path, emittedParent: nil, emittedDepth: 0, parentText: nil,
                  skipMenuBars: o.scope != "menubar")
            if walk.aborted { break }
        }
        if walk.aborted, walk.nodes.isEmpty {
            throw DriverError.timeout("\(app.localizedName ?? "app") stopped answering accessibility requests")
        }

        // Focused element, default/cancel buttons: make sure they are present.
        var focusedId: Int?
        if let f = AX.element(appEl, kAXFocusedUIElementAttribute), !CFEqual(f, appEl) {
            focusedId = ensureNode(f, walk: walk)
        }
        var windowJSON: Any = NSNull()
        if let w = (o.scope == "window" || o.scope == "app") ? window : nil {
            var wj: [String: Any] = [
                "title": AX.string(w, kAXTitleAttribute) ?? "",
                "frame": rectJSON(AX.frame(w) ?? .zero),
            ]
            if let b = AX.element(w, kAXDefaultButtonAttribute), let id = ensureNode(b, walk: walk) { wj["defaultButton"] = id }
            if let b = AX.element(w, kAXCancelButtonAttribute), let id = ensureNode(b, walk: walk) { wj["cancelButton"] = id }
            if let m = AX.bool(w, kAXModalAttribute) { wj["modal"] = m }
            if let d = AX.string(w, kAXDocumentAttribute), !d.isEmpty { wj["document"] = d }
            windowJSON = wj
        }

        registry.sweep(pid: pid)
        snapshotCounter += 1
        return [
            "snapshotId": snapshotCounter,
            "app": appInfo(app),
            "window": windowJSON,
            "focusedId": focusedId.map { $0 as Any } ?? NSNull(),
            "nodes": walk.nodes.map { $0.json() },
            "truncated": walk.truncated,
            "elapsedMs": ms(since: start),
        ]
    }

    /// Returns the element's id, appending it as a root-level node if the walk didn't emit it.
    private func ensureNode(_ el: AXUIElement, walk: Walk) -> Int? {
        if let id = registry.lookup(el), walk.emittedIds.contains(id) { return id }
        let info = ElementInfo.read(el)
        if info.invalid || info.timedOut { return nil }
        if let vp = walk.viewport, let f = info.frame, f.width > 0, f.height > 0, !f.intersects(vp) { return nil }
        // Keep the path recorded during the walk (if any) so the fingerprint matches later validation.
        let path = registry.lookup(el).flatMap { registry.entry($0)?.ancestorRoles } ?? ancestorRoles(of: el)
        let id = registry.id(for: el, pid: AX.pid(el), ancestorRoles: path)
        let actions = rolesWithoutActions.contains(info.role) ? [] : cleanActions(AX.actionNames(el))
        let fp = Fingerprint.make(role: info.role, label: info.label, ancestorRoles: path)
        walk.nodes.append(NodeOut(id: id, parent: nil, depth: 0, info: info, actions: actions, fp: fp))
        walk.emittedIds.insert(id)
        return id
    }

    /// Ancestor role path (application first) by walking AXParent.
    func ancestorRoles(of el: AXUIElement) -> [String] {
        var roles: [String] = []
        var cur = AX.element(el, kAXParentAttribute)
        var steps = 0
        while let c = cur, steps < 60 {
            roles.append(AX.string(c, kAXRoleAttribute) ?? "AXUnknown")
            cur = AX.element(c, kAXParentAttribute)
            steps += 1
        }
        return roles.reversed()
    }

    /// Children to walk, honouring visible rows for big lists in viewport mode.
    /// Returns the children and how many were left out.
    private func children(of el: AXUIElement, role: String, viewportOnly: Bool, batched: [AXUIElement]?) -> ([AXUIElement], Int) {
        if viewportOnly, Self.containerRowRoles.contains(role) {
            for attr in [kAXVisibleRowsAttribute, kAXVisibleChildrenAttribute] {
                let vis = AX.elements(el, attr, max: 300)
                if !vis.items.isEmpty {
                    var total = vis.total
                    var rc: CFIndex = 0
                    if AXUIElementGetAttributeValueCount(el, kAXRowsAttribute as CFString, &rc) == .success { total = max(total, rc) }
                    // Non-row children (headers) are still useful.
                    let header = AX.element(el, kAXHeaderAttribute)
                    return ((header.map { [$0] } ?? []) + vis.items, max(0, total - vis.items.count))
                }
            }
        }
        if let kids = batched {
            return (Array(kids.prefix(400)), max(0, kids.count - 400))
        }
        let r = AX.elements(el, kAXChildrenAttribute, max: 400)
        return (r.items, max(0, r.total - r.items.count))
    }

    private func visit(_ el: AXUIElement, walk: Walk, rawDepth: Int, ancestorRoles: [String], emittedParent: Int?,
                       emittedDepth: Int, parentText: String?, skipMenuBars: Bool) {
        if walk.aborted { return }
        if walk.nodes.count >= walk.maxNodes || walk.visited >= walk.maxVisited || CFAbsoluteTimeGetCurrent() > walk.deadline {
            walk.truncated = true
            return
        }
        walk.visited += 1
        let info = ElementInfo.read(el, children: true)
        if info.invalid { return }
        if info.timedOut {
            walk.timeouts += 1
            if walk.timeouts >= 3 {
                walk.aborted = true
                walk.truncated = true
            }
            return
        }
        let role = info.role
        if Self.skippedRoles.contains(role) { return }
        if skipMenuBars, rawDepth > 0, role == "AXMenuBar" || role == "AXExtrasMenuBar" { return }

        if let vp = walk.viewport, let f = info.frame, f.width > 0, f.height > 0, !f.intersects(vp) {
            walk.addMore(1, to: emittedParent)
            return
        }

        let actions = rolesWithoutActions.contains(role) ? [] : cleanActions(AX.actionNames(el))
        var keep = Self.isMeaningful(info, actions: actions)
        // Static text that only repeats its container's label adds nothing.
        if keep, role == "AXStaticText", let t = info.value ?? info.label, t == parentText { keep = false }

        var myIndex = emittedParent
        var myDepth = emittedDepth
        if keep {
            let id = registry.id(for: el, pid: walk.pid, ancestorRoles: ancestorRoles)
            let fp = Fingerprint.make(role: role, label: info.label, ancestorRoles: ancestorRoles)
            let parentId = emittedParent.map { walk.nodes[$0].id }
            if !walk.emittedIds.contains(id) {
                walk.nodes.append(NodeOut(id: id, parent: parentId, depth: emittedDepth, info: info, actions: actions, fp: fp))
                walk.emittedIds.insert(id)
                myIndex = walk.nodes.count - 1
                myDepth = emittedDepth + 1
            }
        }

        if rawDepth >= walk.maxDepth {
            let c = info.children?.count ?? 0
            if c > 0 {
                walk.truncated = true
                walk.addMore(c, to: myIndex)
            }
            return
        }

        let (kids, omitted) = children(of: el, role: role, viewportOnly: walk.viewport != nil, batched: info.children)
        walk.addMore(omitted, to: myIndex)
        let isRowContainer = Self.containerRowRoles.contains(role)
        let childPath = ancestorRoles + [role]
        let text = keep ? (info.label ?? info.value) : parentText
        var rows = 0
        for (i, child) in kids.enumerated() {
            if walk.aborted { return }
            if isRowContainer, rows >= Self.maxRowsPerList {
                walk.addMore(kids.count - i, to: myIndex)
                break
            }
            let before = walk.nodes.count
            visit(child, walk: walk, rawDepth: rawDepth + 1, ancestorRoles: childPath, emittedParent: myIndex,
                  emittedDepth: myDepth, parentText: text, skipMenuBars: skipMenuBars)
            if isRowContainer, walk.nodes.count > before { rows += 1 }
            if walk.truncated, walk.nodes.count >= walk.maxNodes { return }
        }
    }

    // MARK: Find

    func find(pid: pid_t, query: String, role: String?, maxResults: Int) throws -> [String: Any] {
        let start = CFAbsoluteTimeGetCurrent()
        let appEl = AX.app(pid)
        let (fw, fwErr) = AX.raw(appEl, kAXFocusedWindowAttribute)
        if fwErr == .cannotComplete { throw DriverError.timeout("app did not answer accessibility requests") }
        let root = AX.elementValue(fw) ?? AX.element(appEl, kAXMainWindowAttribute) ?? appEl
        let rootPath = CFEqual(root, appEl) ? [] : ["AXApplication"]
        let wantRole = role.map { Self.normalizeRole($0) }
        let screen = Screens.unionBounds()
        _ = registry.beginGeneration()

        struct Candidate {
            let el: AXUIElement
            let info: ElementInfo
            let actions: [String]
            let path: [String]
            let parent: AXUIElement?
            let depth: Int
            let score: Double
        }
        var cands: [Candidate] = []
        var partials: [Candidate] = []
        var visited = 0
        var timeouts = 0
        let deadline = start + 4.0
        let maxVisited = 8000

        // Iterative DFS keeps deep web trees off the call stack.
        var stack: [(AXUIElement, [String], AXUIElement?, Int)] = [(root, rootPath, nil, 0)]
        while let (el, path, parent, depth) = stack.popLast() {
            if visited >= maxVisited || CFAbsoluteTimeGetCurrent() > deadline { break }
            visited += 1
            let info = ElementInfo.read(el, children: true)
            if info.invalid { continue }
            if info.timedOut {
                timeouts += 1
                if timeouts >= 3 { break }
                continue
            }
            if Self.skippedRoles.contains(info.role) { continue }
            if depth > 0, info.role == "AXMenuBar" || info.role == "AXExtrasMenuBar" { continue }
            let roleOK = wantRole == nil || Self.normalizeRole(info.role) == wantRole || Self.normalizeRole(info.subrole ?? "") == wantRole
            if roleOK, info.label != nil || info.value != nil || info.placeholder != nil || info.ident != nil {
                let fields = TextMatch.Fields(label: info.label, value: info.value, placeholder: info.placeholder,
                                              ident: info.ident, role: info.role, subrole: info.subrole)
                var s = TextMatch.score(query: query, fields: fields)
                var partial = false
                if s == 0, cands.isEmpty {
                    s = TextMatch.score(query: query, fields: fields, requireAll: false) * 0.5
                    partial = true
                }
                if s > 0 {
                    let actions = rolesWithoutActions.contains(info.role) ? [] : cleanActions(AX.actionNames(el))
                    if Self.interactiveRoles.contains(info.role) || actions.contains("Press") { s += 0.75 }
                    if !info.enabled { s -= 1 }
                    if let f = info.frame, f.width > 0, f.height > 0, f.intersects(screen) { s += 0.5 }
                    let c = Candidate(el: el, info: info, actions: actions, path: path, parent: parent, depth: depth, score: s)
                    if partial { partials.append(c) } else { cands.append(c) }
                }
            }
            if depth >= 60 { continue }
            let kids = (info.children ?? []).prefix(600)
            let childPath = path + [info.role]
            for k in kids.reversed() { stack.append((k, childPath, el, depth + 1)) }
        }

        // If nothing matched every token, fall back to elements matching some of them.
        if cands.isEmpty { cands = partials }

        let top = cands.sorted { $0.score > $1.score }.prefix(max(1, min(maxResults, 50)))
        let pidForIds = pid
        let nodes: [[String: Any]] = top.map { c in
            let id = registry.id(for: c.el, pid: pidForIds, ancestorRoles: c.path)
            var parentId: Int?
            if let p = c.parent { parentId = registry.id(for: p, pid: pidForIds, ancestorRoles: Array(c.path.dropLast())) }
            let fp = Fingerprint.make(role: c.info.role, label: c.info.label, ancestorRoles: c.path)
            return NodeOut(id: id, parent: parentId, depth: c.depth, info: c.info, actions: c.actions, fp: fp).json()
        }
        return ["nodes": nodes, "elapsedMs": ms(since: start)]
    }

    static func normalizeRole(_ r: String) -> String {
        let l = r.lowercased()
        return l.hasPrefix("ax") ? String(l.dropFirst(2)) : l
    }

    // MARK: Single nodes

    /// Builds the AXNode for one element (registering it).
    func node(for el: AXUIElement) -> [String: Any]? {
        let info = ElementInfo.read(el)
        if info.invalid || info.timedOut { return nil }
        let pid = AX.pid(el)
        let path: [String]
        if let id = registry.lookup(el), let e = registry.entry(id) {
            path = e.ancestorRoles
        } else {
            path = ancestorRoles(of: el)
        }
        let id = registry.id(for: el, pid: pid, ancestorRoles: path)
        var parentId: Int?
        if let p = AX.element(el, kAXParentAttribute) {
            parentId = registry.id(for: p, pid: pid, ancestorRoles: Array(path.dropLast()))
        }
        let actions = rolesWithoutActions.contains(info.role) ? [] : cleanActions(AX.actionNames(el))
        let fp = Fingerprint.make(role: info.role, label: info.label, ancestorRoles: path)
        return NodeOut(id: id, parent: parentId, depth: path.count, info: info, actions: actions, fp: fp).json()
    }

    /// Resolves an id from a previous observation and validates its fingerprint.
    func resolve(id: Int, fp: String?) throws -> (element: AXUIElement, pid: pid_t, info: ElementInfo) {
        guard let entry = registry.entry(id) else { throw DriverError.stale("unknown element id \(id); observe again") }
        let info = ElementInfo.read(entry.element)
        if info.invalid {
            registry.remove(id)
            throw DriverError.stale("element \(id) no longer exists; observe again")
        }
        if info.timedOut { throw DriverError.timeout("the app did not answer accessibility requests") }
        if let fp, !fp.isEmpty {
            let current = Fingerprint.make(role: info.role, label: info.label, ancestorRoles: entry.ancestorRoles)
            if current != fp {
                throw DriverError.stale("element \(id) changed (fingerprint \(fp) → \(current)); observe again")
            }
        }
        return (entry.element, entry.pid, info)
    }
}
