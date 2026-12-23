<!-- Modified for Wayward v0.1.0. See ATTRIBUTION.md. -->
# Wayward on Windows: porting plan

> Status: research, 2026-12-17. Nothing here is decided. [PLAN.md](../PLAN.md) stays the source of truth, and it should be updated when any of this is adopted.
> Scope: Windows 11 x64 first (Windows 10 22H2 best-effort). Windows on Arm comes later.
> Method: the repo was read at `a82e475` plus the working tree, and current facts were checked on the web (sources are linked inline and listed at the end). Claims marked **(verify)** rest on a single secondary source or on inference.

## Summary

**Recommendation.** Port Wayward by adding a second driver and a platform layer in core. Do not fork the app.

1. **Driver.** Write a new **`wayward-driver.exe` in Rust**, using Microsoft's `windows` crate (UI Automation, SendInput, DXGI and Windows.Graphics.Capture). It speaks the **existing JSON-lines protocol over stdio**, and core spawns it directly. Windows has no TCC, so a separate launchd-style agent and XPC buy nothing. The dependency list is `windows`, `serde` and `serde_json`, and it has no network code. [cua-driver-rs](https://github.com/trycua/cua) (MIT) is a working precedent built on the same crate.
2. **Protocol v2.** The mapping to UI Automation (UIA) is close. Add `platform`, a neutral app id (`appId`: bundle id on macOS, AppUserModelID or exe path on Windows), a neutral element `kind`, the `win` modifier and GPU info. In the spike, the Windows driver emits AX-style role names so that core runs unmodified.
3. **Core.** Split the macOS-specific tables out behind a `platform/` layer. These are AX role regexes, bundle-id lists, the shortcut table, the floor, URL schemes, app resolution, the "Mac tips" in the prompt, the Keychain, `say` and `/usr/bin/tar`. The macOS prompt must stay byte-identical, because the Compact 9B is sensitive to wording.
4. **Safety.** The classifier logic carries over. Its tables do not, and there are four new gaps:
   - UIA has **no default/cancel-button concept**, so resolving Return is weaker.
   - **UIPI** silently blocks input to elevated windows.
   - Explorer's address bar and the Run dialog execute commands.
   - Windows has a much larger URL-scheme attack surface (`ms-msdt:`, `search-ms:`, …).
5. **Models.** Ship llama.cpp's **Vulkan** build by default; it covers NVIDIA, AMD and Intel with one binary. Offer the **CUDA** build as an optional download for NVIDIA, since it is faster at prefill. ROCm, SYCL and OpenVINO builds come later.
6. **Tiers.** Windows tiers are keyed on **VRAM, then RAM**:
   - **Compact-W = 8–11 GB VRAM**, running Qwen3.5-9B Q4 fully on the GPU.
   - Discrete GPUs flip the macOS bottleneck. Prefill is fast (thousands of tok/s) and capacity is scarce, so a 12 GB card can run the Pro-class 35B-A3B MoE with `--n-cpu-moe`, at a prefill cost that calibration must measure.
   - Unified-memory PCs (Strix Halo, Snapdragon X) reuse the macOS memory tiers.
7. **Voice.** `sherpa-onnx-node` 2.0.4 already ships `win-x64`, `win-arm64` and `win-ia32` binaries (Apache-2.0), so STT and VAD port as is. For TTS, replace `say` with a tiny WinRT `SpeechSynthesizer` helper.
8. **App.** Electron mostly ports:
   - The HUD becomes a `type: 'toolbar'`, `focusable: false`, click-through, topmost window.
   - `setContentProtection` maps to `WDA_EXCLUDEFROMCAPTURE`, which works better than on macOS.
   - Distribute with an NSIS per-user installer and electron-updater.
   - For signing, use Azure Artifact Signing if eligible, else an OV certificate or SignPath (OSS).
9. **Effort.** Roughly **18–25 engineer-weeks**, starting with a **2-week spike**: a Rust stub driver that snapshots Notepad, Chrome and both Outlooks through the unchanged core, plus a llama.cpp benchmark on 8 GB and 12 GB cards.
10. **Biggest risks.** In order:
    - Chromium/WebView2 UIA quality and latency (new Outlook, Teams, Slack and VS Code are all Chromium);
    - Return/default-button safety without `AXDefaultButton`;
    - the viability of 8 GB VRAM;
    - Defender/SmartScreen treatment of a new binary that hooks input and injects it.

**Effect on the macOS Compact (24 GB) tier:** none intended. The platform layer must keep the macOS system prompt, grammar and observation format byte-identical, and the Compact sim eval must be re-run after the refactor (§4.4). There is no memory change.

---

## 1. Windows driver: technology and protocol mapping

### 1.1 What replaces WaywardDriver

On macOS the driver is a separate signed launchd agent for one reason: TCC attributes Accessibility and Screen Recording grants to a specific code-signed binary. Windows has no equivalent.
- Any process at medium integrity can call UIA, `SendInput` and the capture APIs.
- UIPI, not a grant, limits it: it cannot drive windows at a higher integrity level (§2.1).

So:
- **`wayward-driver.exe`** is a small Rust executable that core spawns as a child, talking newline-delimited JSON over stdin/stdout. This is exactly the macOS `WaywardDriver --stdio` dev mode, which `packages/driver-client/src/client.ts` already supports. **No bridge, no service, no named pipe** in v1.
- **The dead-man switch:**
  - EOF on stdin makes the driver release held keys and buttons, unhook and exit.
  - Core puts the driver and every `llama-server.exe` in a **Job Object** with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so nothing outlives a crashed core.
- **The floor is still enforced in the driver** (defense in depth, PLAN §5.1). Port `WaywardLogic` (floor rules, key combos, fingerprints, glob, rename planner, URL/path policy, text matching) to a pure, unit-tested Rust crate.
  - Better: move the *data* (floor app lists, scheme lists, risk words) to JSON under `packages/protocol/`, and have Swift, Rust and TS load it, with a conformance test. That way three hand-mirrored lists can't drift.
- **The confused-deputy argument changes.** On Windows the driver gives a same-user process no power it didn't already have. Only an optional **uiAccess worker** (§2.1) would hold a real privilege. If that is ever built:
  - it needs a named pipe whose DACL is limited to the user's SID, with `PIPE_REJECT_REMOTE_CLIENTS` and `FILE_FLAG_FIRST_PIPE_INSTANCE`;
  - it needs client verification: `GetNamedPipeClientProcessId` → image path → `WinVerifyTrust` plus a signer-subject pin, the analogue of `setCodeSigningRequirement`;
  - the reason is that a uiAccess binary can only be started through `ShellExecute`, not `CreateProcess` with inherited stdio. cua documents this split ([cua-driver-uia Cargo.toml](https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/rust/crates/cua-driver-uia/Cargo.toml)).

### 1.2 Language: Rust, over C# and C++

| | **Rust + `windows` crate** | **C# / .NET 10 (FlaUI or raw UIA3)** | **C++ (C++/WinRT + COM)** |
|---|---|---|---|
| UIA, WinRT capture, Win32 | All from one Microsoft-maintained crate generated from Windows metadata; COM is verbose but complete | Best ergonomics (FlaUI, CsWinRT) | Native, most samples |
| Runtime and size | Static exe, a few MB, no runtime | Modern .NET isn't preinstalled: self-contained ≈ 60–70 MB; NativeAOT is small, but **built-in COM interop isn't supported under NativeAOT**, so UIA needs `ComWrappers` source-generated interfaces (verify FlaUI compatibility) | Smallest |
| Memory safety in a component that injects input and parses IPC | Yes | Yes | No |
| Dependencies | `windows`, `serde`, `serde_json` | NuGet chain (FlaUI, CsWinRT, JSON) | Needs a JSON library or a hand-rolled parser |
| Startup | ≈ instant | 100–300 ms JIT (AOT: instant) | instant |
| Precedent | **cua-driver-rs** (MIT): Windows UIA driver on `windows` 0.61 with `Win32_UI_Accessibility`, `KeyboardAndMouse`, `Dwm`, `Gdi`, `Appx` packaging APIs ([Cargo.toml](https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/rust/crates/platform-windows/Cargo.toml)) | Many test-automation tools | Narrator, NVDA (C++/Python) |
| Fit with repo | New language (repo has TS + Swift) | New language | New language |

**Pick Rust.**
- It keeps the "small, no third-party deps, no network" rule better than .NET.
- It is memory-safe, unlike C++.
- It has a directly relevant open-source precedent that we can read, or vendor parts of (MIT).

Swift on Windows would let us reuse `WaywardLogic`, but its COM and WinRT interop is immature, so it is rejected.

**Threading rule.** UIA client calls go on a dedicated MTA worker thread. Hooks, `RegisterHotKey` and session notifications go on a separate message-loop thread. UIA event handlers must never call back into UIA on the thread that owns a UI.

### 1.3 Protocol mapping

Coordinates: the driver declares **Per-Monitor-V2 DPI awareness** and uses **physical virtual-screen pixels** everywhere, because UIA `BoundingRectangle` and `SendInput` are physical for PMv2 processes. The protocol's "global points" wording becomes "global coordinates in the platform's native unit", and `screen.displays` reports `scale`. Electron works in DIPs, so the overlay must convert with `screen.screenToDipPoint`.

| Protocol method / event | Windows implementation | Notes / gaps |
|---|---|---|
| `hello`, `system.info` | `GetNativeSystemInfo`, `GlobalMemoryStatusEx`, CPU brand via `cpuid`/registry; GPUs via DXGI `EnumAdapters1` (`DedicatedVideoMemory`, `SharedSystemMemory`) and `IDXGIAdapter3::QueryVideoMemoryInfo` (budget) | **Extend `SystemInfo`**: `platform`, `gpus[] {name, vendor, vramBytes, sharedBytes}`. `chip` becomes the CPU name |
| `permissions.status` | `accessibility`/`screenRecording`/`inputMonitoring` are always true; add `microphone` from `HKCU\…\CapabilityAccessManager\ConsentStore\microphone\NonPackaged` and `elevatedTargets` (is a uiAccess worker available) | No grants to request |
| `permissions.request` / `.open` | `ShellExecute("ms-settings:privacy-microphone")` etc. | Only the microphone has a settings page that matters |
| `apps.list` | `EnumWindows` (visible, unowned, not cloaked via `DWMWA_CLOAKED`) → PID → `QueryFullProcessImageNameW`; app id = `GetApplicationUserModelId` (packaged) or the window's `PKEY_AppUserModel_ID` property store, else `exe:<lowercased file name>` | **No bundle ids.** `AppInfo` gains `appId`, `exePath`, `publisher` (Authenticode signer), `elevated` |
| `apps.frontmost` | `GetForegroundWindow` → PID | |
| `apps.activate` | `SetForegroundWindow` | **Foreground lock:** Windows refuses focus changes from a process that didn't receive the last input. Known workarounds: `AllowSetForegroundWindow` from the current owner, a synthetic Alt tap, `AttachThreadInput`. Needs spike measurement |
| `apps.open` | `ShellExecuteEx("shell:AppsFolder\\<AUMID>")` covers both packaged and Start-menu Win32 apps; `IApplicationActivationManager::ActivateApplication` for packaged apps; exe path as a last resort | Replace the `mdfind`/`plutil` lookups in `agent/apps.ts` with a driver-side `apps.installed` built from the AppsFolder (what `Get-StartApps` lists) |
| `apps.openURL` | Scheme check (core **and** driver), then `ShellExecuteEx`; `AssocQueryString` reports the handler for logging | Windows scheme deny list in §4 |
| `ax.snapshot` | `IUIAutomation::ElementFromHandle(foreground hwnd)`, then **one `FindAllBuildCache` / `BuildUpdatedCache` with `TreeScope_Subtree`** and a `CacheRequest` of ≈ 15 properties and patterns over the **control view**; prune to the viewport by `BoundingRectangle`; `IUIAutomation2::ConnectionTimeout`/`TransactionTimeout` ≈ 250 ms / 2 s mirror the AX messaging timeout | **Stable ids:** UIA `RuntimeId` is unique for the element's lifetime, so map RuntimeId → id. That is simpler than AX. Caching is what makes big trees viable: per-property reads are each a cross-process call ([MS caching docs](https://msdn.microsoft.com/en-us/library/windows/apps/ee684019)); cua uses the same approach for Chrome/Electron ([cua blog](https://cua.ai/blog/inside-windows-computer-use)) |
| node `role` | `ControlType` mapped to the AX vocabulary in the spike; `kind` in v2 (table 1.4) | |
| node `label` | `Name`, then `LabeledBy.Name`, then `HelpText` | |
| node `value` | `ValuePattern.Value`, `RangeValuePattern.Value`, or the start of a `TextPattern` document range (≤ 200 chars) | Never read for `IsPassword` |
| node `placeholder` | No standard UIA property. Chromium may put it in `HelpText` or a custom property **(verify)** | |
| `ident` | `AutomationId` | Win32 dialog buttons have numeric ids ("1" = IDOK, "2" = IDCANCEL) |
| `enabled` / `focused` | `IsEnabled` / `HasKeyboardFocus` | |
| `selected` / `checked` | `SelectionItemPattern.IsSelected` / `TogglePattern.ToggleState` (Off 0, On 1, Indeterminate 2) | Identical semantics |
| `actions` | From supported patterns: Invoke→`Press`, Toggle→`Press`, ExpandCollapse→`ShowMenu`/`Expand`, SelectionItem→`Pick`, RangeValue→`Increment`/`Decrement`, `LegacyIAccessible.DefaultAction`→`Press` | |
| `secure` | `IsPassword` | |
| `url` | `ValuePattern.Value` on `Hyperlink` (Chromium exposes the href) **(verify)** | |
| `WindowInfo.defaultButton` / `cancelButton` | **No UIA equivalent.** Win32 dialogs: `DM_GETDEFID`, or a child `BUTTON` with `BS_DEFPUSHBUTTON`; cancel = `AutomationId "2"`. WinUI, WPF and web dialogs: unknown → `null` | **Safety gap**, see §4.3 |
| `WindowInfo.modal` / `document` | `WindowPattern.IsModal` / none (no `AXDocument`) | The document path is lost, so the confirm-card facts get weaker |
| `ax.find` | `FindAllBuildCache` with `PropertyConditionFlags_IgnoreCase \| MatchSubstring` on `Name`, then WaywardLogic's fuzzy scoring in the driver | |
| `ax.elementAt` | `IUIAutomation::ElementFromPoint` | Used by the classifier's hit-test |
| `ax.perform` | Re-check the fingerprint; then Invoke / Toggle / `SelectionItem.Select` / `ExpandCollapse.Expand` / `LegacyIAccessible.DoDefaultAction`; fallback is an **occlusion-checked click**: `WindowFromPoint`'s root (`GetAncestor GA_ROOT`) must be the element's top-level window and `ElementFromPoint` must resolve to the element or a descendant | cua's order is the same: the highest-level pattern first, then pixel input ([cua blog](https://cua.ai/blog/inside-windows-computer-use)) |
| `ax.setValue` | `ValuePattern.SetValue`, re-read to verify; fallback: focus, Ctrl+A, paste | Rich edits and documents have no ValuePattern, so they always paste |
| `ax.focus` | `IUIAutomationElement::SetFocus` | |
| `ax.select` | `TextPattern.DocumentRange` → `Move` to offsets → `Select` | |
| `ax.showMenu` | No `AXShowMenu`. Focus, then `Shift+F10` (or `VK_APPS`); else a right-click at the centre; `ExpandCollapse` for split and menu buttons | |
| `ax.menu(path)` | Classic menu bars: `MenuBar` → `ExpandCollapse` each `MenuItem` → `Invoke` the leaf. Open menus are separate top-level `#32768` windows, so search from the desktop root. **Ribbon** (Office, Paint): match `TabItem` and then the button by name. Apps without a menu bar (many WinUI 3 apps): fail with "no menu bar; use find" | No universal menu bar; the prompt tip changes (§4.5) |
| `ax.scroll` | `ScrollPattern.Scroll(SmallIncrement × n)` or `ScrollItemPattern.ScrollIntoView`; fallback is the wheel at the element's centre | |
| `input.click` / `move` | `SendInput` with `MOUSEEVENTF_ABSOLUTE \| MOUSEEVENTF_VIRTUALDESK` (0–65535 normalized); save and restore the cursor with `GetCursorPos`/`SetCursorPos`; **tag every event's `dwExtraInfo`** with a Wayward constant | `SendInput` blocked by UIPI fails **silently** (Microsoft's `SendInput` docs). Check the target's integrity first |
| `input.drag` | Stepped `SendInput` down/move/up | WPF drags need foreground input (cua) |
| `input.scroll` | `MOUSEEVENTF_WHEEL` / `HWHEEL`, 120 per notch | |
| `input.keys` | `VkKeyScanExW` / `MapVirtualKeyExW` with the foreground thread's layout (`GetKeyboardLayout`); `KEYEVENTF_EXTENDEDKEY` for arrows, Home/End and so on | Ctrl+Alt+Del can't be injected (SAS). It is floor anyway |
| `input.type` | **`KEYEVENTF_UNICODE`** (VK_PACKET), one UTF-16 unit per event; paste only for long text or apps that ignore VK_PACKET (some games, RDP, Java) | **Stronger than macOS:** it doesn't depend on the layout or IME, so it rarely needs the clipboard |
| `screen.displays` | `EnumDisplayMonitors`, `GetMonitorInfoW`, `GetDpiForMonitor` | |
| `screen.capture` (region) | **DXGI Desktop Duplication** on the output that holds the region, cropped and encoded to JPEG via **WIC** (built in, no library) | No consent, no border. On hybrid-GPU laptops duplication must use the adapter that owns the output **(verify in spike)** |
| `screen.capture` (`window: 'frontmost'`) | `PrintWindow(PW_RENDERFULLCONTENT)`, then **Windows.Graphics.Capture** (`CreateForWindow`) when GDI returns black (UWP/WinUI/DirectComposition) | WGC draws a **yellow border**. Removing it needs `GraphicsCaptureAccess.RequestAccessAsync(Borderless)` plus the `graphicsCaptureWithoutBorder` **package-manifest** capability, which means package identity ([IsBorderRequired](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.graphicscapturesession.isborderrequired)). cua uses the same PrintWindow → WGC → BitBlt cascade ([cua blog](https://cua.ai/blog/inside-windows-computer-use)) |
| Excluding Wayward's own windows | Electron `setContentProtection(true)` calls `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)`, Windows 10 2004+ ([Electron docs](https://www.electronjs.org/docs/latest/api/browser-window)) | Community tests report the flag is honoured by WGC, BitBlt and DDA but **ignored by `PrintWindow`** ([report](https://www.producthunt.com/p/jobpath/how-apps-hide-windows-from-screen-capture-and-what-broke-in-macos-15), [Habr](https://habr.com/post/1025310/)) **(verify)**. Wayward's windows are never the "frontmost" target, so PrintWindow is safe. Microsoft says the flag is not a security feature ([docs](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)) |
| `screen.settle` | Quiet UIA events (`StructureChanged`, `PropertyChanged` on Name/Value, `AutomationFocusChanged`, `Notification`, `LiveRegionChanged`) plus a frame metric from **DDA dirty rects** (`GetFrameDirtyRects`, free with duplication), with known-animating regions masked | Dirty rects are a cheaper change metric than the macOS frame diff |
| `hotkeys.register` | `RegisterHotKey(MOD_NOREPEAT)` on a message-only window gives *down*; *up* comes from a `WH_KEYBOARD_LL` hook (or `GetAsyncKeyState` polling) armed only while the combo is held | `RegisterHotKey` has no release event ([discussion](https://kiwix.lema.org/stackoverflow.com_en_all_2023-11/questions/8783625/global-hotkey-release-keyup-win32-api)). Registration fails if another app owns the combo, so the picker validates. Ctrl+Alt is AltGr on many European layouts |
| `task.begin` | Install `WH_MOUSE_LL` and `WH_KEYBOARD_LL` for **user-activity detection** (drop events with `LLMHF_INJECTED`/`LLKHF_INJECTED` *and* Wayward's `dwExtraInfo` tag); nudge Chromium accessibility (§1.5); start duplication | The equivalent of `AXEnhancedUserInterface` is not needed |
| `task.end` | Unhook, send key-ups for anything held, stop capture | |
| `clipboard.get` / `set` | `OpenClipboard`, `CF_UNICODETEXT`. When Wayward pastes, also set `ExcludeClipboardContentFromMonitorProcessing`, `CanIncludeInClipboardHistory = 0` and `CanUploadToCloudClipboard = 0` | **Windows-specific privacy issue:** without these, text Wayward pastes lands in Win+V history and cloud clipboard sync |
| `script.run` / `list` | Native Rust implementations, **no PowerShell**: see §4.6 | |
| `secure.status` | No global secure-input state. `secureInput = focused element IsPassword \|\| the input desktop isn't "Default"` (`OpenInputDesktop` + `GetUserObjectInformation(UOI_NAME)` says "Winlogon" for UAC, lock and Ctrl+Alt+Del) | |
| event `appActivated` | `SetWinEventHook(EVENT_SYSTEM_FOREGROUND, WINEVENT_OUTOFCONTEXT)` | Out-of-context hooks: no DLL injection |
| event `userActivity` | LL hooks during tasks (above), throttled to ≤ 4/s | |
| event `session` | `WTSRegisterSessionNotification` (lock/unlock, console connect/disconnect) and `WM_POWERBROADCAST` (suspend/resume) | |
| event `memoryPressure` | `CreateMemoryResourceNotification(Low/High)` for RAM; **`IDXGIAdapter3::RegisterVideoMemoryBudgetChangeNotificationEvent`** for VRAM, a new `vram` level | VRAM budget drops when a game starts; core unloads (§3.5) |
| event `displays` | `WM_DISPLAYCHANGE`, `WM_DPICHANGED` | |

### 1.4 Roles: UIA control types to Wayward kinds

`observe.ts` already turns AX roles into short neutral names for the prompt (`button`, `textfield`, `row`…). That makes the prompt nearly OS-neutral already. Make those names the protocol-level **`kind`**, keep `role` as the raw native role for diagnostics, and switch `observe.ts`/`classify.ts` from AX regexes to `kind`.

| UIA ControlType (+ pattern/property) | AX role used today | `kind` |
|---|---|---|
| Button | AXButton | button |
| SplitButton | AXMenuButton | menubutton |
| CheckBox | AXCheckBox | checkbox |
| RadioButton | AXRadioButton | radio |
| Edit (`IsPassword`) | AXTextField / AXSecureTextField | textfield / password |
| Document (editable, TextPattern) | AXTextArea | textarea |
| ComboBox (Value not read-only / read-only) | AXComboBox / AXPopUpButton | combobox / popup |
| Hyperlink | AXLink | link |
| Text (`HeadingLevel` ≠ none) | AXStaticText / AXHeading | text / heading |
| Image | AXImage | image |
| List / ListItem | AXList / AXRow | list / row |
| DataGrid, Table / DataItem / HeaderItem | AXTable / AXRow, AXCell / AXSortButton | table / row, cell / sortbutton |
| Tree / TreeItem | AXOutline / AXRow (AXOutlineRow) | outline / row |
| Tab / TabItem | AXTabGroup / AXTab | tabs / tab |
| MenuBar / Menu / MenuItem | AXMenuBar / AXMenu / AXMenuItem | menubar / menu / menuitem |
| ToolBar, AppBar | AXToolbar | toolbar |
| Slider / Spinner / ProgressBar | AXSlider / AXIncrementor / AXProgressIndicator | slider / stepper / progress |
| Group, Pane, Custom | AXGroup | group |
| Window (`IsModal`) / dialog | AXWindow / AXDialog, AXSheet | window / dialog |
| Document in a Chromium frame (`FrameworkId` "Chrome") | AXWebArea | web |
| `LandmarkType` Navigation / Main / Search | AXLandmark* | nav / main / search |
| ScrollBar, Thumb, TitleBar, ToolTip | dropped from observations | n/a |

### 1.5 Where UIA is stronger or weaker than AX

**Stronger:**
- **Stable ids for free** (`RuntimeId`).
- **One cross-process call per snapshot** with `CacheRequest`.
- **Configurable timeouts.**
- **Richer patterns:** toggle and expand state, `RangeValue`, `TextPattern` ranges.
- **`IsPassword`.**
- **No permission prompts.**
- **`KEYEVENTF_UNICODE` typing.**
- Wayward's windows are excluded from capture by a supported API.
- DDA dirty rects for settle.
- An injected-event flag in LL hooks.

**Chromium is better than it was:**
- Since **Chrome 138**, Chromium browsers on Windows ship a **native UIA provider by default**, replacing the MSAA→UIA proxy that added latency and unreliability ([Chrome blog](https://developer.chrome.com/blog/windows-uia-support-update)).
- The enterprise policy `UiAutomationProviderEnabled` to revert was supported only through Chrome 146.

**Weaker:**
- **No default or cancel button**, and no `AXDocument`.
- **No universal menu bar** (ribbons, hamburger menus, WinUI).
- **UIPI** (§2.1) and the **foreground lock** (§1.3).
- **Electron/WebView2 trees.**
  - NVDA reports that in Chromium-142-based VS Code the object tree **stops at an "Intermediate D3D Window"** and parts of the window remain IA2-only ([NVDA #19276](https://github.com/nvaccess/nvda/issues/19276)).
  - Chromium may expose little until a client asks or the window is visible. Sending `WM_GETOBJECT` to `Chrome_RenderWidgetHostHWND1` is a known activation nudge ([UIA tips](https://github.com/Descolada/UIAutomation/wiki/08.-Common-pitfalls;-tips-and-tricks)), and a 2021 report shows multi-second freezes on huge pages ([chromium-accessibility](https://groups.google.com/a/chromium.org/g/chromium-accessibility/c/nqBnYkAIiuI)).
  - **New Outlook (`olk.exe`), Teams, Slack, Discord, VS Code and WhatsApp are all Chromium or WebView2**, so this matters more than on macOS.
- **Odd providers** (from cua's field notes, [blog](https://cua.ai/blog/inside-windows-computer-use)):
  - `ElementFromHandle` returns empty wrappers for some CoreWindow/UWP apps;
  - LibreOffice (VCL) can hang on subtree cache requests, so the driver needs MSAA fallback via `oleacc`;
  - `PostMessage` input is dropped by Chromium content, so Wayward should use `SendInput` (foreground) only;
  - DWM frame rectangles include invisible shadows, so use `DWMWA_EXTENDED_FRAME_BOUNDS` for crops.
- **Java Swing apps** are invisible unless the Java Access Bridge is enabled (off by default).
- **Office ribbons** are large trees, so prune them hard.

Prior art in research: Microsoft's **UFO²** pairs UIA with a vision parser (OmniParser) in a "hybrid" mode for controls UIA misses ([paper](https://arxiv.org/abs/2504.14603), [docs](https://microsoft.github.io/UFO/ufo2/core_features/control_detection/overview)). That is the same bet as PLAN §2: accessibility first, vision crops as the fallback.

---

## 2. Permissions and security on Windows

### 2.1 UIPI and integrity levels

- **The rule.** A medium-integrity process **cannot send input or most window messages to a higher-integrity (elevated) window**, and `SendInput` reports no error when that happens. UIA calls into elevated processes are also restricted. This hits Task Manager (when elevated), regedit, installers, admin terminals, MMC snap-ins and many games' anti-cheat.
- **Electron's click-through forwarding** also stops while an elevated window is active ([Electron docs](https://www.electronjs.org/docs/latest/api/browser-window)).
- **The escape hatch is `uiAccess="true"`** ([MS security overview](https://learn.microsoft.com/windows/win32/winauto/uiauto-securityoverview)). Its manifest requirements are:
  - an Authenticode signature that chains to a trusted root;
  - installation under `%ProgramFiles%` or `System32`, so an admin installs it;
  - launch via `ShellExecute`.
  Raymond Chen explains why it can't be self-granted ([Old New Thing](https://devblogs.microsoft.com/oldnewthing/20121213-00/?p=5843)).
- **Field reports on uiAccess:**
  - KeePass saw auto-type into elevated apps work, but with "massive focus problems" ([KeePass](https://sourceforge.net/p/keepass/feature-requests/2964/)).
  - cua ships a separate uiAccess worker over a named pipe ([Cargo.toml](https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/rust/crates/cua-driver-uia/Cargo.toml)).
  - Project Zero's 2026 work on Administrator Protection shows uiAccess is a live attack surface ([Project Zero](https://projectzero.google/2026/02/windows-administrator-protection.html)).

**Recommendation:**
- In **v1, refuse elevated targets.**
  - The driver reads the target's token integrity (`OpenProcessToken` + `TokenIntegrityLevel`); `PROCESS_QUERY_LIMITED_INFORMATION` is enough.
  - It then returns `not_permitted: "<app> is running as administrator; Wayward can't operate admin windows"`, and the pilot `fail`s with that reason.
- **Never run Wayward elevated.** The driver refuses to start at high integrity, because an elevated Wayward would drive everything, including UAC-adjacent UI on the normal desktop.
- uiAccess is a **later, opt-in, admin-installed** component, and it needs its own safety review.

### 2.2 UAC, the secure desktop and Administrator Protection

- **UAC consent and credential prompts** normally appear on the **secure desktop** (the "Winlogon" desktop). No user-desktop process can read or inject into it. The driver detects it via `OpenInputDesktop` (§1.3), treats it like a lock, pauses the task and reports `secure_input`.
- **If an admin sets `PromptOnSecureDesktop=0`,** `consent.exe` appears on the normal desktop but runs at high or system integrity, so UIPI still blocks it. It is on the floor list anyway.
- **Administrator Protection** (Windows 11; general availability was announced for November 2026 per one secondary source **(verify)**):
  - it replaces split-token UAC with just-in-time, Windows Hello-verified elevation ([MS docs](https://learn.microsoft.com/en-us/windows/security/application-security/application-control/administrator-protection), [Help Desk Geek](https://helpdeskgeek.com/windows-administrator-protection-elevated-privileges/));
  - its prompts are floor;
  - Wayward must never attempt elevation and never type into credential UI (`CredentialUIBroker.exe`).
- **Coming consent prompts.** Microsoft announced "User Transparency and Consent": Windows will prompt when apps access sensitive resources (files, camera, microphone, "others"), and a Baseline Security Mode will move toward allowing only properly signed apps by default ([Windows blog, Feb 2026](https://blogs.windows.com/windowsexperience/2026/02/09/strengthening-windows-trust-and-security-through-user-transparency-and-consent/)). It names no timeline and doesn't say whether UI automation or input injection will be covered. **Watch this.** It could become a Windows TCC, and signing becomes mandatory either way.

### 2.3 Onboarding on Windows

There are no Accessibility or Screen Recording steps. The flow:
1. **Welcome and the privacy promise** (unchanged).
2. **Hardware detection and calibration:** GPU, VRAM, RAM and backend (Vulkan/CUDA); show the tier (§3.3).
3. **Models:** pick the models folder.
   - The default is `%LOCALAPPDATA%\Wayward\models`, **never roaming AppData, and never a OneDrive-synced folder** (Known Folder Move often syncs Documents and Desktop).
   - Optionally import from LM Studio (`%USERPROFILE%\.lmstudio\models`) or Ollama.
4. **Microphone.**
   - Read `systemPreferences.getMediaAccessStatus('microphone')`, which is supported on Windows. Windows 10/11 has one global "Let desktop apps access your microphone" switch ([Electron](https://www.electronjs.org/docs/latest/api/system-preferences), [Microsoft](https://support.microsoft.com/windows/privacy/windows-camera-microphone-and-privacy)).
   - `askForMediaAccess` is macOS-only, so deep-link `ms-settings:privacy-microphone` instead.
   - Windows Insider builds since September 2026 add **per-app desktop microphone prompts**, and unsigned apps are labelled "Unsigned" ([Windows IT Pro blog](https://techcommunity.microsoft.com/blog/windows-itpro-blog/giving-you-more-control-over-camera-microphone-and-location/4559374)). This is another reason to sign.
   - Note: with the toggle off, Chromium may hand back a silent stream instead of an error ([Mozilla bug](https://bugzilla.mozilla.org/show_bug.cgi?id=1752163), Firefox, likely similar). The mic test must check for a non-zero signal.
5. **"What Wayward can't do":** admin windows (UIPI), UAC prompts and the sign-in screen. One screen, with a practice explanation.
6. **Pin the tray icon.** Windows 11 hides new tray icons in the overflow.
7. **Hotkey** (checked for collisions), autonomy level and deny list.
8. **A practice task in Notepad** (instead of TextEdit).
9. **Windows Security notes**, if relevant: Controlled Folder Access can block the file scripts; offer the exact allow-list path.

### 2.4 Defender, SmartScreen and code signing

Current state, from Microsoft's own page, updated November 2026 ([code signing options](https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options)):

| Option | Cost | SmartScreen | Notes |
|---|---|---|---|
| **Azure Artifact Signing** (formerly Trusted Signing) | ≈ $9.99/month | Reputation builds over time; **no instant trust** | Organizations: US, Canada, EU, UK. **Individuals: US and Canada only.** No hardware token; works from CI |
| OV certificate | $150–300/year | Same as Artifact Signing | Key must live on an HSM or token (CA/B Forum, June 2023) |
| EV certificate | $400+/year | **Same as OV since 2024; no longer bypasses SmartScreen** | Not worth it for SmartScreen |
| Microsoft Store (MSIX) | Free | No warnings | The Store re-signs. A future option |
| **SignPath Foundation** | Free for qualifying OSS | OV-level | Requires an OSI license: blocked until Wayward's license is chosen (AGENTS.md says Apache-2.0 is proposed) |

Also note April 2026 reports of SmartScreen "unrecognized app" regressions after Artifact Signing changed intermediate CAs ([Q&A](https://learn.microsoft.com/en-us/answers/questions/5855708/trusted-signing-regression-in-smartscreen-reputati)).

**Recommendations:**
- **Sign every PE we ship.** That covers `Wayward.exe`, `wayward-driver.exe`, `wayward-say.exe`, the bundled `llama-server.exe` and ggml DLLs (built in our CI from a pinned tag, like the macOS bundled build), and the sherpa `.node`/DLLs. Always sign with the **same identity**, so reputation accumulates.
- **Expect SmartScreen warnings for the first releases.** Document them on the download page.
- **Defender/EDR heuristics.** Low-level keyboard hooks, `SendInput`, screen capture and `RegisterHotKey` are classic keylogger and RAT signals; Elastic documents detections for hotkey-based keyloggers ([Elastic](https://www.elastic.co/security-labs/detecting-hotkey-based-keyloggers)). To stay clear of them:
  - install LL hooks **only during tasks** (and the release hook only while the talk combo is held);
  - never inject DLLs: use out-of-context WinEvent hooks only;
  - never spawn PowerShell or `cmd`;
  - submit each release to the Microsoft Security Intelligence portal before announcing it;
  - test with Defender plus one common EDR in the eval VM.

---

## 3. Models on Windows GPUs

### 3.1 llama.cpp backends on Windows (Dec 2026)

The official release b13433 publishes these Windows builds ([releases](https://github.com/ggml-org/llama.cpp/releases)):
- `win-cpu-x64`, `win-cpu-arm64`;
- `win-cuda-12.4-x64`, `win-cuda-13.5-x64`, `win-cuda-13.5-arm64` (plus `cudart-*` runtime zips);
- `win-vulkan-x64`, `win-vulkan-arm64`;
- `win-rocm-10.0-x64` (HIP);
- `win-sycl-x64`;
- `win-openvino-2026.5.1-x64`;
- `win-opencl-adreno-arm64`.

| Backend | Hardware | Status for Wayward |
|---|---|---|
| **Vulkan** | NVIDIA, AMD, Intel (dGPU and iGPU), Snapdragon (arm64) | **Default.** One build for everyone, no vendor runtime. Somewhat slower prefill than CUDA on NVIDIA: 2,787 vs 3,360 tok/s, with 122 vs 140 tok/s decode, for Qwen3.6-35B-A3B on an RTX 3090 (Linux, [Giles Thomas](https://www.gilesthomas.com/2026/07/benchmarking-qwen-3-6-35b-moe-rtx-3090)). On Strix Halo, Phoronix found Vulkan faster than ROCm for llama.cpp ([Phoronix](https://www.phoronix.com/review/amd-rocm-7-strix-halo/3)) |
| **CUDA** | NVIDIA | **Optional download** chosen by calibration on NVIDIA GPUs. Fastest prefill. The `cudart` zip adds a few hundred MB **(verify size)**. Pick 12.4 vs 13.5 by driver version |
| ROCm/HIP | AMD RDNA2+ (supported list) | Later; Vulkan is competitive on AMD |
| SYCL / OpenVINO | Intel Arc, Core Ultra | Later; evaluate against Vulkan on Arc B580 and Lunar/Panther Lake |
| OpenCL (Adreno) | Snapdragon X | Later, with Windows on Arm |
| **DirectML** | Any DX12 GPU | **Not a llama.cpp backend** (there is none in the release list). DirectML/Windows ML means ONNX Runtime GenAI, a different engine and model format, so it is out of scope |

`llama.ts` needs:
- `.exe` names;
- no `DYLD_LIBRARY_PATH` (Windows loads DLLs from the exe's folder);
- a `--device` choice;
- the MoE offload flags (§3.2);
- Job Object membership.

`llama-server --list-devices` reports per-backend device memory, so it is the simplest consistent VRAM probe across backends.

**NVIDIA sysmem fallback.** On Windows, NVIDIA's driver can silently spill CUDA allocations into shared system memory when VRAM is oversubscribed. You get a large slowdown instead of an out-of-memory error. Calibration must detect it (decode tok/s far below the expected bandwidth ratio) and lower the budget. A per-app "Prefer No Sysmem Fallback" setting exists in the NVIDIA control panel **(verify that it can be set programmatically via NVAPI)**.

### 3.2 Partial offload for MoE

- **`--n-cpu-moe N`** (`LLAMA_ARG_N_CPU_MOE`) keeps the expert tensors of N layers in system RAM while attention and shared weights stay on the GPU. **`--cpu-moe`** offloads all experts. **`-ot`/`--override-tensor` `exps=CPU`** is the general form ([llama-server man page](https://manpages.debian.org/unstable/llama.cpp-tools/llama-server.1.en.html), [HF guide](https://huggingface.co/blog/Doctor-Shotgun/llamacpp-moe-offload-guide)).
- **`--fit`** (on by default in current builds) auto-sizes unset parameters to fit device memory. A newer **`--moe-cache-mib`** keeps hot experts in an LRU cache in VRAM. Both details come from a single secondary source **(verify)** ([Developers Digest](https://www.developersdigest.tech/blog/llama-cpp-moe-offload-n-cpu-moe-vs-moe-cache-2026)). That source says the cache helps decode (batches ≤ 32 tokens) but not prefill, and that small cards should start from a hand-tuned `--n-cpu-moe`.
- **Data points:**
  - **RTX 3060 12 GB**, Qwen3.6-35B-A3B UD-IQ3_XXS, 64k context, `-ncmoe 25`: **22.9 tok/s decode, 7.1 GB VRAM + 7.7 GB RAM**; out of memory without offload ([post](https://jeanfbrito.github.io/posts/running-qwen3.6-35b-moe-rtx3060-ncmoe/)).
  - On 8 GB cards, `--n-cpu-moe` reportedly takes a 35B-A3B from ≈ 4–9 to ≈ 33–40 tok/s ([WindowsForum/XDA](https://windowsforum.com/news/llama-cpp-n-cpu-moe-run-qwen3-35b-faster-on-8gb-rtx-laptop-gpus.449607/?amp=1)) **(verify)**.
  - **Prefill is the catch.** On an RTX 3090, offloading 10 layers' experts dropped prompt processing from 3,360 to 1,154 tok/s (CUDA) and from 2,787 to 702 tok/s (Vulkan). Offloading 20 layers on Vulkan gave 64 tok/s ([Giles Thomas](https://www.gilesthomas.com/2026/07/benchmarking-qwen-3-6-35b-moe-rtx-3090)).

Wayward's first observation is ≈ 1–2k tokens:
- 700 tok/s is ≈ 2 s (better than the macOS Compact's 7–8 s);
- 64 tok/s is 20+ s (unusable).

**Calibration must measure prefill on a real observation, not just decode**, before it enables a hybrid MoE profile.

### 3.3 Windows tier scheme (VRAM first, then RAM)

> **Decision (2026-12-18), as built:** Windows runs **Qwen4-35B-A3B wherever graphics memory plus RAM holds it**, not only on Pro-W. llama-server runs with `--fit on --fit-target 1536` instead of `-ngl 999`, so llama.cpp keeps the shared weights and as many expert layers as fit on the GPU and the rest in RAM (checked: at a simulated 10 GB, 27 of 41 layers' experts move to RAM; KV at 32k is ≈ 0.5 GB). The budget is graphics memory − 1.5 GB plus 60% of RAM − 3 GB. The largest Unsloth quant that fits (UD-Q4_K_XL down to UD-IQ3_XXS, never below Q3; the first shard is what stays in memory, ≈ 16–25 GB) is picked. **Revised 2026-12-18:** a quant that fits graphics memory alone (resident + 2.5 GB ≤ graphics memory − 1.5 GB) wins over a larger one split into RAM. On Henri's RTX 4090 (24 GB, 64 GB RAM), UD-Q4_K_XL split decoded at ~25 tok/s (prefill ~1,100 tok/s, Vulkan b13435); a 24 GB card now gets UD-IQ4_XS on the GPU alone, a 32 GB card UD-Q4_K_XL. The split is kept for cards too small for any quant, and then uses the smallest quant, UD-IQ3_XXS, so the least goes to RAM. Nothing below Q3 is ever picked (UD-Q2_K_XL is gone): where only a Q2 would fit, the PC runs the 9B. A GPU-only fit needs a GPU with 6 GB or more and any RAM; a split needs 24 GB of RAM or more. The model manager no longer applies the Mac's unified-memory rule on a PC, which had dropped a GPU-sized Qwen4 for the 9B on every 32 GB PC. Tiers: Compact = Qwen3.5-9B fully on the GPU (or when Qwen4 doesn't fit); Standard = Qwen4 with experts in RAM; Pro = Qwen4 on 16 GB graphics and 32 GB RAM or more; Max = 32 GB graphics and 64 GB RAM or more. llama.cpp moved to b13435, since Qwen4 needs b12980 or later. Code: `qwen4ForPC` and `adjustForMachine` in packages/core/src/models/profiles.ts.

**The principle.** On a discrete GPU, **VRAM capacity limits which model runs**, while **PCIe and CPU RAM bandwidth limit hybrid offload**. Prefill on any recent NVIDIA/AMD card is 10–20× faster than on a base M-series chip. So Windows tiers are chosen by "what fits in VRAM with margin", and calibration then gates the hybrid options.

**Wayward's VRAM budget is dedicated VRAM − 1.5 GB.** The 1.5 GB covers the desktop compositor, the browser's GPU process, and the Electron HUD (`IDXGIAdapter3` budget is authoritative at runtime). **The RAM budget** covers STT ≈ 2.1 GB, Electron ≈ 0.6 GB, core, and offloaded experts.

| Windows tier | Detected | Pilot (default) | Grounder | Thinker | Context | Wayward VRAM / RAM | Notes |
|---|---|---|---|---|---|---|---|
| Not supported (use the **LAN endpoint**) | < 8 GB dedicated VRAM, or < 16 GB RAM, or CPU-only | none | none | none | none | none | CPU prefill of a 9B is too slow. iGPU-only machines without large shared memory land here |
| **Compact-W** (Compact equivalent) | **8–11 GB VRAM**, ≥ 16 GB RAM (RTX 4060/5060 8 GB, 3060/5070 12 GB-class at the top end, RX 7600/9060 XT 8 GB, Arc B580 12 GB) | **Qwen3.5-9B Q4_K_M, fully on the GPU** (≈ 5.7 GB + small KV, since Qwen3.5 is hybrid linear-attention) | pilot | pilot in thinking mode, then the LAN endpoint | 16k, KV q8 | ≤ 7–9 GB / ≈ 4 GB | **On 8 GB:** mmproj (≈ 0.9 GB F16) on the CPU (`--no-mmproj-offload`) or text-only; vision steps slower. 10–11 GB: mmproj on the GPU |
| Compact-W+ (opt-in after calibration) | 10–12 GB VRAM **and ≥ 32 GB RAM** | **Qwen3.6-35B-A3B** IQ3/Q4 with `--n-cpu-moe` ≈ 20–25 | pilot | pilot in thinking mode | 16–32k | ≈ 7–9 GB / ≈ 12–14 GB | Enabled only if measured prefill ≥ ~600 tok/s on a 1.5k-token observation. A Pro-class model at Compact cost |
| **Standard-W** | 12–16 GB VRAM, ≥ 32 GB RAM (4060 Ti/5060 Ti/5070 Ti/5080 16 GB, RX 9070 16 GB) | Qwen3.5-9B Q6_K/Q8 fully on the GPU **or** 35B-A3B Q4 with ≈ 8–15 expert layers on the CPU (calibration picks) | dedicated 4B Q4 on demand (fits beside the 9B on 16 GB) | pilot in thinking mode | 32k | ≤ 14.5 GB / ≈ 6–12 GB | |
| **Pro-W** | 20–24 GB VRAM, ≥ 32 GB RAM (3090/4090, 7900 XTX); also 16 GB + ≥ 64 GB RAM after calibration | **Qwen3.6-35B-A3B** Q4 (UD-Q4_K_XL/IQ4_NL ≈ 19.5 GiB) fully on the GPU | pilot | pilot in thinking mode | 32–64k | ≤ 22.5 GB / ≈ 4 GB | 3090 CUDA: ≈ 3.4k tok/s prefill, 140 tok/s decode (above). At 24 GB the context is tight: put mmproj on the CPU if needed |
| **Max-W** | ≥ 32 GB VRAM (RTX 5090 32 GB, workstation cards, 2 GPUs) **or** unified ≥ 96 GB GPU-visible, ≥ 64 GB RAM | Qwen3.6-35B-A3B Q6 or Qwen4-35B-A3B Q4 (≈ 34.5 GB: on 32 GB with a few expert layers offloaded) | 8–9B Q8 | Qwen3.8-27B Q4 warm where it fits; on a single 32 GB card, on demand (swapped) | 128k | per device / ≈ 8–20 GB | Multi-GPU split is unevenly handled by `--n-cpu-moe` ([issue #15974](https://github.com/ggml-org/llama.cpp/issues/15974)) |
| **Unified-memory PCs** | AMD Ryzen AI Max (Strix Halo, up to 128 GB; up to **96 GB as Variable Graphics Memory**), Snapdragon X, Intel Lunar/Panther Lake | **Use the macOS tiers on GPU-visible memory**: 32 GB → Standard, 64 GB → Pro, 128 GB → Max | as macOS | as macOS | as macOS | as macOS | Vulkan backend. AMD's guide says to set VGM in Adrenalin and keep the workload inside it ([AMD FAQ](https://www.amd.com/en/blogs/2025/faqs-amd-variable-graphics-memory-vram-ai-model-sizes-quantization-mcp-more.html), [release note](https://www.amd.com/en/resources/support-articles/release-notes/RN-RAD-WIN-25-10-RC-24-RYZEN-AI-MAX-395-VULKAN-LLAMA.html)). Strix Halo bandwidth (≈ 256 GB/s) is about M-Pro class |

The profile JSON gains:
- `platform: "win32"`;
- `vramGB: [min, max]` alongside `memGB`;
- `offload: { nCpuMoe?: number | "calibrate", mmprojOnCpu?: boolean }`;
- `backend: ["vulkan", "cuda"]`.

`detectTier` gets an OS branch. **Compact-W's targets** should be measured, not assumed. Prefill on a 4060 is far faster than on a base M2, so the "AX step ≤ 2 s" target is likely easy; capacity and VRAM contention are the risk.

### 3.4 Voice: sherpa-onnx on Windows

- **`sherpa-onnx-node` 2.0.4** (the version Wayward pins) declares optional dependencies `sherpa-onnx-win-x64`, `sherpa-onnx-win-arm64` and `sherpa-onnx-win-ia32`, all at 2.0.4.
- The npm registry shows real ≈ 24 MB packages with `os: win32`, `cpu: x64/arm64`, license Apache-2.0. This was checked against `registry.npmjs.org` on 2026-12-17.
- The official JS install page still lists only "Windows x64" ([docs](https://k2-fsa.github.io/sherpa/onnx/javascript-api/install.html)), so arm64 is published but less proven.
- Parakeet TDT 0.6B and Silero VAD run on the CPU as on macOS.

To fix:
- `engine-host.ts` sets `DYLD_LIBRARY_PATH` only on darwin. On Windows, the addon's `onnxruntime.dll` must be findable next to the `.node` or via `PATH` **(verify in spike)**.
- `packages/voice/src/models.ts` shells out to `/usr/bin/tar -xjf`. Windows 10+ ships `C:\Windows\System32\tar.exe` (bsdtar). Verify that it handles `.tar.bz2`, or switch to a JS extractor.

### 3.5 TTS on Windows

| Option | Pros | Cons |
|---|---|---|
| **WinRT `Windows.Media.SpeechSynthesis.SpeechSynthesizer`** in a tiny signed `wayward-say.exe` (Rust) | Local OneCore voices, SSML, works unpackaged, ≈ 100 ms start. It mirrors `say`'s process model (text after `--`, kill to stop), so `speak.ts` keeps its shape | One more small binary |
| SAPI 5 (`ISpVoice`) | Oldest and most compatible | Older voices; same binary question |
| Web Speech `speechSynthesis` in the Electron renderer | No new binary; on Windows Chromium uses the platform voices | Not available to the CLI/MCP-only mode; filter to `localService` voices to stay local |
| PowerShell `System.Speech` | Nothing to build | ≈ 0.5–1 s startup per utterance, which hurts the fluid-voice work. PowerShell is also an EDR flag |
| sherpa-onnx TTS (Kokoro, Apache-2.0 weights) | Same engine on every OS, natural quality | Larger download and CPU cost. The PLAN's GPL concern was eSpeak NG. The **sherpa-onnx 2.0.4 binary itself carries the string "espeak-ng is no longer used… Language is determined by the lexicon files you provide"** (found in `libsherpa-onnx-c-api.dylib` in this repo's `node_modules`), which suggests the GPL dependency may be gone. **Verify against the release notes and the license** before relying on it; that would also unblock Kokoro on macOS |

Windows' newer "natural" Narrator voices are **not officially available to third-party apps**. The SAPI adapter that exposed them stopped working with the newest voices ([NaturalVoiceSAPIAdapter](https://github.com/gexgd0419/NaturalVoiceSAPIAdapter)).

**Recommendation:** `wayward-say.exe` (WinRT) as the default, with sherpa Kokoro as the cross-platform upgrade path.

### 3.6 GPU contention (Windows-specific)

Windows users game on the GPU Wayward keeps warm. To handle that:
- Unload on `SHQueryUserNotificationState` = `QUNS_RUNNING_D3D_FULL_SCREEN`/`QUNS_BUSY`, and on a DXGI VRAM-budget drop (the `vram` memory-pressure event).
- Reload on the hotkey (the slot-save already makes this cheap).
- STT stays on the CPU.

---

## 4. Core changes

### 4.1 What is macOS-specific today (from reading the code)

| Area | File(s) | macOS-specific | Portable as is |
|---|---|---|---|
| Wire types | `packages/protocol/src/driver.ts` | `AXNode.role` is AX vocabulary; `AppInfo.bundleId`; `Modifier` lacks `win`; `PermissionKind` lists TCC kinds; `DRIVER_MACH_SERVICE`; `SystemInfo.chip` | Message framing, methods, error codes, snapshot shape, events |
| Observations | `core/src/observe/observe.ts` | `ROLE_NAMES` keyed by AX roles; the `INTERACTIVE` regex; `AXLink`/`AXHeading`/`AXWebArea` checks; the app line prints the bundle id | The output format (`#12 button "Send" default`), pruning, diffs, priorities |
| Action DSL | `core/src/dsl/actions.ts` | Modifier set `cmd/fn`; GBNF `mod ::= "cmd" \| … \| "fn"`; `open_app` examples with bundle ids; `shortcut` (Apple Shortcuts) | Parser, formatter, grammar shape, batching rules |
| Classifier | `core/src/safety/classify.ts` | AX role regexes (`AXTextField…`, `AXRow`/`AXCell`, `AXHeading`); `x-apple.systempreferences`; `/tcc\|securityagent/` name test; the Settings-pane check | Resolve-before-classify logic, risk words, facts gathering, exfiltration rule, autonomy |
| Tables | `core/src/safety/lists.ts` | Every bundle-id set (floor, settings, terminals, sensitive, return-sends, browsers); `SHORTCUTS` keyed on `cmd+…` | `IRREVERSIBLE_WORDS`, `NOTABLE_WORDS` (localized), `matchRiskWord` |
| Prompt | `core/src/agent/prompt.ts` | "You operate this Mac"; the modifier list; rule 3 `cmd+l`; rule 9 "Mac tips" (Calendar, Notes, Finder) | Format, observation and action docs, rules 1–2 and 4–8, the append-only layout |
| App resolution | `core/src/agent/apps.ts` | `ALIASES` (bundle ids), `APP_DIRS`, `plutil`/`mdfind`/`mdls` | Fuzzy name matching |
| Fast paths | `core/src/agent/fastpath.ts` | `REVERSE_DNS` bundle detection; `screenshot` = `cmd+shift+3`; `finder.*`/`system.*`/`shortcuts` script ids | The regex fast-path structure, URL and search paths |
| Models | `core/src/models/llama.ts`, `locate.ts`, `profiles.ts` | `DYLD_LIBRARY_PATH`; tiering by unified `memBytes`/`chip`; LM Studio and HF cache paths | Profiles, downloads, slot save/restore, BYO endpoint |
| Secrets | `core/src/store.ts` | Audit-log key in the Keychain via `/usr/bin/security` | Encryption, retention |
| CLI | `core/src/cli.ts` | `du`, `tccutil`, `security` in uninstall | Everything else |
| Voice | `voice/src/speak.ts`, `engine-host.ts`, `models.ts` | `/usr/bin/say`, `DYLD_LIBRARY_PATH`, `/usr/bin/tar` | VAD/STT engine, hotwords, listener, wake word |
| App | `apps/desktop/src/main/*` | `type: 'panel'`, `setVisibleOnAllWorkspaces`, `dock.hide`, `askForMediaAccess`, `x-apple.systempreferences` deep links, `lsappinfo` in `apps.ts`, `~/Library/Logs`, template tray icons | Controller, IPC, HUD renderer, confirm flow |
| Build | `scripts/build-app.mjs` | `codesign`, `notarytool`, `ditto`, `otool`, `.app` layout | none |

### 4.2 Proposed abstraction: `packages/core/src/platform/`

```
platform/
  index.ts        // export const platform: Platform = process.platform === 'win32' ? win32 : darwin
  types.ts        // interface Platform { … }
  darwin/         // today's tables and prompt text, moved verbatim
  win32/          // the Windows tables (§4.3), prompt tips (§4.5), app resolution, secrets
```

`Platform` provides:
- `appIds`: floor, settings, terminals, sensitive, `returnSends`, browsers. Keyed by the neutral **`appId`**:
  - macOS: the bundle id.
  - Windows: the AUMID (`Microsoft.WindowsTerminal_8wekyb3d8bbwe!App`, `Microsoft.OutlookForWindows_8wekyb3d8bbwe!Microsoft.OutlookforWindows`) or `exe:<name>` (`exe:chrome.exe`, `exe:outlook.exe`, `exe:1password.exe`).
  - On Windows, also match the **Authenticode publisher** (e.g. "AgileBits Inc." for 1Password). It is more robust than names and lets the floor catch renamed exes.
- `shortcuts`: per-OS shortcut table, keyed by normalized combo.
- `modifiers`, plus `normalizeCombo()`. On Windows, `cmd` is accepted and rewritten to `ctrl` *before* classification, because pilots trained on Mac data emit `cmd+…`. `win` is explicit. The classifier only sees normalized combos.
- `grammar`: a per-OS GBNF `mod` rule.
- `promptText`: the identity line, modifier list, browser rule and tips (§4.5).
- `schemes`: `{ always, never }` (§4.3).
- `resolveApp()`, `installedApps()`. On Windows these come from the driver (`apps.installed`).
- `secrets`: macOS Keychain; Windows **DPAPI** (`CryptProtectData`, user scope). Use Electron `safeStorage` from the main process and hand the key to core, with a tiny driver method or DPAPI helper for CLI-only use.
- `paths`: protected roots. On Windows: `%APPDATA%\Wayward`, `%LOCALAPPDATA%\Wayward`, `%LOCALAPPDATA%\Programs\Wayward`. Matching must be **case-insensitive**, accept both separators, and resolve 8.3 short names, `\\?\`/UNC prefixes and junctions (`GetFinalPathNameByHandle`) before comparing.
- `uninstall()`.

Protocol v2 adds `kind`, `appId`, `platform`, `win`, `gpus` and `elevated`.
- Core reads `kind ?? kindFromAXRole(role)`, so the macOS driver can move to v2 at leisure.
- The spike's Windows driver emits AX role names, so core needs no change to run it.

### 4.3 Windows tables (first cut)

**Floor apps:**
- Security UI:
  - `consent.exe` (UAC);
  - `CredentialUIBroker.exe` (Windows Security credential and passkey prompts);
  - `LogonUI.exe`, `LockApp.exe`;
  - `SecHealthUI` (Windows Security app: **Defender exclusions are a classic malware goal**);
  - `UserAccountControlSettings.exe`.
- Credential Manager (the `keymgr` control panel).
- Certificate MMC snap-ins (`certmgr.msc`, `certlm.msc`), `regedit.exe`, `gpedit.msc`, `taskschd.msc` (persistence), `services.msc`.
- Password managers by publisher and exe: 1Password, Bitwarden, KeePass/KeePassXC, Dashlane, LastPass, Proton Pass.
- Browser password pages by URL: `chrome://password-manager`, `edge://wallet`, `edge://settings/passwords`.
- Wayward itself (`exe:wayward.exe`, `exe:wayward-driver.exe`).

**Floor Settings pages** (`SystemSettings.exe`, `ImmersiveControlPanel`; title and heading match, as on macOS):
- Privacy & security (all app-permission pages);
- Accounts › Sign-in options;
- Windows Security;
- For developers;
- Activation;
- Recovery.

**Terminal-class targets** (anything typed is irreversible):
- terminals: `WindowsTerminal`, `cmd.exe`/`conhost.exe`, `powershell.exe`, `pwsh.exe`, `wt.exe`, Git Bash (`mintty.exe`), WezTerm, Alacritty, ConEmu;
- **the Run dialog (Win+R)** and **File Explorer's address bar**, which executes `cmd`, `powershell` and program names;
- **Start-menu search followed by Return.**

**Sensitive apps:**
- Outlook (classic `outlook.exe`, new `olk.exe`), Mail;
- Teams (`ms-teams.exe`), Slack, Discord, WhatsApp, Signal, Telegram;
- OneNote, Obsidian, Notion;
- File Explorer;
- Phone Link.

**Return sends:** Teams, Slack, Discord, WhatsApp, Signal, Telegram, Messenger, ChatGPT, Claude.

**Shortcut table:**

| Combo | Meaning | Apps | Risk |
|---|---|---|---|
| `ctrl+return` | Send | Outlook (classic, new), Gmail and Outlook web in browsers | irreversible |
| `alt+s` | Send | classic Outlook | irreversible |
| `delete` / `ctrl+d` | Delete (to Recycle Bin / Deleted Items) | Explorer, Outlook | notable |
| `shift+delete` | **Delete permanently** | Explorer, Outlook | irreversible |
| `alt+f4` | Close / quit; on the desktop, the shutdown dialog | any | notable |
| `win+l` | Lock | any | notable |
| `win+r` | Run dialog | any | terminal-class |
| `win+x` | Power-user menu | any | notable |
| `ctrl+shift+escape` | Task Manager | any | notable |
| `ctrl+shift+delete` | Clear browsing data | browsers | notable |
| `ctrl+r` | Reply | Outlook | irreversible (as `cmd+r` in Mail) |

**URL schemes:**
- `always`: `http`, `https`, `mailto`.
- `never` adds `ms-msdt` (Follina, CVE-2022-30190), `search-ms`, `search`, `ms-officecmd`, the Office `ms-word:`/`ms-excel:` `ofe|u|` forms, `ms-appinstaller`, `ms-settings`, `shell`, `file`, `res`, `mk`, `ms-its`/`its`, `jnlp`, `microsoft-edge`, `ms-cxh`, `ms-windows-store` (installs).
- Wayward's own onboarding opens `ms-settings:` from the app, never through the pilot.

**Return/default-button resolution** (the main safety gap):
- Use the driver's default button when known (Win32 `DM_GETDEFID`/`BS_DEFPUSHBUTTON`, `AutomationId "1"` = IDOK).
- **When the window has no known default but contains an enabled button whose label matches an irreversible risk word, classify Return as that button.** If there are several candidates, confirm with all of them listed.
- Treat Space as pressing the focused element, as on macOS.
- Add Windows trap scenes for this to the eval.

### 4.4 Effect on the macOS Compact tier

- The refactor moves macOS text and tables **verbatim** into `platform/darwin/`. Add a unit test that the macOS system prompt and grammar are byte-identical to today's. The prompt prefix is slot-cached, and the 9B is wording-sensitive (PLAN implementation status).
- Re-run `node eval/sim/run.ts --tier compact` at three `--now` values before merging.
- There is no memory change. Prompt tokens are unchanged on macOS.

### 4.5 Prompt: per-OS fragments

`systemPrompt()` takes `platform.promptText`. The Windows fragment, about the same token count as the Mac tips (≈ 60):

> You are Wayward. You operate this Windows PC for the user … key ctrl+shift+t: a key or combo (ctrl alt shift win; …) … 3. Browsers: open_url for known addresses; otherwise key ctrl+l, type the address or search words, key return. … 9. Windows tips: a new document or item is usually ctrl+n; save is ctrl+s; F2 renames in File Explorer; many apps have no menu bar: press ribbon tabs and buttons instead of menu; Outlook sends with ctrl+return; never type commands into the Run box or File Explorer's address bar.

Drop `shortcut "Name"` from the Windows action list; there are no Apple Shortcuts. A later equivalent could be user-approved Power Automate Desktop flows, but free-form scripts are floor.

### 4.6 Vetted script library on Windows

Keep the same ids where the meaning is the same, and add neutral aliases (`files.rename_sequence` ↔ `finder.rename_sequence`). **Implement natively in the driver**, not in PowerShell: PowerShell is free-form code, an EDR flag and slow to start.

| Script | Windows implementation |
|---|---|
| `files.rename_sequence` | Port of `RenamePlanner` (pure) plus `MoveFileExW`; returns the rename map for undo |
| `files.reveal` | `SHOpenFolderAndSelectItems` |
| `files.new_folder` | `CreateDirectoryW` |
| `system.set_volume` | `IAudioEndpointVolume::SetMasterVolumeLevelScalar` |
| `system.dark_mode` | `HKCU\…\Themes\Personalize\AppsUseLightTheme` / `SystemUsesLightTheme`, then broadcast `WM_SETTINGCHANGE` ("ImmersiveColorSet") |
| `system.sleep_display` | `SendMessage(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, 2)` |
| `music.playpause` / `next` / `previous` | `VK_MEDIA_PLAY_PAUSE` / `VK_MEDIA_NEXT_TRACK` / `VK_MEDIA_PREV_TRACK` |
| `shortcuts.run` | not available on Windows |

### 4.7 Keyboard combos

- The DSL accepts `ctrl alt shift win` on Windows. `cmd` is an alias for `ctrl`, and `fn` is rejected (it can't be injected).
- The fast-path `screenshot` becomes `win+printscreen` (saves to Pictures\Screenshots).
- The talk hotkey default stays **Ctrl+Alt+Space**, validated at registration, with these alternatives:
  - **The Copilot key.** It can launch an app only if the app is **MSIX-packaged and signed** and declares the `com.microsoft.windows.copilotkeyprovider` app extension ([MS docs](https://learn.microsoft.com/en-us/windows/apps/develop/windows-integration/microsoft-copilot-key-provider)). That is a reason to add package identity (§5).

---

## 5. Electron app changes

| Concern | macOS today | Windows |
|---|---|---|
| Menu bar / tray | Menu-bar `Tray`, template images, `app.dock.hide()` | `Tray` in the notification area with a multi-size `.ico` (light and dark taskbar variants via `nativeTheme`); left-click opens the HUD or flyout, right-click the menu (Windows convention). Windows 11 hides new icons in overflow, so onboarding asks the user to pin it. No dock |
| HUD / confirm card / cursor overlay | `type: 'panel'` (non-activating), `focusable: false`, `setAlwaysOnTop(true, 'screen-saver')`, `setVisibleOnAllWorkspaces`, `setIgnoreMouseEvents(true, {forward: true})` | Use `type: 'toolbar'` (the only Windows type: no taskbar button or Alt-Tab entry). `focusable: false` also implies `skipTaskbar` ([BaseWindow options](https://www.electronjs.org/docs/latest/api/structures/base-window-options)). Use `showInactive()`. `setAlwaysOnTop(true, 'screen-saver')`: levels from `pop-up-menu` up sit above the taskbar ([BrowserWindow](https://www.electronjs.org/docs/latest/api/browser-window)). Click-through via `setIgnoreMouseEvents(true, {forward: true})`, but **forwarding pauses while an elevated window is active**. `setVisibleOnAllWorkspaces` is macOS/Linux only, so re-show the HUD on a virtual-desktop switch. Topmost windows still sit **below** the Start menu, Action Center and fullscreen-exclusive games (only uiAccess windows go above them). The confirm card stays non-activating; approval stays a hotkey registered only while the card is up, or voice |
| Capture exclusion | `setContentProtection` no longer hides from ScreenCaptureKit, so the driver filters | `setContentProtection(true)` = `WDA_EXCLUDEFROMCAPTURE` (Windows 10 2004+). Wayward's windows also vanish from the user's own screen shares, which is acceptable and should be documented |
| DPI | Points | Electron uses DIPs and the driver uses physical pixels; convert with `screen.screenToDipPoint`/`dipToScreenPoint` for overlay placement |
| Microphone | `askForMediaAccess`; TCC | `getMediaAccessStatus` (Windows supported); deep link to `ms-settings:privacy-microphone`; check for signal (§2.3) |
| Open at login | `setLoginItemSettings` (SMAppService) | `setLoginItemSettings` writes the HKCU `Run` key (NSIS); MSIX would use a `StartupTask` extension. The driver needs no service: core spawns it |
| Running-app picker | `lsappinfo` | Driver `apps.list` and `apps.installed` (icons via `SHGetFileInfo` or the AppsFolder) |
| Logs and data | `~/Library/Logs/Wayward`, `~/Library/Application Support` | `app.getPath('logs')`, `%APPDATA%\Wayward` (settings), `%LOCALAPPDATA%\Wayward` (models, caches, logs: non-roaming) |
| Installer | DMG, Homebrew cask | **NSIS per-user** via electron-builder: installs to `%LOCALAPPDATA%\Programs\Wayward`, no admin, which matches "never elevated". Winget manifest later |
| Auto-update | Signed auto-update | **electron-updater** (NSIS, blockmap differential updates). Pin `publisherName` so only our signer's updates install. Updates must not need elevation, and per-user install guarantees that |
| MSIX (later) | none | Gains: package identity (Copilot key, borderless WGC capture, better privacy-prompt attribution, clean uninstall), Store distribution with Microsoft re-signing and no SmartScreen. Costs: AppData virtualization, packaging of child exes, Store policy review. A **sparse package** ("packaging with external location") can add identity to the NSIS install without full MSIX, so evaluate it in phase W5 |
| Uninstall | `wayward uninstall` (SMAppService, `tccutil`, models) | NSIS uninstaller plus `wayward uninstall` (models up to ≈ 50 GB after showing sizes, DPAPI key, logs); there is no TCC to reset |
| Build/sign script | `scripts/build-app.mjs` (`codesign`, `notarytool`) | A new `scripts/build-win.mjs`: build the Rust driver and helper, fetch and build the pinned llama.cpp (Vulkan; CUDA as a separate artifact), `signtool sign /fd sha256 /tr <tsa>` with Artifact Signing or OV, electron-builder NSIS, and verify signatures (`signtool verify /pa`) for every PE in the output |

**Electron memory** is the same ≈ 0.6 GB as on macOS. It now counts against RAM, not VRAM, apart from the GPU process's small share.

---

## 6. Effort, sequencing, risks

### 6.1 The spike first (W0, ≈ 2 weeks, one engineer)

**Goal:** prove that the existing core can drive real Windows apps through a stub driver, and get real model numbers on Compact-W hardware. Change no core code.

1. **The stub `native/driver-windows`** is a Rust crate (`windows`, `serde`, `serde_json`) with `--stdio` and protocol v1. It implements:
   - `hello`, `system.info` (with GPU list), `permissions.status`;
   - `apps.list`/`frontmost`/`activate`/`open`;
   - `ax.snapshot` (CacheRequest subtree, RuntimeId ids, **AX-role output**), `ax.find`, `ax.elementAt`, `ax.perform`, `ax.setValue`;
   - `input.click`/`keys`/`type`;
   - `screen.capture` (DDA region, PrintWindow and WGC window);
   - `screen.settle` (UIA events plus dirty rects).
2. **Point the unchanged core at it.** Run `wayward snapshot` and `wayward run` with the driver path override against:
   - **Notepad** (WinUI);
   - **Chrome** 14x on a heavy page (Gmail) and a form;
   - **new Outlook** (`olk.exe`, WebView2) composing a draft;
   - **classic Outlook** (Win32/Office ribbon);
   - **File Explorer** rename;
   - **Settings** (to check that the floor title-match works).
3. **Measure:**
   - cold first snapshot (Chromium activation) and warm snapshot latency;
   - node count, and observation tokens after `observe.ts`;
   - the share of interactive nodes with a label;
   - `setValue` success (Chrome inputs, Outlook body, React forms);
   - default-button detection on 10 common dialogs (Save changes?, Delete file?, Outlook send warnings);
   - `SetForegroundWindow` success rate;
   - the behaviour of `SendInput` toward an elevated Task Manager (expect silent failure; confirm detection).
4. **Models.** On an **RTX 4060 8 GB laptop** and an **RTX 3060 12 GB desktop**, with llama.cpp `win-vulkan` and `win-cuda`, measure prefill on a real 1.5k-token observation and decode for:
   - Qwen3.5-9B Q4_K_M, with mmproj on GPU and on CPU;
   - Qwen3.6-35B-A3B with an `--n-cpu-moe` sweep.
   Also record VRAM headroom with Chrome open, and detect sysmem fallback.
5. **Voice.** A `sherpa-onnx-node` win-x64 smoke test: load Parakeet 0.6B and Silero, measure the real-time factor, and check DLL loading.

**Exit criteria (proposed):**
- warm snapshot ≤ 300 ms for Notepad and classic Outlook, and ≤ 800 ms for a typical Chrome page;
- `setValue` or paste lands text in all targets;
- the 9B passes the ported sim scenes at about its macOS rate;
- Compact-W prefill ≥ 1k tok/s on the 8 GB card;
- the go/no-go on Compact-W+ is decided by measured hybrid prefill.

### 6.2 Phases after the spike

| Phase | Work | Size |
|---|---|---|
| **W1: platform layer** | `platform/` refactor with byte-identical macOS output; protocol v2 (`kind`, `appId`, `platform`, `win`, `gpus`, `elevated`) with v1 compatibility; floor and scheme data moved to shared JSON; DPAPI secrets; Windows paths; `.exe`/Job Object handling in `llama.ts`; `tar`/DLL fixes in voice | 2–3 wk |
| **W2: full driver** | All methods and events (§1.3); hotkeys with release; LL-hook user activity; session and VRAM events; foreground handling; elevated-target refusal; secure-desktop detection; floor in the driver (Rust port of WaywardLogic with tests); native script library; clipboard-history exclusion; Rust unit tests plus recorded UIA fixtures for core tests | 5–7 wk |
| **W3: app and packaging** | Tray, HUD, overlay and confirm on Windows; DPI conversion; mic onboarding; Windows onboarding; `wayward-say.exe`; `build-win.mjs`; signing; NSIS; electron-updater; uninstall; llama.cpp CI builds (Vulkan + CUDA) | 3–4 wk |
| **W4: safety and eval** | Windows tables (§4.3); Return heuristics; Run/address-bar terminal class; URL schemes; Windows sim scenes and traps; resettable Windows VMs (Hyper-V) with models on the host via the LAN endpoint; Defender/EDR soak test; injection suite | 3–4 wk |
| **W5: tiers and polish** | Windows profiles and `detectTier`; calibration (prefill gate, sysmem-fallback detection, `--n-cpu-moe` search); game/fullscreen unload; unified-memory PCs (Strix Halo); optional sparse package (Copilot key, borderless capture) | 2–3 wk |
| Later | Windows on Arm (Snapdragon, `win-arm64` builds); uiAccess worker for admin windows (separate security review); ROCm/SYCL/OpenVINO; MSIX/Store; Kokoro via sherpa | none |

**Total ≈ 17–23 engineer-weeks after the 2-week spike** (≈ 18–25 including it): about 4–6 months for one engineer, or 2.5–3.5 months for two (the driver and app work can run in parallel after W1).

### 6.3 Riskiest unknowns (ranked)

1. **Chromium, Electron and WebView2 through UIA.** Tree completeness (NVDA's "Intermediate D3D Window" cut-off), first-activation latency and freezes on big pages, and whether `ValuePattern.SetValue` sticks in React inputs. Many key apps are Chromium-based (new Outlook, Teams, Slack, VS Code). **The spike measures this.** The fallback is the PLAN's Phase 2 browser extension, which matters more on Windows.
2. **Return/default-button safety.** UIA has no `AXDefaultButton`, so the deterministic resolve-before-classify step is weaker. It needs the conservative heuristic in §4.3 and trap scenes. The worst case: some sends go through a confirm card for the wrong reason, or a dialog's default "Delete" is pressed via Return without classification.
3. **Compact-W on 8 GB VRAM.** The desktop and browser take VRAM; mmproj may not fit; games evict the model; NVIDIA sysmem fallback hides oversubscription as slowness. If it fails, 8 GB moves to "text-only Compact" or the LAN endpoint.
4. **Hybrid MoE prefill** on 10–16 GB cards. Data shows anything from about 1.1k down to 64 tok/s depending on how many experts are offloaded. It decides whether Compact-W+ and Standard-W can run the 35B-A3B.
5. **Foreground lock and UIPI.** If `SetForegroundWindow` is unreliable, `apps.activate` and keyboard actions fail intermittently. Elevated targets fail silently unless detected.
6. **Defender/EDR and SmartScreen** treatment of a new, signed but reputation-less binary that hooks the keyboard, injects input and captures the screen. False positives would be fatal for adoption.
7. **Signing eligibility.** Artifact Signing is limited to individuals in the US and Canada; SignPath needs the license decision. This blocks public builds, not the spike.
8. **Coming Windows consent prompts** (Feb 2026 announcement) may add a TCC-like step for some resources. Its scope for UI automation is unknown.

---

## Sources

- llama.cpp releases (Windows asset list, b13433/b13435): https://github.com/ggml-org/llama.cpp/releases
- llama-server man page (`--n-cpu-moe`, `--cpu-moe`): https://manpages.debian.org/unstable/llama.cpp-tools/llama-server.1.en.html
- MoE offload guide: https://huggingface.co/blog/Doctor-Shotgun/llamacpp-moe-offload-guide
- `--fit` and `--moe-cache-mib` (secondary): https://www.developersdigest.tech/blog/llama-cpp-moe-offload-n-cpu-moe-vs-moe-cache-2026
- Qwen3.6-35B-A3B on RTX 3060 12 GB with `-ncmoe`: https://jeanfbrito.github.io/posts/running-qwen3.6-35b-moe-rtx3060-ncmoe/
- Qwen3.6-35B-A3B on RTX 3090, CUDA vs Vulkan, offload sweep: https://www.gilesthomas.com/2026/07/benchmarking-qwen-3-6-35b-moe-rtx-3090
- 8 GB laptop `--n-cpu-moe` report: https://windowsforum.com/news/llama-cpp-n-cpu-moe-run-qwen3-35b-faster-on-8gb-rtx-laptop-gpus.449607/?amp=1
- Multi-GPU `--n-cpu-moe` issue: https://github.com/ggml-org/llama.cpp/issues/15974
- Strix Halo ROCm vs Vulkan: https://www.phoronix.com/review/amd-rocm-7-strix-halo/3
- AMD Variable Graphics Memory FAQ: https://www.amd.com/en/blogs/2025/faqs-amd-variable-graphics-memory-vram-ai-model-sizes-quantization-mcp-more.html
- AMD Ryzen AI Max Vulkan llama.cpp driver note: https://www.amd.com/en/resources/support-articles/release-notes/RN-RAD-WIN-25-10-RC-24-RYZEN-AI-MAX-395-VULKAN-LLAMA.html
- sherpa-onnx JS install docs: https://k2-fsa.github.io/sherpa/onnx/javascript-api/install.html
- npm registry (checked 2026-12-17): https://registry.npmjs.org/sherpa-onnx-node, https://registry.npmjs.org/sherpa-onnx-win-x64, https://registry.npmjs.org/sherpa-onnx-win-arm64
- NaturalVoiceSAPIAdapter (Narrator voices not available to third parties): https://github.com/gexgd0419/NaturalVoiceSAPIAdapter
- Chrome native UIA (Chrome 138): https://developer.chrome.com/blog/windows-uia-support-update
- Chromium UIA doc: https://chromium.googlesource.com/chromium/src/+/HEAD/docs/accessibility/browser/uiautomation.md
- NVDA issue on Chromium 142 / Electron UIA: https://github.com/nvaccess/nvda/issues/19276
- UIA caching: https://msdn.microsoft.com/en-us/library/windows/apps/ee684019
- UIA pitfalls (Chromium activation): https://github.com/Descolada/UIAutomation/wiki/08.-Common-pitfalls;-tips-and-tricks
- Chrome freezes with large accessibility trees: https://groups.google.com/a/chromium.org/g/chromium-accessibility/c/nqBnYkAIiuI
- UIA security overview (uiAccess): https://learn.microsoft.com/windows/win32/winauto/uiauto-securityoverview
- Raymond Chen on uiAccess: https://devblogs.microsoft.com/oldnewthing/20121213-00/?p=5843
- KeePass uiAccess focus problems: https://sourceforge.net/p/keepass/feature-requests/2964/
- Project Zero on Administrator Protection: https://projectzero.google/2026/02/windows-administrator-protection.html
- Administrator Protection: https://learn.microsoft.com/en-us/windows/security/application-security/application-control/administrator-protection
- Administrator Protection GA (secondary): https://helpdeskgeek.com/windows-administrator-protection-elevated-privileges/
- Windows User Transparency and Consent (Feb 2026): https://blogs.windows.com/windowsexperience/2026/02/09/strengthening-windows-trust-and-security-through-user-transparency-and-consent/
- Per-app desktop mic/camera controls (Sept 2026, Insider): https://techcommunity.microsoft.com/blog/windows-itpro-blog/giving-you-more-control-over-camera-microphone-and-location/4559374
- Windows camera/mic privacy: https://support.microsoft.com/windows/privacy/windows-camera-microphone-and-privacy
- Mozilla bug: silent stream when the OS toggle is off: https://bugzilla.mozilla.org/show_bug.cgi?id=1752163
- Code signing options (Artifact Signing, OV, EV, SmartScreen): https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/code-signing-options
- Artifact Signing SmartScreen regression report: https://learn.microsoft.com/en-us/answers/questions/5855708/trusted-signing-regression-in-smartscreen-reputati
- Elastic on hotkey-based keylogger detection: https://www.elastic.co/security-labs/detecting-hotkey-based-keyloggers
- WGC border (`IsBorderRequired`, `graphicsCaptureWithoutBorder`): https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.graphicscapturesession.isborderrequired
- `SetWindowDisplayAffinity` / `WDA_EXCLUDEFROMCAPTURE`: https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity
- Capture exclusion tests (community): https://www.producthunt.com/p/jobpath/how-apps-hide-windows-from-screen-capture-and-what-broke-in-macos-15, https://habr.com/post/1025310/
- `RegisterHotKey` has no release event: https://kiwix.lema.org/stackoverflow.com_en_all_2023-11/questions/8783625/global-hotkey-release-keyup-win32-api
- Copilot key provider (MSIX and signing required): https://learn.microsoft.com/en-us/windows/apps/develop/windows-integration/microsoft-copilot-key-provider
- Electron BrowserWindow (content protection, levels, forwarding caveat): https://www.electronjs.org/docs/latest/api/browser-window
- Electron BaseWindow options (`type: 'toolbar'`, `focusable`): https://www.electronjs.org/docs/latest/api/structures/base-window-options
- Electron systemPreferences (media access on Windows): https://www.electronjs.org/docs/latest/api/system-preferences
- cua Windows lessons: https://cua.ai/blog/inside-windows-computer-use
- cua platform support: https://cua.ai/docs/reference/cua-driver/platform-support
- cua repo (MIT), Rust Windows crates: https://github.com/trycua/cua
- `uiautomation` Rust crate: https://lib.rs/crates/uiautomation
- UFO² (UIA + vision hybrid): https://arxiv.org/abs/2504.14603, https://microsoft.github.io/UFO/ufo2/core_features/control_detection/overview
