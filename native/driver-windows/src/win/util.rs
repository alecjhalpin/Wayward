// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! Window, process and string helpers.

use crate::floor;
use super::{err, DResult};
use windows::core::{GUID, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Security::{GetTokenInformation, TokenElevation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::Win32::Storage::Packaging::Appx::GetApplicationUserModelId;
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Threading::{
    GetCurrentProcessId, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::System::Com::StructuredStorage::{PropVariantClear, PropVariantToStringAlloc};
use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
use windows::Win32::UI::WindowsAndMessaging::*;

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn rect_json(r: &RECT) -> serde_json::Value {
    serde_json::json!([r.left, r.top, (r.right - r.left).max(0), (r.bottom - r.top).max(0)])
}

pub fn hwnd_pid(h: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(h, Some(&mut pid)) };
    pid
}

pub fn window_text(h: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(h);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; len as usize + 1];
        let n = GetWindowTextW(h, &mut buf);
        String::from_utf16_lossy(&buf[..n as usize])
    }
}

pub fn class_name(h: HWND) -> String {
    let mut buf = [0u16; 256];
    let n = unsafe { GetClassNameW(h, &mut buf) };
    String::from_utf16_lossy(&buf[..n.max(0) as usize])
}

pub fn window_rect(h: HWND) -> RECT {
    let mut r = RECT::default();
    unsafe {
        let _ = GetWindowRect(h, &mut r);
    }
    r
}

pub fn is_cloaked(h: HWND) -> bool {
    let mut cloaked = 0u32;
    unsafe {
        DwmGetWindowAttribute(h, DWMWA_CLOAKED, &mut cloaked as *mut u32 as *mut _, std::mem::size_of::<u32>() as u32).is_ok()
            && cloaked != 0
    }
}

struct ProcHandle(HANDLE);
impl Drop for ProcHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

fn open_process(pid: u32) -> Option<ProcHandle> {
    unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok().map(ProcHandle) }
}

pub fn exe_path(pid: u32) -> Option<String> {
    let h = open_process(pid)?;
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    unsafe { QueryFullProcessImageNameW(h.0, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).ok()? };
    Some(String::from_utf16_lossy(&buf[..len as usize]))
}

pub fn exe_file(path: &str) -> String {
    path.rsplit(['\\', '/']).next().unwrap_or(path).to_string()
}

/// AppUserModelID of a packaged process.
pub fn process_aumid(pid: u32) -> Option<String> {
    let h = open_process(pid)?;
    let mut len = 0u32;
    unsafe {
        let _ = GetApplicationUserModelId(h.0, &mut len, None);
        if len == 0 || len > 1024 {
            return None;
        }
        let mut buf = vec![0u16; len as usize];
        if GetApplicationUserModelId(h.0, &mut len, Some(PWSTR(buf.as_mut_ptr()))).is_err() {
            return None;
        }
        let s = String::from_utf16_lossy(&buf[..(len as usize).saturating_sub(1)]);
        (!s.is_empty()).then_some(s)
    }
}

/// PKEY_AppUserModel_ID, {9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3}, 5.
const PKEY_APPUSERMODEL_ID: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3),
    pid: 5,
};

/// The AppUserModelID set on a window (packaged apps and many desktop apps set one).
pub fn window_aumid(h: HWND) -> Option<String> {
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreForWindow(h).ok()?;
        let mut pv = store.GetValue(&PKEY_APPUSERMODEL_ID).ok()?;
        let p = PropVariantToStringAlloc(&pv);
        let _ = PropVariantClear(&mut pv);
        let p = p.ok()?;
        let s = p.to_string().unwrap_or_default();
        CoTaskMemFree(Some(p.0 as *const _));
        (!s.is_empty()).then_some(s)
    }
}

/// The executable's FileDescription ("Notepad", "Google Chrome"), the name people know.
pub fn file_description(path: &str) -> Option<String> {
    unsafe {
        let w = wide(path);
        let size = GetFileVersionInfoSizeW(PCWSTR(w.as_ptr()), None);
        if size == 0 {
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        GetFileVersionInfoW(PCWSTR(w.as_ptr()), Some(0), size, buf.as_mut_ptr() as *mut _).ok()?;
        let mut ptr: *mut core::ffi::c_void = std::ptr::null_mut();
        let mut len = 0u32;
        let q = wide("\\VarFileInfo\\Translation");
        let mut langs: Vec<(u16, u16)> = Vec::new();
        if VerQueryValueW(buf.as_ptr() as *const _, PCWSTR(q.as_ptr()), &mut ptr, &mut len).as_bool() && len >= 4 {
            let pairs = std::slice::from_raw_parts(ptr as *const u16, (len / 2) as usize);
            for c in pairs.chunks(2) {
                if c.len() == 2 {
                    langs.push((c[0], c[1]));
                }
            }
        }
        langs.push((0x0409, 0x04b0));
        langs.push((0x0409, 0x04e4));
        for (lang, cp) in langs {
            let key = wide(&format!("\\StringFileInfo\\{lang:04x}{cp:04x}\\FileDescription"));
            let mut p: *mut core::ffi::c_void = std::ptr::null_mut();
            let mut l = 0u32;
            if VerQueryValueW(buf.as_ptr() as *const _, PCWSTR(key.as_ptr()), &mut p, &mut l).as_bool() && l > 1 {
                let s = String::from_utf16_lossy(std::slice::from_raw_parts(p as *const u16, l as usize));
                let s = s.trim_end_matches('\0').trim().to_string();
                if !s.is_empty() {
                    return Some(s);
                }
            }
        }
        None
    }
}

pub fn is_elevated(pid: u32) -> Option<bool> {
    let h = open_process(pid)?;
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(h.0, TOKEN_QUERY, &mut token).ok()?;
        let token = ProcHandle(token);
        let mut elevation = TOKEN_ELEVATION::default();
        let mut ret = 0u32;
        GetTokenInformation(
            token.0,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut _),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut ret,
        )
        .ok()?;
        Some(elevation.TokenIsElevated != 0)
    }
}

pub fn self_elevated() -> bool {
    is_elevated(unsafe { GetCurrentProcessId() }).unwrap_or(false)
}

/// A UWP app's window belongs to ApplicationFrameHost; the app runs in the hosted CoreWindow's process.
pub fn real_pid(h: HWND) -> u32 {
    let pid = hwnd_pid(h);
    if class_name(h) != "ApplicationFrameWindow" {
        return pid;
    }
    struct Find {
        host: u32,
        found: u32,
    }
    unsafe extern "system" fn cb(child: HWND, lp: LPARAM) -> windows::core::BOOL {
        let f = &mut *(lp.0 as *mut Find);
        if class_name(child) == "Windows.UI.Core.CoreWindow" {
            let p = hwnd_pid(child);
            if p != f.host {
                f.found = p;
                return false.into();
            }
        }
        true.into()
    }
    let mut f = Find { host: pid, found: 0 };
    unsafe {
        let _ = EnumChildWindows(Some(h), Some(cb), LPARAM(&mut f as *mut Find as isize));
    }
    if f.found != 0 { f.found } else { pid }
}

/// Titles of a process's visible top-level windows.
pub fn titles_of(pid: u32) -> Vec<String> {
    let mut out = Vec::new();
    for h in super::apps::top_windows() {
        if real_pid(h) == pid {
            out.push(window_text(h));
        }
    }
    out
}

/// Refuses floor targets and elevated windows Wayward cannot drive.
pub fn check_pid(pid: u32) -> DResult<()> {
    if pid == 0 {
        return Ok(());
    }
    if pid == unsafe { GetCurrentProcessId() } {
        return Err(err("floor", "Wayward does not operate itself"));
    }
    let exe = exe_path(pid);
    let target = floor::Target { exe: exe.clone(), aumid: process_aumid(pid), titles: titles_of(pid) };
    if let Some(why) = floor::verdict(&target) {
        return Err(err("floor", why));
    }
    if is_elevated(pid) == Some(true) && !self_elevated() {
        let name = exe.map(|e| exe_file(&e)).unwrap_or_else(|| "this app".into());
        return Err(err("not_permitted", format!("{name} runs as administrator, so Windows blocks Wayward from controlling it")));
    }
    Ok(())
}

pub fn check_window(h: HWND) -> DResult<()> {
    if h.0.is_null() {
        return Ok(());
    }
    let root = unsafe { GetAncestor(h, GA_ROOT) };
    let root = if root.0.is_null() { h } else { root };
    check_pid(real_pid(root))
}

pub fn check_point(x: i32, y: i32) -> DResult<()> {
    let h = unsafe { WindowFromPoint(windows::Win32::Foundation::POINT { x, y }) };
    check_window(h)
}

pub fn check_foreground() -> DResult<()> {
    check_window(unsafe { GetForegroundWindow() })
}
