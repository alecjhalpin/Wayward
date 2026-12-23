// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import Foundation
import Security

/// Identity constants shared by the driver and the bridge.
public enum WaywardIdentity {
    public static let machService = "com.wayward.driver"
    public static let driverBundleId = "com.wayward.driver"
    public static let appBundleId = "com.wayward.app"
    public static let bridgeIdentifier = "com.wayward.bridge"
    /// The team that signs official releases. Source builds signed with another
    /// certificate pin their own team instead (see `pinnedTeamID`).
    public static let teamID = "" // Set only after a Wayward Developer ID is provisioned.
    /// The team both ends of the XPC connection require of their peer: the team that
    /// signed this binary, so a build signed with someone else's certificate pins
    /// that certificate's team. Ad-hoc builds have no team and keep the release team,
    /// so they connect only with `WAYWARD_DRIVER_INSECURE_DEV=1`.
    public static let pinnedTeamID: String = pinnedTeam(signedBy: CodeSigning.selfInfo())
    /// Both ends of the XPC connection require the peer to be signed by `pinnedTeamID`.
    public static let peerRequirement: String = isTeamID(pinnedTeamID) ? requirement(forTeam: pinnedTeamID) : "never"

    static func pinnedTeam(signedBy me: CodeSigning.SelfInfo) -> String {
        guard !me.isAdhoc, let team = me.teamID, isTeamID(team) else { return teamID }
        return team
    }

    public static func requirement(forTeam team: String) -> String {
        precondition(isTeamID(team), "not a team ID: \(team)")
        return "anchor apple generic and certificate leaf[subject.OU] = \"\(team)\""
    }

    /// Apple team IDs are ten upper-case letters and digits; anything else never
    /// goes into a requirement string.
    public static func isTeamID(_ s: String) -> Bool {
        s.utf8.count == 10 && s.utf8.allSatisfy { (0x30...0x39).contains($0) || (0x41...0x5A).contains($0) }
    }
    public static let version = "0.1.0"
    public static let protocolVersion = 1
    /// Debug override: skip peer pinning. Only honoured when the running binary is ad-hoc signed.
    public static let insecureDevEnv = "WAYWARD_DRIVER_INSECURE_DEV"
    /// Tag placed in `eventSourceUserData` of every event the driver posts ("WAYW").
    public static let eventTag: Int64 = 0x5741_5957
}

/// Driver side: core → driver requests. JSON in, JSON out.
@objc public protocol WaywardDriverXPCProtocol {
    func call(_ request: Data, reply: @escaping (Data) -> Void)
}

/// Client side: driver → core events, exported by each client connection.
@objc public protocol WaywardClientXPCProtocol {
    func event(_ data: Data)
}

public enum CodeSigning {
    public struct SelfInfo {
        public var teamID: String?
        public var identifier: String?
        public var isAdhoc: Bool

        public init(teamID: String?, identifier: String?, isAdhoc: Bool) {
            self.teamID = teamID
            self.identifier = identifier
            self.isAdhoc = isAdhoc
        }
    }

    /// Reads this process's own code signature.
    public static func selfInfo() -> SelfInfo {
        var code: SecCode?
        guard SecCodeCopySelf(SecCSFlags(), &code) == errSecSuccess, let code else {
            return SelfInfo(teamID: nil, identifier: nil, isAdhoc: true)
        }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, SecCSFlags(), &staticCode) == errSecSuccess, let staticCode else {
            return SelfInfo(teamID: nil, identifier: nil, isAdhoc: true)
        }
        var info: CFDictionary?
        let flags = SecCSFlags(rawValue: kSecCSSigningInformation)
        guard SecCodeCopySigningInformation(staticCode, flags, &info) == errSecSuccess,
              let dict = info as? [String: Any]
        else {
            return SelfInfo(teamID: nil, identifier: nil, isAdhoc: true)
        }
        let team = dict[kSecCodeInfoTeamIdentifier as String] as? String
        let ident = dict[kSecCodeInfoIdentifier as String] as? String
        let csFlags = (dict[kSecCodeInfoFlags as String] as? NSNumber)?.uint32Value ?? 0
        let adhocFlag: UInt32 = 0x0002 // kSecCodeSignatureAdhoc
        let adhoc = (csFlags & adhocFlag) != 0 || team == nil
        return SelfInfo(teamID: team, identifier: ident, isAdhoc: adhoc)
    }

    /// Whether peers must be pinned to Wayward's team. Pinning is skipped only when
    /// WAYWARD_DRIVER_INSECURE_DEV=1 *and* this binary is ad-hoc signed.
    public static func shouldPinPeer(environment: [String: String] = ProcessInfo.processInfo.environment) -> (pin: Bool, reason: String) {
        let wantsInsecure = environment[WaywardIdentity.insecureDevEnv] == "1"
        let me = selfInfo()
        if wantsInsecure {
            if me.isAdhoc { return (false, "insecure dev override active (ad-hoc signed build)") }
            return (true, "\(WaywardIdentity.insecureDevEnv) ignored: binary is signed by team \(me.teamID ?? "?")")
        }
        return (true, "peer pinned to team \(WaywardIdentity.pinnedTeamID)")
    }
}

/// Small helper shared by the driver's stdio mode and the bridge: serialized line output.
public final class LineWriter {
    private let lock = NSLock()
    private let handle: FileHandle

    public init(handle: FileHandle = .standardOutput) {
        self.handle = handle
    }

    public func write(_ data: Data) {
        var line = data
        // Never let an embedded newline break framing.
        if line.contains(0x0A) { line = Data(line.filter { $0 != 0x0A }) }
        line.append(0x0A)
        lock.lock()
        defer { lock.unlock() }
        do {
            try handle.write(contentsOf: line)
        } catch {
            // Reader went away (EPIPE). Nothing sensible to do but stop.
            exit(0)
        }
    }

    public func write(json: Any) {
        if let d = try? JSONSerialization.data(withJSONObject: json, options: [.withoutEscapingSlashes]) { write(d) }
    }
}
