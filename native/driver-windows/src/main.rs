// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
//! WaywardDriver for Windows.
//!
//! Speaks Wayward's driver protocol (packages/protocol/src/driver.ts) as JSON lines over
//! stdio: core spawns `wayward-driver.exe --stdio`. Windows has no TCC, so unlike macOS
//! there is no launchd agent or XPC: the process that core starts is the one that acts.
//! No network code.

mod floor;
mod fp;
mod keys;

#[cfg(windows)]
mod win;

fn main() {
    #[cfg(windows)]
    {
        let args: Vec<String> = std::env::args().skip(1).collect();
        if args.first().map(String::as_str) == Some("--say") {
            std::process::exit(win::say(&args[1..]));
        }
        win::run();
    }
    #[cfg(not(windows))]
    {
        eprintln!("wayward-driver runs on Windows; on macOS, Wayward uses WaywardDriver (native/driver-macos).");
        std::process::exit(2);
    }
}
