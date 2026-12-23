// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import Foundation

/// What the driver knows about the app an action would land in.
public struct FloorTarget: Sendable {
    public var bundleId: String?
    public var processName: String?
    /// Executable file name (from the process path), when known.
    public var executableName: String?
    /// Titles of the app's windows and sheets. `nil` means they could not be read.
    public var windowTitles: [String]?

    public init(bundleId: String?, processName: String?, executableName: String? = nil, windowTitles: [String]? = []) {
        self.bundleId = bundleId
        self.processName = processName
        self.executableName = executableName
        self.windowTitles = windowTitles
    }
}

/// The deterministic floor (PLAN §5.5), enforced in the driver as well as in core.
/// Pure: the runtime gathers a `FloorTarget`, this decides.
public enum FloorRules {
    /// System security UI: TCC prompts, authentication, notifications.
    public static let securityBundleIds: Set<String> = [
        "com.apple.securityagent",
        "com.apple.usernotificationcenter",
        "com.apple.coreservices.uiagent",
        "com.apple.localauthentication.uiagent",
        "com.apple.coreauthentication.agent",
        "com.apple.tccd",
        "com.apple.accessibility.universalaccessauthwarn",
    ]

    /// Password managers and the keychain.
    public static let passwordBundleIds: Set<String> = [
        "com.apple.keychainaccess",
        "com.apple.passwords",
        "com.1password.1password",
        "com.agilebits.onepassword7",
        "com.agilebits.onepassword-osx",
        "com.agilebits.onepassword4",
        "com.bitwarden.desktop",
        "org.keepassxc.keepassxc",
        "com.dashlane.dashlanephonefinal",
        "com.dashlane.dashlane",
        "com.lastpass.lastpass",
        "com.lastpass.lastpassmacdesktop",
    ]

    public static let passwordBundlePrefixes: [String] = [
        "com.1password.", "com.agilebits.", "com.bitwarden.", "com.dashlane.", "com.lastpass.", "org.keepassxc.",
    ]

    public static let passwordProcessNames: Set<String> = [
        "1password", "1password 7", "bitwarden", "dashlane", "keepassxc", "lastpass", "keychain access", "passwords",
    ]

    public static let securityProcessNames: Set<String> = [
        "securityagent", "usernotificationcenter", "coreservicesuiagent", "localauthenticationuiagent",
        "coreauthuiagent",
    ]

    /// Wayward itself: the Electron app, its helpers, the driver and the bridge.
    public static let waywardPrefix = "com.wayward."

    public static let settingsBundleIds: Set<String> = ["com.apple.systempreferences", "com.apple.settings"]

    /// System Settings panes that grant or reveal security-relevant state. Matched case-insensitively
    /// as substrings of window titles. Privacy sub-panes (Accessibility, Screen Recording, …) have
    /// their own window titles on macOS 13+, so each is listed.
    public static let sensitiveSettingsKeywords: [String] = [
        "privacy", "security", "login items", "users & groups", "users and groups", "password", "lock screen",
        "touch id", "accessibility", "screen recording", "screen & system audio", "input monitoring",
        "full disk access", "automation", "developer tools", "app management", "files & folders",
        "files and folders", "location services", "camera", "microphone", "contacts", "calendars", "reminders",
        "photos", "local network", "speech recognition", "media & apple music", "homekit", "passkeys", "profiles", "device management", "filevault", "lockdown", "sharing",
        "remote login", "remote management",
    ]

    public static func isWayward(bundleId: String?, processName: String?) -> Bool {
        if let b = bundleId?.lowercased(), b.hasPrefix(waywardPrefix) || b == "com.wayward" { return true }
        if let n = processName?.lowercased() {
            if n == "wayward" || n.hasPrefix("wayward helper") || n == "waywarddriver" || n == "wayward driver" || n == "wayward-bridge" {
                return true
            }
        }
        return false
    }

    /// Returns why the target is floored, or nil when actions are allowed.
    public static func verdict(_ t: FloorTarget) -> String? {
        let bundle = t.bundleId?.lowercased()
        let names = [t.processName, t.executableName].compactMap { $0?.lowercased() }

        if let b = bundle, securityBundleIds.contains(b) {
            return "\(t.bundleId!) is system security UI (TCC, authentication or notification prompts)"
        }
        for n in names {
            if n.contains("tcc") { return "process '\(n)' is part of TCC (privacy consent)" }
            if securityProcessNames.contains(n.replacingOccurrences(of: " ", with: "")) {
                return "process '\(n)' is system security UI"
            }
        }
        if let b = bundle, passwordBundleIds.contains(b) || passwordBundlePrefixes.contains(where: { b.hasPrefix($0) }) {
            return "\(t.bundleId!) is a password manager or the keychain"
        }
        for n in names where passwordProcessNames.contains(n) {
            return "'\(n)' is a password manager or the keychain"
        }
        if isWayward(bundleId: t.bundleId, processName: t.processName) || isWayward(bundleId: nil, processName: t.executableName) {
            return "Wayward cannot act on itself"
        }
        if let b = bundle, settingsBundleIds.contains(b) {
            guard let titles = t.windowTitles else {
                return "System Settings window titles could not be read; refusing in case a security pane is open"
            }
            if let hit = sensitiveSettingsTitle(titles) {
                return "System Settings is showing a protected pane ('\(hit)')"
            }
        }
        return nil
    }

    /// Returns the first title that names a protected System Settings pane.
    public static func sensitiveSettingsTitle(_ titles: [String]) -> String? {
        for title in titles {
            let lower = title.lowercased()
            if sensitiveSettingsKeywords.contains(where: { lower.contains($0) }) { return title }
        }
        return nil
    }

    /// Hard floor by bundle id alone (used before an app is running, e.g. apps.open).
    public static func bundleVerdict(_ bundleId: String) -> String? {
        let t = FloorTarget(bundleId: bundleId, processName: nil, windowTitles: [])
        let b = bundleId.lowercased()
        if settingsBundleIds.contains(b) { return nil } // pane-dependent; checked when acting
        return verdict(t)
    }
}
