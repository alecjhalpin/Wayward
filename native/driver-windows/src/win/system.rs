//! System information, permissions and the secure desktop.

use super::util::wide;
use super::{err, DResult};
use serde_json::{json, Value};
use windows::core::PCWSTR;
use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ};
use windows::Win32::System::StationsAndDesktops::{CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, UOI_NAME};
use windows::Win32::System::SystemInformation::{GetSystemInfo, GlobalMemoryStatusEx, MEMORYSTATUSEX, SYSTEM_INFO};

fn reg_str(key: &str, value: &str) -> Option<String> {
    let k = wide(key);
    let v = wide(value);
    let mut buf = vec![0u16; 512];
    let mut size = (buf.len() * 2) as u32;
    unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, PCWSTR(k.as_ptr()), PCWSTR(v.as_ptr()), RRF_RT_REG_SZ, None, Some(buf.as_mut_ptr() as *mut _), Some(&mut size))
            .ok()
            .ok()?;
    }
    let n = (size as usize / 2).saturating_sub(1);
    Some(String::from_utf16_lossy(&buf[..n]).trim().to_string())
}

fn reg_dword(key: &str, value: &str) -> Option<u32> {
    let k = wide(key);
    let v = wide(value);
    let mut out = 0u32;
    let mut size = 4u32;
    unsafe {
        RegGetValueW(HKEY_LOCAL_MACHINE, PCWSTR(k.as_ptr()), PCWSTR(v.as_ptr()), RRF_RT_REG_DWORD, None, Some(&mut out as *mut u32 as *mut _), Some(&mut size))
            .ok()
            .ok()?;
    }
    Some(out)
}

fn os_version() -> String {
    const NT: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let build: u32 = reg_str(NT, "CurrentBuild").and_then(|b| b.parse().ok()).unwrap_or(0);
    let ubr = reg_dword(NT, "UBR").unwrap_or(0);
    let display = reg_str(NT, "DisplayVersion").unwrap_or_default();
    let name = if build >= 22000 { "Windows 11" } else { "Windows 10" };
    format!("{name} {display} ({build}.{ubr})").replace("  ", " ")
}

pub fn gpus() -> Vec<Value> {
    let mut out = Vec::new();
    unsafe {
        let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else { return out };
        let mut i = 0;
        while let Ok(adapter) = factory.EnumAdapters1(i) {
            i += 1;
            let Ok(desc) = adapter.GetDesc1() else { continue };
            if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                continue;
            }
            let n = desc.Description.iter().position(|&c| c == 0).unwrap_or(desc.Description.len());
            out.push(json!({
                "name": String::from_utf16_lossy(&desc.Description[..n]),
                "vramBytes": desc.DedicatedVideoMemory as u64,
                "sharedBytes": desc.SharedSystemMemory as u64,
                "vendorId": desc.VendorId,
            }));
        }
    }
    out
}

pub fn info() -> Value {
    let chip = reg_str(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0", "ProcessorNameString").unwrap_or_else(|| "x64 processor".into());
    let mut mem = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
    unsafe {
        let _ = GlobalMemoryStatusEx(&mut mem);
    }
    let mut si = SYSTEM_INFO::default();
    unsafe { GetSystemInfo(&mut si) };
    json!({
        "chip": chip,
        "memBytes": mem.ullTotalPhys,
        "osVersion": os_version(),
        "cpuCores": si.dwNumberOfProcessors,
        "gpus": gpus(),
    })
}

/// Windows has no Accessibility or Screen Recording grant for desktop apps.
pub fn permissions() -> Value {
    json!({ "accessibility": true, "screenRecording": true, "inputMonitoring": true })
}

pub fn open_permission(kind: &str) -> bool {
    let page = match kind {
        "microphone" => "ms-settings:privacy-microphone",
        _ => return false,
    };
    let verb = wide("open");
    let f = wide(page);
    let r = unsafe {
        windows::Win32::UI::Shell::ShellExecuteW(None, PCWSTR(verb.as_ptr()), PCWSTR(f.as_ptr()), PCWSTR::null(), PCWSTR::null(), windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL)
    };
    r.0 as isize > 32
}

/// True while the secure desktop (UAC prompt, Ctrl+Alt+Del, lock screen) has the input.
pub fn secure_desktop() -> bool {
    unsafe {
        let Ok(desk) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) else { return true };
        let mut buf = [0u16; 64];
        let mut needed = 0u32;
        let ok = GetUserObjectInformationW(
            windows::Win32::Foundation::HANDLE(desk.0),
            UOI_NAME,
            Some(buf.as_mut_ptr() as *mut _),
            (buf.len() * 2) as u32,
            Some(&mut needed),
        )
        .is_ok();
        let _ = CloseDesktop(desk);
        if !ok {
            return true;
        }
        let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        !String::from_utf16_lossy(&buf[..n]).eq_ignore_ascii_case("default")
    }
}

pub fn refuse_on_secure_desktop() -> DResult<()> {
    if secure_desktop() {
        Err(err("secure_input", "a secure Windows prompt (User Account Control or the lock screen) has the screen; only you can answer it"))
    } else {
        Ok(())
    }
}
