// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import Foundation

/// Paths Wayward must never touch through any app or script (PLAN §5.5).
public enum PathPolicy {
    /// Expands `~`, standardizes and resolves symlinks.
    public static func normalize(_ path: String, home: String = NSHomeDirectory()) -> String {
        var p = path.trimmingCharacters(in: .whitespacesAndNewlines)
        if p == "~" {
            p = home
        } else if p.hasPrefix("~/") {
            p = home + String(p.dropFirst(1))
        }
        let url = URL(fileURLWithPath: p).standardizedFileURL.resolvingSymlinksInPath()
        var out = url.path
        // /private/var vs /var: resolvingSymlinksInPath keeps whichever exists; also fold a trailing slash.
        while out.count > 1, out.hasSuffix("/") { out.removeLast() }
        return out
    }

    /// Wayward's protected locations for a given home directory.
    public static func protectedRoots(home: String = NSHomeDirectory(), extra: [String] = []) -> [String] {
        var roots = [
            home + "/Library/Application Support/Wayward",
            home + "/Library/Logs/Wayward",
            home + "/Library/Preferences/com.wayward.app.plist",
            home + "/Library/Preferences/com.wayward.driver.plist",
            home + "/Library/LaunchAgents/com.wayward.driver.plist",
        ]
        roots.append(contentsOf: extra)
        return roots.map { normalize($0, home: home) }
    }

    /// True when `path` is one of `roots` or inside one. Case-insensitive (default APFS).
    public static func isProtected(_ path: String, roots: [String], home: String = NSHomeDirectory()) -> Bool {
        let p = normalize(path, home: home).lowercased()
        for r in roots {
            let root = r.lowercased()
            if p == root || p.hasPrefix(root.hasSuffix("/") ? root : root + "/") { return true }
        }
        return false
    }
}

/// `apps.openURL` scheme allowlist (enforced in core *and* the driver).
public enum URLPolicy {
    public static let defaultSchemes: Set<String> = ["http", "https", "mailto"]
    /// Refused even when a caller lists them in allowedSchemes.
    public static let alwaysDenied: Set<String> = ["x-apple.systempreferences", "javascript", "data", "vbscript"]

    public enum Decision: Equatable {
        case allow(URL)
        case deny(String)
    }

    public static func check(_ raw: String, allowedSchemes: [String] = [], protectedRoots: [String], home: String = NSHomeDirectory()) -> Decision {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let url = URL(string: trimmed), let schemeRaw = url.scheme, !schemeRaw.isEmpty else {
            return .deny("not a valid absolute URL")
        }
        let scheme = schemeRaw.lowercased()
        if alwaysDenied.contains(scheme) { return .deny("the \(scheme): scheme is never allowed") }
        let extra = Set(allowedSchemes.map { $0.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ":/ ")) })
        guard defaultSchemes.contains(scheme) || extra.contains(scheme) else {
            return .deny("scheme '\(scheme)' is not in the allowlist (http, https, mailto\(extra.isEmpty ? "" : ", " + extra.sorted().joined(separator: ", ")))")
        }
        switch scheme {
        case "http", "https":
            guard let host = url.host, !host.isEmpty else { return .deny("http(s) URL without a host") }
        case "file":
            let path = url.path
            if path.isEmpty { return .deny("file URL without a path") }
            if PathPolicy.isProtected(path, roots: protectedRoots, home: home) {
                return .deny("file URL points into Wayward's own configuration")
            }
        default:
            break
        }
        return .allow(url)
    }
}

/// Text helpers for AX search and menu matching.
public enum TextMatch {
    /// Lowercased, diacritic-folded alphanumeric tokens.
    public static func tokens(_ s: String) -> [String] {
        let folded = s.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
        var out: [String] = []
        var cur = ""
        for ch in folded {
            if ch.isLetter || ch.isNumber {
                cur.append(ch)
            } else if !cur.isEmpty {
                out.append(cur)
                cur = ""
            }
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }

    public struct Fields {
        public var label: String?
        public var value: String?
        public var placeholder: String?
        public var ident: String?
        public var role: String
        public var subrole: String?
        public init(label: String?, value: String?, placeholder: String?, ident: String?, role: String, subrole: String?) {
            self.label = label
            self.value = value
            self.placeholder = placeholder
            self.ident = ident
            self.role = role
            self.subrole = subrole
        }
    }

    /// Words a user might use for a role ("button", "field", "checkbox"…).
    static func roleWords(role: String, subrole: String?) -> [String] {
        var words: [String] = []
        for r in [role, subrole ?? ""] where !r.isEmpty {
            var bare = r.hasPrefix("AX") ? String(r.dropFirst(2)) : r
            words.append(bare.lowercased())
            // Split CamelCase: "PopUpButton" → pop, up, button.
            var part = ""
            for ch in bare {
                if ch.isUppercase, !part.isEmpty {
                    words.append(part.lowercased())
                    part = ""
                }
                part.append(ch)
            }
            if !part.isEmpty { words.append(part.lowercased()) }
            bare = ""
        }
        switch role {
        case "AXTextField", "AXTextArea", "AXComboBox": words += ["field", "input", "text", "box"]
        case "AXCheckBox": words += ["checkbox", "check", "toggle"]
        case "AXPopUpButton", "AXMenuButton": words += ["dropdown", "menu", "popup", "select"]
        case "AXLink": words += ["link"]
        case "AXRadioButton": words += ["radio", "tab", "option"]
        case "AXStaticText": words += ["text", "label"]
        case "AXImage": words += ["image", "icon", "picture"]
        default: break
        }
        if subrole == "AXSearchField" { words += ["search"] }
        if subrole == "AXSwitch" { words += ["switch", "toggle"] }
        return words
    }

    /// Scores how well `query` matches an element. 0 means no match.
    /// Every query token must hit some field unless `requireAll` is false.
    public static func score(query: String, fields f: Fields, requireAll: Bool = true) -> Double {
        let q = tokens(query)
        guard !q.isEmpty else { return 0 }
        let label = tokens(f.label ?? "")
        let value = tokens(f.value ?? "")
        let placeholder = tokens(f.placeholder ?? "")
        let ident = tokens(f.ident ?? "")
        let roles = roleWords(role: f.role, subrole: f.subrole)

        func best(_ token: String, in words: [String]) -> Double {
            var b = 0.0
            for w in words {
                if w == token { return 3 }
                if w.hasPrefix(token) { b = max(b, 2) } else if token.count >= 3, w.contains(token) { b = max(b, 1) }
            }
            return b
        }

        var total = 0.0
        var matched = 0
        var contentMatched = false
        for t in q {
            let l = best(t, in: label) * 1.0
            let v = best(t, in: value) * 0.8
            let p = best(t, in: placeholder) * 0.9
            let i = best(t, in: ident) * 0.6
            let r = best(t, in: roles) * 0.5
            let content = max(l, v, p, i)
            let s = max(content, r)
            if s > 0 { matched += 1 }
            if content > 0 { contentMatched = true }
            total += s
        }
        if requireAll, matched < q.count { return 0 }
        if matched == 0 || !contentMatched { return 0 }

        // Phrase bonuses on the label.
        let phrase = q.joined(separator: " ")
        let labelPhrase = label.joined(separator: " ")
        if !labelPhrase.isEmpty {
            if labelPhrase == phrase { total += 5 } else if labelPhrase.hasPrefix(phrase) { total += 2 } else if labelPhrase.contains(phrase) { total += 1 }
        }
        // Prefer shorter labels when equally matched (less noise).
        if !label.isEmpty { total += max(0, 1.0 - Double(label.count) / 20.0) }
        return total
    }

    /// Menu title normalization: case-insensitive, trims, ignores a trailing "…" or "...".
    public static func normalizeMenuTitle(_ s: String) -> String {
        var t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        while t.hasSuffix("…") || t.hasSuffix("...") {
            t = t.hasSuffix("…") ? String(t.dropLast()) : String(t.dropLast(3))
            t = t.trimmingCharacters(in: .whitespaces)
        }
        return t.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
    }
}
