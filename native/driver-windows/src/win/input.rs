// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! Synthetic input (SendInput), key combos and the clipboard.

use super::util::{check_foreground, check_point, wide};
use super::{bad, err, ok, DResult, P};
use crate::keys::{self, Combo, Key};
use serde_json::{json, Value};
use std::time::Duration;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HANDLE, HGLOBAL, POINT};
use windows::Win32::System::DataExchange::*;
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::{GetCursorPos, SetCursorPos};

/// Marks Wayward's own input so the user-activity watch can tell it from the user's ("WAYW").
pub const TAG: usize = 0x5741_5957;
const CF_UNICODETEXT: u32 = 13;

fn send(inputs: &[INPUT]) {
    if inputs.is_empty() {
        return;
    }
    unsafe {
        SendInput(inputs, std::mem::size_of::<INPUT>() as i32);
    }
}

fn key(vk: VIRTUAL_KEY, up: bool, extended: bool) -> INPUT {
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    let scan = unsafe { MapVirtualKeyW(vk.0 as u32, MAPVK_VK_TO_VSC) } as u16;
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: TAG } } }
}

fn unicode(unit: u16, up: bool) -> INPUT {
    let mut flags = KEYEVENTF_UNICODE;
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(0), wScan: unit, dwFlags: flags, time: 0, dwExtraInfo: TAG } } }
}

fn mouse(flags: MOUSE_EVENT_FLAGS, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi: MOUSEINPUT { dx: 0, dy: 0, mouseData: data as u32, dwFlags: flags, time: 0, dwExtraInfo: TAG } },
    }
}

/// (virtual key, extended, extra modifiers needed) for a key.
pub fn vk_of(k: Key) -> Option<(VIRTUAL_KEY, bool, bool)> {
    let v = |vk: VIRTUAL_KEY| Some((vk, false, false));
    let x = |vk: VIRTUAL_KEY| Some((vk, true, false));
    match k {
        Key::Return => v(VK_RETURN),
        Key::Tab => v(VK_TAB),
        Key::Space => v(VK_SPACE),
        Key::Escape => v(VK_ESCAPE),
        Key::Backspace => v(VK_BACK),
        Key::Delete => x(VK_DELETE),
        Key::Up => x(VK_UP),
        Key::Down => x(VK_DOWN),
        Key::Left => x(VK_LEFT),
        Key::Right => x(VK_RIGHT),
        Key::Home => x(VK_HOME),
        Key::End => x(VK_END),
        Key::PageUp => x(VK_PRIOR),
        Key::PageDown => x(VK_NEXT),
        Key::Insert => x(VK_INSERT),
        Key::CapsLock => v(VK_CAPITAL),
        Key::Menu => x(VK_APPS),
        Key::PrintScreen => x(VK_SNAPSHOT),
        Key::WinAlone => x(VK_LWIN),
        Key::F(n) => v(VIRTUAL_KEY(VK_F1.0 + (n as u16 - 1))),
        Key::Char(c) => {
            let r = unsafe { VkKeyScanW(c as u16) };
            if r == -1 {
                return None;
            }
            let vk = VIRTUAL_KEY((r as u16) & 0xff);
            let needs_shift = (r as u16 >> 8) & 1 == 1;
            Some((vk, false, needs_shift))
        }
    }
}

pub fn press(combo: &Combo) -> DResult<()> {
    let (vk, extended, needs_shift) = vk_of(combo.key).ok_or_else(|| bad("that key is not on this keyboard layout"))?;
    let m = combo.mods;
    let mut mods: Vec<(VIRTUAL_KEY, bool)> = Vec::new();
    if m.ctrl {
        mods.push((VK_CONTROL, false));
    }
    if m.alt {
        mods.push((VK_MENU, false));
    }
    if m.shift || needs_shift {
        mods.push((VK_SHIFT, false));
    }
    if m.win {
        mods.push((VK_LWIN, true));
    }
    let mut seq: Vec<INPUT> = mods.iter().map(|&(k, e)| key(k, false, e)).collect();
    seq.push(key(vk, false, extended));
    seq.push(key(vk, true, extended));
    seq.extend(mods.iter().rev().map(|&(k, e)| key(k, true, e)));
    send(&seq);
    Ok(())
}

pub fn keys_cmd(p: &P) -> DResult<Value> {
    super::system::refuse_on_secure_desktop()?;
    check_foreground()?;
    let combo = keys::parse(p.str("combo")?).map_err(bad)?;
    let repeat = p.opt_i64("repeat").unwrap_or(1).clamp(1, 50);
    for i in 0..repeat {
        if i > 0 {
            std::thread::sleep(Duration::from_millis(30));
        }
        press(&combo)?;
    }
    Ok(ok())
}

pub fn type_keys(text: &str) {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut batch: Vec<INPUT> = Vec::new();
    for (i, &u) in units.iter().enumerate() {
        match u {
            0x0a => {
                // "\r\n" is one line break.
                if i > 0 && units[i - 1] == 0x0d {
                    continue;
                }
                batch.push(key(VK_RETURN, false, false));
                batch.push(key(VK_RETURN, true, false));
            }
            0x0d => {
                batch.push(key(VK_RETURN, false, false));
                batch.push(key(VK_RETURN, true, false));
            }
            0x09 => {
                batch.push(key(VK_TAB, false, false));
                batch.push(key(VK_TAB, true, false));
            }
            _ => {
                batch.push(unicode(u, false));
                batch.push(unicode(u, true));
            }
        }
        if batch.len() >= 40 {
            send(&batch);
            batch.clear();
            std::thread::sleep(Duration::from_millis(8));
        }
    }
    send(&batch);
}

pub fn paste(text: &str) -> DResult<()> {
    let saved = clipboard_get();
    clipboard_set(text)?;
    std::thread::sleep(Duration::from_millis(40));
    press(&Combo { mods: keys::Mods { ctrl: true, ..Default::default() }, key: Key::Char('v') })?;
    std::thread::sleep(Duration::from_millis(350));
    match saved {
        Some(s) => {
            let _ = clipboard_set(&s);
        }
        None => clipboard_clear(),
    }
    Ok(())
}

pub fn type_cmd(p: &P) -> DResult<Value> {
    super::system::refuse_on_secure_desktop()?;
    check_foreground()?;
    let text = p.str("text")?;
    let method = match p.opt_str("method").unwrap_or("auto") {
        "paste" => "paste",
        "keys" => "keys",
        _ if text.chars().count() > 300 => "paste",
        _ => "keys",
    };
    if method == "paste" {
        paste(text)?;
    } else {
        type_keys(text);
    }
    Ok(json!({ "ok": true, "method": method }))
}

// ── Mouse ───────────────────────────────────────────────────────────────────

pub fn move_to(x: i32, y: i32) {
    unsafe {
        let _ = SetCursorPos(x, y);
    }
    // A zero-length move makes apps see hover at the new position.
    send(&[mouse(MOUSEEVENTF_MOVE, 0)]);
}

fn cursor() -> POINT {
    let mut p = POINT::default();
    unsafe {
        let _ = GetCursorPos(&mut p);
    }
    p
}

fn buttons(button: &str) -> DResult<(MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS)> {
    Ok(match button {
        "left" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        other => return Err(bad(format!("unknown button '{other}'"))),
    })
}

fn hold_mods(mods: &[String], up: bool) {
    let mut seq = Vec::new();
    for m in mods {
        let k = match m.as_str() {
            "cmd" | "ctrl" => Some((VK_CONTROL, false)),
            "shift" => Some((VK_SHIFT, false)),
            "alt" => Some((VK_MENU, false)),
            _ => None,
        };
        if let Some((k, e)) = k {
            seq.push(key(k, up, e));
        }
    }
    if up {
        seq.reverse();
    }
    send(&seq);
}

pub fn click(x: i32, y: i32, button: &str, count: i64, mods: &[String]) -> DResult<()> {
    let (down, up) = buttons(button)?;
    move_to(x, y);
    std::thread::sleep(Duration::from_millis(25));
    hold_mods(mods, false);
    let gap = (unsafe { GetDoubleClickTime() } as u64 / 4).clamp(30, 120);
    for i in 0..count.clamp(1, 3) {
        if i > 0 {
            std::thread::sleep(Duration::from_millis(gap));
        }
        send(&[mouse(down, 0), mouse(up, 0)]);
    }
    hold_mods(mods, true);
    Ok(())
}

pub fn click_cmd(p: &P) -> DResult<Value> {
    super::system::refuse_on_secure_desktop()?;
    let (x, y) = p.point()?;
    check_point(x, y)?;
    click(x, y, p.opt_str("button").unwrap_or("left"), p.opt_i64("count").unwrap_or(1), &p.strings("modifiers"))?;
    Ok(ok())
}

pub fn move_cmd(p: &P) -> DResult<Value> {
    let (x, y) = p.point()?;
    move_to(x, y);
    Ok(ok())
}

pub fn drag_cmd(p: &P) -> DResult<Value> {
    super::system::refuse_on_secure_desktop()?;
    let from = p.0.get("from").ok_or_else(|| bad("missing 'from'"))?;
    let to = p.0.get("to").ok_or_else(|| bad("missing 'to'"))?;
    let (fx, fy) = P(from).point()?;
    let (tx, ty) = P(to).point()?;
    check_point(fx, fy)?;
    check_point(tx, ty)?;
    let steps = p.opt_i64("steps").unwrap_or(12).clamp(2, 100);
    let mods = p.strings("modifiers");
    move_to(fx, fy);
    std::thread::sleep(Duration::from_millis(40));
    hold_mods(&mods, false);
    send(&[mouse(MOUSEEVENTF_LEFTDOWN, 0)]);
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        move_to(fx + ((tx - fx) as f64 * t).round() as i32, fy + ((ty - fy) as f64 * t).round() as i32);
        std::thread::sleep(Duration::from_millis(15));
    }
    send(&[mouse(MOUSEEVENTF_LEFTUP, 0)]);
    hold_mods(&mods, true);
    Ok(ok())
}

/// Wheel scroll at a point, in lines (3 lines per notch); positive dy scrolls down, positive dx right.
pub fn scroll_lines(x: i32, y: i32, dx: i64, dy: i64) {
    let saved = cursor();
    move_to(x, y);
    std::thread::sleep(Duration::from_millis(30));
    let mut ry = -dy * 40;
    let mut rx = dx * 40;
    while ry != 0 || rx != 0 {
        let sy = ry.clamp(-360, 360);
        let sx = rx.clamp(-360, 360);
        let mut seq = Vec::new();
        if sy != 0 {
            seq.push(mouse(MOUSEEVENTF_WHEEL, sy as i32));
        }
        if sx != 0 {
            seq.push(mouse(MOUSEEVENTF_HWHEEL, sx as i32));
        }
        send(&seq);
        ry -= sy;
        rx -= sx;
        std::thread::sleep(Duration::from_millis(16));
    }
    unsafe {
        let _ = SetCursorPos(saved.x, saved.y);
    }
}

pub fn scroll_cmd(p: &P) -> DResult<Value> {
    let (x, y) = p.point()?;
    check_point(x, y)?;
    let dx = p.opt_i64("dx").unwrap_or(0).clamp(-300, 300);
    let dy = p.opt_i64("dy").unwrap_or(0).clamp(-300, 300);
    scroll_lines(x, y, dx, dy);
    Ok(ok())
}

/// Leaves no modifier or button held (end of a task, or core went away).
pub fn release_all() {
    let mut seq = Vec::new();
    for (vk, ext) in [(VK_LCONTROL, false), (VK_RCONTROL, true), (VK_LSHIFT, false), (VK_RSHIFT, false), (VK_LMENU, false), (VK_RMENU, true), (VK_LWIN, true), (VK_RWIN, true)] {
        if unsafe { GetAsyncKeyState(vk.0 as i32) } as u16 & 0x8000 != 0 {
            seq.push(key(vk, true, ext));
        }
    }
    for (vk, up) in [(VK_LBUTTON, MOUSEEVENTF_LEFTUP), (VK_RBUTTON, MOUSEEVENTF_RIGHTUP), (VK_MBUTTON, MOUSEEVENTF_MIDDLEUP)] {
        if unsafe { GetAsyncKeyState(vk.0 as i32) } as u16 & 0x8000 != 0 {
            seq.push(mouse(up, 0));
        }
    }
    send(&seq);
}

// ── Clipboard ───────────────────────────────────────────────────────────────

struct Clip;
impl Clip {
    fn open() -> DResult<Clip> {
        for _ in 0..20 {
            if unsafe { OpenClipboard(None) }.is_ok() {
                return Ok(Clip);
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        Err(err("failed", "the clipboard is busy"))
    }
}
impl Drop for Clip {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

pub fn clipboard_get() -> Option<String> {
    unsafe {
        if IsClipboardFormatAvailable(CF_UNICODETEXT).is_err() {
            return None;
        }
        let _c = Clip::open().ok()?;
        let h = GetClipboardData(CF_UNICODETEXT).ok()?;
        let g = HGLOBAL(h.0);
        let p = GlobalLock(g) as *const u16;
        if p.is_null() {
            return None;
        }
        let mut n = 0usize;
        while *p.add(n) != 0 {
            n += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(p, n));
        let _ = GlobalUnlock(g);
        Some(s)
    }
}

fn global_from(bytes: &[u8]) -> DResult<HGLOBAL> {
    unsafe {
        let g = GlobalAlloc(GMEM_MOVEABLE, bytes.len().max(1)).map_err(|_| err("failed", "out of memory"))?;
        let p = GlobalLock(g) as *mut u8;
        if p.is_null() {
            return Err(err("failed", "could not lock clipboard memory"));
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
        let _ = GlobalUnlock(g);
        Ok(g)
    }
}

pub fn clipboard_set(text: &str) -> DResult<()> {
    let units: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes: Vec<u8> = units.iter().flat_map(|u| u.to_le_bytes()).collect();
    let _c = Clip::open()?;
    unsafe {
        let _ = EmptyClipboard();
        let g = global_from(&bytes)?;
        SetClipboardData(CF_UNICODETEXT, Some(HANDLE(g.0))).map_err(|_| err("failed", "could not set the clipboard"))?;
        // Keep Wayward's text out of clipboard history and cloud clipboard.
        for (name, value) in [("ExcludeClipboardContentFromMonitorProcessing", 0u32), ("CanIncludeInClipboardHistory", 0), ("CanUploadToCloudClipboard", 0)] {
            let w = wide(name);
            let fmt = RegisterClipboardFormatW(PCWSTR(w.as_ptr()));
            if fmt != 0 {
                if let Ok(g) = global_from(&value.to_le_bytes()) {
                    let _ = SetClipboardData(fmt, Some(HANDLE(g.0)));
                }
            }
        }
    }
    Ok(())
}

fn clipboard_clear() {
    if let Ok(_c) = Clip::open() {
        unsafe {
            let _ = EmptyClipboard();
        }
    }
}
