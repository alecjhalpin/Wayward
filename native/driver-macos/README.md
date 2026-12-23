# KelpieDriver (macOS)

The small, signed Swift component of Kelpie that holds the macOS grants (Accessibility, Screen
Recording, Automation, optionally Input Monitoring) and performs AX reads/actions, tagged input,
ScreenCaptureKit capture, Carbon hotkeys and a vetted script library. See [docs/PLAN.md §5.1–5.5](../../docs/PLAN.md).

The wire protocol is defined in [`packages/protocol/src/driver.ts`](../../packages/protocol/src/driver.ts);
this package implements every method and event in it.

No network code, no third-party dependencies.

## Layout

| Path | What |
|---|---|
| `Sources/KelpieLogic` | Pure logic, unit-tested: key-combo parsing, floor rules, fingerprints, glob, rename planning, URL/path policy, text matching |
| `Sources/KelpieXPC` | XPC protocols, identity constants (Mach service, team pin), code-signing helpers |
| `Sources/KelpieDriverKit` | The driver: request routing, AX tree/actions, input, capture/settle, hotkeys, monitors, scripts, transports |
| `Sources/KelpieDriver` | Driver executable (launchd agent, or `--stdio`) |
| `Sources/kelpie-bridge` | stdio ⇄ XPC relay CLI + SMAppService register/unregister/status |
| `Resources/` | Info.plists, entitlements, production launchd plist |
| `build.sh` | Builds, tests, assembles and signs everything into `build/` |
| `dev-agent.sh` | Runs the built driver as a launchd agent for development |

## Build

```sh
bash native/driver-macos/build.sh
```

Produces, signed with `Developer ID Application: Henri Grimm (9JX6P6RFB6)` and the hardened runtime:

- `build/KelpieDriver.app` — LSUIElement app, bundle id `com.kelpie.driver`, entitlement `com.apple.security.automation.apple-events`
- `build/kelpie-bridge` — CLI, identifier `com.kelpie.bridge`
- `build/com.kelpie.driver.plist` — production launchd plist (copy of `Resources/com.kelpie.driver.plist`)
- `build/com.kelpie.driver.dev.plist` — development plist with an absolute `Program` path

Options: `KELPIE_SIGN_IDENTITY=-` (ad-hoc), `KELPIE_TIMESTAMP=1` (secure timestamp, needed for notarization),
`KELPIE_BUILD_CONFIG=debug`, `KELPIE_SKIP_TESTS=1`.

Tests (pure logic only): `swift test` in this directory.

## Packaging into Kelpie.app (for the Electron packager)

Place the outputs **exactly** here:

```
Kelpie.app/
  Contents/
    MacOS/
      Kelpie                         (Electron main executable)
      kelpie-bridge                  ← build/kelpie-bridge
    Library/
      LaunchAgents/
        com.kelpie.driver.plist      ← Resources/com.kelpie.driver.plist
      LoginItems/
        KelpieDriver.app             ← build/KelpieDriver.app
```

- `com.kelpie.driver.plist` uses `BundleProgram` = `Contents/Library/LoginItems/KelpieDriver.app/Contents/MacOS/KelpieDriver`
  (relative to Kelpie.app), `MachServices {com.kelpie.driver: true}`, `KeepAlive {SuccessfulExit: false}`,
  `AssociatedBundleIdentifiers [com.kelpie.app]`.
- Kelpie.app must be signed by the **same team** (9JX6P6RFB6) with bundle id `com.kelpie.app`. Sign inside-out:
  KelpieDriver.app and kelpie-bridge are already signed by `build.sh`; sign Kelpie.app last **without `--deep`**
  so their signatures and entitlements are preserved. Notarize the whole Kelpie.app (use `KELPIE_TIMESTAMP=1`).
- Register the agent from Kelpie (or the bridge, which runs with Bundle.main = Kelpie.app):
  `Kelpie.app/Contents/MacOS/kelpie-bridge register` → prints `{"ok":true,"status":"enabled"|"requiresApproval",…}`.
  `requiresApproval` means the user must allow it in System Settings › General › Login Items
  (`kelpie-bridge open-settings` opens that pane). `status` and `unregister` work the same way.
  Uninstall: `kelpie-bridge unregister`, then `tccutil reset All com.kelpie.driver`.
- kelpie-core spawns `Kelpie.app/Contents/MacOS/kelpie-bridge` (no args) and speaks JSON lines to it.
- TCC grants (Accessibility, Screen Recording, Automation) belong to **KelpieDriver.app**, not Electron. Onboarding
  should call `permissions.request` / `permissions.open` through the driver, and poll `permissions.status` or
  listen for the `permissions` event. The running driver's own AX / Screen Recording answers go stale (a new
  grant, or an entry removed with "−"), so it checks them against a fresh child (`KelpieDriver --preflight`,
  prints `<ax> <screen>` as 1/0) and restarts itself (exit 75) when they disagree. `permissions.reset {kind}`
  runs `tccutil reset` for `com.kelpie.driver` and `com.kelpie.app` and asks again from a fresh driver; use it
  when a switch won't turn on or is on but not honoured. A user stuck by hand:
  `tccutil reset Accessibility com.kelpie.driver`, `tccutil reset ScreenCapture com.kelpie.driver`, then
  `launchctl kickstart -k gui/$(id -u)/com.kelpie.driver` and click Allow… again.
- Kelpie's own windows: the driver refuses to act on any `com.kelpie.*` app (floor). The HUD, agent cursor and
  highlight overlays **must** be click-through (`setIgnoreMouseEvents(true)`), so hit-testing resolves to the app
  underneath; an interactive Kelpie control under a click point is refused on purpose (so the agent can never
  click its own confirm card). Kelpie's windows are excluded from `screen.capture`.

## Running

| Mode | How |
|---|---|
| Production | launchd starts `KelpieDriver` on demand for the Mach service `com.kelpie.driver`; clients use `kelpie-bridge` |
| Dev agent | `bash dev-agent.sh load` / `unload` / `status` / `test` (bootstraps `build/com.kelpie.driver.dev.plist` into `gui/<uid>`) |
| Dev stdio | `build/KelpieDriver.app/Contents/MacOS/KelpieDriver --stdio` (same JSON lines on stdin/stdout, no XPC) |

`kelpie-bridge` relays one JSON request per stdin line and writes each response or event as one stdout line.
On connection failure it writes `{"event":"bridge.error","data":{"message":…}}` and exits with status 2. It
exits 0 when stdin closes (after in-flight replies). Before relaying it sends an internal `bridge.ping`, so a
missing driver is reported immediately.

Logs: `log stream --predicate 'subsystem == "com.kelpie.driver"' --level debug`. The driver never logs typed
text, values or clipboard contents.

Source builds signed ad-hoc (`KELPIE_SIGN_IDENTITY=-`) get a new identity on every build, so macOS asks for the
grants again. Ad-hoc builds also fail peer pinning unless both sides run with `KELPIE_DRIVER_INSECURE_DEV=1`
(honoured only when the binary itself is ad-hoc signed). A build signed with your own certificate
(`KELPIE_SIGN_IDENTITY="Apple Development: …"`) works without it: each side pins the team that signed it.

## Security model

- **XPC only, both ends pinned.** Driver and bridge each call
  `setCodeSigningRequirement("anchor apple generic and certificate leaf[subject.OU] = \"<team>\"")` on the
  connection, where `<team>` is the team that signed the binary itself (`9JX6P6RFB6` for releases; ad-hoc builds keep
  `9JX6P6RFB6`). Verified: an ad-hoc-signed copy of the bridge is rejected by the driver.
- **Floor in the driver** (`KelpieLogic/FloorRules.swift`, `KelpieDriverKit/Guards.swift`): every `ax.*`, `input.*`
  and `apps.activate`/`apps.open`/`apps.openURL` checks the target app (frontmost app, element owner, or the
  app under the point) and returns error `floor` for TCC/SecurityAgent/notification/auth UI, password managers and
  Keychain Access, Kelpie itself, and System Settings while a privacy/security/login-items/users/passwords/
  lock-screen pane (or any TCC sub-pane) is open. If Settings' window titles can't be read, it fails closed.
- **Secure input:** `input.keys` and `input.type` return `secure_input` when the focused element is a secure text
  field or the secure-input owner (`kCGSSessionSecureInputPID`) is the target or frontmost app. `ax.setValue`
  refuses secure elements and targets holding secure input (and re-runs the full check before its paste fallback);
  `ax.select` refuses secure elements. Clicks, drags and scrolls are not blocked by secure input (the floor still
  applies), so the agent can always click away from a password field. Secure fields never carry a `value`.
- **URLs:** http, https, mailto plus `allowedSchemes`; never `x-apple.systempreferences:`, `javascript:`,
  `data:`, `vbscript:`; `file:` only if allowed and never into Kelpie's config. The app that would handle the URL
  is floor-checked too.
- **Scripts:** only the vetted library below. Paths are `~`-expanded, symlink-resolved and refused inside
  `~/Library/Application Support/Kelpie` (and Kelpie's logs/prefs/app bundle). No free-form AppleScript.
- **Tagged input:** every posted event comes from a private `CGEventSource` with
  `eventSourceUserData = 0x4B454C50` ("KELP"); the user-activity tap ignores those.
- **Dead-man switch:** when a client connection invalidates, its hotkeys are unregistered; if it owned the running
  task the task is ended (AX flags restored, held keys/buttons released, user-activity tap stopped, task-scoped
  hotkeys removed). AX flags set on Chromium/Electron apps are persisted in
  `~/Library/Application Support/Kelpie/driver-state.json` and restored on the next launch after a crash.
  SIGTERM (bootout, logout) runs the same cleanup.

## Protocol notes and deviations

Everything in `driver.ts` is implemented with the exact names and shapes. Where the TS leaves a detail open,
the driver does this:

| Topic | Behaviour |
|---|---|
| `input.scroll` `dx`/`dy` | Whole **lines**. Positive `dy` scrolls **down** (content moves up), positive `dx` scrolls right. |
| `ax.scroll` `amount` | Steps of 3 lines (one mouse-wheel notch), 1–100, sent as wheel events at the element's visible center. |
| `screen.capture` | Neither `region` nor `window` → the main display. `quality` 0–1 (values > 1 are read as percent). |
| `apps.open` | Default `timeoutMs` 8000. Returns the AppInfo even if the app did not become frontmost in time (check `active`). |
| `apps.activate` | Works from a background agent on macOS 14+: AXFrontmost first, then activate, then LaunchServices. |
| `ax.perform` | AXPress returning `kAXErrorCannotComplete` counts as success (the app is usually blocked in a modal the press opened; clicking again would double-fire). Click fallback only when AXPress errors; the hit-test at the center must land on the element, a descendant, or an ancestor ≤ 3 levels up. |
| `ax.setValue` | Paste fallback activates the target app, focuses the element (click-to-focus if needed), cmd+A, paste (or Delete for an empty value), then verifies; returns `failed` if a readable value still differs. |
| `ax.find` | Every query token must match label/value/placeholder/ident, with role words as hints ("subject field"); if nothing matches all tokens, partial matches are returned. Walks ≤ 8000 nodes / 4 s. |
| `ax.snapshot` | `more` also counts direct children pruned off-viewport. Default/cancel buttons and the focused element are always included (appended with `parent: null` if the walk didn't reach them). Label order: AXTitle, AXDescription, AXLabelValue, AXTitleUIElement, AXHelp. |
| `hotkeys.register` | Hotkeys registered by the task owner while its task runs are **task-scoped** and removed at `task.end` / dead-man. Hotkeys are also removed when the registering client disconnects. Re-registering an id replaces it. |
| `task.end` | No-op unless `taskId` matches the running task. A `task.begin` from another client ends the previous task first. |
| `script.run` unknown id | Error `floor` ("not in the vetted library"). |
| Invalid JSON line | `{"id":null,"error":{"code":"bad_request",…}}`. |
| Extra | Internal method `bridge.ping` (used by kelpie-bridge). Extra script `music.previous`; `finder.rename_sequence` also takes `start`, `sort` (name/created/modified) and `dryRun` ("true" returns the plan for the confirm card). |

## Vetted script library

| id | params | risk |
|---|---|---|
| `finder.rename_sequence` | `folder`, `pattern` ({n}/{nn}/{nnn}, {name}), `filter` glob, `start`, `sort`, `dryRun` | notable |
| `finder.reveal` | `path` | local |
| `finder.new_folder` | `parent`, `name` | local |
| `system.set_volume` | `level` 0–100 (CoreAudio) | local |
| `system.dark_mode` | `mode` on/off/toggle (fixed osascript template to System Events; needs Automation) | local |
| `system.sleep_display` | — (`pmset displaysleepnow`) | local |
| `music.playpause`, `music.next`, `music.previous` | — (media keys) | local |
| `shortcuts.run` | `name`, `input` (`/usr/bin/shortcuts run`) | notable |

`finder.rename_sequence` keeps extensions, sorts in Finder order by default, refuses collisions with files that are
not being renamed, renames through temporary names (so swaps work) and rolls back on failure. Output is JSON:
`{"folder","dryRun","count","renamed":[{"from","to"}]}`.

## Threading

AX, input, capture, settle and scripts run on one serial queue, so actions never interleave. Read-only status
methods (`hello`, `permissions.status`, `system.info`, `apps.list`, `apps.frontmost`, `screen.displays`,
`script.list`, `secure.status`, `permissions.open`) run concurrently so they never wait behind a 2.5 s settle; they
can therefore complete out of order relative to queued actions. TIS/TSM, Carbon hotkeys and the event tap run on
the main thread.
