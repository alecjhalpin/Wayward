// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import Foundation
import WaywardXPC

// MARK: XPC

/// Exported object for one XPC client connection.
final class XPCSession: NSObject, WaywardDriverXPCProtocol, ClientTransport {
    weak var connection: NSXPCConnection?
    var clientId = 0
    let transportName = "xpc"

    func call(_ request: Data, reply: @escaping (Data) -> Void) {
        Driver.shared.handle(request, client: clientId, reply: reply)
    }

    func sendEvent(_ data: Data) {
        guard let conn = connection else { return }
        let proxy = conn.remoteObjectProxyWithErrorHandler { _ in } as? WaywardClientXPCProtocol
        proxy?.event(data)
    }
}

/// Hosts the Mach service `com.wayward.driver` with the peer pinned to Wayward's team.
public final class XPCService: NSObject, NSXPCListenerDelegate {
    public static let shared = XPCService()
    private var listener: NSXPCListener?
    private var pinPeers = true

    public func start() {
        let pin = CodeSigning.shouldPinPeer()
        pinPeers = pin.pin
        if !pin.pin { Log.xpc.fault("XPC peer pinning DISABLED: \(pin.reason, privacy: .public)") }
        let l = NSXPCListener(machServiceName: WaywardIdentity.machService)
        l.delegate = self
        l.resume()
        listener = l
        Log.xpc.notice("listening on \(WaywardIdentity.machService, privacy: .public)")
    }

    public func listener(_ listener: NSXPCListener, shouldAcceptNewConnection conn: NSXPCConnection) -> Bool {
        if pinPeers {
            // Messages from a peer that doesn't satisfy the requirement invalidate the connection.
            conn.setCodeSigningRequirement(WaywardIdentity.peerRequirement)
        }
        let session = XPCSession()
        session.connection = conn
        conn.exportedInterface = NSXPCInterface(with: WaywardDriverXPCProtocol.self)
        conn.exportedObject = session
        conn.remoteObjectInterface = NSXPCInterface(with: WaywardClientXPCProtocol.self)
        let id = Driver.shared.addClient(session)
        session.clientId = id
        conn.invalidationHandler = { Driver.shared.removeClient(id) }
        conn.interruptionHandler = { Driver.shared.removeClient(id) }
        conn.resume()
        Log.xpc.info("accepted connection from pid \(conn.processIdentifier)")
        return true
    }
}

// MARK: stdio (development)

/// `WaywardDriver --stdio`: the same JSON-lines protocol on stdin/stdout, no XPC.
public final class StdioService: ClientTransport {
    public static let shared = StdioService()
    private let out = LineWriter()
    private let pending = DispatchGroup()
    public let transportName = "stdio"

    public func sendEvent(_ data: Data) { out.write(data) }

    public func start() {
        let id = Driver.shared.addClient(self)
        Thread.detachNewThread { [self] in
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespaces)
                if trimmed.isEmpty { continue }
                pending.enter()
                Driver.shared.handle(Data(trimmed.utf8), client: id) { [self] reply in
                    out.write(reply)
                    pending.leave()
                }
            }
            // stdin closed: finish in-flight requests, run the dead-man switch, exit.
            _ = pending.wait(timeout: .now() + 60)
            Driver.shared.removeClient(id)
            let done = DispatchSemaphore(value: 0)
            Driver.shared.work.async { done.signal() }
            _ = done.wait(timeout: .now() + 5)
            Driver.shared.shutdown(then: 0)
        }
    }
}
