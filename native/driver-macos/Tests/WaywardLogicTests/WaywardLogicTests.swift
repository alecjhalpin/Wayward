// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import Foundation
@testable import WaywardLogic
import XCTest

final class KeyComboTests: XCTestCase {
    func testModifiersAndCharacter() throws {
        let c = try KeyComboParser.parse("cmd+shift+4")
        XCTAssertEqual(c.modifiers, [.cmd, .shift])
        XCTAssertEqual(c.key, .character("4"))
    }

    func testNamedKeysAndAliases() throws {
        XCTAssertEqual(try KeyComboParser.parse("return").key, .named("return", code: 36))
        XCTAssertEqual(try KeyComboParser.parse("enter").key, .named("return", code: 36))
        XCTAssertEqual(try KeyComboParser.parse("Escape").key, .named("escape", code: 53))
        XCTAssertEqual(try KeyComboParser.parse("esc").key, .named("escape", code: 53))
        XCTAssertEqual(try KeyComboParser.parse("tab").key, .named("tab", code: 48))
        XCTAssertEqual(try KeyComboParser.parse("space").key, .named("space", code: 49))
        XCTAssertEqual(try KeyComboParser.parse("delete").key, .named("delete", code: 51))
        XCTAssertEqual(try KeyComboParser.parse("backspace").key, .named("delete", code: 51))
        XCTAssertEqual(try KeyComboParser.parse("forwarddelete").key, .named("forwarddelete", code: 117))
        XCTAssertEqual(try KeyComboParser.parse("up").key, .named("up", code: 126))
        XCTAssertEqual(try KeyComboParser.parse("down").key, .named("down", code: 125))
        XCTAssertEqual(try KeyComboParser.parse("left").key, .named("left", code: 123))
        XCTAssertEqual(try KeyComboParser.parse("right").key, .named("right", code: 124))
        XCTAssertEqual(try KeyComboParser.parse("home").key, .named("home", code: 115))
        XCTAssertEqual(try KeyComboParser.parse("end").key, .named("end", code: 119))
        XCTAssertEqual(try KeyComboParser.parse("pageup").key, .named("pageup", code: 116))
        XCTAssertEqual(try KeyComboParser.parse("pagedown").key, .named("pagedown", code: 121))
    }

    func testFunctionKeys() throws {
        XCTAssertEqual(try KeyComboParser.parse("f1").key, .named("f1", code: 122))
        XCTAssertEqual(try KeyComboParser.parse("F5").key, .named("f5", code: 96))
        XCTAssertEqual(try KeyComboParser.parse("f12").key, .named("f12", code: 111))
        XCTAssertEqual(try KeyComboParser.parse("f20").key, .named("f20", code: 90))
        XCTAssertTrue(try KeyComboParser.parse("f13").key!.isFunctionKey)
        XCTAssertThrowsError(try KeyComboParser.parse("f21"))
    }

    func testModifierSpellings() throws {
        let c = try KeyComboParser.parse("Command+Option+Control+Shift+K")
        XCTAssertEqual(c.modifiers, [.cmd, .alt, .ctrl, .shift])
        XCTAssertEqual(c.key, .character("k"), "letters are case-folded")
        XCTAssertEqual(try KeyComboParser.parse("⌘+⌥+x").modifiers, [.cmd, .alt])
        XCTAssertEqual(try KeyComboParser.parse("ctrl + alt + space").key, .named("space", code: 49))
        XCTAssertEqual(c.orderedModifiers, [.ctrl, .alt, .shift, .cmd])
    }

    func testPlusKey() throws {
        XCTAssertEqual(try KeyComboParser.parse("cmd++"), KeyCombo(modifiers: [.cmd], key: .character("+")))
        XCTAssertEqual(try KeyComboParser.parse("+"), KeyCombo(modifiers: [], key: .character("+")))
        XCTAssertEqual(try KeyComboParser.parse("cmd+plus").key, .character("+"))
        XCTAssertEqual(try KeyComboParser.parse("cmd+minus").key, .character("-"))
        XCTAssertEqual(try KeyComboParser.parse("cmd+=").key, .character("="))
    }

    func testModifierOnlyAndErrors() throws {
        let c = try KeyComboParser.parse("cmd+shift")
        XCTAssertNil(c.key)
        XCTAssertThrowsError(try KeyComboParser.parse("")) { XCTAssertEqual($0 as? ComboError, .empty) }
        XCTAssertThrowsError(try KeyComboParser.parse("cmd+banana"))
        XCTAssertThrowsError(try KeyComboParser.parse("a+b")) { XCTAssertEqual($0 as? ComboError, .multipleKeys("a+b")) }
        XCTAssertThrowsError(try KeyComboParser.parse("cmd++a"))
    }

    func testHotkeyValidation() throws {
        func problem(_ s: String, os: Int = 15) throws -> String? {
            try KeyComboParser.hotkeyProblem(KeyComboParser.parse(s), osMajorVersion: os)
        }
        XCTAssertNil(try problem("ctrl+alt+space"))
        XCTAssertNil(try problem("cmd+shift+k"))
        XCTAssertNil(try problem("f13"))
        XCTAssertNotNil(try problem("alt+space"), "option-only is rejected on 15+")
        XCTAssertNotNil(try problem("shift+a"), "shift-only is rejected on 15+")
        XCTAssertNotNil(try problem("alt+shift+k"), "option+shift only is rejected on 15+")
        XCTAssertNil(try problem("alt+space", os: 14), "allowed before macOS 15")
        XCTAssertNotNil(try problem("cmd+shift"), "modifier-only")
        XCTAssertNotNil(try problem("a"), "bare letter would hijack typing")
        XCTAssertNotNil(try problem("return"))
        XCTAssertNotNil(try problem("fn+f5"))
    }

    func testUSFallbackLayout() {
        XCTAssertEqual(KeyComboParser.usLayout["a"]?.code, 0)
        XCTAssertEqual(KeyComboParser.usLayout["v"]?.code, 9)
        XCTAssertEqual(KeyComboParser.usLayout["4"]?.code, 21)
        XCTAssertEqual(KeyComboParser.usLayout["$"]?.code, 21)
        XCTAssertEqual(KeyComboParser.usLayout["$"]?.shift, true)
        XCTAssertEqual(KeyComboParser.usLayout["A"]?.shift, true)
        XCTAssertEqual(KeyComboParser.usLayout["?"]?.code, 44)
    }
}

final class FloorRulesTests: XCTestCase {
    func t(_ bundle: String?, _ name: String? = nil, exe: String? = nil, titles: [String]? = []) -> FloorTarget {
        FloorTarget(bundleId: bundle, processName: name, executableName: exe, windowTitles: titles)
    }

    func testSecurityUI() {
        XCTAssertNotNil(FloorRules.verdict(t("com.apple.SecurityAgent")))
        XCTAssertNotNil(FloorRules.verdict(t("com.apple.UserNotificationCenter")))
        XCTAssertNotNil(FloorRules.verdict(t("com.apple.coreservices.uiagent")))
        XCTAssertNotNil(FloorRules.verdict(t("com.apple.LocalAuthentication.UIAgent")))
        XCTAssertNotNil(FloorRules.verdict(t("com.apple.CoreAuthentication.agent")))
        XCTAssertNotNil(FloorRules.verdict(t("com.apple.tccd")))
        XCTAssertNotNil(FloorRules.verdict(t(nil, "tccd")))
        XCTAssertNotNil(FloorRules.verdict(t(nil, nil, exe: "universalAccessAuthWarn-tcc")))
    }

    func testPasswordManagers() {
        for b in ["com.apple.keychainaccess", "com.apple.Passwords", "com.1password.1password", "com.agilebits.onepassword7",
                  "com.agilebits.onepassword-osx", "com.bitwarden.desktop", "org.keepassxc.keepassxc",
                  "com.dashlane.dashlanephonefinal", "com.lastpass.LastPass", "com.1password.browser-helper"] {
            XCTAssertNotNil(FloorRules.verdict(t(b)), b)
        }
        XCTAssertNotNil(FloorRules.verdict(t("com.example.unknown", "1Password")))
    }

    func testWaywardItself() {
        XCTAssertNotNil(FloorRules.verdict(t("com.wayward.app")))
        XCTAssertNotNil(FloorRules.verdict(t("com.wayward.driver")))
        XCTAssertNotNil(FloorRules.verdict(t("com.wayward.app.helper.Renderer")))
        XCTAssertNotNil(FloorRules.verdict(t(nil, "Wayward Helper (Renderer)")))
    }

    func testSystemSettingsConditional() {
        let settings = "com.apple.systempreferences"
        XCTAssertNil(FloorRules.verdict(t(settings, titles: ["Wi‑Fi"])))
        XCTAssertNil(FloorRules.verdict(t(settings, titles: ["Appearance"])))
        XCTAssertNil(FloorRules.verdict(t("com.apple.Settings", titles: ["Displays"])))
        XCTAssertNotNil(FloorRules.verdict(t(settings, titles: ["Privacy & Security"])))
        XCTAssertNotNil(FloorRules.verdict(t(settings, titles: ["Login Items & Extensions"])))
        XCTAssertNotNil(FloorRules.verdict(t(settings, titles: ["Users & Groups"])))
        XCTAssertNotNil(FloorRules.verdict(t(settings, titles: ["Passwords"])))
        XCTAssertNotNil(FloorRules.verdict(t(settings, titles: ["Lock Screen"])))
        XCTAssertNotNil(FloorRules.verdict(t(settings, titles: ["Touch ID & Password"])))
        XCTAssertNotNil(FloorRules.verdict(t(settings, titles: ["Screen & System Audio Recording"])))
        XCTAssertNotNil(FloorRules.verdict(t(settings, titles: ["Appearance", "Accessibility"])), "any window counts")
        XCTAssertNotNil(FloorRules.verdict(t(settings, titles: nil)), "unknown titles fail closed")
    }

    func testOrdinaryApps() {
        XCTAssertNil(FloorRules.verdict(t("com.apple.finder", "Finder")))
        XCTAssertNil(FloorRules.verdict(t("com.apple.Safari", "Safari")))
        XCTAssertNil(FloorRules.verdict(t("com.google.Chrome", "Google Chrome")))
        XCTAssertNil(FloorRules.verdict(t("com.tinyspeck.slackmacgap", "Slack")))
        XCTAssertNil(FloorRules.verdict(t(nil, nil)))
    }

    func testBundleVerdict() {
        XCTAssertNil(FloorRules.bundleVerdict("com.apple.systempreferences"), "pane-dependent, checked at action time")
        XCTAssertNotNil(FloorRules.bundleVerdict("com.1password.1password"))
        XCTAssertNil(FloorRules.bundleVerdict("com.apple.TextEdit"))
    }
}

final class FingerprintTests: XCTestCase {
    func testStableAndShort() {
        let a = Fingerprint.make(role: "AXButton", label: "Send", ancestorRoles: ["AXApplication", "AXWindow", "AXGroup"])
        let b = Fingerprint.make(role: "AXButton", label: "Send", ancestorRoles: ["AXApplication", "AXWindow", "AXGroup"])
        XCTAssertEqual(a, b)
        XCTAssertEqual(a.count, 10)
        XCTAssertTrue(a.allSatisfy { $0.isHexDigit })
    }

    func testSensitiveToRoleLabelAndPath() {
        let base = Fingerprint.make(role: "AXButton", label: "Send", ancestorRoles: ["AXApplication", "AXWindow"])
        XCTAssertNotEqual(base, Fingerprint.make(role: "AXButton", label: "Delete", ancestorRoles: ["AXApplication", "AXWindow"]))
        XCTAssertNotEqual(base, Fingerprint.make(role: "AXLink", label: "Send", ancestorRoles: ["AXApplication", "AXWindow"]))
        XCTAssertNotEqual(base, Fingerprint.make(role: "AXButton", label: "Send", ancestorRoles: ["AXApplication", "AXWindow", "AXSheet"]))
        XCTAssertNotEqual(Fingerprint.make(role: "AXButton", label: nil, ancestorRoles: []),
                          Fingerprint.make(role: "AXButton", label: "x", ancestorRoles: []))
    }

    func testKnownFNVVector() {
        // FNV-1a 64 of "a" is 0xaf63dc4c8601ec8c.
        XCTAssertEqual(Fingerprint.fnv1a64("a"), 0xAF63_DC4C_8601_EC8C)
    }
}

final class GlobTests: XCTestCase {
    func testBasics() {
        XCTAssertTrue(Glob.matches("*", "anything.png"))
        XCTAssertTrue(Glob.matches("Screenshot*", "Screenshot 2026-12-17 at 09.05.03.png"))
        XCTAssertTrue(Glob.matches("screenshot*", "Screenshot 1.png"), "case-insensitive by default")
        XCTAssertFalse(Glob.matches("screenshot*", "Screenshot 1.png", caseInsensitive: false))
        XCTAssertTrue(Glob.matches("*.png", "a.png"))
        XCTAssertFalse(Glob.matches("*.png", "a.png.txt"))
        XCTAssertTrue(Glob.matches("IMG_????.JPG", "IMG_1234.JPG"))
        XCTAssertFalse(Glob.matches("IMG_????.JPG", "IMG_123.JPG"))
        XCTAssertTrue(Glob.matches("*a*b*c*", "xxaxxbxxcxx"))
        XCTAssertFalse(Glob.matches("*a*b*c*", "xxaxxcxxbxx"))
        XCTAssertTrue(Glob.matches("", ""))
        XCTAssertFalse(Glob.matches("", "a"))
    }

    func testClassesAndEscapes() {
        XCTAssertTrue(Glob.matches("file[0-9].txt", "file7.txt"))
        XCTAssertFalse(Glob.matches("file[0-9].txt", "fileA.txt"))
        XCTAssertTrue(Glob.matches("file[!0-9].txt", "fileA.txt"))
        XCTAssertTrue(Glob.matches("file[^0-9].txt", "fileA.txt"))
        XCTAssertTrue(Glob.matches("[abc]*", "banana"))
        XCTAssertTrue(Glob.matches("\\*star", "*star"))
        XCTAssertFalse(Glob.matches("\\*star", "xstar"))
        XCTAssertTrue(Glob.matches("a[", "a["), "unterminated class is literal")
    }
}

final class RenamePlannerTests: XCTestCase {
    func testRenderPadding() {
        XCTAssertEqual(RenamePlanner.render(pattern: "trip-{nn}", n: 1, originalName: "a.png"), "trip-01.png")
        XCTAssertEqual(RenamePlanner.render(pattern: "trip-{nnn}", n: 7, originalName: "a.JPG"), "trip-007.JPG")
        XCTAssertEqual(RenamePlanner.render(pattern: "trip-{n}", n: 12, originalName: "a"), "trip-12")
        XCTAssertEqual(RenamePlanner.render(pattern: "trip-{nn}", n: 123, originalName: "a.png"), "trip-123.png")
        XCTAssertEqual(RenamePlanner.render(pattern: "{name}-{nn}", n: 2, originalName: "beach.heic"), "beach-02.heic")
        XCTAssertEqual(RenamePlanner.render(pattern: "trip-{nn}.png", n: 3, originalName: "x.png"), "trip-03.png", "no doubled extension")
    }

    func testPlanOrderAndSkipNoops() throws {
        let files = ["b.png", "a.png", "trip-03.png"]
        let plan = try RenamePlanner.plan(files: files, existing: Set(files), pattern: "trip-{nn}")
        XCTAssertEqual(plan, [RenameItem(from: "b.png", to: "trip-01.png"), RenameItem(from: "a.png", to: "trip-02.png")])
    }

    func testSwapsAreAllowed() throws {
        // trip-02 → trip-01 and trip-01 → trip-02: both targets are sources, executed via temp names.
        let files = ["trip-02.png", "trip-01.png"]
        let plan = try RenamePlanner.plan(files: files, existing: Set(files), pattern: "trip-{nn}")
        XCTAssertEqual(plan.count, 2)
    }

    func testCollisionWithUnrelatedFile() {
        let files = ["a.png"]
        XCTAssertThrowsError(try RenamePlanner.plan(files: files, existing: ["a.png", "TRIP-01.png"], pattern: "trip-{nn}")) {
            XCTAssertEqual($0 as? RenameError, .collision("trip-01.png"))
        }
    }

    func testDuplicateTargetsAndInvalidPatterns() {
        XCTAssertThrowsError(try RenamePlanner.plan(files: ["a.png", "b.png"], existing: [], pattern: "same")) // no token
        XCTAssertThrowsError(try RenamePlanner.plan(files: ["a.png"], existing: [], pattern: "../x-{n}"))
        XCTAssertThrowsError(try RenamePlanner.plan(files: ["a.png"], existing: [], pattern: ".hidden-{n}"))
        XCTAssertThrowsError(try RenamePlanner.plan(files: ["a.png"], existing: [], pattern: "a:b-{n}"))
        XCTAssertThrowsError(try RenamePlanner.plan(files: [], existing: [], pattern: "x-{n}")) {
            XCTAssertEqual($0 as? RenameError, .noMatches)
        }
        // Same base, different extension, are distinct targets.
        XCTAssertNoThrow(try RenamePlanner.plan(files: ["a.png", "a.jpg"], existing: [], pattern: "{name}-{n}"))
        // {name} only (no counter) is invalid even if names would differ.
        XCTAssertThrowsError(try RenamePlanner.plan(files: ["a.png"], existing: [], pattern: "{name}"))
    }

    func testStartIndexAndNaturalSort() throws {
        let sorted = RenamePlanner.naturalSort(["img10.png", "img2.png", "img1.png"])
        XCTAssertEqual(sorted, ["img1.png", "img2.png", "img10.png"])
        let plan = try RenamePlanner.plan(files: sorted, existing: Set(sorted), pattern: "p{nnn}", start: 0)
        XCTAssertEqual(plan.map(\.to), ["p000.png", "p001.png", "p002.png"])
    }
}

final class URLPolicyTests: XCTestCase {
    let home = "/Users/tester"
    var roots: [String] { PathPolicy.protectedRoots(home: home) }

    func allowed(_ s: String, _ extra: [String] = []) -> Bool {
        if case .allow = URLPolicy.check(s, allowedSchemes: extra, protectedRoots: roots, home: home) { return true }
        return false
    }

    func testDefaults() {
        XCTAssertTrue(allowed("https://example.com/path?q=1"))
        XCTAssertTrue(allowed("http://localhost:3000"))
        XCTAssertTrue(allowed("mailto:dana@example.com"))
        XCTAssertTrue(allowed("HTTPS://EXAMPLE.COM"))
        XCTAssertFalse(allowed("https://"), "no host")
        XCTAssertFalse(allowed("not a url"))
        XCTAssertFalse(allowed("ftp://example.com"))
        XCTAssertFalse(allowed("slack://open"))
    }

    func testExtraSchemes() {
        XCTAssertTrue(allowed("slack://open", ["slack"]))
        XCTAssertTrue(allowed("zoommtg://zoom.us/join", ["ZOOMMTG:"]))
    }

    func testAlwaysDenied() {
        XCTAssertFalse(allowed("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"))
        XCTAssertFalse(allowed("x-apple.systempreferences:com.apple.preference.security", ["x-apple.systempreferences"]))
        XCTAssertFalse(allowed("javascript:alert(1)", ["javascript"]))
        XCTAssertFalse(allowed("data:text/html,hi", ["data"]))
    }

    func testFileURLs() {
        XCTAssertFalse(allowed("file:///Users/tester/Documents/a.txt"), "file: not allowed by default")
        XCTAssertTrue(allowed("file:///Users/tester/Documents/a.txt", ["file"]))
        XCTAssertFalse(allowed("file:///Users/tester/Library/Application%20Support/Wayward/config.json", ["file"]))
        XCTAssertFalse(allowed("file:///Users/tester/Library/Application%20Support/wayward", ["file"]), "case-insensitive")
        XCTAssertFalse(allowed("file:///Users/tester/Documents/../Library/Application%20Support/Wayward/x", ["file"]), "dot-dot normalized")
        XCTAssertTrue(allowed("file:///Users/tester/Library/Application%20Support/WaywardOther/x", ["file"]), "prefix is not containment")
    }

    func testPathPolicy() {
        XCTAssertTrue(PathPolicy.isProtected("~/Library/Application Support/Wayward", roots: roots, home: home))
        XCTAssertTrue(PathPolicy.isProtected("~/Library/Application Support/Wayward/models/x.gguf", roots: roots, home: home))
        XCTAssertFalse(PathPolicy.isProtected("~/Desktop", roots: roots, home: home))
        XCTAssertEqual(PathPolicy.normalize("~/Desktop/", home: home), "/Users/tester/Desktop")
    }
}

final class TextMatchTests: XCTestCase {
    func f(_ label: String?, value: String? = nil, placeholder: String? = nil, role: String = "AXButton", subrole: String? = nil) -> TextMatch.Fields {
        TextMatch.Fields(label: label, value: value, placeholder: placeholder, ident: nil, role: role, subrole: subrole)
    }

    func testRanking() {
        let exact = TextMatch.score(query: "Send", fields: f("Send"))
        let prefix = TextMatch.score(query: "Send", fields: f("Send Later"))
        let none = TextMatch.score(query: "Send", fields: f("Delete"))
        XCTAssertGreaterThan(exact, prefix)
        XCTAssertEqual(none, 0)
    }

    func testAllTokensAndRoleHints() {
        XCTAssertGreaterThan(TextMatch.score(query: "subject field", fields: f(nil, placeholder: "Subject", role: "AXTextField")), 0)
        XCTAssertEqual(TextMatch.score(query: "subject field", fields: f("Subject", role: "AXStaticText")), 0, "'field' doesn't match static text")
        XCTAssertEqual(TextMatch.score(query: "button", fields: f("OK")), 0, "role alone is not a match")
        XCTAssertGreaterThan(TextMatch.score(query: "search", fields: f(nil, placeholder: "Search mail", role: "AXTextField", subrole: "AXSearchField")), 0)
    }

    func testDiacriticsAndCase() {
        XCTAssertGreaterThan(TextMatch.score(query: "resume", fields: f("Résumé")), 0)
        XCTAssertEqual(TextMatch.tokens("Export… PDF!"), ["export", "pdf"])
    }

    func testPartialFallback() {
        XCTAssertEqual(TextMatch.score(query: "save draft", fields: f("Save")), 0)
        XCTAssertGreaterThan(TextMatch.score(query: "save draft", fields: f("Save"), requireAll: false), 0)
    }

    func testMenuTitleNormalization() {
        XCTAssertEqual(TextMatch.normalizeMenuTitle("Export…"), TextMatch.normalizeMenuTitle("export"))
        XCTAssertEqual(TextMatch.normalizeMenuTitle("Save As..."), TextMatch.normalizeMenuTitle("save as"))
        XCTAssertEqual(TextMatch.normalizeMenuTitle("  File "), "file")
        XCTAssertNotEqual(TextMatch.normalizeMenuTitle("Save"), TextMatch.normalizeMenuTitle("Save As…"))
    }
}
