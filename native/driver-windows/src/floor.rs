// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! The deterministic floor (PLAN §5.5, docs/research/windows-port.md §4.3), enforced in the
//! driver as well as in core. Pure: the Windows runtime gathers the target, this decides.

/// Security UI, credential stores and system tools that can disable protections or persist code.
const FLOOR_EXES: &[(&str, &str)] = &[
    ("consent.exe", "User Account Control prompts are off limits"),
    ("credentialuibroker.exe", "Windows Security sign-in prompts are off limits"),
    ("logonui.exe", "the sign-in screen is off limits"),
    ("lockapp.exe", "the lock screen is off limits"),
    ("sechealthui.exe", "the Windows Security app is off limits"),
    ("securityhealthhost.exe", "the Windows Security app is off limits"),
    ("useraccountcontrolsettings.exe", "User Account Control settings are off limits"),
    ("regedit.exe", "the Registry Editor is off limits"),
    ("taskschd.exe", "Task Scheduler is off limits"),
    ("gpedit.exe", "Group Policy is off limits"),
    ("certmgr.exe", "certificate stores are off limits"),
    ("1password.exe", "password managers are off limits"),
    ("bitwarden.exe", "password managers are off limits"),
    ("keepass.exe", "password managers are off limits"),
    ("keepassxc.exe", "password managers are off limits"),
    ("dashlane.exe", "password managers are off limits"),
    ("lastpass.exe", "password managers are off limits"),
    ("proton pass.exe", "password managers are off limits"),
    ("protonpass.exe", "password managers are off limits"),
    ("wayward.exe", "Wayward does not operate itself"),
    ("wayward-driver.exe", "Wayward does not operate itself"),
];

/// Packaged apps, by package family prefix of their AppUserModelID.
const FLOOR_PACKAGES: &[(&str, &str)] = &[
    ("microsoft.sechealthui_", "the Windows Security app is off limits"),
    ("microsoft.lockapp_", "the lock screen is off limits"),
    ("microsoft.windows.secureassessmentbrowser_", "secure assessment is off limits"),
];

/// Settings pages that grant or reveal security-relevant state (matched in window titles and headings).
const SENSITIVE_SETTINGS: &[&str] = &[
    "privacy & security",
    "privacy and security",
    "app permissions",
    "sign-in options",
    "windows security",
    "for developers",
    "activation",
    "recovery",
    "user accounts",
    "credential manager",
    "family & other users",
    "other users",
];

/// MMC snap-ins that manage certificates, services, scheduled tasks and policy.
const SENSITIVE_MMC: &[&str] = &[
    "certificates",
    "services",
    "task scheduler",
    "group policy",
    "local security policy",
    "computer management",
];

/// Browser pages that show saved passwords.
const SENSITIVE_BROWSER_TITLES: &[&str] = &["password manager", "passwords", "wallet"];

#[derive(Debug, Default, Clone)]
pub struct Target {
    /// Executable file name, any case ("Notepad.exe").
    pub exe: Option<String>,
    /// AppUserModelID for packaged apps.
    pub aumid: Option<String>,
    /// Titles of the app's windows (and the focused heading, when known).
    pub titles: Vec<String>,
}

fn exe_name(exe: &str) -> String {
    let lower = exe.to_ascii_lowercase();
    lower.rsplit(['\\', '/']).next().unwrap_or(&lower).to_string()
}

/// Why acting on this target is refused, or None.
pub fn verdict(t: &Target) -> Option<String> {
    if let Some(exe) = &t.exe {
        let name = exe_name(exe);
        if let Some((_, why)) = FLOOR_EXES.iter().find(|(e, _)| *e == name) {
            return Some((*why).to_string());
        }
        let lower_titles: Vec<String> = t.titles.iter().map(|s| s.to_lowercase()).collect();
        let any = |words: &[&str]| lower_titles.iter().any(|title| words.iter().any(|w| title.contains(w)));
        match name.as_str() {
            "systemsettings.exe" | "applicationframehost.exe" if any(SENSITIVE_SETTINGS) => {
                return Some("this Settings page manages security and privacy, which is off limits".into())
            }
            "mmc.exe" if any(SENSITIVE_MMC) => return Some("this management console is off limits".into()),
            "control.exe" | "rundll32.exe" if any(&["credential manager", "user accounts"]) => {
                return Some("Credential Manager is off limits".into())
            }
            "chrome.exe" | "msedge.exe" | "firefox.exe" | "brave.exe" | "vivaldi.exe" | "opera.exe" | "arc.exe"
                if any(SENSITIVE_BROWSER_TITLES) =>
            {
                return Some("the browser's password pages are off limits".into())
            }
            _ => {}
        }
    }
    if let Some(aumid) = &t.aumid {
        let lower = aumid.to_ascii_lowercase();
        if let Some((_, why)) = FLOOR_PACKAGES.iter().find(|(p, _)| lower.starts_with(p)) {
            return Some((*why).to_string());
        }
        if lower.starts_with("windows.immersivecontrolpanel_") {
            let lower_titles: Vec<String> = t.titles.iter().map(|s| s.to_lowercase()).collect();
            if lower_titles.iter().any(|title| SENSITIVE_SETTINGS.iter().any(|w| title.contains(w))) {
                return Some("this Settings page manages security and privacy, which is off limits".into());
            }
        }
    }
    None
}

/// Schemes that are never opened, whatever the caller allows (Follina and friends).
const NEVER_SCHEMES: &[&str] = &[
    "ms-msdt", "search-ms", "search", "ms-officecmd", "ms-appinstaller", "ms-settings", "shell", "file", "res", "mk",
    "ms-its", "its", "jnlp", "microsoft-edge", "ms-cxh", "ms-windows-store", "javascript", "vbscript", "data",
    "ms-word", "ms-excel", "ms-powerpoint", "ms-access", "ms-visio", "ms-project", "ms-publisher", "ms-infopath",
    "ms-spd", "ms-xbox", "ms-gamingoverlay", "ldap", "hcp", "ms-cxh-full", "ms-search", "ms-calculator",
];

/// http, https and mailto, plus what the caller allows; never the dangerous ones.
pub fn url_verdict(url: &str, allowed: &[String]) -> Result<(), String> {
    let Some((scheme, rest)) = url.split_once(':') else {
        return Err("not a URL".into());
    };
    let scheme = scheme.trim().to_ascii_lowercase();
    if scheme.is_empty() || !scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c)) {
        return Err("not a URL".into());
    }
    if NEVER_SCHEMES.contains(&scheme.as_str()) {
        return Err(format!("{scheme}: links are never opened"));
    }
    if scheme == "http" || scheme == "https" {
        if !rest.starts_with("//") || rest.len() <= 2 {
            return Err("not a web address".into());
        }
        let host = rest[2..].split(['/', '?', '#']).next().unwrap_or("").to_ascii_lowercase();
        // Browser-internal password pages.
        if host.is_empty() {
            return Err("not a web address".into());
        }
        return Ok(());
    }
    if scheme == "mailto" {
        return Ok(());
    }
    if allowed.iter().any(|a| a.trim_end_matches(':').eq_ignore_ascii_case(&scheme)) {
        return Ok(());
    }
    Err(format!("{scheme}: links are not allowed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exe(name: &str) -> Target {
        Target { exe: Some(name.into()), ..Default::default() }
    }

    #[test]
    fn security_ui_and_password_managers_are_refused() {
        assert!(verdict(&exe(r"C:\Windows\System32\consent.exe")).is_some());
        assert!(verdict(&exe("CredentialUIBroker.exe")).is_some());
        assert!(verdict(&exe(r"C:\Program Files\1Password\app\8\1Password.exe")).is_some());
        assert!(verdict(&exe("KeePassXC.exe")).is_some());
        assert!(verdict(&exe("regedit.exe")).is_some());
        assert!(verdict(&exe("wayward-driver.exe")).is_some());
    }

    #[test]
    fn ordinary_apps_pass() {
        assert!(verdict(&exe(r"C:\Windows\System32\notepad.exe")).is_none());
        assert!(verdict(&Target { exe: Some("chrome.exe".into()), titles: vec!["Inbox - Gmail".into()], aumid: None }).is_none());
    }

    #[test]
    fn sensitive_settings_and_consoles_by_title() {
        let settings = Target { exe: Some("SystemSettings.exe".into()), titles: vec!["Settings".into(), "Privacy & security".into()], aumid: None };
        assert!(verdict(&settings).is_some());
        let display = Target { exe: Some("SystemSettings.exe".into()), titles: vec!["Display".into()], aumid: None };
        assert!(verdict(&display).is_none());
        let services = Target { exe: Some("mmc.exe".into()), titles: vec!["Services".into()], aumid: None };
        assert!(verdict(&services).is_some());
        let pw = Target { exe: Some("msedge.exe".into()), titles: vec!["Passwords - Microsoft Edge".into()], aumid: None };
        assert!(verdict(&pw).is_some());
    }

    #[test]
    fn packaged_security_app_is_refused() {
        let t = Target { aumid: Some("Microsoft.SecHealthUI_8wekyb3d8bbwe!SecHealthUI".into()), ..Default::default() };
        assert!(verdict(&t).is_some());
    }

    #[test]
    fn url_policy() {
        assert!(url_verdict("https://example.com/a", &[]).is_ok());
        assert!(url_verdict("mailto:sam@example.com", &[]).is_ok());
        assert!(url_verdict("ms-msdt:/id PCWDiagnostic", &[]).is_err());
        assert!(url_verdict("search-ms:query=x", &["search-ms".into()]).is_err());
        assert!(url_verdict("file:///C:/Windows", &["file".into()]).is_err());
        assert!(url_verdict("slack://open", &[]).is_err());
        assert!(url_verdict("slack://open", &["slack".into()]).is_ok());
        assert!(url_verdict("https:", &[]).is_err());
        assert!(url_verdict("not a url", &[]).is_err());
    }
}
