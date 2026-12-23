import Foundation

/// Shell-style filename globbing: `*`, `?`, `[abc]`, `[a-z]`, `[!abc]` / `[^abc]`, and `\` escapes.
public enum Glob {
    public static func matches(_ pattern: String, _ name: String, caseInsensitive: Bool = true) -> Bool {
        let p = Array(caseInsensitive ? pattern.lowercased() : pattern)
        let s = Array(caseInsensitive ? name.lowercased() : name)
        return match(p, 0, s, 0)
    }

    private static func match(_ p: [Character], _ pi0: Int, _ s: [Character], _ si0: Int) -> Bool {
        var pi = pi0, si = si0
        // Iterative with single-star backtracking (classic wildcard algorithm).
        var starP = -1, starS = -1
        while si < s.count {
            if pi < p.count {
                let c = p[pi]
                if c == "*" {
                    // Collapse runs of stars.
                    while pi < p.count, p[pi] == "*" { pi += 1 }
                    starP = pi
                    starS = si
                    continue
                }
                if let r = single(p, pi, s[si]), r.0 {
                    pi = r.1
                    si += 1
                    continue
                }
            }
            if starP >= 0 {
                starS += 1
                si = starS
                pi = starP
                continue
            }
            return false
        }
        while pi < p.count, p[pi] == "*" { pi += 1 }
        return pi == p.count
    }

    /// Matches one pattern element at `pi` against `ch`. Returns (matched, index after element), or nil at end.
    private static func single(_ p: [Character], _ pi: Int, _ ch: Character) -> (Bool, Int)? {
        guard pi < p.count else { return nil }
        let c = p[pi]
        switch c {
        case "?":
            return (true, pi + 1)
        case "\\":
            if pi + 1 < p.count { return (p[pi + 1] == ch, pi + 2) }
            return (ch == "\\", pi + 1)
        case "[":
            var i = pi + 1
            var negate = false
            if i < p.count, p[i] == "!" || p[i] == "^" {
                negate = true
                i += 1
            }
            var matched = false
            var first = true
            while i < p.count, p[i] != "]" || first {
                first = false
                var lo = p[i]
                if lo == "\\", i + 1 < p.count {
                    i += 1
                    lo = p[i]
                }
                if i + 2 < p.count, p[i + 1] == "-", p[i + 2] != "]" {
                    let hi = p[i + 2]
                    if lo <= ch && ch <= hi { matched = true }
                    i += 3
                } else {
                    if lo == ch { matched = true }
                    i += 1
                }
            }
            guard i < p.count else {
                // Unterminated class: treat '[' literally.
                return (ch == "[", pi + 1)
            }
            return (matched != negate, i + 1)
        default:
            return (c == ch, pi + 1)
        }
    }
}
