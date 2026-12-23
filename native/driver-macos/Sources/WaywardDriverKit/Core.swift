// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import Foundation
import os

// MARK: Logging

/// os.Logger, subsystem com.wayward.driver. Never log typed text, values or clipboard contents.
enum Log {
    static let subsystem = "com.wayward.driver"
    static let driver = Logger(subsystem: subsystem, category: "driver")
    static let rpc = Logger(subsystem: subsystem, category: "rpc")
    static let xpc = Logger(subsystem: subsystem, category: "xpc")
    static let ax = Logger(subsystem: subsystem, category: "ax")
    static let input = Logger(subsystem: subsystem, category: "input")
    static let screen = Logger(subsystem: subsystem, category: "screen")
    static let script = Logger(subsystem: subsystem, category: "script")
    static let task = Logger(subsystem: subsystem, category: "task")
}

// MARK: Errors

/// Wire error: `{ code, message }` with codes from driver.ts `DriverErrorCode`.
public struct DriverError: Error, CustomStringConvertible {
    public let code: String
    public let message: String

    public init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }

    public var description: String { "\(code): \(message)" }

    static func badRequest(_ m: String) -> DriverError { DriverError("bad_request", m) }
    static func notPermitted(_ m: String) -> DriverError { DriverError("not_permitted", m) }
    static func floor(_ m: String) -> DriverError { DriverError("floor", m) }
    static func stale(_ m: String) -> DriverError { DriverError("stale", m) }
    static func secureInput(_ m: String) -> DriverError { DriverError("secure_input", m) }
    static func timeout(_ m: String) -> DriverError { DriverError("timeout", m) }
    static func notFound(_ m: String) -> DriverError { DriverError("not_found", m) }
    static func failed(_ m: String) -> DriverError { DriverError("failed", m) }
}

// MARK: Params

/// Typed, validating accessor for request params.
struct Params {
    let raw: [String: Any]

    init(_ raw: [String: Any]) { self.raw = raw }

    func has(_ k: String) -> Bool {
        if let v = raw[k], !(v is NSNull) { return true }
        return false
    }

    private func number(_ k: String) throws -> NSNumber? {
        guard let v = raw[k], !(v is NSNull) else { return nil }
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else {
            throw DriverError.badRequest("'\(k)' must be a number")
        }
        let d = n.doubleValue
        guard d.isFinite else { throw DriverError.badRequest("'\(k)' must be finite") }
        return n
    }

    func string(_ k: String) throws -> String {
        guard let s = try optString(k) else { throw DriverError.badRequest("missing '\(k)'") }
        return s
    }

    func optString(_ k: String) throws -> String? {
        guard let v = raw[k], !(v is NSNull) else { return nil }
        guard let s = v as? String else { throw DriverError.badRequest("'\(k)' must be a string") }
        return s
    }

    func int(_ k: String) throws -> Int {
        guard let v = try optInt(k) else { throw DriverError.badRequest("missing '\(k)'") }
        return v
    }

    func optInt(_ k: String) throws -> Int? {
        guard let n = try number(k) else { return nil }
        let d = n.doubleValue
        guard d.rounded() == d, abs(d) < 9.0e15 else { throw DriverError.badRequest("'\(k)' must be an integer") }
        return Int(d)
    }

    func double(_ k: String) throws -> Double {
        guard let v = try optDouble(k) else { throw DriverError.badRequest("missing '\(k)'") }
        return v
    }

    func optDouble(_ k: String) throws -> Double? { try number(k)?.doubleValue }

    func optBool(_ k: String) throws -> Bool? {
        guard let v = raw[k], !(v is NSNull) else { return nil }
        guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else {
            throw DriverError.badRequest("'\(k)' must be a boolean")
        }
        return n.boolValue
    }

    func optStringArray(_ k: String) throws -> [String]? {
        guard let v = raw[k], !(v is NSNull) else { return nil }
        guard let a = v as? [Any], let s = a as? [String] else { throw DriverError.badRequest("'\(k)' must be an array of strings") }
        return s
    }

    func optObject(_ k: String) throws -> [String: Any]? {
        guard let v = raw[k], !(v is NSNull) else { return nil }
        guard let o = v as? [String: Any] else { throw DriverError.badRequest("'\(k)' must be an object") }
        return o
    }

    /// `{x, y}` at the top level of params.
    func point() throws -> CGPoint {
        CGPoint(x: try double("x"), y: try double("y"))
    }

    /// `{x, y}` nested under key `k`.
    func point(_ k: String) throws -> CGPoint {
        guard let o = try optObject(k) else { throw DriverError.badRequest("missing '\(k)'") }
        return try Params(o).point()
    }

    /// Rect as `[x, y, w, h]`.
    func optRect(_ k: String) throws -> CGRect? {
        guard let v = raw[k], !(v is NSNull) else { return nil }
        guard let a = v as? [Any], a.count == 4 else { throw DriverError.badRequest("'\(k)' must be [x, y, w, h]") }
        var nums: [Double] = []
        for e in a {
            guard let n = e as? NSNumber, n.doubleValue.isFinite else { throw DriverError.badRequest("'\(k)' must be [x, y, w, h] numbers") }
            nums.append(n.doubleValue)
        }
        guard nums[2] > 0, nums[3] > 0 else { throw DriverError.badRequest("'\(k)' must have positive width and height") }
        return CGRect(x: nums[0], y: nums[1], width: nums[2], height: nums[3])
    }

    /// Strings in `allowed`, else bad_request.
    func optEnum(_ k: String, _ allowed: [String]) throws -> String? {
        guard let s = try optString(k) else { return nil }
        guard allowed.contains(s) else { throw DriverError.badRequest("'\(k)' must be one of \(allowed.joined(separator: ", "))") }
        return s
    }
}

// MARK: JSON

enum JSON {
    static func encode(_ obj: Any) -> Data {
        if JSONSerialization.isValidJSONObject(obj),
           let d = try? JSONSerialization.data(withJSONObject: obj, options: [.withoutEscapingSlashes]) {
            return d
        }
        // Should not happen; keep the line well-formed.
        return Data("{\"error\":{\"code\":\"failed\",\"message\":\"driver produced invalid JSON\"}}".utf8)
    }

    static func response(id: Any, result: Any) -> Data {
        encode(["id": id, "result": result])
    }

    static func error(id: Any, _ e: DriverError) -> Data {
        encode(["id": id, "error": ["code": e.code, "message": e.message]])
    }

    static func event(_ name: String, _ data: Any) -> Data {
        encode(["event": name, "data": data])
    }
}

/// Rect → `[x, y, w, h]` with whole-point precision (AX frames are point-aligned in practice).
func rectJSON(_ r: CGRect) -> [Int] {
    func clampInt(_ v: CGFloat) -> Int {
        guard v.isFinite else { return 0 }
        return Int(max(-1.0e9, min(1.0e9, v.rounded())))
    }
    return [clampInt(r.origin.x), clampInt(r.origin.y), clampInt(r.size.width), clampInt(r.size.height)]
}

func ms(since start: CFAbsoluteTime) -> Int {
    Int(((CFAbsoluteTimeGetCurrent() - start) * 1000).rounded())
}

/// Runs `body` on the main thread and returns its result (no-op hop if already on main).
func onMain<T>(_ body: () throws -> T) rethrows -> T {
    if Thread.isMainThread { return try body() }
    return try DispatchQueue.main.sync(execute: body)
}

/// Sleeps the current (non-main) thread.
func sleepMs(_ ms: Int) {
    if ms > 0 { usleep(useconds_t(ms) * 1000) }
}
