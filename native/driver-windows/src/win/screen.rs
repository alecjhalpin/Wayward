// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! Displays and screen capture (GDI). Wayward's own windows set WDA_EXCLUDEFROMCAPTURE,
//! so they are left out of captures.

use super::util::{check_window, rect_json};
use super::{bad, failed, DResult, P};
use serde_json::{json, Value};
use windows::Win32::Foundation::{LPARAM, RECT};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN};

pub fn displays() -> Vec<Value> {
    unsafe extern "system" fn cb(m: HMONITOR, _: HDC, _: *mut RECT, lp: LPARAM) -> windows::core::BOOL {
        let v = &mut *(lp.0 as *mut Vec<Value>);
        let mut mi = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if GetMonitorInfoW(m, &mut mi).as_bool() {
            let (mut dx, mut dy) = (96u32, 96u32);
            let _ = GetDpiForMonitor(m, MDT_EFFECTIVE_DPI, &mut dx, &mut dy);
            v.push(json!({
                "id": v.len(),
                "frame": rect_json(&mi.rcMonitor),
                "scale": dx as f64 / 96.0,
                "main": mi.dwFlags & 1 == 1,
            }));
        }
        true.into()
    }
    let mut v: Vec<Value> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(None, None, Some(cb), LPARAM(&mut v as *mut Vec<Value> as isize));
    }
    v
}

fn virtual_screen() -> RECT {
    unsafe {
        let x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        RECT { left: x, top: y, right: x + GetSystemMetrics(SM_CXVIRTUALSCREEN), bottom: y + GetSystemMetrics(SM_CYVIRTUALSCREEN) }
    }
}

fn intersect(a: &RECT, b: &RECT) -> Option<RECT> {
    let r = RECT { left: a.left.max(b.left), top: a.top.max(b.top), right: a.right.min(b.right), bottom: a.bottom.min(b.bottom) };
    (r.right > r.left && r.bottom > r.top).then_some(r)
}

/// The visible frame of a window (without the invisible resize borders).
fn window_frame(h: windows::Win32::Foundation::HWND) -> RECT {
    let mut r = RECT::default();
    unsafe {
        if windows::Win32::Graphics::Dwm::DwmGetWindowAttribute(
            h,
            windows::Win32::Graphics::Dwm::DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut r as *mut RECT as *mut _,
            std::mem::size_of::<RECT>() as u32,
        )
        .is_err()
        {
            r = super::util::window_rect(h);
        }
    }
    r
}

pub fn capture(p: &P) -> DResult<Value> {
    let region = if let Some(r) = p.0.get("region").and_then(Value::as_array) {
        let n: Vec<i32> = r.iter().filter_map(Value::as_f64).map(|f| f.round() as i32).collect();
        if n.len() != 4 || n[2] <= 0 || n[3] <= 0 {
            return Err(bad("region must be [x, y, w, h]"));
        }
        RECT { left: n[0], top: n[1], right: n[0] + n[2], bottom: n[1] + n[3] }
    } else {
        let fg = unsafe { GetForegroundWindow() };
        if fg.0.is_null() {
            virtual_screen()
        } else {
            check_window(fg)?;
            window_frame(fg)
        }
    };
    let r = intersect(&region, &virtual_screen()).ok_or_else(|| failed("that region is off-screen"))?;
    let (w, h) = (r.right - r.left, r.bottom - r.top);
    let max_dim = p.opt_i64("maxDimension").unwrap_or(1280).clamp(64, 4096) as i32;
    let scale = (max_dim as f64 / w.max(h) as f64).min(1.0);
    let (ow, oh) = (((w as f64) * scale).round().max(1.0) as i32, ((h as f64) * scale).round().max(1.0) as i32);
    let quality = (p.opt_f64("quality").unwrap_or(0.7).clamp(0.1, 1.0) * 100.0).round() as u8;

    let mut pixels = vec![0u8; (ow * oh * 4) as usize];
    unsafe {
        let screen = GetDC(None);
        let mem = CreateCompatibleDC(Some(screen));
        let bmp = CreateCompatibleBitmap(screen, ow, oh);
        let old = SelectObject(mem, bmp.into());
        SetStretchBltMode(mem, HALFTONE);
        let _ = SetBrushOrgEx(mem, 0, 0, None);
        let blt = StretchBlt(mem, 0, 0, ow, oh, Some(screen), r.left, r.top, w, h, SRCCOPY | CAPTUREBLT);
        let mut bi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: ow,
                biHeight: -oh,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let lines = GetDIBits(mem, bmp, 0, oh as u32, Some(pixels.as_mut_ptr() as *mut _), &mut bi, DIB_RGB_COLORS);
        SelectObject(mem, old);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem);
        ReleaseDC(None, screen);
        if !blt.as_bool() || lines == 0 {
            return Err(failed("Windows refused the screen capture"));
        }
    }
    let mut jpeg = Vec::new();
    jpeg_encoder::Encoder::new(&mut jpeg, quality)
        .encode(&pixels, ow as u16, oh as u16, jpeg_encoder::ColorType::Bgra)
        .map_err(|e| failed(format!("JPEG encoding failed: {e}")))?;
    Ok(json!({
        "jpegBase64": base64(&jpeg),
        "width": ow,
        "height": oh,
        "region": rect_json(&r),
    }))
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if c.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}
