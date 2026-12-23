// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! The Windows runtime: stdio loop, dispatch and shared helpers.

mod apps;
mod events;
mod input;
mod say;
pub use say::run as say;
mod screen;
mod system;
mod uia;
mod util;

use serde_json::{json, Map, Value};
use std::io::{BufRead, Write};
use std::panic::AssertUnwindSafe;
use std::sync::{Mutex, OnceLock};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};

pub const PROTOCOL: i64 = 1;

/// A protocol error: `code` is one of DriverErrorCode in packages/protocol/src/driver.ts.
#[derive(Debug)]
pub struct DErr {
    pub code: &'static str,
    pub message: String,
}
pub type DResult<T> = Result<T, DErr>;

pub fn err(code: &'static str, message: impl Into<String>) -> DErr {
    DErr { code, message: message.into() }
}
pub fn bad(message: impl Into<String>) -> DErr {
    err("bad_request", message)
}
pub fn failed(message: impl Into<String>) -> DErr {
    err("failed", message)
}

impl From<windows::core::Error> for DErr {
    fn from(e: windows::core::Error) -> Self {
        let code = e.code().0 as u32;
        match code {
            // UIA_E_ELEMENTNOTAVAILABLE, UIA_E_ELEMENTNOTENABLED
            0x8004_0201 => err("stale", "the element is gone; observe again"),
            0x8004_0200 => err("failed", "the element is disabled"),
            // UIA_E_TIMEOUT
            0x8013_1505 => err("timeout", "the app did not answer in time"),
            // E_ACCESSDENIED
            0x8007_0005 => err("not_permitted", "Windows denied access (the app may run as administrator)"),
            _ => failed(format!("{} (0x{code:08x})", e.message())),
        }
    }
}

// ── Output ──────────────────────────────────────────────────────────────────

static OUT: OnceLock<Mutex<std::io::Stdout>> = OnceLock::new();

pub fn send(v: &Value) {
    let out = OUT.get_or_init(|| Mutex::new(std::io::stdout()));
    let mut o = out.lock().unwrap_or_else(|p| p.into_inner());
    let _ = writeln!(o, "{v}");
    let _ = o.flush();
}

pub fn emit(event: &str, data: Value) {
    send(&json!({ "event": event, "data": data }));
}

// ── Params ──────────────────────────────────────────────────────────────────

pub struct P<'a>(pub &'a Value);

impl<'a> P<'a> {
    pub fn opt_str(&self, k: &str) -> Option<&'a str> {
        self.0.get(k).and_then(Value::as_str)
    }
    pub fn str(&self, k: &str) -> DResult<&'a str> {
        self.opt_str(k).ok_or_else(|| bad(format!("missing '{k}'")))
    }
    pub fn opt_f64(&self, k: &str) -> Option<f64> {
        self.0.get(k).and_then(Value::as_f64)
    }
    pub fn f64(&self, k: &str) -> DResult<f64> {
        self.opt_f64(k).ok_or_else(|| bad(format!("missing '{k}'")))
    }
    pub fn opt_i64(&self, k: &str) -> Option<i64> {
        self.opt_f64(k).map(|f| f.round() as i64)
    }
    pub fn i64(&self, k: &str) -> DResult<i64> {
        self.opt_i64(k).ok_or_else(|| bad(format!("missing '{k}'")))
    }
    pub fn opt_bool(&self, k: &str) -> Option<bool> {
        self.0.get(k).and_then(Value::as_bool)
    }
    pub fn strings(&self, k: &str) -> Vec<String> {
        self.0
            .get(k)
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
            .unwrap_or_default()
    }
    pub fn point(&self) -> DResult<(i32, i32)> {
        Ok((self.f64("x")?.round() as i32, self.f64("y")?.round() as i32))
    }
}

pub fn ok() -> Value {
    json!({ "ok": true })
}

// ── Driver ──────────────────────────────────────────────────────────────────

pub struct Driver {
    uia: uia::Uia,
    events: events::Events,
    task: Option<String>,
}

impl Driver {
    fn dispatch(&mut self, method: &str, p: &Value) -> DResult<Value> {
        let p = P(p);
        match method {
            "hello" => {
                let client_protocol = p.opt_i64("protocol").unwrap_or(PROTOCOL);
                if client_protocol != PROTOCOL {
                    return Err(bad(format!("protocol {client_protocol} is not supported (driver speaks {PROTOCOL})")));
                }
                Ok(json!({
                    "protocol": PROTOCOL,
                    "version": env!("CARGO_PKG_VERSION"),
                    "pid": std::process::id(),
                    "platform": "windows",
                    "permissions": system::permissions(),
                    "system": system::info(),
                }))
            }
            "permissions.status" => Ok(system::permissions()),
            "permissions.request" | "permissions.open" => Ok(json!({ "opened": system::open_permission(p.opt_str("kind").unwrap_or("")) })),
            "system.info" => Ok(system::info()),

            "apps.list" => Ok(Value::Array(apps::list())),
            "apps.installed" => apps::installed().map(Value::Array),
            "apps.frontmost" => Ok(apps::frontmost().unwrap_or(Value::Null)),
            "apps.activate" => apps::activate_app(p.opt_str("bundleId"), p.opt_i64("pid").map(|v| v as u32)).map(|_| ok()),
            "apps.open" => apps::open(p.str("bundleId")?, p.opt_i64("timeoutMs").unwrap_or(15_000).clamp(500, 60_000) as u64),
            "apps.openURL" => apps::open_url(p.str("url")?, &p.strings("allowedSchemes")).map(|_| ok()),

            "ax.snapshot" => self.uia.snapshot(&p),
            "ax.find" => self.uia.find(&p),
            "ax.elementAt" => self.uia.element_at(&p),
            "ax.perform" => self.uia.perform(&p),
            "ax.setValue" => self.uia.set_value(&p),
            "ax.focus" => self.uia.focus(&p),
            "ax.select" => self.uia.select(&p),
            "ax.showMenu" => self.uia.show_menu(&p),
            "ax.menu" => self.uia.menu(&p),
            "ax.scroll" => self.uia.scroll(&p),

            "input.click" => input::click_cmd(&p),
            "input.move" => input::move_cmd(&p),
            "input.drag" => input::drag_cmd(&p),
            "input.scroll" => input::scroll_cmd(&p),
            "input.keys" => input::keys_cmd(&p),
            "input.type" => input::type_cmd(&p),

            "screen.displays" => Ok(Value::Array(screen::displays())),
            "screen.capture" => screen::capture(&p),
            "screen.settle" => self.uia.settle(&p),

            "hotkeys.register" => self.events.register_hotkey(p.str("id")?, p.str("combo")?).map(|_| ok()),
            "hotkeys.unregister" => {
                self.events.unregister_hotkey(p.str("id")?);
                Ok(ok())
            }

            "task.begin" => {
                self.task = Some(p.str("taskId")?.to_string());
                self.events.set_watch(true);
                Ok(ok())
            }
            "task.end" => {
                self.task = None;
                self.events.set_watch(false);
                input::release_all();
                Ok(ok())
            }

            "clipboard.get" => Ok(json!({ "text": input::clipboard_get() })),
            "clipboard.set" => input::clipboard_set(p.str("text")?).map(|_| ok()),

            "script.list" => Ok(json!([])),
            "script.run" => Err(bad("scripts are not available on Windows yet")),

            "secure.status" => Ok(json!({ "secureInput": system::secure_desktop(), "pid": Value::Null })),

            other => Err(bad(format!("unknown method '{other}'"))),
        }
    }
}

pub fn run() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let uia = match uia::Uia::new() {
        Ok(u) => u,
        Err(e) => {
            eprintln!("wayward-driver: UI Automation is unavailable: {}", e.message);
            std::process::exit(3);
        }
    };
    let mut driver = Driver { uia, events: events::Events::start(), task: None };
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(&line) else {
            eprintln!("wayward-driver: ignoring non-JSON line");
            continue;
        };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let method = req.get("method").and_then(Value::as_str).unwrap_or("").to_string();
        let params = req.get("params").cloned().unwrap_or_else(|| Value::Object(Map::new()));
        let outcome = std::panic::catch_unwind(AssertUnwindSafe(|| driver.dispatch(&method, &params)));
        let response = match outcome {
            Ok(Ok(result)) => json!({ "id": id, "result": result }),
            Ok(Err(e)) => json!({ "id": id, "error": { "code": e.code, "message": e.message } }),
            Err(_) => json!({ "id": id, "error": { "code": "failed", "message": format!("{method} failed inside the driver") } }),
        };
        send(&response);
    }
    // core went away: leave no key or button held down.
    input::release_all();
}
