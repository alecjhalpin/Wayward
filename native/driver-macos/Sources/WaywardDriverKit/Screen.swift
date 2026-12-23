// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import WaywardLogic
import ScreenCaptureKit
import UniformTypeIdentifiers

enum Screens {
    /// Active displays in global top-left coordinates (CG convention).
    static func displays() -> [[String: Any]] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var n: UInt32 = 0
        guard CGGetActiveDisplayList(32, &ids, &n) == .success else { return [] }
        let main = CGMainDisplayID()
        return ids.prefix(Int(n)).map { id in
            let bounds = CGDisplayBounds(id)
            var scale = 1.0
            if let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 {
                scale = Double(mode.pixelWidth) / Double(mode.width)
            }
            return ["id": Int(id), "frame": rectJSON(bounds), "scale": scale, "main": id == main]
        }
    }

    static func unionBounds() -> CGRect {
        var ids = [CGDirectDisplayID](repeating: 0, count: 32)
        var n: UInt32 = 0
        guard CGGetActiveDisplayList(32, &ids, &n) == .success, n > 0 else { return CGDisplayBounds(CGMainDisplayID()) }
        return ids.prefix(Int(n)).map { CGDisplayBounds($0) }.reduce(CGRect.null) { $0.union($1) }
    }

    /// Frontmost app's frontmost normal window, from the window list (no AX or capture grant needed).
    static func frontmostWindowBounds() -> CGRect? {
        guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
              let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        else { return nil }
        for w in list {
            guard (w[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
                  (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
                  let bd = w[kCGWindowBounds as String] as? NSDictionary,
                  let r = CGRect(dictionaryRepresentation: bd), r.width > 1, r.height > 1
            else { continue }
            return r
        }
        return nil
    }
}

// MARK: Capture

enum Capture {
    static let waywardBundlePrefix = "com.wayward."

    static func requirePermission() throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw DriverError.notPermitted("Screen Recording permission is not granted to WaywardDriver")
        }
    }

    private static var cachedContent: (content: SCShareableContent, at: CFAbsoluteTime)?

    /// Shareable content, optionally reused for up to `maxAge` seconds. Asking ScreenCaptureKit for it
    /// costs tens of milliseconds, which settle's back-to-back thumbnails would otherwise pay each time;
    /// they only need the displays and Wayward's own apps, which do not change between two frames.
    private static func shareableContent(maxAge: CFAbsoluteTime, timeout: Double = 5) throws -> SCShareableContent {
        let now = CFAbsoluteTimeGetCurrent()
        if maxAge > 0, let c = cachedContent, now - c.at < maxAge { return c.content }
        let content = try shareableContent(timeout: timeout)
        cachedContent = (content, CFAbsoluteTimeGetCurrent())
        return content
    }

    private static func shareableContent(timeout: Double = 5) throws -> SCShareableContent {
        let sem = DispatchSemaphore(value: 0)
        var result: SCShareableContent?
        var failure: Error?
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
            result = content
            failure = error
            sem.signal()
        }
        if sem.wait(timeout: .now() + timeout) == .timedOut { throw DriverError.timeout("ScreenCaptureKit did not answer") }
        if let failure { throw mapError(failure) }
        guard let result else { throw DriverError.failed("no shareable content") }
        return result
    }

    private static func mapError(_ e: Error) -> DriverError {
        let ns = e as NSError
        if ns.domain == SCStreamErrorDomain, ns.code == SCStreamError.userDeclined.rawValue {
            return DriverError.notPermitted("Screen Recording permission was declined")
        }
        return DriverError.failed("capture failed: \(ns.localizedDescription)")
    }

    /// Captures `rect` (global points) with Wayward's own windows excluded.
    static func image(rect: CGRect, maxDimension: Int, contentMaxAge: CFAbsoluteTime = 0, timeout: Double = 6) throws -> (CGImage, CGRect) {
        let content = try shareableContent(maxAge: contentMaxAge, timeout: min(5, max(1, timeout)))
        // Display with the largest overlap.
        var best: SCDisplay?
        var bestArea: CGFloat = 0
        for d in content.displays {
            let inter = d.frame.intersection(rect)
            let area = inter.isNull ? 0 : inter.width * inter.height
            if area > bestArea {
                bestArea = area
                best = d
            }
        }
        guard let display = best else { throw DriverError.badRequest("region is not on any display") }
        let crop = display.frame.intersection(rect).integral
        guard crop.width >= 1, crop.height >= 1 else { throw DriverError.badRequest("region is not on any display") }

        let excluded = content.applications.filter { ($0.bundleIdentifier).lowercased().hasPrefix(waywardBundlePrefix) }
        let filter = SCContentFilter(display: display, excludingApplications: excluded, exceptingWindows: [])
        let config = SCStreamConfiguration()
        config.sourceRect = CGRect(x: crop.minX - display.frame.minX, y: crop.minY - display.frame.minY, width: crop.width, height: crop.height)
        let scale = CGFloat(filter.pointPixelScale)
        let pxW = crop.width * scale
        let pxH = crop.height * scale
        let f = min(1, CGFloat(max(16, maxDimension)) / max(pxW, pxH))
        config.width = max(1, Int((pxW * f).rounded()))
        config.height = max(1, Int((pxH * f).rounded()))
        config.scalesToFit = true
        config.showsCursor = false
        config.capturesAudio = false

        let sem = DispatchSemaphore(value: 0)
        var image: CGImage?
        var failure: Error?
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { img, err in
            image = img
            failure = err
            sem.signal()
        }
        if sem.wait(timeout: .now() + timeout) == .timedOut { throw DriverError.timeout("screen capture timed out") }
        if let failure { throw mapError(failure) }
        guard let image else { throw DriverError.failed("capture returned no image") }
        return (image, crop)
    }

    static func jpeg(_ image: CGImage, quality: Double) throws -> Data {
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw DriverError.failed("JPEG encoder unavailable")
        }
        CGImageDestinationAddImage(dest, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { throw DriverError.failed("JPEG encoding failed") }
        return data as Data
    }

    static func capture(_ p: Params) throws -> [String: Any] {
        try requirePermission()
        let region = try p.optRect("region")
        let window = try p.optEnum("window", ["frontmost"])
        let maxDim = try p.optInt("maxDimension") ?? 1280
        guard maxDim >= 16, maxDim <= 8192 else { throw DriverError.badRequest("maxDimension must be 16…8192") }
        var quality = try p.optDouble("quality") ?? 0.7
        if quality > 1 { quality /= 100 }
        quality = max(0.05, min(1, quality))

        let rect: CGRect
        if let region {
            rect = region
        } else if window != nil {
            guard let w = Screens.frontmostWindowBounds() else { throw DriverError.notFound("no frontmost window") }
            rect = w
        } else {
            rect = CGDisplayBounds(CGMainDisplayID())
        }
        let (img, crop) = try image(rect: rect, maxDimension: maxDim)
        let jpeg = try jpeg(img, quality: quality)
        return ["jpegBase64": jpeg.base64EncodedString(), "width": img.width, "height": img.height, "region": rectJSON(crop)]
    }

    /// Tiny grayscale thumbnail for frame-change detection.
    static func thumbnail(rect: CGRect) -> [UInt8]? {
        // A short timeout: settle must not sit on a stalled capture service (it falls back to AX alone).
        guard let (img, _) = try? image(rect: rect, maxDimension: 96, contentMaxAge: 2, timeout: 0.4) else { return nil }
        let w = img.width, h = img.height
        var buf = [UInt8](repeating: 0, count: w * h)
        guard let ctx = CGContext(data: &buf, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w,
                                  space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
        else { return nil }
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: w, height: h))
        return buf
    }

    /// Fraction of pixels whose gray level changed by more than 24.
    static func changedFraction(_ a: [UInt8], _ b: [UInt8]) -> Double {
        guard a.count == b.count, !a.isEmpty else { return 1 }
        var changed = 0
        for i in 0..<a.count where abs(Int(a[i]) - Int(b[i])) > 24 { changed += 1 }
        return Double(changed) / Double(a.count)
    }
}

// MARK: Settle

/// Waits until the frontmost app's AX notifications have been quiet for `quietMs`
/// (and, with Screen Recording, the two latest low-res frames, ~150 ms apart, match), capped at `timeoutMs`.
final class SettleWatcher {
    private final class Box {
        var last = CFAbsoluteTimeGetCurrent()
        var count = 0
    }

    static let notifications: [String] = [
        kAXValueChangedNotification, "AXLayoutChanged", kAXCreatedNotification, kAXUIElementDestroyedNotification,
        kAXFocusedUIElementChangedNotification, kAXWindowCreatedNotification, kAXFocusedWindowChangedNotification,
        kAXMainWindowChangedNotification, kAXTitleChangedNotification, kAXSelectedChildrenChangedNotification,
        kAXMenuOpenedNotification, kAXMenuClosedNotification, kAXSheetCreatedNotification, "AXLoadComplete",
        kAXWindowMovedNotification, kAXWindowResizedNotification, kAXRowCountChangedNotification,
    ]

    private static let mode = CFRunLoopMode("com.wayward.driver.settle" as CFString)

    static func settle(timeoutMs: Int, quietMs: Int, cancelled: () -> Bool) -> (settled: Bool, elapsedMs: Int) {
        let start = CFAbsoluteTimeGetCurrent()
        let deadline = start + Double(timeoutMs) / 1000
        let quiet = Double(quietMs) / 1000
        let box = Box()
        let useAX = AXIsProcessTrusted()
        var useFrames = CGPreflightScreenCaptureAccess()

        var observer: AXObserver?
        var observedPid: pid_t = 0

        func attach(_ pid: pid_t) {
            detach()
            var obs: AXObserver?
            let cb: AXObserverCallback = { _, _, _, refcon in
                guard let refcon else { return }
                let b = Unmanaged<Box>.fromOpaque(refcon).takeUnretainedValue()
                b.last = CFAbsoluteTimeGetCurrent()
                b.count += 1
            }
            guard AXObserverCreate(pid, cb, &obs) == .success, let obs else { return }
            let appEl = AX.app(pid)
            let refcon = Unmanaged.passUnretained(box).toOpaque()
            for n in notifications { AXObserverAddNotification(obs, appEl, n as CFString, refcon) }
            // Window-level registration catches layout/value changes some apps only post per window.
            if let win = AX.element(appEl, kAXFocusedWindowAttribute) {
                for n in [kAXValueChangedNotification, "AXLayoutChanged", kAXCreatedNotification, kAXUIElementDestroyedNotification] {
                    AXObserverAddNotification(obs, win, n as CFString, refcon)
                }
            }
            CFRunLoopAddSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(obs), mode)
            observer = obs
            observedPid = pid
        }

        func detach() {
            if let obs = observer {
                CFRunLoopRemoveSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(obs), mode)
            }
            observer = nil
        }
        defer { detach() }

        // Frames are sampled all the time (every ~150 ms), not only once AX has gone quiet, so the
        // frame check is already answered when the quiet window ends instead of adding two more
        // captures and a 150 ms gap after it. Settled = AX quiet for `quietMs` and the two latest
        // frames match. A frame that changed counts as activity, like an AX notification.
        var lastThumb: [UInt8]?
        var lastThumbAt: CFAbsoluteTime = 0
        var framesStill = !useFrames
        while true {
            let now = CFAbsoluteTimeGetCurrent()
            if now >= deadline || cancelled() { return (false, ms(since: start)) }
            if useAX, let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier, pid != observedPid {
                attach(pid)
                box.last = now // app switched: restart the quiet window
                framesStill = !useFrames
            }
            if observer != nil {
                CFRunLoopRunInMode(mode, 0.03, false)
            } else {
                usleep(30000)
            }
            var t = CFAbsoluteTimeGetCurrent()
            if useFrames, lastThumb == nil || t - lastThumbAt >= 0.15 {
                let rect = Screens.frontmostWindowBounds() ?? CGDisplayBounds(CGMainDisplayID())
                guard let next = Capture.thumbnail(rect: rect) else {
                    // Capture failed or stalled: use AX quiet alone for the rest of this settle,
                    // rather than paying the capture timeout again every 150 ms.
                    useFrames = false
                    framesStill = true
                    if CFAbsoluteTimeGetCurrent() - box.last >= quiet { return (true, ms(since: start)) }
                    continue
                }
                if let prev = lastThumb {
                    framesStill = Capture.changedFraction(prev, next) <= 0.01
                    if !framesStill { box.last = CFAbsoluteTimeGetCurrent() }
                }
                lastThumb = next
                lastThumbAt = CFAbsoluteTimeGetCurrent()
                t = lastThumbAt
            }
            if t - box.last >= quiet, framesStill { return (true, ms(since: start)) }
        }
    }
}
