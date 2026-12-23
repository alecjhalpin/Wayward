import Foundation

public struct RenameItem: Equatable, Sendable {
    public var from: String
    public var to: String
    public init(from: String, to: String) {
        self.from = from
        self.to = to
    }
}

public enum RenameError: Error, Equatable, CustomStringConvertible {
    case invalidPattern(String)
    case noMatches
    case tooMany(Int)
    case duplicateTarget(String)
    case collision(String)

    public var description: String {
        switch self {
        case let .invalidPattern(r): return "invalid pattern: \(r)"
        case .noMatches: return "no files match the filter"
        case let .tooMany(n): return "too many files (\(n)); the limit is \(RenamePlanner.maxFiles)"
        case let .duplicateTarget(n): return "two files would be renamed to '\(n)'"
        case let .collision(n): return "'\(n)' already exists and is not one of the files being renamed"
        }
    }
}

/// Plans `finder.rename_sequence`: `trip-{nn}` → trip-01.png, trip-02.jpg, …
/// Tokens: `{n}` (no padding), `{nn}` (2 digits), `{nnn}` (3 digits), any run of n's;
/// `{name}` inserts the original base name. The original extension is always kept.
public enum RenamePlanner {
    public static let maxFiles = 10_000

    private static let numberToken = try! NSRegularExpression(pattern: "\\{(n+)\\}", options: [])

    public static func validate(pattern: String) throws {
        let trimmed = pattern.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { throw RenameError.invalidPattern("empty") }
        if pattern.count > 200 { throw RenameError.invalidPattern("longer than 200 characters") }
        if pattern.contains("/") || pattern.contains(":") || pattern.contains("\0") {
            throw RenameError.invalidPattern("must not contain '/', ':' or NUL")
        }
        if pattern.hasPrefix(".") { throw RenameError.invalidPattern("must not start with '.' (hidden files)") }
        let range = NSRange(pattern.startIndex..., in: pattern)
        if numberToken.firstMatch(in: pattern, options: [], range: range) == nil {
            throw RenameError.invalidPattern("needs a sequence token such as {n}, {nn} or {nnn}")
        }
    }

    /// Renders the pattern for index `n` and original file name.
    public static func render(pattern: String, n: Int, originalName: String) -> String {
        let base = (originalName as NSString).deletingPathExtension
        let ext = (originalName as NSString).pathExtension
        var out = ""
        let ns = pattern as NSString
        var cursor = 0
        for m in numberToken.matches(in: pattern, options: [], range: NSRange(location: 0, length: ns.length)) {
            out += ns.substring(with: NSRange(location: cursor, length: m.range.location - cursor))
            let width = m.range(at: 1).length
            let digits = String(n)
            out += String(repeating: "0", count: max(0, width - digits.count)) + digits
            cursor = m.range.location + m.range.length
        }
        out += ns.substring(from: cursor)
        var name = out.replacingOccurrences(of: "{name}", with: base)
        // If the pattern already ends with the original extension, don't double it.
        if !ext.isEmpty, name.lowercased().hasSuffix("." + ext.lowercased()) {
            name = String(name.dropLast(ext.count + 1))
        }
        return ext.isEmpty ? name : name + "." + ext
    }

    /// - Parameters:
    ///   - files: names to rename, already in the desired order.
    ///   - existing: every name currently in the folder (files and directories).
    /// - Returns: the renames to perform, excluding names that would not change.
    public static func plan(files: [String], existing: Set<String>, pattern: String, start: Int = 1) throws -> [RenameItem] {
        try validate(pattern: pattern)
        if files.isEmpty { throw RenameError.noMatches }
        if files.count > maxFiles { throw RenameError.tooMany(files.count) }

        // APFS/HFS+ default volumes are case-insensitive: compare folded names.
        func fold(_ s: String) -> String { s.precomposedStringWithCanonicalMapping.lowercased() }
        let sources = Set(files.map(fold))
        let existingFolded = Set(existing.map(fold))

        var seen = Set<String>()
        var items: [RenameItem] = []
        for (i, name) in files.enumerated() {
            let target = render(pattern: pattern, n: start + i, originalName: name)
            if target.count > 255 { throw RenameError.invalidPattern("resulting name is too long") }
            let ft = fold(target)
            if seen.contains(ft) { throw RenameError.duplicateTarget(target) }
            seen.insert(ft)
            if existingFolded.contains(ft), !sources.contains(ft) { throw RenameError.collision(target) }
            if target != name { items.append(RenameItem(from: name, to: target)) }
        }
        return items
    }

    /// Natural ("Finder") ordering of names: file2 before file10.
    public static func naturalSort(_ names: [String]) -> [String] {
        names.sorted { $0.localizedStandardCompare($1) == .orderedAscending }
    }
}
