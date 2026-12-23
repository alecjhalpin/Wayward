// Modified for Wayward v0.1.0. See ATTRIBUTION.md.
import AppKit
import CoreAudio
import Foundation
import WaywardLogic

/// The vetted, parameterized script library (PLAN §5.4/§5.5). No free-form AppleScript anywhere:
/// each entry is native Swift, or a fixed AppleScript template whose only inputs are validated enums.
enum ScriptLibrary {
    struct ParamSpec {
        let name: String
        let required: Bool
        let summary: String
    }

    struct Entry {
        let id: String
        let summary: String
        let params: [ParamSpec]
        let risk: String
        let run: ([String: String]) throws -> String?
    }

    static let entries: [Entry] = [
        Entry(id: "finder.rename_sequence",
              summary: "Rename the files in a folder that match a glob to a numbered sequence, keeping extensions. Returns the rename map.",
              params: [
                  ParamSpec(name: "folder", required: true, summary: "Folder path (~ allowed)"),
                  ParamSpec(name: "pattern", required: true, summary: "New base name without extension; {n} = 1, 2…; {nn} = 01, 02…; {nnn} = 001…; {name} = original base name. Example: trip-{nn} gives trip-01.png"),
                  ParamSpec(name: "filter", required: false, summary: "Glob on file names, e.g. \"Screenshot*\" (default *)"),
                  ParamSpec(name: "start", required: false, summary: "First index (default 1)"),
                  ParamSpec(name: "sort", required: false, summary: "name (default, Finder order) | created | modified"),
                  ParamSpec(name: "dryRun", required: false, summary: "\"true\" returns the plan without renaming"),
              ],
              risk: "notable", run: renameSequence),
        Entry(id: "finder.reveal", summary: "Reveal a file or folder in Finder.",
              params: [ParamSpec(name: "path", required: true, summary: "Path (~ allowed)")],
              risk: "local", run: reveal),
        Entry(id: "finder.new_folder", summary: "Create a new folder.",
              params: [
                  ParamSpec(name: "parent", required: true, summary: "Parent folder (~ allowed)"),
                  ParamSpec(name: "name", required: true, summary: "Folder name"),
              ],
              risk: "local", run: newFolder),
        Entry(id: "system.set_volume", summary: "Set the output volume.",
              params: [ParamSpec(name: "level", required: true, summary: "0–100")],
              risk: "local", run: setVolume),
        Entry(id: "system.dark_mode", summary: "Turn dark mode on, off, or toggle it.",
              params: [ParamSpec(name: "mode", required: true, summary: "on | off | toggle")],
              risk: "local", run: darkMode),
        Entry(id: "system.sleep_display", summary: "Put the displays to sleep now.",
              params: [], risk: "local", run: { _ in try runProcess("/usr/bin/pmset", ["displaysleepnow"], timeout: 10).output }),
        Entry(id: "music.playpause", summary: "Play/pause the current media (media key).",
              params: [], risk: "local", run: { _ in InputController.shared.mediaKey(16); return nil }),
        Entry(id: "music.next", summary: "Skip to the next track (media key).",
              params: [], risk: "local", run: { _ in InputController.shared.mediaKey(17); return nil }),
        Entry(id: "music.previous", summary: "Go to the previous track (media key).",
              params: [], risk: "local", run: { _ in InputController.shared.mediaKey(18); return nil }),
        Entry(id: "shortcuts.run", summary: "Run one of the user's Shortcuts by name.",
              params: [
                  ParamSpec(name: "name", required: true, summary: "Shortcut name"),
                  ParamSpec(name: "input", required: false, summary: "Text passed as the shortcut's input"),
              ],
              risk: "notable", run: runShortcut),
    ]

    static func list() -> [[String: Any]] {
        entries.map { e in
            [
                "id": e.id,
                "summary": e.summary,
                "params": e.params.map { ["name": $0.name, "required": $0.required, "summary": $0.summary] },
                "risk": e.risk,
            ]
        }
    }

    static func run(id: String, params raw: [String: Any]) throws -> [String: Any] {
        guard let entry = entries.first(where: { $0.id == id }) else {
            throw DriverError.floor("script '\(id)' is not in the vetted library")
        }
        var params: [String: String] = [:]
        for (k, v) in raw {
            guard entry.params.contains(where: { $0.name == k }) else { throw DriverError.badRequest("\(id): unknown param '\(k)'") }
            if let s = v as? String {
                params[k] = s
            } else if let n = v as? NSNumber {
                params[k] = CFGetTypeID(n) == CFBooleanGetTypeID() ? (n.boolValue ? "true" : "false") : n.stringValue
            } else {
                throw DriverError.badRequest("\(id): param '\(k)' must be a string")
            }
        }
        for p in entry.params where p.required && (params[p.name]?.isEmpty ?? true) {
            throw DriverError.badRequest("\(id): missing '\(p.name)'")
        }
        Log.script.info("script.run \(id, privacy: .public)")
        var out: [String: Any] = ["ok": true]
        if let output = try entry.run(params) { out["output"] = output }
        return out
    }

    // MARK: Paths

    static func safePath(_ raw: String, what: String) throws -> String {
        let p = PathPolicy.normalize(raw)
        guard p.hasPrefix("/") else { throw DriverError.badRequest("\(what) must be an absolute path or start with ~") }
        if PathPolicy.isProtected(p, roots: FloorGuard.protectedRoots) {
            throw DriverError.floor("\(what) is inside Wayward's own configuration")
        }
        return p
    }

    static func validName(_ name: String) throws -> String {
        let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !n.isEmpty, n != ".", n != "..", !n.contains("/"), !n.contains(":"), !n.contains("\0"), n.count <= 255 else {
            throw DriverError.badRequest("invalid name")
        }
        return n
    }

    // MARK: Entries

    static func renameSequence(_ p: [String: String]) throws -> String? {
        let folder = try safePath(p["folder"]!, what: "folder")
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: folder, isDirectory: &isDir), isDir.boolValue else { throw DriverError.notFound("folder not found") }
        let pattern = p["pattern"]!
        let filter = p["filter"].flatMap { $0.isEmpty ? nil : $0 } ?? "*"
        let start = Int(p["start"] ?? "1") ?? -1
        guard start >= 0, start < 1_000_000 else { throw DriverError.badRequest("start must be a non-negative integer") }
        let sort = p["sort"] ?? "name"
        guard ["name", "created", "modified"].contains(sort) else { throw DriverError.badRequest("sort must be name, created or modified") }
        let dryRun = (p["dryRun"] ?? "false").lowercased() == "true"

        let dirURL = URL(fileURLWithPath: folder, isDirectory: true)
        let keys: [URLResourceKey] = [.isRegularFileKey, .creationDateKey, .contentModificationDateKey, .isHiddenKey]
        let all = try fm.contentsOfDirectory(at: dirURL, includingPropertiesForKeys: keys, options: [])
        let existing = Set(all.map(\.lastPathComponent))
        var matches: [(name: String, created: Date, modified: Date)] = []
        for u in all {
            let name = u.lastPathComponent
            guard !name.hasPrefix("."), Glob.matches(filter, name) else { continue }
            let rv = try? u.resourceValues(forKeys: Set(keys))
            guard rv?.isRegularFile == true else { continue }
            matches.append((name, rv?.creationDate ?? .distantPast, rv?.contentModificationDate ?? .distantPast))
        }
        let ordered: [String]
        switch sort {
        case "created": ordered = matches.sorted { ($0.created, $0.name) < ($1.created, $1.name) }.map(\.name)
        case "modified": ordered = matches.sorted { ($0.modified, $0.name) < ($1.modified, $1.name) }.map(\.name)
        default: ordered = RenamePlanner.naturalSort(matches.map(\.name))
        }
        let plan: [RenameItem]
        do {
            plan = try RenamePlanner.plan(files: ordered, existing: existing, pattern: pattern, start: start)
        } catch let e as RenameError {
            if case .noMatches = e { throw DriverError.notFound(e.description) }
            throw DriverError.badRequest(e.description)
        }

        if !dryRun, !plan.isEmpty {
            try execute(plan, in: dirURL)
        }
        let out: [String: Any] = [
            "folder": folder,
            "dryRun": dryRun,
            "count": plan.count,
            "renamed": plan.map { ["from": $0.from, "to": $0.to] },
        ]
        let data = try JSONSerialization.data(withJSONObject: out, options: [.withoutEscapingSlashes, .sortedKeys])
        return String(decoding: data, as: UTF8.self)
    }

    /// Two-phase rename through unique temporary names (handles swaps and case-only changes),
    /// rolling back on failure.
    static func execute(_ plan: [RenameItem], in dir: URL) throws {
        let fm = FileManager.default
        let token = UUID().uuidString.prefix(8)
        var staged: [(tmp: URL, item: RenameItem)] = []
        func rollback(_ done: [(tmp: URL, item: RenameItem)], finished: [RenameItem]) {
            for f in finished.reversed() {
                try? fm.moveItem(at: dir.appendingPathComponent(f.to), to: dir.appendingPathComponent(f.from))
            }
            for s in done.reversed() where fm.fileExists(atPath: s.tmp.path) {
                try? fm.moveItem(at: s.tmp, to: dir.appendingPathComponent(s.item.from))
            }
        }
        for (i, item) in plan.enumerated() {
            let tmp = dir.appendingPathComponent(".wayward-rename-\(token)-\(i)")
            do {
                try fm.moveItem(at: dir.appendingPathComponent(item.from), to: tmp)
                staged.append((tmp, item))
            } catch {
                rollback(staged, finished: [])
                throw DriverError.failed("could not rename '\(item.from)': \(error.localizedDescription)")
            }
        }
        var finished: [RenameItem] = []
        for s in staged {
            do {
                try fm.moveItem(at: s.tmp, to: dir.appendingPathComponent(s.item.to))
                finished.append(s.item)
            } catch {
                rollback(staged, finished: finished)
                throw DriverError.failed("could not rename to '\(s.item.to)': \(error.localizedDescription)")
            }
        }
    }

    static func reveal(_ p: [String: String]) throws -> String? {
        let path = try safePath(p["path"]!, what: "path")
        guard FileManager.default.fileExists(atPath: path) else { throw DriverError.notFound("path not found") }
        onMain { NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)]) }
        return nil
    }

    static func newFolder(_ p: [String: String]) throws -> String? {
        let parent = try safePath(p["parent"]!, what: "parent")
        let name = try validName(p["name"]!)
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: parent, isDirectory: &isDir), isDir.boolValue else {
            throw DriverError.notFound("parent folder not found")
        }
        let target = (parent as NSString).appendingPathComponent(name)
        _ = try safePath(target, what: "folder")
        if FileManager.default.fileExists(atPath: target) { throw DriverError.failed("'\(name)' already exists") }
        do {
            try FileManager.default.createDirectory(atPath: target, withIntermediateDirectories: false)
        } catch {
            throw DriverError.failed("could not create folder: \(error.localizedDescription)")
        }
        return target
    }

    // MARK: Volume (CoreAudio)

    static func setVolume(_ p: [String: String]) throws -> String? {
        guard let level = Int(p["level"]!.trimmingCharacters(in: .whitespaces)), (0...100).contains(level) else {
            throw DriverError.badRequest("level must be an integer 0–100")
        }
        var device = AudioDeviceID(0)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                                              mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &device) == noErr, device != 0 else {
            throw DriverError.failed("no default output device")
        }
        var vol = Float32(level) / 100
        var set = false
        for element in [kAudioObjectPropertyElementMain, 1, 2] as [UInt32] {
            var va = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyVolumeScalar, mScope: kAudioDevicePropertyScopeOutput, mElement: element)
            guard AudioObjectHasProperty(device, &va) else { continue }
            var settable: DarwinBoolean = false
            guard AudioObjectIsPropertySettable(device, &va, &settable) == noErr, settable.boolValue else { continue }
            if AudioObjectSetPropertyData(device, &va, 0, nil, UInt32(MemoryLayout<Float32>.size), &vol) == noErr { set = true }
            if element == kAudioObjectPropertyElementMain, set { break }
        }
        guard set else { throw DriverError.failed("the output device does not support software volume") }
        var mute: UInt32 = level == 0 ? 1 : 0
        var ma = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyMute, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
        if AudioObjectHasProperty(device, &ma) {
            _ = AudioObjectSetPropertyData(device, &ma, 0, nil, UInt32(MemoryLayout<UInt32>.size), &mute)
        }
        return nil
    }

    // MARK: Dark mode (fixed AppleScript template; the only input is an enum)

    static func darkMode(_ p: [String: String]) throws -> String? {
        let expr: String
        switch p["mode"]!.lowercased() {
        case "on", "true", "dark": expr = "true"
        case "off", "false", "light": expr = "false"
        case "toggle": expr = "not dark mode"
        default: throw DriverError.badRequest("mode must be on, off or toggle")
        }
        let source = "tell application \"System Events\" to tell appearance preferences to set dark mode to \(expr)"
        // Run out of process so an Automation consent prompt can't block the main thread (and with it
        // the Carbon Stop hotkey). TCC attributes osascript's Apple Events to WaywardDriver, its responsible process.
        let r = try runProcess("/usr/bin/osascript", ["-e", source], timeout: 90)
        if r.status != 0 {
            if r.error.contains("-1743") || r.error.contains("-1744") || r.error.lowercased().contains("not authorized") {
                throw DriverError.notPermitted("WaywardDriver is not allowed to control System Events (Automation)")
            }
            throw DriverError.failed("dark mode change failed: \(r.error.trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))")
        }
        return nil
    }

    // MARK: Shortcuts

    static func runShortcut(_ p: [String: String]) throws -> String? {
        let name = p["name"]!.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 200, !name.contains("\n"), !name.contains("\0") else {
            throw DriverError.badRequest("invalid shortcut name")
        }
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("wayward-shortcut-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: tmp) }
        var args = ["run", name]
        if let input = p["input"] {
            let inURL = tmp.appendingPathComponent("input.txt")
            try Data(input.utf8).write(to: inURL)
            args += ["--input-path", inURL.path]
        }
        let outURL = tmp.appendingPathComponent("output")
        args += ["--output-path", outURL.path]
        let r = try runProcess("/usr/bin/shortcuts", args, timeout: 120)
        guard r.status == 0 else {
            let msg = r.error.trimmingCharacters(in: .whitespacesAndNewlines)
            if msg.lowercased().contains("couldn’t find") || msg.lowercased().contains("couldn't find") || msg.lowercased().contains("not found") {
                throw DriverError.notFound("no shortcut named '\(name)'")
            }
            throw DriverError.failed("shortcut failed: \(msg.prefix(300))")
        }
        if let d = try? Data(contentsOf: outURL), !d.isEmpty {
            let text = String(decoding: d.prefix(64 * 1024), as: UTF8.self)
            return text
        }
        let text = r.output.trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? nil : String(text.prefix(64 * 1024))
    }

    struct ProcessResult {
        var status: Int32
        var output: String
        var error: String
    }

    @discardableResult
    static func runProcess(_ exe: String, _ args: [String], timeout: TimeInterval) throws -> ProcessResult {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: exe)
        proc.arguments = args
        let out = Pipe(), err = Pipe()
        proc.standardOutput = out
        proc.standardError = err
        proc.standardInput = FileHandle.nullDevice
        let done = DispatchSemaphore(value: 0)
        proc.terminationHandler = { _ in done.signal() }
        do { try proc.run() } catch { throw DriverError.failed("could not start \(exe): \(error.localizedDescription)") }
        var outData = Data(), errData = Data()
        let readers = DispatchGroup()
        DispatchQueue.global().async(group: readers) { outData = out.fileHandleForReading.readDataToEndOfFile() }
        DispatchQueue.global().async(group: readers) { errData = err.fileHandleForReading.readDataToEndOfFile() }
        if done.wait(timeout: .now() + timeout) == .timedOut {
            proc.terminate()
            _ = done.wait(timeout: .now() + 2)
            throw DriverError.timeout("\((exe as NSString).lastPathComponent) timed out")
        }
        _ = readers.wait(timeout: .now() + 2)
        return ProcessResult(status: proc.terminationStatus, output: String(decoding: outData, as: UTF8.self),
                             error: String(decoding: errData, as: UTF8.self))
    }
}
