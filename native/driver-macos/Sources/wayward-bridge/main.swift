// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import Foundation
import WaywardXPC
import ServiceManagement

// wayward-bridge: relays newline-delimited JSON between stdin/stdout and the WaywardDriver XPC service.
//
//   wayward-bridge                  relay mode (each stdin line → driver; each reply/event → one stdout line)
//   wayward-bridge register         SMAppService.agent(plistName: "com.wayward.driver.plist").register()
//   wayward-bridge unregister
//   wayward-bridge status           notRegistered | enabled | requiresApproval | notFound
//   wayward-bridge open-settings    opens System Settings › Login Items
//   wayward-bridge --version

signal(SIGPIPE, SIG_IGN)

let out = LineWriter()
let plistName = "com.wayward.driver.plist"

func statusName(_ s: SMAppService.Status) -> String {
    switch s {
    case .notRegistered: return "notRegistered"
    case .enabled: return "enabled"
    case .requiresApproval: return "requiresApproval"
    case .notFound: return "notFound"
    @unknown default: return "unknown"
    }
}

func printJSON(_ obj: [String: Any]) {
    out.write(json: obj)
}

let args = Array(CommandLine.arguments.dropFirst())

if let cmd = args.first {
    switch cmd {
    case "--version", "-v", "version":
        print("wayward-bridge \(WaywardIdentity.version) (protocol \(WaywardIdentity.protocolVersion))")
        exit(0)
    case "--help", "-h", "help":
        print("""
        usage: wayward-bridge [register | unregister | status | open-settings | --version]
          (no args)  relay JSON lines between stdin/stdout and the \(WaywardIdentity.machService) XPC service
        """)
        exit(0)
    case "register", "unregister", "status", "open-settings":
        let service = SMAppService.agent(plistName: plistName)
        var result: [String: Any] = ["bundle": Bundle.main.bundlePath]
        var failed = false
        do {
            switch cmd {
            case "register":
                try service.register()
            case "unregister":
                // unregister() is async-safe to call synchronously via the completion-handler variant.
                let sem = DispatchSemaphore(value: 0)
                var err: Error?
                service.unregister { e in
                    err = e
                    sem.signal()
                }
                _ = sem.wait(timeout: .now() + 10)
                if let err { throw err }
            case "open-settings":
                SMAppService.openSystemSettingsLoginItems()
            default:
                break
            }
        } catch {
            failed = true
            result["error"] = (error as NSError).localizedDescription
            result["errorCode"] = (error as NSError).code
        }
        result["status"] = statusName(service.status)
        result["ok"] = !failed
        printJSON(result)
        exit(failed ? 1 : 0)
    default:
        FileHandle.standardError.write(Data("wayward-bridge: unknown command '\(cmd)'\n".utf8))
        exit(64)
    }
}

// MARK: Relay

final class EventSink: NSObject, WaywardClientXPCProtocol {
    func event(_ data: Data) { out.write(data) }
}

let failLock = NSLock()
var hasFailed = false

/// Reports a connection failure once as `{"event":"bridge.error",...}` and exits non-zero.
func fail(_ message: String, code: Int32 = 2) -> Never {
    failLock.lock()
    if !hasFailed {
        hasFailed = true
        printJSON(["event": "bridge.error", "data": ["message": message]])
    }
    failLock.unlock()
    exit(code)
}

let pin = CodeSigning.shouldPinPeer()
let connection = NSXPCConnection(machServiceName: WaywardIdentity.machService, options: [])
connection.remoteObjectInterface = NSXPCInterface(with: WaywardDriverXPCProtocol.self)
connection.exportedInterface = NSXPCInterface(with: WaywardClientXPCProtocol.self)
connection.exportedObject = EventSink()
if pin.pin {
    // Only talk to a driver signed by Wayward's team.
    connection.setCodeSigningRequirement(WaywardIdentity.peerRequirement)
} else {
    FileHandle.standardError.write(Data("wayward-bridge: \(pin.reason)\n".utf8))
}

let stdinClosed = NSLock()
var inputDone = false
connection.invalidationHandler = {
    stdinClosed.lock()
    let done = inputDone
    stdinClosed.unlock()
    if done { exit(0) }
    fail("connection to \(WaywardIdentity.machService) invalidated: the driver is not running or not registered, or its code signature was rejected")
}
connection.interruptionHandler = {
    fail("connection to \(WaywardIdentity.machService) interrupted: the driver exited")
}
connection.resume()

func proxy() -> WaywardDriverXPCProtocol {
    let p = connection.remoteObjectProxyWithErrorHandler { error in
        fail("XPC error: \((error as NSError).localizedDescription)")
    }
    guard let typed = p as? WaywardDriverXPCProtocol else { fail("XPC proxy has the wrong type") }
    return typed
}

// Probe the driver before relaying so failures surface immediately, not on the first request.
let probe = DispatchSemaphore(value: 0)
proxy().call(Data(#"{"id":"__bridge_ping","method":"bridge.ping","params":{}}"#.utf8)) { _ in probe.signal() }
if probe.wait(timeout: .now() + 10) == .timedOut {
    fail("the driver did not answer within 10 s")
}

let pending = DispatchGroup()
Thread.detachNewThread {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { continue }
        pending.enter()
        proxy().call(Data(trimmed.utf8)) { reply in
            out.write(reply)
            pending.leave()
        }
    }
    // stdin closed: let in-flight requests finish, then exit (the driver's dead-man switch handles the rest).
    _ = pending.wait(timeout: .now() + 60)
    stdinClosed.lock()
    inputDone = true
    stdinClosed.unlock()
    exit(0)
}

dispatchMain()
