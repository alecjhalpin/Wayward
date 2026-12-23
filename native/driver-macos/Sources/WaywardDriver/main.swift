// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import Foundation
import WaywardDriverKit
import WaywardXPC

// WaywardDriver: the signed launchd agent that holds Accessibility / Screen Recording grants.
//   WaywardDriver            run as the launchd agent hosting the com.wayward.driver Mach service
//   WaywardDriver --stdio    development: JSON lines on stdin/stdout, no XPC
//   WaywardDriver --version

let args = CommandLine.arguments.dropFirst()

if args.contains("--version") || args.contains("-v") {
    print("WaywardDriver \(WaywardIdentity.version) (protocol \(WaywardIdentity.protocolVersion))")
    exit(0)
}
if args.contains("--help") || args.contains("-h") {
    print("""
    usage: WaywardDriver [--stdio | --version]
      (no args)  run as the launchd agent serving the \(WaywardIdentity.machService) Mach service
      --stdio    development mode: newline-delimited JSON on stdin/stdout
    """)
    exit(0)
}

// Internal: a fresh process's view of the Screen Recording grant. The running driver
// caches its own answer until it restarts, so it asks a child (same TCC identity).
// Kept for a driver from an older version that runs this binary after an update.
if args.contains("--preflight-screen") {
    print(CGPreflightScreenCaptureAccess() ? "1" : "0")
    exit(0)
}
// Internal: the same for both cached grants (see Permissions in WaywardDriverKit).
if args.contains("--preflight") {
    print(Permissions.preflightLine())
    exit(0)
}

// A closed pipe must not kill us mid-cleanup.
signal(SIGPIPE, SIG_IGN)

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

Driver.shared.bootstrap()

if args.contains("--stdio") {
    // Nothing restarts a stdio driver, so stale grants are reported but never fixed by exiting.
    Permissions.canRestart = false
    StdioService.shared.start()
} else {
    XPCService.shared.start()
}

// SIGTERM (launchctl bootout / logout) and SIGINT: restore AX flags and release input first.
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT, SIGHUP] {
    signal(sig, SIG_IGN)
    let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    src.setEventHandler { Driver.shared.shutdown(then: 0) }
    src.resume()
    signalSources.append(src)
}

app.run()
