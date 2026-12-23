//! Running apps, activation and launching.
//!
//! An app's id (the protocol's `bundleId`) is its AppUserModelID when it has one (packaged
//! apps such as Notepad and Calculator, and desktop apps that set one), otherwise the full
//! path of its executable. `apps.open` accepts either, a shortcut (.lnk) path, or a program
//! name that Windows can resolve ("notepad.exe").

use super::util::*;
use super::{bad, err, failed, DResult};
use crate::floor;
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HWND, LPARAM};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::*;

/// Visible, unowned, titled, uncloaked top-level windows in z-order.
pub fn top_windows() -> Vec<HWND> {
    unsafe extern "system" fn cb(h: HWND, lp: LPARAM) -> windows::core::BOOL {
        let v = &mut *(lp.0 as *mut Vec<HWND>);
        unsafe {
            if IsWindowVisible(h).as_bool() {
                let ex = GetWindowLongW(h, GWL_EXSTYLE) as u32;
                let owner = GetWindow(h, GW_OWNER).unwrap_or_default();
                if ex & WS_EX_TOOLWINDOW.0 == 0 && owner.0.is_null() && !window_text(h).is_empty() && !is_cloaked(h) {
                    v.push(h);
                }
            }
        }
        true.into()
    }
    let mut v: Vec<HWND> = Vec::new();
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut v as *mut Vec<HWND> as isize));
    }
    v
}

#[derive(Clone, Debug)]
pub struct App {
    pub pid: u32,
    pub id: String,
    pub name: String,
    pub exe: Option<String>,
    pub aumid: Option<String>,
}

pub fn app_of(h: HWND) -> App {
    let pid = real_pid(h);
    let exe = exe_path(pid);
    let aumid = process_aumid(pid).or_else(|| window_aumid(h));
    let name = exe
        .as_deref()
        .and_then(file_description)
        .filter(|d| !d.eq_ignore_ascii_case("application frame host"))
        .or_else(|| exe.as_deref().map(|e| exe_file(e).trim_end_matches(".exe").trim_end_matches(".EXE").to_string()))
        .unwrap_or_else(|| window_text(h));
    let id = aumid.clone().or_else(|| exe.clone()).unwrap_or_else(|| format!("pid:{pid}"));
    App { pid, id, name, exe, aumid }
}

pub fn info_json(app: &App, active: bool, hidden: bool) -> Value {
    json!({ "pid": app.pid, "bundleId": app.id, "name": app.name, "active": active, "hidden": hidden, "exe": app.exe })
}

pub fn list() -> Vec<Value> {
    let fg = unsafe { GetForegroundWindow() };
    let fg_pid = if fg.0.is_null() { 0 } else { real_pid(fg) };
    let mut seen: Vec<(App, bool)> = Vec::new();
    for h in top_windows() {
        let app = app_of(h);
        let minimized = unsafe { IsIconic(h).as_bool() };
        if let Some(entry) = seen.iter_mut().find(|(a, _)| a.id.eq_ignore_ascii_case(&app.id)) {
            entry.1 &= minimized;
        } else {
            seen.push((app, minimized));
        }
    }
    seen.iter().map(|(a, hidden)| info_json(a, a.pid == fg_pid, *hidden)).collect()
}

pub fn frontmost() -> Option<Value> {
    let fg = unsafe { GetForegroundWindow() };
    if fg.0.is_null() {
        return None;
    }
    let root = unsafe { GetAncestor(fg, GA_ROOTOWNER) };
    let h = if root.0.is_null() { fg } else { root };
    Some(info_json(&app_of(h), true, false))
}

fn same_app(app: &App, id: &str) -> bool {
    // The Start menu's "appsfolder:Chrome" is the running window's AppUserModelID "Chrome".
    let id = id.strip_prefix("appsfolder:").unwrap_or(id);
    app.id.eq_ignore_ascii_case(id)
        || app.exe.as_deref().is_some_and(|e| e.eq_ignore_ascii_case(id) || exe_file(e).eq_ignore_ascii_case(id))
        || app.aumid.as_deref().is_some_and(|a| a.eq_ignore_ascii_case(id))
}

/// The front window of an app, by id or pid.
pub fn find_window(id: Option<&str>, pid: Option<u32>) -> Option<HWND> {
    top_windows().into_iter().find(|&h| {
        if let Some(p) = pid {
            if real_pid(h) == p || hwnd_pid(h) == p {
                return true;
            }
        }
        id.is_some_and(|id| same_app(&app_of(h), id))
    })
}

fn tap_dummy_key() {
    // Windows lets the process that received the last input set the foreground window.
    // F24 is on no keyboard and bound to nothing.
    let mk = |up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT { wVk: VK_F24, wScan: 0, dwFlags: if up { KEYEVENTF_KEYUP } else { KEYBD_EVENT_FLAGS(0) }, time: 0, dwExtraInfo: super::input::TAG },
        },
    };
    unsafe {
        SendInput(&[mk(false), mk(true)], std::mem::size_of::<INPUT>() as i32);
    }
}

/// Brings a window to the front, working around the foreground lock.
pub fn activate(h: HWND) -> DResult<()> {
    check_window(h)?;
    unsafe {
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
        }
        for attempt in 0..3 {
            if GetForegroundWindow() == h {
                return Ok(());
            }
            let fg = GetForegroundWindow();
            let fg_thread = if fg.0.is_null() { 0 } else { GetWindowThreadProcessId(fg, None) };
            let me = GetCurrentThreadId();
            let attached = fg_thread != 0 && fg_thread != me && AttachThreadInput(me, fg_thread, true).as_bool();
            if attempt > 0 {
                tap_dummy_key();
            }
            let _ = BringWindowToTop(h);
            let _ = SetForegroundWindow(h);
            if attached {
                let _ = AttachThreadInput(me, fg_thread, false);
            }
            let start = Instant::now();
            while start.elapsed() < Duration::from_millis(400) {
                if GetForegroundWindow() == h {
                    return Ok(());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        }
        SwitchToThisWindow(h, true);
        std::thread::sleep(Duration::from_millis(150));
        if GetForegroundWindow() == h {
            Ok(())
        } else {
            Err(failed("Windows would not bring the window to the front"))
        }
    }
}

pub fn activate_app(id: Option<&str>, pid: Option<u32>) -> DResult<()> {
    if id.is_none() && pid.is_none() {
        return Err(bad("pass bundleId or pid"));
    }
    let h = find_window(id, pid).ok_or_else(|| err("not_found", "that app has no open window"))?;
    activate(h)
}

fn check_id(id: &str) -> DResult<()> {
    let is_aumid = id.contains('!') && !id.contains('\\');
    let target = if is_aumid {
        floor::Target { aumid: Some(id.to_string()), ..Default::default() }
    } else {
        floor::Target { exe: Some(id.to_string()), ..Default::default() }
    };
    match floor::verdict(&target) {
        Some(why) => Err(err("floor", why)),
        None => Ok(()),
    }
}

fn shell_open(file: &str, args: Option<&str>) -> DResult<()> {
    let verb = wide("open");
    let f = wide(file);
    let a = args.map(wide);
    let r = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(verb.as_ptr()),
            PCWSTR(f.as_ptr()),
            a.as_ref().map(|a| PCWSTR(a.as_ptr())).unwrap_or(PCWSTR::null()),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if r.0 as isize > 32 {
        Ok(())
    } else {
        Err(err("not_found", format!("Windows could not open {file} (error {})", r.0 as isize)))
    }
}

/// Launches or activates an app and waits until it is frontmost.
pub fn open(id: &str, timeout_ms: u64) -> DResult<Value> {
    check_id(id)?;
    if let Some(h) = find_window(Some(id), None) {
        activate(h)?;
        return Ok(info_json(&app_of(h), true, false));
    }
    let before = unsafe { GetForegroundWindow() };
    let before_windows = top_windows();
    if let Some(shell_id) = id.strip_prefix("appsfolder:") {
        shell_open("explorer.exe", Some(&format!("shell:AppsFolder\\{shell_id}")))?;
    } else if id.contains('!') && !id.contains('\\') {
        shell_open("explorer.exe", Some(&format!("shell:AppsFolder\\{id}")))?;
    } else {
        shell_open(id, None)?;
    }
    let start = Instant::now();
    let deadline = Duration::from_millis(timeout_ms);
    while start.elapsed() < deadline {
        std::thread::sleep(Duration::from_millis(120));
        let fg = unsafe { GetForegroundWindow() };
        if !fg.0.is_null() {
            let app = app_of(fg);
            let fresh = fg != before && !before_windows.contains(&fg) && !window_text(fg).is_empty();
            if same_app(&app, id) || fresh {
                check_pid(app.pid)?;
                return Ok(info_json(&app, true, false));
            }
        }
        // Launched behind another window: bring it forward.
        if start.elapsed() > Duration::from_millis(1500) {
            if let Some(h) = find_window(Some(id), None) {
                activate(h)?;
                return Ok(info_json(&app_of(h), true, false));
            }
        }
    }
    Err(err("timeout", format!("{} did not come to the front in time", exe_file(id))))
}

pub fn open_url(url: &str, allowed: &[String]) -> DResult<()> {
    floor::url_verdict(url, allowed).map_err(|why| err("floor", why))?;
    shell_open(url, None)
}

/// Installed apps as the Start menu lists them (the shell's Applications folder): packaged
/// apps by AppUserModelID, desktop apps by the full path of their executable. Entries that
/// are neither (documents, web links, uninstallers) are left out; apps whose only id is a
/// shell id (some Chromium and Office installs) come back as "appsfolder:<id>", which
/// `apps.open` launches through the shell. `exe` is the program an entry starts, when the
/// shell knows it: core's deny list and app tables go by it, and most ids do not name it.
pub fn installed() -> DResult<Vec<Value>> {
    use windows::Win32::System::Com::CoTaskMemFree;
    use windows::Win32::UI::Shell::*;
    let mut out: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    unsafe {
        let folder: IShellItem = SHGetKnownFolderItem(&FOLDERID_AppsFolder, KF_FLAG_DEFAULT, None)?;
        let items: IEnumShellItems = folder.BindToHandler(None, &BHID_EnumItems)?;
        loop {
            let mut batch: [Option<IShellItem>; 32] = Default::default();
            let mut fetched = 0u32;
            if items.Next(&mut batch, Some(&mut fetched)).is_err() || fetched == 0 {
                break;
            }
            for item in batch.iter().take(fetched as usize).flatten() {
                let take = |sigdn: SIGDN| -> Option<String> {
                    let p = item.GetDisplayName(sigdn).ok()?;
                    let s = p.to_string().ok();
                    CoTaskMemFree(Some(p.0 as *const _));
                    s
                };
                let (Some(name), Some(parsing)) = (take(SIGDN_NORMALDISPLAY), take(SIGDN_DESKTOPABSOLUTEPARSING)) else { continue };
                let Some(id) = app_id_from_parsing(&parsing) else { continue };
                let lower = name.to_lowercase();
                if lower.contains("uninstall") || lower.starts_with("readme") || lower.contains("release notes") {
                    continue;
                }
                if seen.insert(id.to_lowercase()) {
                    let exe = item_exe(item, &id);
                    out.push(json!({ "name": name, "id": id, "exe": exe }));
                }
            }
        }
    }
    Ok(out)
}

/// The program an Applications-folder item starts: its shortcut's target, or the executable
/// its package's manifest names. None when neither says.
fn item_exe(item: &windows::Win32::UI::Shell::IShellItem, id: &str) -> Option<String> {
    use windows::core::Interface;
    use windows::Win32::Foundation::PROPERTYKEY;
    use windows::Win32::Storage::EnhancedStorage::PKEY_Link_TargetParsingPath;
    // System.AppUserModel.PackageInstallPath; the crate has no constant for it.
    const PACKAGE_PATH: PROPERTYKEY =
        PROPERTYKEY { fmtid: windows::core::GUID::from_u128(0x9f4c2855_9f79_4b39_a8d0_e1d42de1d5f3), pid: 15 };
    let item: windows::Win32::UI::Shell::IShellItem2 = item.cast().ok()?;
    let get = |key: &PROPERTYKEY| unsafe { item.GetString(key) }.ok().and_then(take_pwstr).filter(|s| !s.is_empty());
    if let Some(target) = get(&PKEY_Link_TargetParsingPath) {
        // Shell folders (File Explorer, Control Panel) open in Explorer.
        return if target.starts_with("::{") { Some("explorer.exe".into()) } else { Some(target) };
    }
    if let Some((_, app_id)) = id.split_once('!') {
        return manifest_exe(&get(&PACKAGE_PATH)?, app_id);
    }
    (id.len() > 2 && id.as_bytes()[1] == b':').then(|| id.to_string())
}

fn take_pwstr(p: windows::core::PWSTR) -> Option<String> {
    let s = unsafe { p.to_string() }.ok();
    unsafe { windows::Win32::System::Com::CoTaskMemFree(Some(p.0 as *const _)) };
    s
}

/// The executable a package's manifest names for one of its apps.
fn manifest_exe(dir: &str, app_id: &str) -> Option<String> {
    use windows::core::w;
    use windows::Win32::Storage::Packaging::Appx::{AppxFactory, IAppxFactory};
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER, STGM_READ, STGM_SHARE_DENY_NONE};
    use windows::Win32::UI::Shell::SHCreateStreamOnFileEx;
    let file = wide(&format!("{dir}\\AppxManifest.xml"));
    unsafe {
        let factory: IAppxFactory = CoCreateInstance(&AppxFactory, None, CLSCTX_INPROC_SERVER).ok()?;
        let stream = SHCreateStreamOnFileEx(PCWSTR(file.as_ptr()), (STGM_READ | STGM_SHARE_DENY_NONE).0, 0, false, None).ok()?;
        let apps = factory.CreateManifestReader(&stream).ok()?.GetApplications().ok()?;
        while apps.GetHasCurrent().ok()?.as_bool() {
            let app = apps.GetCurrent().ok()?;
            if app.GetStringValue(w!("Id")).ok().and_then(take_pwstr).is_some_and(|i| i.eq_ignore_ascii_case(app_id)) {
                let exe = app.GetStringValue(w!("Executable")).ok().and_then(take_pwstr).filter(|e| !e.is_empty())?;
                return Some(format!("{dir}\\{}", exe.replace('/', "\\")));
            }
            let _ = apps.MoveNext();
        }
    }
    None
}

#[cfg(test)]
mod exe_tests {
    use super::*;
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

    #[test]
    fn a_package_manifest_names_the_program() {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.unwrap();
        // The Settings app ships with every Windows.
        let dir = "C:\\Windows\\ImmersiveControlPanel";
        let exe = manifest_exe(dir, "microsoft.windows.immersivecontrolpanel").unwrap();
        assert!(exe.eq_ignore_ascii_case(&format!("{dir}\\SystemSettings.exe")), "{exe}");
        assert_eq!(manifest_exe(dir, "nope"), None);
        assert_eq!(manifest_exe("C:\\nowhere", "App"), None);
    }
}

/// Maps an Applications-folder parsing name to an app id `open` understands.
fn app_id_from_parsing(parsing: &str) -> Option<String> {
    use windows::Win32::UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT};
    // Absolute parsing names start with the Applications folder: "::{4234D49B-…}\<app id>".
    let parsing = match parsing.strip_prefix("::{").and_then(|r| r.split_once("}\\")) {
        Some((_, tail)) => tail,
        None => parsing,
    };
    let lower = parsing.to_lowercase();
    if lower.starts_with("http:") || lower.starts_with("https:") || lower.contains("://") {
        return None;
    }
    // Desktop apps: "{KNOWNFOLDERID}\Vendor\app.exe" or a plain path.
    let path = if let Some(rest) = parsing.strip_prefix('{') {
        let (guid, tail) = rest.split_once('}')?;
        let id = windows::core::GUID::try_from(guid).ok()?;
        let base = unsafe { SHGetKnownFolderPath(&id, KF_FLAG_DEFAULT, None) }.ok()?;
        let base_s = unsafe { base.to_string() }.ok();
        unsafe { windows::Win32::System::Com::CoTaskMemFree(Some(base.0 as *const _)) };
        Some(format!("{}{}", base_s?, tail))
    } else if parsing.len() > 2 && parsing.as_bytes()[1] == b':' {
        Some(parsing.to_string())
    } else {
        None
    };
    if let Some(p) = path {
        let pl = p.to_lowercase();
        return (pl.ends_with(".exe") && std::path::Path::new(&p).exists()).then_some(p);
    }
    if parsing.contains('!') {
        return Some(parsing.to_string());
    }
    // Shell ids with no package or path ("Chrome", "Microsoft.Windows.Explorer").
    if !lower.contains('.') || lower.starts_with("microsoft.") || lower.split('.').count() <= 3 {
        return Some(format!("appsfolder:{parsing}"));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_start_menu_id_matches_the_running_app() {
        let exe = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
        let chrome = App { pid: 1, id: "Chrome".into(), name: "Google Chrome".into(), exe: Some(exe.into()), aumid: Some("Chrome".into()) };
        for id in ["appsfolder:Chrome", "Chrome", "chrome.exe", exe] {
            assert!(same_app(&chrome, id), "{id}");
        }
        // A web app installed from Chrome is its own app.
        assert!(!same_app(&chrome, "appsfolder:Chrome._crx_abc"));
        assert!(!same_app(&chrome, "appsfolder:MSEdge"));
    }
}
