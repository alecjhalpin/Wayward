// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! A thread with a message loop for global hotkeys, foreground changes and, during a
//! task, the user-activity watch (low-level hooks that ignore injected input).

use super::apps;
use super::input::{vk_of, TAG};
use super::{bad, emit, failed, DResult};
use crate::keys;
use serde_json::json;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

enum Cmd {
    Register { id: String, mods: HOT_KEY_MODIFIERS, vk: u32, reply: Sender<Result<(), String>> },
    Unregister(String),
    Watch(bool),
}

const WM_WAYWARD: u32 = WM_APP + 1;

pub struct Events {
    thread_id: u32,
    tx: Sender<Cmd>,
}

impl Events {
    pub fn start() -> Events {
        let (tx, rx) = channel();
        let (tid_tx, tid_rx) = channel();
        std::thread::Builder::new()
            .name("events".into())
            .spawn(move || run(rx, tid_tx))
            .expect("events thread");
        let thread_id = tid_rx.recv().unwrap_or(0);
        Events { thread_id, tx }
    }

    fn post(&self, cmd: Cmd) {
        let _ = self.tx.send(cmd);
        unsafe {
            let _ = PostThreadMessageW(self.thread_id, WM_WAYWARD, WPARAM(0), LPARAM(0));
        }
    }

    pub fn register_hotkey(&self, id: &str, combo: &str) -> DResult<()> {
        let c = keys::parse(combo).map_err(bad)?;
        let (vk, _, _) = vk_of(c.key).ok_or_else(|| bad(format!("“{combo}” is not on this keyboard layout")))?;
        let mut mods = MOD_NOREPEAT;
        if c.mods.ctrl {
            mods |= MOD_CONTROL;
        }
        if c.mods.alt {
            mods |= MOD_ALT;
        }
        if c.mods.shift {
            mods |= MOD_SHIFT;
        }
        if c.mods.win {
            mods |= MOD_WIN;
        }
        let (reply, rx) = channel();
        self.post(Cmd::Register { id: id.to_string(), mods, vk: vk.0 as u32, reply });
        match rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => Err(failed(e)),
            Err(_) => Err(failed("the hotkey thread did not answer")),
        }
    }

    pub fn unregister_hotkey(&self, id: &str) {
        self.post(Cmd::Unregister(id.to_string()));
    }

    pub fn set_watch(&self, on: bool) {
        self.post(Cmd::Watch(on));
    }
}

thread_local! {
    static KB_HOOK: Cell<HHOOK> = Cell::new(HHOOK::default());
    static MS_HOOK: Cell<HHOOK> = Cell::new(HHOOK::default());
    static LAST_FG: Cell<u32> = const { Cell::new(0) };
    static HOTKEYS: RefCell<HashMap<i32, (String, u32)>> = RefCell::new(HashMap::new());
}

static LAST_ACTIVITY_MS: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Reports real user input, at most four times a second, off the hook thread.
fn activity(kind: &'static str) {
    let now = now_ms();
    let last = LAST_ACTIVITY_MS.load(Ordering::Relaxed);
    if now.saturating_sub(last) < 250 {
        return;
    }
    LAST_ACTIVITY_MS.store(now, Ordering::Relaxed);
    std::thread::spawn(move || emit("userActivity", json!({ "kind": kind })));
}

unsafe extern "system" fn ll_keyboard(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 {
        let k = &*(l.0 as *const KBDLLHOOKSTRUCT);
        let msg = w.0 as u32;
        if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) && k.flags.0 & LLKHF_INJECTED.0 == 0 && k.dwExtraInfo != TAG {
            activity("key");
        }
    }
    CallNextHookEx(None, code, w, l)
}

unsafe extern "system" fn ll_mouse(code: i32, w: WPARAM, l: LPARAM) -> LRESULT {
    if code >= 0 {
        let m = &*(l.0 as *const MSLLHOOKSTRUCT);
        if m.flags & 1 == 0 && m.dwExtraInfo != TAG {
            match w.0 as u32 {
                WM_MOUSEWHEEL | WM_MOUSEHWHEEL => activity("scroll"),
                WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN => activity("mouse"),
                _ => {}
            }
        }
    }
    CallNextHookEx(None, code, w, l)
}

unsafe extern "system" fn on_foreground(_: HWINEVENTHOOK, _: u32, hwnd: HWND, id_object: i32, _: i32, _: u32, _: u32) {
    if hwnd.0.is_null() || id_object != 0 {
        return;
    }
    let root = GetAncestor(hwnd, GA_ROOTOWNER);
    let h = if root.0.is_null() { hwnd } else { root };
    let app = apps::app_of(h);
    if LAST_FG.with(|c| c.replace(app.pid)) == app.pid {
        return;
    }
    emit("appActivated", apps::info_json(&app, true, false));
}

fn set_watch(on: bool) {
    unsafe {
        let kb = KB_HOOK.with(Cell::get);
        let ms = MS_HOOK.with(Cell::get);
        if on && kb.0.is_null() {
            if let Ok(h) = SetWindowsHookExW(WH_KEYBOARD_LL, Some(ll_keyboard), None, 0) {
                KB_HOOK.with(|c| c.set(h));
            }
            if let Ok(h) = SetWindowsHookExW(WH_MOUSE_LL, Some(ll_mouse), None, 0) {
                MS_HOOK.with(|c| c.set(h));
            }
        } else if !on && !kb.0.is_null() {
            let _ = UnhookWindowsHookEx(kb);
            if !ms.0.is_null() {
                let _ = UnhookWindowsHookEx(ms);
            }
            KB_HOOK.with(|c| c.set(HHOOK::default()));
            MS_HOOK.with(|c| c.set(HHOOK::default()));
        }
    }
}

fn handle(cmd: Cmd, next_id: &mut i32) {
    match cmd {
        Cmd::Register { id, mods, vk, reply } => {
            // Replace an earlier registration under the same id.
            let old = HOTKEYS.with(|h| h.borrow().iter().find(|(_, (name, _))| *name == id).map(|(k, _)| *k));
            if let Some(k) = old {
                unsafe {
                    let _ = UnregisterHotKey(None, k);
                }
                HOTKEYS.with(|h| h.borrow_mut().remove(&k));
            }
            *next_id += 1;
            let k = *next_id;
            let r = unsafe { RegisterHotKey(None, k, mods, vk) };
            if r.is_ok() {
                HOTKEYS.with(|h| h.borrow_mut().insert(k, (id, vk)));
                let _ = reply.send(Ok(()));
            } else {
                let _ = reply.send(Err("that shortcut is taken by another app".into()));
            }
        }
        Cmd::Unregister(id) => {
            let old = HOTKEYS.with(|h| h.borrow().iter().find(|(_, (name, _))| *name == id).map(|(k, _)| *k));
            if let Some(k) = old {
                unsafe {
                    let _ = UnregisterHotKey(None, k);
                }
                HOTKEYS.with(|h| h.borrow_mut().remove(&k));
            }
        }
        Cmd::Watch(on) => set_watch(on),
    }
}

fn run(rx: Receiver<Cmd>, tid_tx: Sender<u32>) {
    unsafe {
        let mut msg = MSG::default();
        // Creates this thread's message queue before anyone posts to it.
        let _ = PeekMessageW(&mut msg, None, WM_USER, WM_USER, PM_NOREMOVE);
        let _ = tid_tx.send(GetCurrentThreadId());
        let _hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, None, Some(on_foreground), 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        let mut next_id = 0x4000;
        loop {
            let r = GetMessageW(&mut msg, None, 0, 0);
            if r.0 <= 0 {
                break;
            }
            match msg.message {
                WM_WAYWARD => {
                    while let Ok(cmd) = rx.try_recv() {
                        handle(cmd, &mut next_id);
                    }
                }
                WM_HOTKEY => {
                    let k = msg.wParam.0 as i32;
                    if let Some((id, vk)) = HOTKEYS.with(|h| h.borrow().get(&k).cloned()) {
                        emit("hotkey", json!({ "id": id, "phase": "down" }));
                        // RegisterHotKey reports only the press; watch for the release.
                        std::thread::spawn(move || {
                            let start = Instant::now();
                            while start.elapsed() < Duration::from_secs(60) {
                                if GetAsyncKeyState(vk as i32) as u16 & 0x8000 == 0 {
                                    break;
                                }
                                std::thread::sleep(Duration::from_millis(20));
                            }
                            emit("hotkey", json!({ "id": id, "phase": "up" }));
                        });
                    }
                }
                _ => {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }
    }
}
