// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import Carbon
import Foundation
import WaywardLogic

/// Carbon global hotkeys (RegisterEventHotKey) with press *and* release events, no extra permission.
/// Main-thread only.
final class HotkeyManager {
    static let shared = HotkeyManager()

    struct Registration {
        let id: String
        let combo: String
        let ref: EventHotKeyRef
        let numericId: UInt32
        let owner: Int
        let taskScoped: Bool
    }

    private var regs: [String: Registration] = [:]
    private var byNumeric: [UInt32: String] = [:]
    private var nextNumeric: UInt32 = 1
    private var handlerRef: EventHandlerRef?
    /// Called with (id, phase) on the main thread.
    var onEvent: ((String, String) -> Void)?

    static let signature: OSType = 0x5741_5957 // 'WAYW'

    private func installHandler() {
        guard handlerRef == nil else { return }
        var specs = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]
        let handler: EventHandlerUPP = { _, event, _ in
            guard let event else { return OSStatus(eventNotHandledErr) }
            var hk = EventHotKeyID()
            let st = GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil,
                                       MemoryLayout<EventHotKeyID>.size, nil, &hk)
            guard st == noErr, hk.signature == HotkeyManager.signature else { return OSStatus(eventNotHandledErr) }
            let phase = GetEventKind(event) == UInt32(kEventHotKeyPressed) ? "down" : "up"
            HotkeyManager.shared.fire(numeric: hk.id, phase: phase)
            return noErr
        }
        InstallEventHandler(GetApplicationEventTarget(), handler, specs.count, &specs, nil, &handlerRef)
    }

    private func fire(numeric: UInt32, phase: String) {
        guard let id = byNumeric[numeric] else { return }
        onEvent?(id, phase)
    }

    static func carbonModifiers(_ mods: Set<KeyModifier>) -> UInt32 {
        var m: UInt32 = 0
        if mods.contains(.cmd) { m |= UInt32(cmdKey) }
        if mods.contains(.shift) { m |= UInt32(shiftKey) }
        if mods.contains(.alt) { m |= UInt32(optionKey) }
        if mods.contains(.ctrl) { m |= UInt32(controlKey) }
        return m
    }

    /// Registers (or replaces) hotkey `id`. Call on the main thread.
    func register(id: String, comboString: String, owner: Int, taskScoped: Bool) throws {
        let combo: KeyCombo
        do { combo = try KeyComboParser.parse(comboString) } catch let e as ComboError {
            throw DriverError.badRequest(e.description)
        }
        if let problem = KeyComboParser.hotkeyProblem(combo, osMajorVersion: ProcessInfo.processInfo.operatingSystemVersion.majorVersion) {
            throw DriverError.badRequest(problem)
        }
        guard let key = combo.key else { throw DriverError.badRequest("combo has no key") }
        var mods = combo.modifiers
        let code: UInt16
        switch key {
        case let .named(_, c): code = c
        case let .character(ch):
            guard let m = KeyboardLayout.shared.mapping(for: ch) else {
                throw DriverError.badRequest("'\(ch)' is not on the current keyboard layout")
            }
            code = m.code
            if m.shift { mods.insert(.shift) }
        }
        installHandler()
        if regs[id] != nil { unregister(id: id) }
        let numeric = nextNumeric
        nextNumeric += 1
        var ref: EventHotKeyRef?
        let hkid = EventHotKeyID(signature: Self.signature, id: numeric)
        let st = RegisterEventHotKey(UInt32(code), Self.carbonModifiers(mods), hkid, GetApplicationEventTarget(), 0, &ref)
        guard st == noErr, let ref else {
            if st == OSStatus(eventHotKeyExistsErr) { throw DriverError.failed("\(comboString) is already taken by another app") }
            if st == OSStatus(eventHotKeyInvalidErr) { throw DriverError.badRequest("macOS rejected \(comboString) as a hotkey") }
            throw DriverError.failed("RegisterEventHotKey failed (\(st))")
        }
        regs[id] = Registration(id: id, combo: comboString, ref: ref, numericId: numeric, owner: owner, taskScoped: taskScoped)
        byNumeric[numeric] = id
        Log.driver.info("hotkey registered id=\(id, privacy: .public) taskScoped=\(taskScoped)")
    }

    @discardableResult
    func unregister(id: String) -> Bool {
        guard let r = regs.removeValue(forKey: id) else { return false }
        UnregisterEventHotKey(r.ref)
        byNumeric[r.numericId] = nil
        return true
    }

    func unregisterAll(owner: Int) {
        for (id, r) in regs where r.owner == owner { unregister(id: id) }
    }

    func unregisterTaskScoped(owner: Int?) {
        for (id, r) in regs where r.taskScoped && (owner == nil || r.owner == owner) { unregister(id: id) }
    }
}
