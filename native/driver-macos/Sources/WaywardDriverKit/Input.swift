// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import Carbon
import CoreGraphics
import Foundation
import WaywardLogic
import WaywardXPC

// MARK: Keyboard layout

/// Maps characters to virtual key codes through the *current* keyboard layout (UCKeyTranslate),
/// with the US layout as fallback. TIS/TSM calls are made on the main thread (required on macOS 14+).
final class KeyboardLayout {
    static let shared = KeyboardLayout()

    struct Mapping {
        let code: UInt16
        let shift: Bool
        let option: Bool
    }

    private let lock = NSLock()
    private var layoutId: String?
    private var table: [String: Mapping] = [:]
    private var usingFallback = true

    /// Current keyboard input source facts used by `input.type` auto mode.
    struct SourceInfo {
        var asciiCapable: Bool
        var isIME: Bool
        var id: String
    }

    func sourceInfo() -> SourceInfo {
        onMain {
            guard let src = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue() else {
                return SourceInfo(asciiCapable: true, isIME: false, id: "unknown")
            }
            var ascii = true
            if let p = TISGetInputSourceProperty(src, kTISPropertyInputSourceIsASCIICapable) {
                ascii = CFBooleanGetValue(Unmanaged<CFBoolean>.fromOpaque(p).takeUnretainedValue())
            }
            var type = ""
            if let p = TISGetInputSourceProperty(src, kTISPropertyInputSourceType) {
                type = Unmanaged<CFString>.fromOpaque(p).takeUnretainedValue() as String
            }
            var id = ""
            if let p = TISGetInputSourceProperty(src, kTISPropertyInputSourceID) {
                id = Unmanaged<CFString>.fromOpaque(p).takeUnretainedValue() as String
            }
            let ime = !type.isEmpty && type != (kTISTypeKeyboardLayout as String)
            return SourceInfo(asciiCapable: ascii, isIME: ime, id: id)
        }
    }

    /// Rebuilds the table if the layout changed.
    func refresh() {
        let built: (String, [String: Mapping])? = onMain {
            guard let src = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue() else { return nil }
            var id = ""
            if let p = TISGetInputSourceProperty(src, kTISPropertyInputSourceID) {
                id = Unmanaged<CFString>.fromOpaque(p).takeUnretainedValue() as String
            }
            lock.lock()
            let same = id == layoutId && !usingFallback
            lock.unlock()
            if same { return nil }
            guard let ptr = TISGetInputSourceProperty(src, kTISPropertyUnicodeKeyLayoutData) else { return (id, [:]) }
            let data = Unmanaged<CFData>.fromOpaque(ptr).takeUnretainedValue() as Data
            var t: [String: Mapping] = [:]
            let kbdType = UInt32(LMGetKbdType())
            data.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { return }
                let layout = base.assumingMemoryBound(to: UCKeyboardLayout.self)
                // Unshifted first so plain keys win; skip the keypad (65…92) when the main row has the character.
                let states: [(UInt32, Bool, Bool)] = [
                    (0, false, false),
                    (UInt32(shiftKey >> 8) & 0xFF, true, false),
                    (UInt32(optionKey >> 8) & 0xFF, false, true),
                    (UInt32((shiftKey | optionKey) >> 8) & 0xFF, true, true),
                ]
                for (mod, shift, option) in states {
                    for code in 0..<128 {
                        var dead: UInt32 = 0
                        var len = 0
                        var chars = [UniChar](repeating: 0, count: 4)
                        let st = UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDown), mod, kbdType,
                                                OptionBits(kUCKeyTranslateNoDeadKeysBit), &dead, 4, &len, &chars)
                        guard st == noErr, len > 0 else { continue }
                        let s = String(utf16CodeUnits: chars, count: len)
                        if s.unicodeScalars.contains(where: { $0.value < 0x20 && $0 != "\t" && $0 != "\r" }) { continue }
                        if t[s] == nil { t[s] = Mapping(code: UInt16(code), shift: shift, option: option) }
                    }
                }
            }
            return (id, t)
        }
        guard let (id, t) = built else { return }
        lock.lock()
        layoutId = id
        if t.isEmpty {
            usingFallback = true
            table = [:]
        } else {
            usingFallback = false
            table = t
        }
        lock.unlock()
    }

    func mapping(for ch: String) -> Mapping? {
        refresh()
        lock.lock()
        defer { lock.unlock() }
        if !usingFallback, let m = table[ch] { return m }
        if usingFallback, let us = KeyComboParser.usLayout[ch] { return Mapping(code: us.code, shift: us.shift, option: false) }
        // Letters typed via a combo on a layout without that letter: fall back to US positions.
        if let us = KeyComboParser.usLayout[ch] { return Mapping(code: us.code, shift: us.shift, option: false) }
        return nil
    }

    /// Key code for a shortcut character (e.g. "v" for paste), honouring the layout.
    func shortcutCode(_ ch: String) -> UInt16? { mapping(for: ch)?.code }
}

// MARK: Event posting

/// Posts tagged CGEvents from a private event source and tracks anything held down so the
/// dead-man switch can release it.
final class InputController {
    static let shared = InputController()

    let source: CGEventSource?
    private let lock = NSLock()
    private var heldKeys = Set<UInt16>()
    private var heldButtons = Set<UInt32>()

    init() {
        source = CGEventSource(stateID: .privateState)
        source?.userData = WaywardIdentity.eventTag
        source?.localEventsSuppressionInterval = 0
    }

    static func requireTrusted() throws {
        guard AXIsProcessTrusted() else {
            throw DriverError.notPermitted("Accessibility permission is required to post input events")
        }
    }

    private func post(_ e: CGEvent?) {
        guard let e else { return }
        e.setIntegerValueField(.eventSourceUserData, value: WaywardIdentity.eventTag)
        e.post(tap: .cghidEventTap)
    }

    static func flags(_ mods: Set<KeyModifier>) -> CGEventFlags {
        var f: CGEventFlags = []
        if mods.contains(.cmd) { f.insert(.maskCommand) }
        if mods.contains(.shift) { f.insert(.maskShift) }
        if mods.contains(.alt) { f.insert(.maskAlternate) }
        if mods.contains(.ctrl) { f.insert(.maskControl) }
        if mods.contains(.fn) { f.insert(.maskSecondaryFn) }
        return f
    }

    static func parseModifiers(_ names: [String]?) throws -> Set<KeyModifier> {
        var out = Set<KeyModifier>()
        for n in names ?? [] {
            guard let m = KeyModifier.parse(n) else { throw DriverError.badRequest("unknown modifier '\(n)'") }
            out.insert(m)
        }
        return out
    }

    var cursorLocation: CGPoint { CGEvent(source: nil)?.location ?? .zero }

    // MARK: Modifiers

    private func pressModifiers(_ mods: [KeyModifier]) -> CGEventFlags {
        var flags: CGEventFlags = []
        for m in mods {
            flags.insert(Self.flags([m]))
            let e = CGEvent(keyboardEventSource: source, virtualKey: m.keyCode, keyDown: true)
            e?.flags = flags
            track(key: m.keyCode, down: true)
            post(e)
            usleep(4000)
        }
        return flags
    }

    private func releaseModifiers(_ mods: [KeyModifier], flags start: CGEventFlags) {
        var flags = start
        for m in mods.reversed() {
            flags.remove(Self.flags([m]))
            let e = CGEvent(keyboardEventSource: source, virtualKey: m.keyCode, keyDown: false)
            e?.flags = flags
            post(e)
            track(key: m.keyCode, down: false)
            usleep(4000)
        }
    }

    private func track(key: UInt16, down: Bool) {
        lock.lock()
        if down { heldKeys.insert(key) } else { heldKeys.remove(key) }
        lock.unlock()
    }

    private func track(button: UInt32, down: Bool) {
        lock.lock()
        if down { heldButtons.insert(button) } else { heldButtons.remove(button) }
        lock.unlock()
    }

    // MARK: Mouse

    private static func buttonTypes(_ b: CGMouseButton) -> (down: CGEventType, up: CGEventType, drag: CGEventType) {
        switch b {
        case .right: return (.rightMouseDown, .rightMouseUp, .rightMouseDragged)
        case .center: return (.otherMouseDown, .otherMouseUp, .otherMouseDragged)
        default: return (.leftMouseDown, .leftMouseUp, .leftMouseDragged)
        }
    }

    private func moveCursor(to p: CGPoint, flags: CGEventFlags = []) {
        let e = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)
        e?.flags = flags
        post(e)
    }

    /// Puts the cursor back where the user left it without generating a mouse-moved event.
    private func restoreCursor(_ p: CGPoint) {
        CGWarpMouseCursorPosition(p)
        CGAssociateMouseAndMouseCursorPosition(1)
    }

    func click(at p: CGPoint, button: CGMouseButton = .left, count: Int = 1, modifiers: Set<KeyModifier> = [], restore: Bool = true) {
        let saved = cursorLocation
        let mods = KeyModifier.pressOrder.filter { modifiers.contains($0) }
        let flags = pressModifiers(mods)
        moveCursor(to: p, flags: flags)
        usleep(35000)
        let types = Self.buttonTypes(button)
        let n = max(1, min(count, 3))
        for i in 1...n {
            let down = CGEvent(mouseEventSource: source, mouseType: types.down, mouseCursorPosition: p, mouseButton: button)
            down?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
            down?.flags = flags
            track(button: button.rawValue, down: true)
            post(down)
            usleep(25000)
            let up = CGEvent(mouseEventSource: source, mouseType: types.up, mouseCursorPosition: p, mouseButton: button)
            up?.setIntegerValueField(.mouseEventClickState, value: Int64(i))
            up?.flags = flags
            post(up)
            track(button: button.rawValue, down: false)
            if i < n { usleep(40000) }
        }
        releaseModifiers(mods, flags: flags)
        if restore {
            usleep(30000)
            restoreCursor(saved)
        }
    }

    func move(to p: CGPoint) {
        moveCursor(to: p)
    }

    func drag(from a: CGPoint, to b: CGPoint, steps: Int = 20, modifiers: Set<KeyModifier> = []) {
        let saved = cursorLocation
        let mods = KeyModifier.pressOrder.filter { modifiers.contains($0) }
        let flags = pressModifiers(mods)
        moveCursor(to: a, flags: flags)
        usleep(40000)
        let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: a, mouseButton: .left)
        down?.setIntegerValueField(.mouseEventClickState, value: 1)
        down?.flags = flags
        track(button: CGMouseButton.left.rawValue, down: true)
        post(down)
        usleep(60000)
        let n = max(2, min(steps, 200))
        for i in 1...n {
            let t = CGFloat(i) / CGFloat(n)
            let p = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
            let e = CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left)
            e?.flags = flags
            post(e)
            usleep(12000)
        }
        usleep(60000)
        let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: b, mouseButton: .left)
        up?.setIntegerValueField(.mouseEventClickState, value: 1)
        up?.flags = flags
        post(up)
        track(button: CGMouseButton.left.rawValue, down: false)
        releaseModifiers(mods, flags: flags)
        usleep(30000)
        restoreCursor(saved)
    }

    /// Scrolls at `p` by whole lines. Positive dy scrolls down (content moves up); positive dx scrolls right.
    func scroll(at p: CGPoint, dxLines: Int, dyLines: Int) {
        let saved = cursorLocation
        moveCursor(to: p)
        usleep(30000)
        var remainingX = dxLines
        var remainingY = dyLines
        while remainingX != 0 || remainingY != 0 {
            let sy = max(-10, min(10, remainingY))
            let sx = max(-10, min(10, remainingX))
            let e = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: Int32(-sy), wheel2: Int32(-sx), wheel3: 0)
            e?.location = p
            post(e)
            remainingY -= sy
            remainingX -= sx
            usleep(16000)
        }
        usleep(30000)
        restoreCursor(saved)
    }

    // MARK: Keyboard

    /// Resolves a combo to a key code plus the modifiers to hold.
    func resolve(_ combo: KeyCombo) throws -> (code: UInt16, mods: Set<KeyModifier>, unicode: String?) {
        guard let key = combo.key else { throw DriverError.badRequest("combo has no key (modifier-only combos cannot be pressed)") }
        switch key {
        case let .named(_, code):
            return (code, combo.modifiers, nil)
        case let .character(ch):
            if let m = KeyboardLayout.shared.mapping(for: ch) {
                var mods = combo.modifiers
                if m.shift { mods.insert(.shift) }
                if m.option, combo.modifiers.isEmpty { mods.insert(.alt) }
                return (m.code, mods, nil)
            }
            guard combo.modifiers.isEmpty else {
                throw DriverError.badRequest("'\(ch)' is not on the current keyboard layout")
            }
            return (0, [], ch)
        }
    }

    func press(_ combo: KeyCombo, repeat count: Int = 1) throws {
        let r = try resolve(combo)
        let mods = KeyModifier.pressOrder.filter { r.mods.contains($0) }
        for i in 0..<max(1, min(count, 100)) {
            if let u = r.unicode {
                typeUnicode(u, code: 0, flags: [])
            } else {
                let flags = pressModifiers(mods)
                let down = CGEvent(keyboardEventSource: source, virtualKey: r.code, keyDown: true)
                down?.flags = flags
                track(key: r.code, down: true)
                post(down)
                usleep(12000)
                let up = CGEvent(keyboardEventSource: source, virtualKey: r.code, keyDown: false)
                up?.flags = flags
                post(up)
                track(key: r.code, down: false)
                releaseModifiers(mods, flags: flags)
            }
            if i + 1 < count { usleep(30000) }
        }
    }

    private func typeUnicode(_ s: String, code: UInt16, flags: CGEventFlags) {
        let utf16 = Array(s.utf16)
        for down in [true, false] {
            let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
            e?.flags = flags
            utf16.withUnsafeBufferPointer { buf in
                e?.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
            }
            post(e)
            usleep(down ? 6000 : 4000)
        }
    }

    /// Types `text` as keystrokes. Newlines become Return, tabs become Tab.
    func typeKeys(_ text: String) {
        for ch in text {
            switch ch {
            case "\n", "\r", "\r\n":
                try? press(KeyCombo(modifiers: [], key: .named("return", code: 36)))
            case "\t":
                try? press(KeyCombo(modifiers: [], key: .named("tab", code: 48)))
            default:
                let s = String(ch)
                let m = KeyboardLayout.shared.mapping(for: s)
                // Keep the key code (for apps that read it) and Shift, but always set the exact
                // character so dead keys and Option layers can't change what lands.
                let flags: CGEventFlags = (m?.shift ?? false) && !(m?.option ?? false) ? .maskShift : []
                typeUnicode(s, code: m?.code ?? 0, flags: flags)
            }
            usleep(4000)
        }
    }

    /// Pastes `text` through the general pasteboard, then restores the user's pasteboard ~300 ms later.
    func paste(_ text: String) throws {
        let pb = NSPasteboard.general
        let saved = PasteboardSnapshot.take(pb)
        pb.clearContents()
        let item = NSPasteboardItem()
        item.setString(text, forType: .string)
        // Ask clipboard managers to ignore this transient write (nspasteboard.org conventions).
        item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
        item.setData(Data(), forType: NSPasteboard.PasteboardType("org.nspasteboard.AutoGeneratedType"))
        guard pb.writeObjects([item]) else {
            saved.restore(pb)
            throw DriverError.failed("could not write to the pasteboard")
        }
        let ourChange = pb.changeCount
        let v = KeyboardLayout.shared.shortcutCode("v") ?? 9
        try press(KeyCombo(modifiers: [.cmd], key: .named("v", code: v)))
        usleep(300_000)
        if pb.changeCount == ourChange { saved.restore(pb) }
    }

    /// Dead-man: release anything we still hold.
    func releaseAll() {
        lock.lock()
        let keys = heldKeys
        let buttons = heldButtons
        heldKeys.removeAll()
        heldButtons.removeAll()
        lock.unlock()
        if !keys.isEmpty || !buttons.isEmpty {
            Log.input.notice("dead-man release: \(keys.count) keys, \(buttons.count) buttons")
        }
        let loc = cursorLocation
        for b in buttons {
            let button = CGMouseButton(rawValue: b) ?? .left
            let up = CGEvent(mouseEventSource: source, mouseType: Self.buttonTypes(button).up, mouseCursorPosition: loc, mouseButton: button)
            post(up)
        }
        for k in keys {
            let e = CGEvent(keyboardEventSource: source, virtualKey: k, keyDown: false)
            e?.flags = []
            post(e)
        }
    }

    // MARK: Media keys

    /// NX_KEYTYPE_* media key via a system-defined event (subtype 8).
    func mediaKey(_ key: Int32) {
        onMain {
            for down in [true, false] {
                let flags = NSEvent.ModifierFlags(rawValue: down ? 0xA00 : 0xB00)
                let data1 = Int((key << 16) | ((down ? 0xA : 0xB) << 8))
                let ev = NSEvent.otherEvent(with: .systemDefined, location: .zero, modifierFlags: flags, timestamp: 0,
                                            windowNumber: 0, context: nil, subtype: 8, data1: data1, data2: -1)
                if let cg = ev?.cgEvent {
                    cg.setIntegerValueField(.eventSourceUserData, value: WaywardIdentity.eventTag)
                    cg.post(tap: .cghidEventTap)
                }
            }
        }
    }
}

/// Saves every item and type on a pasteboard so it can be restored after a paste.
struct PasteboardSnapshot {
    var items: [[NSPasteboard.PasteboardType: Data]]

    static let maxBytes = 64 * 1024 * 1024

    static func take(_ pb: NSPasteboard) -> PasteboardSnapshot {
        var out: [[NSPasteboard.PasteboardType: Data]] = []
        var total = 0
        for item in pb.pasteboardItems ?? [] {
            var d: [NSPasteboard.PasteboardType: Data] = [:]
            for t in item.types {
                // Dynamic/promised types may call back into the source app; skip them.
                if t.rawValue.hasPrefix("dyn.") { continue }
                if let data = item.data(forType: t) {
                    total += data.count
                    if total > maxBytes { break }
                    d[t] = data
                }
            }
            if !d.isEmpty { out.append(d) }
        }
        return PasteboardSnapshot(items: out)
    }

    func restore(_ pb: NSPasteboard) {
        pb.clearContents()
        guard !items.isEmpty else { return }
        let objs: [NSPasteboardItem] = items.map { dict in
            let it = NSPasteboardItem()
            for (t, data) in dict { it.setData(data, forType: t) }
            return it
        }
        pb.writeObjects(objs)
    }
}
