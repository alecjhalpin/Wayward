import Foundation

/// Short, process-independent hash used to detect recycled AX elements.
public enum Fingerprint {
    /// FNV-1a 64-bit. Deterministic across runs (unlike `Hasher`).
    public static func fnv1a64(_ s: String) -> UInt64 {
        var h: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in s.utf8 {
            h ^= UInt64(byte)
            h = h &* 0x0000_0100_0000_01b3
        }
        return h
    }

    /// fp = hash(role + label + ancestor role path), 10 hex characters.
    public static func make(role: String, label: String?, ancestorRoles: [String]) -> String {
        let key = ancestorRoles.joined(separator: "/") + "|" + role + "|" + (label ?? "")
        let hex = String(fnv1a64(key), radix: 16)
        let padded = String(repeating: "0", count: max(0, 16 - hex.count)) + hex
        return String(padded.prefix(10))
    }
}
