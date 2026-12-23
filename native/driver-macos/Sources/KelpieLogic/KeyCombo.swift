import Foundation

/// Modifier names on the wire (driver.ts `Modifier`).
public enum KeyModifier: String, CaseIterable, Hashable, Sendable {
    case cmd, shift, alt, ctrl, fn

    /// Accepts common spellings: cmd/command/⌘/meta/super, alt/option/opt/⌥, ctrl/control/⌃, shift/⇧, fn.
    public static func parse(_ token: String) -> KeyModifier? {
        switch token.lowercased() {
        case "cmd", "command", "⌘", "meta", "super": return .cmd
        case "shift", "⇧": return .shift
        case "alt", "option", "opt", "⌥": return .alt
        case "ctrl", "control", "ctl", "⌃": return .ctrl
        case "fn", "function", "globe": return .fn
        default: return nil
        }
    }

    /// US virtual key code of the left-hand modifier key.
    public var keyCode: UInt16 {
        switch self {
        case .cmd: return 55
        case .shift: return 56
        case .alt: return 58
        case .ctrl: return 59
        case .fn: return 63
        }
    }

    /// Stable press order: ctrl, alt, shift, cmd, fn.
    public static let pressOrder: [KeyModifier] = [.ctrl, .alt, .shift, .cmd, .fn]
}

/// The non-modifier part of a combo.
public enum ComboKey: Equatable, Sendable {
    /// A layout-independent key (return, escape, arrows, F-keys…) with its virtual key code.
    case named(String, code: UInt16)
    /// A character key; mapped through the current keyboard layout at send time.
    case character(String)

    public var isFunctionKey: Bool {
        if case let .named(name, _) = self { return name.hasPrefix("f") && Int(name.dropFirst()) != nil }
        return false
    }
}

public struct KeyCombo: Equatable, Sendable {
    public var modifiers: Set<KeyModifier>
    public var key: ComboKey?

    public init(modifiers: Set<KeyModifier>, key: ComboKey?) {
        self.modifiers = modifiers
        self.key = key
    }

    /// Modifiers in press order.
    public var orderedModifiers: [KeyModifier] { KeyModifier.pressOrder.filter { modifiers.contains($0) } }
}

public enum ComboError: Error, Equatable, CustomStringConvertible {
    case empty
    case unknownToken(String)
    case multipleKeys(String)

    public var description: String {
        switch self {
        case .empty: return "empty key combo"
        case let .unknownToken(t): return "unknown key or modifier '\(t)'"
        case let .multipleKeys(c): return "combo '\(c)' names more than one non-modifier key"
        }
    }
}

public enum KeyComboParser {
    /// Named, layout-independent keys → macOS virtual key codes.
    public static let namedKeys: [String: UInt16] = {
        var m: [String: UInt16] = [
            "return": 36, "enter": 36, "ret": 36,
            "keypadenter": 76, "numpadenter": 76,
            "tab": 48,
            "space": 49, "spacebar": 49,
            "delete": 51, "backspace": 51, "bksp": 51,
            "escape": 53, "esc": 53,
            "forwarddelete": 117, "fwddelete": 117, "forwarddel": 117,
            "home": 115, "end": 119,
            "pageup": 116, "pgup": 116,
            "pagedown": 121, "pgdn": 121,
            "left": 123, "leftarrow": 123, "arrowleft": 123,
            "right": 124, "rightarrow": 124, "arrowright": 124,
            "down": 125, "downarrow": 125, "arrowdown": 125,
            "up": 126, "uparrow": 126, "arrowup": 126,
            "help": 114, "insert": 114,
            "capslock": 57,
        ]
        let fkeys: [UInt16] = [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80, 90]
        for (i, code) in fkeys.enumerated() { m["f\(i + 1)"] = code }
        return m
    }()

    /// Spelled-out punctuation → the character it stands for.
    public static let punctuationNames: [String: String] = [
        "minus": "-", "hyphen": "-", "dash": "-",
        "equal": "=", "equals": "=",
        "plus": "+",
        "comma": ",", "period": ".", "dot": ".",
        "slash": "/", "backslash": "\\",
        "semicolon": ";", "colon": ":",
        "quote": "'", "apostrophe": "'", "doublequote": "\"",
        "grave": "`", "backtick": "`", "tilde": "~",
        "leftbracket": "[", "lbracket": "[", "rightbracket": "]", "rbracket": "]",
        "leftbrace": "{", "rightbrace": "}",
        "lessthan": "<", "greaterthan": ">", "question": "?",
    ]

    /// Parses "cmd+shift+4", "return", "ctrl+alt+space", "cmd++", "f5", "A".
    /// Letters are case-folded: use `shift` to ask for capitals.
    public static func parse(_ input: String) throws -> KeyCombo {
        let combo = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !combo.isEmpty else { throw ComboError.empty }

        var tokens: [String]
        if combo == "+" {
            tokens = ["+"]
        } else if combo.hasSuffix("++") {
            tokens = String(combo.dropLast(2)).split(separator: "+", omittingEmptySubsequences: false).map(String.init)
            tokens.append("+")
        } else {
            tokens = combo.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
        }
        tokens = tokens.map { $0.trimmingCharacters(in: .whitespaces) }

        var mods = Set<KeyModifier>()
        var key: ComboKey?
        for raw in tokens {
            guard !raw.isEmpty else { throw ComboError.unknownToken(raw) }
            if let m = KeyModifier.parse(raw) {
                mods.insert(m)
                continue
            }
            let lower = raw.lowercased()
            let parsed: ComboKey
            if let code = namedKeys[lower] {
                parsed = .named(lower == "enter" || lower == "ret" ? "return" : canonicalName(lower), code: code)
            } else if let ch = punctuationNames[lower] {
                parsed = .character(ch)
            } else if raw.count == 1 {
                // Case-fold ASCII letters; anything else is taken verbatim.
                parsed = .character(raw.unicodeScalars.allSatisfy({ $0.isASCII }) ? raw.lowercased() : raw)
            } else {
                throw ComboError.unknownToken(raw)
            }
            if key != nil { throw ComboError.multipleKeys(combo) }
            key = parsed
        }
        return KeyCombo(modifiers: mods, key: key)
    }

    private static func canonicalName(_ lower: String) -> String {
        switch lower {
        case "esc": return "escape"
        case "backspace", "bksp": return "delete"
        case "fwddelete", "forwarddel": return "forwarddelete"
        case "pgup": return "pageup"
        case "pgdn": return "pagedown"
        case "spacebar": return "space"
        case "leftarrow", "arrowleft": return "left"
        case "rightarrow", "arrowright": return "right"
        case "downarrow", "arrowdown": return "down"
        case "uparrow", "arrowup": return "up"
        case "insert": return "help"
        case "numpadenter": return "keypadenter"
        default: return lower
        }
    }

    /// Validates a combo for a global Carbon hotkey. Returns a reason when it is unusable.
    /// - macOS 15+ rejects hotkeys whose only modifiers are Option and/or Shift.
    /// - A hotkey needs a non-modifier key, and `fn` cannot be part of one.
    /// - Bare typing keys (letters, digits, return, space, arrows…) would hijack normal typing.
    public static func hotkeyProblem(_ combo: KeyCombo, osMajorVersion: Int) -> String? {
        guard let key = combo.key else { return "a hotkey needs a non-modifier key (modifier-only hotkeys need Input Monitoring and are not supported)" }
        if combo.modifiers.contains(.fn) { return "fn cannot be used in a global hotkey" }
        if combo.modifiers.isEmpty {
            if key.isFunctionKey { return nil }
            return "a hotkey without modifiers would block normal typing; add cmd, ctrl or alt"
        }
        if osMajorVersion >= 15, combo.modifiers.isSubset(of: [.alt, .shift]) {
            return "macOS 15 and later reject hotkeys that use only Option and/or Shift; add cmd or ctrl"
        }
        if key == .named("capslock", code: 57) { return "caps lock cannot be a hotkey" }
        return nil
    }

    // MARK: US fallback layout

    /// US ANSI virtual key codes for characters, with whether Shift is needed.
    /// Used when the current layout cannot be read (UCKeyTranslate unavailable).
    public static let usLayout: [String: (code: UInt16, shift: Bool)] = {
        var m: [String: (UInt16, Bool)] = [:]
        let plain: [(String, UInt16)] = [
            ("a", 0), ("s", 1), ("d", 2), ("f", 3), ("h", 4), ("g", 5), ("z", 6), ("x", 7), ("c", 8), ("v", 9),
            ("b", 11), ("q", 12), ("w", 13), ("e", 14), ("r", 15), ("y", 16), ("t", 17), ("1", 18), ("2", 19),
            ("3", 20), ("4", 21), ("6", 22), ("5", 23), ("=", 24), ("9", 25), ("7", 26), ("-", 27), ("8", 28),
            ("0", 29), ("]", 30), ("o", 31), ("u", 32), ("[", 33), ("i", 34), ("p", 35), ("l", 37), ("j", 38),
            ("'", 39), ("k", 40), (";", 41), ("\\", 42), (",", 43), ("/", 44), ("n", 45), ("m", 46), (".", 47),
            ("`", 50), (" ", 49), ("\t", 48), ("\r", 36), ("\n", 36),
        ]
        for (c, k) in plain { m[c] = (k, false) }
        let shifted: [(String, String)] = [
            ("!", "1"), ("@", "2"), ("#", "3"), ("$", "4"), ("%", "5"), ("^", "6"), ("&", "7"), ("*", "8"),
            ("(", "9"), (")", "0"), ("_", "-"), ("+", "="), ("{", "["), ("}", "]"), ("|", "\\"), (":", ";"),
            ("\"", "'"), ("<", ","), (">", "."), ("?", "/"), ("~", "`"),
        ]
        for (c, base) in shifted { if let b = m[base] { m[c] = (b.0, true) } }
        for scalar in UnicodeScalar("a").value...UnicodeScalar("z").value {
            let lower = String(UnicodeScalar(scalar)!)
            if let b = m[lower] { m[lower.uppercased()] = (b.0, true) }
        }
        return m
    }()
}
