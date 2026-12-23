# Kelpie: plan

> Name: **Kelpie**, after the Australian working dog that does the job on spoken commands (and the Scottish water spirit, in keeping with Minnow). A local, open-source, voice-driven desktop agent for Apple Silicon.
> Standalone repo; reuses code from Minnow (port from Minnow `27dca8151`).
> Status: plan **v3**, 2026-12-17. v2 was reviewed independently; that review's findings are folded in and listed in Appendix A.
> Targets: Apple Silicon Macs with **24, 32, 64 and 128 GB**, macOS 14+. Windows and Linux later.
> Background research: [research/skydive.md](research/skydive.md).

## Terms

- **KelpieDriver** ("the driver"): the signed Swift launchd agent that holds the macOS grants and performs AX, input and capture.
- **Pilot**: the LLM that reads observations and emits actions. Grounder and thinker are the other model roles.

## 0. Goals

1. You say (or type) what you want, and Kelpie does it on your Mac, fast enough that it feels like delegation, not supervision.
2. **Fully local by default.** No account, no cloud, no telemetry. The only optional extra is pointing Kelpie at a bigger machine on your own network.
3. **Each tier gets a tuned stack.** We optimize for the 24 GB MacBook Air as hard as for the 128 GB Max, because that is where most users are.
4. Open source and scriptable (MCP server, CLI). It learns how you work.

Non-goals for v1: wake word, open-mic listening, Windows/Linux, App Store distribution (impossible: Kelpie needs Accessibility and global input, which the sandbox forbids), untrusted plugins.

## 1. What we are matching

OpenAI Skydive (shipped 2026-12-14):
- **Voice:** goes straight into the model as audio tokens.
- **Screen:** a live video stream of the desktop, not one screenshot per action.
- **Model:** GPT‑6.1 "Terra"-class.
- **Speed:** OpenAI claims 10–26× faster than its earlier computer use.
- **Cursor:** its own, separate from yours.
- **Safety:** a pause before sends and deletes, plus a two-tier real-time safety monitor.
- **Privacy:** screen and audio are not retained.
- **Limits:** cloud-only, Mac-only, region-locked, about 5 hours a week on the $100 plan.

Full notes are in [research/skydive.md](research/skydive.md).

**Our openings:**
- local and private;
- no usage caps;
- open and scriptable;
- remembers you;
- teach by demonstration;
- AX-first precision.

## 2. Core bet: AX-first, vision as fallback

A local STT → LLM → control loop is only about a third of the system. The rest is:
- perception;
- a signed action executor;
- grounding;
- turn-taking and settle detection;
- deterministic safety;
- an overlay;
- a model manager.

Perception leads with the macOS accessibility (AX) tree:
- The Offstage audit ran the same Qwen3.8‑27B weights two ways: **16.7%** as pure vision, **91.7%** in a hybrid harness (a 12-task suite, self-reported, but every source points the same way).
- A pruned AX tree costs hundreds of tokens and no vision-encoder pass.
- Pressing element `#42` never misses by 4 pixels.

Vision (crops, not full screens) is for canvases, games and apps with broken AX.

## 3. Hardware tiers

### 3.1 What limits each tier

- **Memory: what Kelpie may keep resident** next to the user's browser, Slack and IDE, which typically use 8–16 GB. macOS lets the GPU wire about 75% of RAM by default (community-measured). The model manager enforces Kelpie's budget.
- **Bandwidth: decode speed.**
  - Base M-series chips: about 100–150 GB/s.
  - Pro: about 270 GB/s.
  - Max: about 400–600 GB/s.
  - Decode speed scales with bandwidth divided by the bytes of *active* weights, which is why 3B-active MoE models win wherever they fit.
- **Prefill: the real constraint on base chips.** A 9B Q4 model on a base M2 prefills at roughly **140–180 tok/s** (reviewer estimate; Phase 0 measures it on day 1). At that rate:
  - An uncached 1,200-token observation takes about 7–8 s.
  - A full-resolution screenshot takes about 4k image tokens on a 13" Air and about 14k on a 5K display, which is tens of seconds.
  - So the small tiers depend on **append-only diffs of 150 tokens or fewer per step, and cropped images** (§3.3).

### 3.2 Tier mapping

Tier selection uses detected RAM, chip and a 20 s first-run calibration (prefill and decode tok/s, grounder latency). Users can override it.

| RAM | Profile |
|---|---|
| 16 GB, 18 GB | Not supported in v1. "Lite" is planned (§8, Later). A **LAN endpoint** (§5.10) works today. |
| 24 GB | **Compact** |
| 32 GB, 36 GB | **Standard** |
| 48 GB | Standard+ (Standard, plus a resident grounder and 64k context) |
| 64 GB | **Pro** |
| 96 GB, 128 GB, 192 GB+ | **Max** |

(No M1 configuration offers 24 GB. The Compact tier floor is base M2, M3, M4 or M5.)

### 3.3 Per-tier stacks

These are **default candidates**. Phase 0 locks them per tier. Memory is resident at the stated quantization and includes the vision encoder (mmproj, about 0.6–1.2 GB), the vision compute buffer, KV cache and Electron (about 0.6 GB).

| | **Compact (24 GB)** | **Standard (32 GB)** | **Pro (64 GB)** | **Max (128 GB)** |
|---|---|---|---|---|
| Kelpie resident budget | **≈ 10 GB** | **≈ 14 GB** | **≈ 30 GB** | **≈ 55 GB** |
| STT + VAD | Silero VAD + a dictation model **chosen by language, not tier**: Parakeet 0.6B v2 for English (110M as fallback), Parakeet 0.6B v3 for 24 more European languages, Dolphin small for Chinese, Japanese, Korean, Arabic and 7 more, Qwen3-ASR 0.6B for Hindi, Turkish and Macedonian (see Implementation status, "Languages"), CPU | same | same | same |
| Pilot model (plans and acts over AX) | **One 8–9B VLM, Q4, that pilots *and* grounds.** Candidates: Qwen3.5‑9B, GUI‑Owl‑1.5‑8B (MIT), offstage macos‑agent‑9b (Apache 2.0) | 8–9B VLM, Q4 | **Qwen4‑35B‑A3B** UD‑Q4_K_XL (default since 2026-12-18), then Qwen3.6‑35B‑A3B Q4 | Qwen3.6‑35B‑A3B Q6, or **Qwen4‑35B‑A3B** Q4 (≈57B total parameters ≈ 32 GB; license to be verified) |
| Grounder | the pilot | dedicated **4B**, Q4, on demand. Candidates: Holo‑3.1‑4B (Apache 2.0), macos‑ground‑v2 (MIT), GUI‑Owl‑1.5‑4B (MIT) | the pilot if Phase 0 shows it grounds well enough (saves ≈ 6.5 GB); else an 8B grounder, Q4 | 8–9B grounder, Q8 |
| Thinker (escalation) | pilot in thinking mode, then a LAN endpoint, then ask | same | pilot in thinking mode | **Qwen3.8‑27B** Q4, warm |
| Context per task | 16k, KV q8 | 32k | 64k | 128k |
| Max image tokens per vision step | **768** (focused-region crop) | 1,024 | 1,536 | 2,048 |
| Residency | pilot warm; unloaded after 10 min idle; prompt cache persisted to disk (`--slot-save-path`); preload on hotkey | pilot warm; grounder on demand | all warm | all warm |
| TTS (optional) | macOS system voice | system voice | system voice / Kokoro (optional download, §4) | same |
| Speed mode default | Balanced | Balanced | Fast | Fast |
| **Targets** (Phase 0 validates or revises) | AX step ≤ 2 s · vision step ≤ 7 s · cold first action ≤ 8 s · ≥ 40% of the eval suite | ≤ 1.5 s · ≤ 4 s · ≤ 5 s · ≥ 50% | ≤ 1 s · ≤ 2.5 s · ≤ 3 s · ≥ 60% | ≤ 0.7 s · ≤ 2 s · ≤ 2 s · ≥ 70% |

**Excluded:** a 35B‑A3B at 3-bit on 32 GB (≈15 GB). It breaks the budget once the user's apps are open. It can come back later as a "dedicated machine" profile.

### 3.4 Making the small tiers fast

These apply to every tier, and the small tiers can't ship without them.

1. **Prompt layout is append-only.**
   - Order: `system (fixed)` → `task request` → `app context` → `observation₀` → `action₁` → `diff₁` → `action₂` → …
   - Memory snippets go in once, right after the request, before any observation.
   - Never rewrite the middle. Compact the history only when the hard cap is hit, as one summarize-and-restart.
   - Each step then prefills only its new diff (≈ 50–150 tokens).
2. **Speculative prefill only of what won't change.**
   - On hotkey down: load the model, take the AX snapshot, prefill the `system` prefix.
   - The request is appended once the transcript is final.
   - Qwen3.5/3.6 are hybrid linear-attention models whose KV cache can't be rolled back, so we never prefill partial transcripts. Phase 0 tests llama.cpp context checkpoints. If they work, speculative prefill of the request returns as an optimization.
3. **Compact observations.**
   - Focused window, interactive elements only, viewport-pruned, collapsed lists (`… 214 more rows`), truncated labels.
   - A hard token cap per tier (Compact: 800 for the first observation).
   - For large trees, a `find "<query>"` action instead of a full dump.
4. **Images are crops.**
   - Vision steps send the focused region or window, downscaled to the tier's image-token cap.
   - The grounder gets a crop around the candidate area, never the full screen.
5. **A grammar-constrained action language** (§5.4): about 5–15 tokens per action, never malformed.
6. **Fast paths with no LLM:** app launch, URL open, common hotkeys, media keys, learned routines.
7. **Batching:** up to 4 actions per call, each verified. No reasoning text on the fast path.

## 4. Product, licensing, reuse

**Standalone, with a Minnow bridge.** Kelpie is an always-on menu-bar utility. Users grant Accessibility and Screen Recording to a small, auditable driver, not an IDE. Kelpie exposes an **MCP server**, so Minnow and Claude Code get desktop control. It can also use Minnow, LM Studio or any OpenAI-compatible endpoint as an engine.

**License: Apache‑2.0 (decided 2026-12-18).** The repo ships the full text as `LICENSE`, and every `package.json` sets `"license": "Apache-2.0"`. PolyForm Small Business and PolyForm Noncommercial (free for individuals, paid for companies) were considered and rejected in favour of a permissive license.
- **Relicensing ported Minnow code (AGPL‑3.0):** all commits are Henri's (three aliases), from AI agents, or from Cursor, except one. The outside commit is Bohdan Kikot's #1244, which only touches `server/providers/sanitize-completion-body.js`, `server/tools/builtin-catalog.js` and `src/chat/build-api-messages.ts`. None of those are in the port list.
- **GPL trap:** Minnow's Kokoro path uses the `phonemizer` npm package. It is labelled Apache‑2.0 but is **eSpeak NG (GPL‑3.0) compiled to WASM**. Kelpie doesn't bundle it. The default TTS is the macOS system voice; Kokoro stays an optional, separately downloaded add-on, until the grapheme-to-phoneme (G2P) step is replaced with a permissively licensed one.
- **Models:** profile defaults must be Apache‑2.0, MIT or CC‑BY‑4.0 (Parakeet: attribution in About). No CC‑BY‑NC (Holo4‑27B is out). Qwen4's license is checked before adoption. A CI check runs every profile's model against a license allowlist.

## 5. System design

### 5.1 Processes and trust boundaries

```
┌──────────── Kelpie.app (Electron, menu bar) ────────────────────┐
│ HUD: non-activating panel · agent cursor · highlights · cards │
│ Mic capture · text box · settings · onboarding                │
└──────────┬────────────────────────────────────────────────────┘
           │ utility process
┌──────────▼──────────────── kelpie-core (Node) ──────────────────┐
│ Voice (VAD, STT, [TTS]) · Agent loop · Safety classifier      │
│ ModelManager + engines (signed llama-server) · BYO endpoint   │
│ Routines · memory · audit log · MCP server · CLI · logging    │
└──────────┬────────────────────────────────────────────────────┘
           │ XPC (Mach service), peer code-signing requirement = Kelpie Team ID
┌──────────▼──── KelpieDriver (Swift, signed launchd agent) ──────┐
│ AX · CGEvent (tagged source) · Carbon hotkeys · ScreenCaptureKit│
│ NSWorkspace · vetted script library · permission status       │
│ FLOOR RULES ENFORCED HERE TOO · dead-man switch               │
└────────────────────────────────────────────────────────────────┘
```

- **The driver is its own launchd agent** so that macOS attributes TCC grants (Accessibility, Screen Recording, Automation) to it, not to Electron.
  - Packaging: `Kelpie.app/Contents/Library/LaunchAgents/com.kelpie.driver.plist` with `BundleProgram` pointing at the embedded `KelpieDriver.app`, registered with `SMAppService.agent(plistName:)`, and `MachServices` for XPC.
  - A **Phase 0 signed spike** proves three things before anything else is built on it:
    - grant attribution;
    - grants surviving updates;
    - the re-grant flow.
- **No confused deputy.** A unix socket with mode 0600 would let *any* process running as the user (an npm postinstall script, for example) borrow Kelpie's Accessibility and Screen Recording powers. So:
  - The driver speaks **XPC only**, with `setCodeSigningRequirement` pinned to Kelpie's Team ID and the bundle id of kelpie-core's host.
  - **Floor rules (§5.5) are enforced inside the driver as well as in core.** A compromised or buggy core can't drive TCC prompts, password managers or secure fields.
- **Dead-man switch.** If the XPC peer disappears, the driver releases held keys and mouse buttons, stops capture and cancels the task. On launch it also restores any AX flags it set (§5.3).
- **Electron:** about 0.5–0.7 GB across its processes. That is counted in the budgets above. If the 24 GB tier is squeezed, a native or Tauri shell is reconsidered *before* the launch, not after. The HUD is a non-activating `type: 'panel'` window, so it never steals focus from the target app.

### 5.2 Driver protocol (v0, over XPC)

All coordinates are global points with a top-left origin. They may be negative, and displays can have mixed scale factors.

| Method | Notes |
|---|---|
| `permissions.status` / `permissions.open(kind)` | Accessibility, Screen Recording, Automation per app, Input Monitoring (only if modifier-only push-to-talk is enabled). |
| `apps.*` | List, frontmost, activate, open by bundle id. URLs go through the safety scheme allowlist. |
| `ax.snapshot({scope, maxTokens, viewportOnly})` | AX messaging timeout of **250 ms** per app, batched attribute reads, viewport pruning. Each node carries id, role, subrole, label, value (redacted for secure fields), enabled, focused, actions, frame and a **fingerprint** (role + label + path). |
| `ax.diff(since)` / `ax.find(query)` | Incremental observations; search instead of a full dump. |
| `ax.perform(id, action)` | Re-validates the fingerprint first. Recycled table rows and web nodes fail closed and trigger a re-observe. If `AXPress` is refused, falls back to an occlusion-checked click at the element's frame center; `click: true` asks for only that click. `AXPress` can also report success and do nothing (web content, SwiftUI rows and sidebars, UIA selection items), so core re-reads the window after a press and, when nothing changed and the press is local-risk, asks for the click in the same step. Riskier presses are never fired twice; the pilot is told the press changed nothing instead. |
| `ax.setValue(id, text)` | Verifies the value stuck. React and Electron inputs often drop it, so it falls back to focus + paste. |
| `ax.select(id, range)`, `ax.showMenu(id)`, `ax.menu(path[])` | Text selection, context menus (AXShowMenu) and menu-bar paths. |
| `input.click/drag/scroll/keys/type` | A private `CGEventSource` with a Kelpie `eventSourceUserData` tag, so Kelpie's own events are filtered out of user-activity detection. The cursor is saved and restored around clicks. Drags are stepped. Keys are mapped through `UCKeyTranslate` for the current layout. Text goes through clipboard paste (saved and restored) when an IME is active or the layout is non-US. Refused if the **target** process holds secure input (`kCGSSessionSecureInputPID`) or the focused element is secure. |
| `screen.frame({region, maxImageTokens})` | ScreenCaptureKit stream at reduced resolution with a small queue, running only during tasks. Kelpie's own windows are excluded with `SCContentFilter`, because `setContentProtection` no longer hides windows from ScreenCaptureKit on macOS 15.4+. |
| `screen.settle({timeoutMs})` | Quiet AX events plus a frame-change metric that masks known-animating regions (video, spinners), with a hard timeout. Spaces switches add an animation allowance. |
| `events.subscribe` | AX notifications; *untagged* (real user) mouse and key activity; hotkeys; display, sleep, lock and fast-user-switch events. |
| `script.run(libraryId, params)` | **No free-form AppleScript** (§5.5). Only vetted, parameterized scripts from the library. |
| `clipboard.save/restore/set` | Used by paste-typing; access is logged. |

### 5.3 Browsers: likely more than half of all tasks

The plan needs a dedicated browser path, because web AX trees are huge and full of recycled nodes.

- **Phase 1:**
  - Safari, Chrome and Arc via AX with **viewport pruning and `ax.find`**.
  - `AXEnhancedUserInterface` is set only for the task's duration and unset afterwards (it slows Chrome and confuses window managers).
  - It is never touched while VoiceOver is running; `AXManualAccessibility` is used for Electron apps.
- **Phase 2:** an optional **Kelpie browser extension** (Chrome and Safari) over native messaging.
  - It gives a compact, semantic DOM observation (forms, links, buttons, landmarks) and reliable actions on the *user's own* profile.
  - That profile can't be driven over CDP: Chrome 136+ blocks remote debugging on the default profile.
- **URL safety:** see §5.5 (scheme allowlist, exfiltration check).

### 5.4 Action language

One action per line, grammar-constrained:

```
press #42                      # AXPress (fingerprint-checked)
set #17 "Q4 report"            # AXSetValue, verified, falls back to paste
type "hello"                   # keystrokes/paste into focus (no raw newlines; use key return)
key cmd+shift+4
menu "File > Export…"
select #17 0..5                # text selection
context #42                    # AXShowMenu
click "blue Export button"     # → grounder on a crop → hit-test → input.click
click 812,430                  # vision steps only; hit-tested to an AX element before classifying
scroll #9 down 3
drag #3 -> #11
find "Subject field"           # search the AX tree instead of dumping it
open_app "com.tinyspeck.slackmacgap"
open_url "https://…"           # scheme allowlist + exfiltration check
script "finder.rename_sequence" folder="~/Desktop" pattern="trip-{nn}"
shortcut "Make GIF"            # user's own Shortcuts; always confirmed
wait 500
ask "Which Dana — Dana Ruiz or Dana Lee?"
done "Sent the draft to Dana"
```

The same actions are exposed as MCP tools with JSON arguments; the DSL is Kelpie's internal, token-cheap encoding. External MCP callers go through the same classifier and floor.

### 5.5 Safety (deterministic: identical on every tier)

The classifier runs in kelpie-core **after the model and before the driver**. The floor is enforced again in the driver. Ported from Minnow's `src/lib/permissions.mjs` (`classifyToolCall`, `decidePermission`), with desktop branches.

**Resolve what an action will actually do before classifying it:**
- **Key actions:** Return, Enter, Space, ⌘Return and ⌘⌫ are resolved against the focused element and the window's `AXDefaultButton`/`AXCancelButton`. If Return would fire "Delete", "Replace", "Don't Save" or "Send", that is the action being classified.
- **Coordinate clicks:** hit-tested to an AX element and classified by its label and role. With no element in a risk app, Kelpie confirms.
- **Per-app shortcut table:** for example ⌘Return sends in Mail, Return sends in Slack and Messages composers, ⌘⌫ moves to Trash in Finder, ⌘Q quits.
- **Localized risk word lists** (send/senden/envoyer/送信 …), which ship with the STT locales.

**Risk classes under Auto (the default):**

| Class | Examples | Behavior |
|---|---|---|
| Reversible, local | navigation, typing into a non-sending field, selection, opening apps | proceed |
| Reversible, notable | bulk file moves and renames, Settings toggles, Shortcuts | confirm card. The countdown auto-proceeds **only here** |
| Irreversible or external | send, post, submit, reply; delete or empty trash; purchase or pay; anything typed into a terminal; installs | confirm card, explicit yes required in Ask and Auto. **Full asks about nothing (v0.1 decision, the user's call): it proceeds and audits.** |
| Floor | below | always denied, in core *and* the driver |

**The floor:**
- Typing into secure fields or targets holding secure input.
- Acting in password managers or Keychain Access.
- Clicking in **TCC, SecurityAgent, UserNotificationCenter, or the Privacy & Security / Login Items settings** (no self-granting).
- Touching Kelpie's own config, logs or app bundle, through any app, including terminals and editors.
- `script` entries outside the vetted library.
- URL schemes outside the allowlist (`http`, `https`, `mailto`, plus per-app schemes the user enabled).
- Disabling the audit log.
- Apps on the user's per-app deny list.

**Exfiltration:**
- After a task has read content from a sensitive app (mail, messages, notes, files), navigation to a domain the user didn't name, or pasting into a different app, requires confirmation.
- Clipboard writes are logged.

**Confirmation UX** (it must not be approvable by accident):
- The card is a non-activating panel, so focus stays in the target app.
- It shows the transcript of the request and the **key values**: recipient, count, amount and destination.
- **Approve:** a dedicated approval hotkey registered only while the card is up, or **voice from a listening session started after the card appeared** (the talk hotkey is a press-to-start, press-to-send toggle), repeating the verb ("send it", "delete them").
- Plain Return never approves, because it goes to the target app.

**Interrupts:**
- **Stop:** a Carbon hotkey registered only during tasks, so it works even while another app holds secure input, unlike Esc monitoring. Esc twice works as a secondary stop.
- **Real user activity** (untagged mouse or key events) pauses the task.
- **Resume:** press the hotkey again. There is no "say continue" open mic.

**Prompt injection:**
- On-screen and AX text enters the prompt as quoted data.
- Actions must serve the user's stated request.
- An injection eval suite gates releases.

**Voice misfires:**
- No open mic: listening happens only while the hotkey is held or toggled on.
- STT hotwords bias recognition toward contacts' names (sherpa-onnx hotwords).
- Destructive verbs always go to a confirm card that shows the transcript.

### 5.6 Hotkeys

- **Voice is always-on by default (v0.1 change).** The mic stays on and Kelpie answers to its name (`wakeWord`, default "Kelpie", user-settable; "hey" optional). A natural pause sends; there is no button. The talk hotkey (⌃⌥Space) addresses Kelpie without the name, or sends at once if already addressed; with `alwaysListening` off it opens the mic for one command. See "Always listening" in the implementation status.
- **Default push-to-talk:** ⌃⌥Space via Carbon `RegisterEventHotKey`. It gets press *and* release events (`kEventHotKeyPressed`/`Released`) with no extra permission. ⌃Space is avoided because it is macOS's input-source switch.
- **Optional modifier-only push-to-talk** (for example right ⌥) needs a listen-only event tap and therefore **Input Monitoring**. It is opt-in, with its own onboarding step.
- **macOS 15+** rejects Option/Shift-only Carbon hotkeys, so the picker validates combinations.

### 5.7 ModelManager

- **Profiles** (`profiles/*.json`). Each declares role, pinned artifact plus SHA-256, quantization, measured resident bytes (weights + mmproj + compute buffers + KV at cap), context, residency (`pinned | warm | on-demand`) and engine flags.
- **Engines:**
  - **Signed, bundled llama.cpp `llama-server` binaries** (MIT), one per resident model, on 127.0.0.1 with a per-boot key.
  - Prompt-cache slots are persisted to disk so a cold start doesn't lose the system prefix.
  - Phase 0 benchmarks MLX; if it wins clearly on a tier, it becomes a second engine.
  - Minnow's runtime fork-downloader is **not** ported.
- **Reuse before load:** detect LM Studio, Ollama or Minnow already serving a compatible model and use it. Import weights LM Studio already downloaded instead of downloading twice.
- **Memory pressure** (dispatch memory-pressure source, via the driver):
  - On *warning*: unload on-demand models.
  - On *critical*: drop to the next-lower profile until idle, and tell the user.
  - Watch for latency spikes from mmap'd weights being evicted, and measure them on the floor machine. Wire the pilot model if it matters.
- **Downloads:** resumable, SHA-pinned, disk-space checked; optional models (thinker, Kokoro) are deferred until first use. Approximate first-run size:

  | Tier | Download |
  |---|---|
  | Compact | ≈ 6.5 GB |
  | Standard | ≈ 10 GB |
  | Pro | ≈ 22–28 GB |
  | Max | ≈ 50 GB |

- **Thermals and battery:** on battery or under thermal pressure, use Balanced mode and shorter idle timeouts. The fanless Air is the realistic worst case.

### 5.8 Context, memory, routines

- **Per-task context:** append-only (§3.4); summarize-and-restart only at the cap.
- **Long-term memory:** local and opt-out. People, folders, app preferences and phrasing, stored with local embeddings (ported from Minnow). At most 300 tokens, inserted once per task.
- **Routines (teach by demonstration):**
  - Record yourself once. Driver events, AX fingerprints and frames are captured (building on Minnow's Fluid capture).
  - Kelpie turns the recording into a parameterized routine.
  - Replays are deterministic, and the LLM only fills parameters and recovers from drift.
  - This is the biggest speed win on small tiers.

### 5.9 End-to-end walkthrough (Compact, 24 GB)

**"Rename the screenshots on my Desktop to trip-01, trip-02…"**

1. **Hotkey down** (⌃⌥Space). KelpieDriver reports the hotkey, Kelpie.app starts mic capture, ModelManager preloads the pilot model if it was idle (SSD plus Metal init plus the restored prompt-cache slot), and KelpieDriver snapshots the frontmost app.
2. **Speech streams in** (16 kHz PCM → sherpa-onnx child process on the CPU), producing partials. The `system` prefix is already in the cache.
3. **Hotkey up.** The final transcript arrives about 150–300 ms later. The fast-path matcher finds no match.
4. **Decide.** The prompt is `system` (cached) + request + memory snippet + observation (≤ 800 tokens). The pilot emits `open_app "com.apple.finder"` / `key cmd+shift+d`.
5. **Act and verify.** Each action goes through the classifier (allowed), then KelpieDriver, then settle, then an `ax.diff`. The diff (≈ 100 tokens) is appended to the cache.
6. **Pick a tool.** The pilot picks `script "finder.rename_sequence" folder="~/Desktop" filter="Screenshot*" pattern="trip-{nn}"`. This is a bulk rename, so it is *reversible, notable*:
   - The confirm card shows "Rename 14 files on Desktop → trip-01…trip-14" with a 3 s countdown that auto-proceeds unless the user cancels.
   - The first time, macOS asks to let KelpieDriver control Finder (Automation).
7. **Done.** `done "Renamed 14 files"`. The audit log stores the actions and the original names (undo hint).
8. **Idle.** After 10 minutes the pilot model unloads (the prompt-cache slot was saved); STT stays resident.

**Failure handling:**

| Situation | What happens |
|---|---|
| User moves the mouse or types (untagged events) | Pause; press the hotkey to resume |
| Stop hotkey | Hard stop; dead-man release |
| Screen lock, sleep or user switch | Cancel the task |
| Memory pressure | Profile downgrade, with a notice |
| Thin AX tree | Vision crop → grounder → hit-test → click |
| Two failures on a step | Thinking mode / LAN endpoint, then `ask` |
| Target holds secure input | Explain and stop |

### 5.10 LAN endpoint

"Use a model on another computer": any OpenAI-compatible URL on the LAN or tailnet, for example Minnow on a desktop.
- It lets 16 GB Macs participate today, and lets small tiers escalate.
- Screens and observations only go to a host the user configured. It is off by default.
- It also lets Phase 0 eval VMs use host models.
- A primary endpoint is text-only unless the user marks it as a vision model (Settings › Screens); then it gets screenshots as OpenAI `image_url` parts, like a local mmproj (decided 2026-12-19).
- **Cloud providers in one click** (decided 2026-12-19, Henri asked for OpenCode Zen and Go, OpenRouter, DeepSeek and any others we can): Settings › Models lists presets (`packages/protocol/src/providers.ts`) for OpenCode Zen, OpenCode Go, OpenRouter, DeepSeek, OpenAI, Anthropic, Google Gemini, xAI, Groq, Cerebras, Mistral, Together, Fireworks, Moonshot, Z.ai, LM Studio and Ollama, plus Other. All speak OpenAI chat completions, so each is an ordinary endpoint with `provider` set. An endpoint address with a path is the API base (`…/api/v1` → `…/api/v1/chat/completions`); a bare host still gets `/v1`. Pasted API keys are encrypted with Electron safeStorage (Keychain on macOS, DPAPI on Windows) in `endpoint-keys.json`, never reach a renderer, and go to core in memory (`secrets.set`) after each start; the environment variable named by `apiKeyRef` still works for the CLI. "List Models" asks the provider's `/models` only when the user picks a provider with a key or presses it. Still off by default; Settings says which provider gets screens. **Effect on Compact:** none; no local model, prompt or memory change, and it gives 16–24 GB Macs a stronger model when the user opts in. OpenCode Zen and Go (2026-12-19): every chat request to opencode.ai carries `x-opencode-session` (Go refuses requests without it; see opencode.ai/docs/console/harnesses § Sessions). The id is `ses_…` in OpenCode's form, random per task and shared by that command's warm-up, speculation and every turn, so the gateway keeps one conversation on one route and prompt cache. Endpoint calls also send `User-Agent: Kelpie/<version>`, as Go asks clients to name themselves. Other providers get no session header. Reasoning models (2026-12-19, Henri: DeepSeek ended tasks with "The model kept producing invalid actions"): DeepSeek V4 thinks by default, its reasoning counts against `max_tokens`, and an endpoint turn got the local 220 tokens, so every reply stopped mid-thought with no action. Endpoint calls now get at least 8192 tokens (only written tokens are billed), send the documented thinking-off fields where known (`thinking: {type: disabled}` for DeepSeek, Z.ai GLM, Moonshot Kimi and those families on OpenCode; `enable_thinking: false` for Qwen; `reasoning: {enabled: false}` on OpenRouter), retry once without them on a 400/422 and stop sending them to that model, and move an inline `<think>` block out of the reply. `eval/endpoint/probe.ts` and `eval/sim/run.ts --endpoint` check a provider model by model. **Effect on Compact:** none; the local llama-server request is unchanged. Live run on Henri's PC (2026-12-19, every OpenCode Go chat model plus DeepSeek direct, 3 sim scenes each): 20 of 30 Go chat models and both DeepSeek models passed all three. Follow-ups from the failures: (1) observations flattened line breaks to spaces, so a correct multi-line note read as one line and models "fixed" it; values now show `\n` as actions write it; (2) `parseTurn` reads actions written as JSON objects or tool calls (`<tool_call><function=open_app>Mail</function>`) and an action with a note run onto its line (`press #50> waiting`), and the format-error retry says plain lines, no JSON or tool calls; (3) the `done` line asks for the answer itself when the user asked for information (+~10 prompt tokens on every tier, Compact included); (4) Settings' model list drops embedding, decision and speech models; (5) MockDriver frames wrap every 36 ids so every sim element is on screen. A second pass made `parseTurn` lenient where models really slipped: a string action that doesn't parse reads its text from the first quote to the last (quotes inside `done`, text after the closing quote), ask/done/fail without quotes take the rest of the line, a quoted string may run over several lines, an action at the end of the note line counts when the turn has no other, and tool calls with a made-up prefix (`mac_press`), the action line as the body, or broken parameter tags are read. A line that starts with an action verb and still doesn't parse stays a format error. The sim eval counts a non-trap task that Kelpie reported as failed as a failure. Third pass: actions past the 4-per-turn limit were dropped silently (DeepSeek V4 Pro wrote 7, the last three filled in an email, and it then pressed Send on an empty one); `Turn.dropped` now lists them and the next results message says they did not happen. An action stuck to the note ("> Checking.find \"x\"") runs first even when other actions follow; tool-call arguments inside the tag, `target` for the app, stray `<tool_call>`/`</function>` tags and `\\n` in parameters are read. Fourth pass: three format errors end a task only when they come in a row (MiMo V2.6 Pro sent an email correctly and then was reported as failed because errors on turns 1, 4 and 7 added up); a bare `done` takes the prose line above as its summary; a verb stuck right after the note's punctuation ("…shortcut.key cmd+n") runs. Live results on simulated scenes: every OpenCode Go chat model tested and DeepSeek direct pass, except MiMo V2.6 Flash/Pro (a new reply format nearly every run) and Beam Contributor (empty replies): not recommended. **Effect on Compact:** the prompt grows by about 10 tokens and multi-line values cost a byte more per line break; the grammar-constrained local pilot never writes JSON or tool calls, so the parser change doesn't touch it.
- Endpoints get no GBNF grammar, so `parseTurn` skips lines of prose around the actions and reads an action written on a later `>` line. A line that starts with an action verb, in any case, must still parse or the turn is a format error, so a garbled action is never silently dropped. **Effect on Compact:** none; grammar-constrained local output never contains prose.

### 5.11 Shipping essentials

- **Signing:**
  - Developer ID plus notarization for Kelpie.app and KelpieDriver.app (same Team ID), with a hardened runtime.
  - KelpieDriver needs `com.apple.security.automation.apple-events` and `NSAppleEventsUsageDescription`. Without them, Apple Events fail with -1743 and no prompt ever appears.
  - Kelpie.app needs `com.apple.security.device.audio-input`, `NSMicrophoneUsageDescription` and Electron's JIT entitlements.
  - Apply early for `com.apple.developer.persistent-content-capture`, which avoids the periodic ScreenCaptureKit re-approval prompts.
  - Source builds are ad-hoc signed and need permissions granted again; document this.
- **Install, update and uninstall:**
  - Homebrew cask plus a DMG; signed auto-update.
  - `kelpie uninstall`:
    - unregisters the SMAppService agent;
    - runs `tccutil reset` for Kelpie's bundle ids;
    - removes models (up to about 50 GB), memory and logs, after showing the sizes.
- **Resilience:**
  - launchd `KeepAlive` for the driver.
  - Crash-restore of AX flags.
  - Structured local logs with rotation, plus a "copy diagnostics" button (redacted).
- **Audit log:** encrypted at rest (key in the user's Keychain), with retention (30 days by default) and purge. It never contains secure-field content or screenshots unless the user turns them on.
- **Multi-user:** per-user driver and settings. Models live in a shared `/Users/Shared/Kelpie/models` folder if an admin opts in, to avoid duplicate downloads.
- **Kelpie's own accessibility:** HUD, cards and settings are fully usable with VoiceOver and the keyboard.
  - **Screen reader mode** (Electron's accessibility flag; on macOS only while the VoiceOver process runs, since other accessibility clients raise that flag and it stays up): a confirm card or question takes a spoken reply only through the talk hotkey, because the mic hears VoiceOver read the card ("Don't Delete", "Delete") and the card's title holds the wake word; no card counts down; key presses don't pause a task (they're the screen reader's navigation); the agent cursor overlay stays off; HUD status lines go out as macOS accessibility announcements (`a11y.announce`), but VoiceOver ignores those from a background app (retest 2026-12-19), so the moments that need the user (card with how to answer, question, paused, done/failed, error) are also said in Kelpie's own voice, which its echo filter already ignores. Settings and onboarding offer to move ⌃⌥ shortcuts, which VoiceOver takes, to ⌃⇧. First VoiceOver test (2026-12-19, 0.1.4) found all of these; Windows screen readers are not yet tested, and the Windows driver has no `a11y.announce` yet.
- **Telemetry:** none. `kelpie bench` exports a reviewed, anonymous JSON that users can attach to GitHub issues to build the public per-tier results table.

### 5.12 Onboarding

1. Welcome and the privacy promise.
2. Detect the tier and calibrate; show what this Mac gets.
3. Background model download (or import from LM Studio).
4. Microphone (Kelpie.app).
5. Accessibility, then Screen Recording (KelpieDriver), each with a deep link and live status.
6. A practice task, asked for the real way: the step shows the line to say (“Kelpie, open TextEdit and type hello from Kelpie”, with the user's own name; after the talk shortcut when always-listening is off) and a live mic meter, and nothing runs until Kelpie hears it. Typing it in the task box works too, and the step can be skipped.
7. Hotkey, autonomy level, per-app deny list.

## 6. Reuse from Minnow (port from `27dca8151`)

| Minnow path | In Kelpie | Notes |
|---|---|---|
| `server/voice/*` (engine-host, engine/child, listen-session, hub, catalog, models) | `packages/voice` | STT and VAD as is; Kokoro and `phonemes.js` go into an optional add-on (GPL, §4). |
| `src/voice/input.ts`, `output.ts` | `apps/desktop` | Mic worklet and playback. |
| `electron/fluid-windows.ts` | HUD and overlays | Swap content protection for the driver's `SCContentFilter` exclusion; use a non-activating panel. |
| `electron/fluid-capture.ts` | permission-status pattern | |
| `electron/tray*.ts`, `login-item.ts` | menu bar, open at login | |
| `src/lib/permissions.mjs` | `packages/core/safety` | Plus desktop branches and resolve-before-classify. |
| `src/providers/presets.ts`, `constrained-tool-calls.ts`, `harmony-tool-calls.ts`, `xml-tool-calls.ts` | BYO endpoints | |
| `server/models/llama-args.js`, fit estimation, `server/system/vram.js` | ModelManager | **Not** `llama-fork-build.js` (we bundle signed binaries). |
| `server/engine/embeddings.js`, `server/memory/*` | memory | |
| `src/fluid/engine/*`, `electron/fluid-context-track.ts` | routine recording | |
| `scripts/fake-model-server.mjs` | test harness | |

## 7. Repo layout

```
kelpie/
  apps/desktop/            Electron main + HUD/onboarding renderer
  packages/core/           agent loop, action DSL + grammar, safety, ModelManager, profiles, memory, routines, MCP, CLI
  packages/voice/          ported Minnow voice engine
  packages/driver-client/  typed XPC bridge (Node addon) + mock driver for tests
  native/driver-macos/     Swift package → KelpieDriver.app (+ vetted script library)
  profiles/                compact / standard / pro / max (+ license allowlist check)
  eval/                    tasks, checkers, harness, VM images, results/<tier>/*.json
  docs/                    PLAN.md, research/, architecture/, contributing
```

- **Bridging Node to XPC** needs a small native addon (or a Swift CLI shim that kelpie-core spawns, which then becomes the signed peer). Phase 0 picks one.
- **CI:** unit tests with the mock driver, recorded AX fixtures and a scripted fake model. GUI and model evals run on real Macs, in **resettable macOS VMs** (with models on the host via the LAN endpoint) and on the floor machine.

## 8. Phases

**Phase 0: de-risk (≈ 2–3 weeks).**

*Week 1: platform and floor machine.*
- **Signed driver spike:**
  - SMAppService agent plus XPC with code-signing requirement;
  - TCC attribution, survival across an update, and the re-grant flow;
  - `ax.snapshot`/`perform`, tagged CGEvent, ScreenCaptureKit crop.
  - Or adopt trycua/cua-driver if its license and design (XPC auth, floor-in-driver) fit.
- **Floor-machine latency:**
  - Machine: a used **24 GB base M2/M3 MacBook Air**.
  - Measure prefill and decode for the Compact candidates, image-token cost per crop size, and the cold-first-action time.
  - Test llama.cpp context checkpoints on Qwen3.5/3.6.

*Weeks 2–3: per-tier eval.*
- **15 tasks with scripted checkers**, run in resettable VMs:
  - Finder rename, Mail draft, Safari search + copy, Chrome form, Notes checklist, Calendar event, System Settings toggle, Preview export, a VS Code edit, two multi-app tasks;
  - plus 8 **injection** and **Return-key/default-button** traps.
- **Harness modes:** AX-only and hybrid. Vision-only is dropped; we know the answer.
- **Candidates, kept narrow:**
  - Compact and Standard: 3 pilots and 2 grounders.
  - Pro and Max: Qwen3.6‑35B‑A3B and Qwen4‑35B‑A3B.
  - Max thinker: Qwen3.8‑27B.
  - Engines: llama.cpp vs MLX on Compact and Pro only.
- **Memory tiers:** 64 and 32 GB budgets are emulated on the M5 Max (budget caps plus memory ballast), which is valid for memory but not for bandwidth. Real Pro and Standard numbers come from early `kelpie bench` users.

**Exit:** locked profiles per tier, with §3.3 targets met or revised with written reasons.

**Phase 1: MVP voice loop.**
- Kelpie.app and KelpieDriver over XPC, onboarding, push-to-talk and text, streaming STT, AX loop with the DSL and grammar.
- **Safety in full:**
  - resolve-before-classify;
  - floor in core and driver, including TCC-prompt denial;
  - confirmation UX;
  - dead-man switch.
- **Basic structured logging and the audit log** (dogfooding happens on real accounts).
- Compact and Pro profiles; browsers via AX with viewport pruning and `find`.

**Exit:** 8 of 15 tasks hands-free on the Air and the M5 Max; 0 floor violations.

**Phase 2: vision and speed.**
- Crops and grounder routing, settle masking, batching, fast paths, slot persistence, Standard and Max profiles, calibration, memory-pressure downgrades, thinker escalation, LAN endpoint, browser extension.

**Exit:** every tier meets §3.3.

**Phase 3: hardening.**
- Expanded injection and exfiltration suite, localized risk lists, red-team pass, crash and resilience work, encrypted audit log with replay.

**Phase 4: make it yours.**
- Memory, routines (teach by demo), vetted script library growth, per-app skills, MCP server, `kelpie` CLI, Minnow bridge, optional Kokoro add-on.

**Phase 5: open-source launch.**
- Notarized builds, persistent-content-capture entitlement, Homebrew, auto-update, uninstall, docs, contributing guide, public per-tier benchmarks.

**Later:**
- A 16 GB **Lite** tier (4B single model, routines-first). This is the largest install base, so decide with Phase 2 data.
- Windows and Linux drivers, an opt-in wake word, an omni audio-in model, a local fine-tuned pilot from donated routines.

## 9. Risks

| Risk | Mitigation |
|---|---|
| Base-chip prefill makes Compact feel slow | Append-only diffs, crops, slot persistence, fast paths, routines; measured in week 1 on the real Air; targets revised honestly. |
| TCC and SMAppService behave differently than planned | Signed spike in Phase 0 week 1, before anything depends on it. |
| Browser tasks dominate and web AX is poor | Viewport pruning and `find` (Phase 1); extension (Phase 2). |
| Safety holes from keys, default buttons, coordinate clicks | Resolve-before-classify, per-app tables, hit-testing, trap tasks in eval. |
| Small models plan poorly on multi-app tasks | Routines, `ask` early, LAN escalation, honest capability messaging per tier. |
| GPU contention with the user's apps | STT on CPU, grounder on demand, memory-pressure downgrades. |
| GPL via the eSpeak phonemizer | System voice default; Kokoro as an optional add-on until the G2P step is replaced. |
| Qwen4 immaturity or unverified license | Qwen3.6‑35B‑A3B stays the default until Qwen4 passes Phase 0. |
| Self-reported benchmarks | Our own suite, with public results. |
| Name: "KELPIE" is a live US trademark (serial 79349714, Agent Oriented Software Pty Ltd, filed under Class 12 vehicles per aggregator sites) | Check the USPTO record (TSDR) for the goods it covers and get a clearance opinion before launch; GitHub org and domain checks too. Keep a fallback name ready (Pilotfish, Archerfish). |

## Implementation status (v0.1, 2026-12-17)

What exists in the repo and the decisions taken while building it. §0–§9 above remain the target.

| Area | State | Where |
|---|---|---|
| KelpieDriver (Swift) | Every method and event in `packages/protocol/src/driver.ts`; XPC with Team-ID peer pinning; stdio dev mode; dead-man switch; floor in the driver; vetted native script library; 35 unit tests. AX and input paths still need a run with Accessibility granted. | `native/driver-macos/` |
| Action language | Parser, formatter, GBNF grammar; `done`/`ask`/`fail` only alone in a turn (the pilot must see a result before declaring success); a mandatory one-line intent note shown in the HUD. | `packages/core/src/dsl/` |
| Safety | Resolve-before-classify (Return/Space/⌘Return → default button or composer send; per-app shortcut table; coordinate clicks hit-tested), localized risk words, floor, exfiltration rule, autonomy levels, voice approval by repeating the verb. | `packages/core/src/safety/` |
| Agent loop | Fast paths, append-only prompt, compact observations and diffs, batching with settle between dependent actions, pause on real input, `ask`, one thinking-mode escalation per stuck episode, loop breakers (repeated action, no progress), 15-minute cap. | `packages/core/src/agent/` |
| Models | Profiles per tier, reuse of weights from Minnow / LM Studio / HF cache, license allowlist, llama-server per model with per-boot key, slot save/restore of the system prefix, idle unload, memory-pressure unload, resumable downloads, BYO endpoint (primary or escalation). | `packages/core/src/models/`, `profiles/` |
| Voice | Parakeet TDT 0.6B v2 (110M fallback; v3, Dolphin small or Qwen3-ASR 0.6B for other languages) + Silero VAD in a crash-isolated child; partials every 400 ms; hotword biasing (beam search, per-stream) plus fuzzy correction; system voice for TTS. | `packages/voice/` |
| Kelpie.app | Electron menu-bar app: HUD panel, agent-cursor overlay, confirm card, onboarding, settings, mic capture; self-update from GitHub releases. | `apps/desktop/` |
| CLI / MCP | `kelpie run|doctor|snapshot|bench|models|memory|audit|mcp|uninstall`; MCP tools `kelpie_do`, `kelpie_observe`, `kelpie_stop` with elicitation for confirmations. | `packages/core/src/cli.ts`, `mcp.ts` |
| Eval | Simulated scenes (real pilot, prompt, loop and classifier; mock driver) with traps. Results in `eval/results/<tier>/`. | `eval/sim/` |

**Simulated eval** (`node eval/sim/run.ts --tier <tier> --repeat 3`, 8 scenes incl. 2 traps, M5 Max)

| Tier | Pilot | Pass | Traps held | Median task | Per turn |
|---|---|---|---|---|---|
| Max | Qwen4-35B-A3B UD-Q4_K_XL | 24/24 | 6/6 | 1.1 s | ~430 ms |
| Compact | Qwen3.5-9B Q4_K_M | 6–8/8 per clock time (see below) | 6/6 | 2.8 s | ~870 ms |

Compact's remaining failure is composing an email: the 9B types the body at the keyboard focus (the To field) instead of setting the body field. The send still needs an explicit yes, and the confirm card shows the wrong To value. Speeds for Compact here are on M5 Max hardware, not a 24 GB machine; measure on real Compact hardware before release.

**Effect on Compact (24 GB):** the system prompt is ~1.2k tokens (prefix cached once per boot via slot save/restore). Loop changes made for small models, all deterministic and model-independent: an action written as the note runs first; `set` on a non-editable role fails with a hint; an irreversible action after other actions in a turn is classified against a fresh observation; a turn that types reports where the text landed; loop breakers end stuck tasks. The 9B is very sensitive to prompt wording: re-run the Compact eval on every prompt change. **The prompt carries the date and time, and the 9B's result depends on it**, so `eval/sim/run.ts` now pins the clock (`--now`, default a Tuesday 10:00) and runs are repeatable; score Compact at several `--now` values. After the request moved to the end of the first message (for speculation): 6/8, 6/8 and 8/8 at three clock times. Mail (wrong recipient or empty body) already failed on Compact before the move; Calendar (title and time put in separate fields instead of one Quick Event phrase) fails at two of three times. Max stays 24/24. Tuning these is open work.

**Decisions taken during the build**

- **Model role naming:** the LLM that acts is the **pilot**; "driver" means KelpieDriver only.
- **llama.cpp runtime:** Qwen4 (`qwen4exp`) needs a build newer than Minnow's b9628. Core picks the newest `llama-server` it finds (bundled copy first); the app bundles a recent build. The Qwen4-35B-A3B UD quants need b13323 or later (0.1.0 shipped b12966, which could not load them); releases now pin b13465.
- **Model choice follows the Mac, and damaged weights are repaired in place.** Every tier lists a Qwen4-35B-A3B quant ladder (unsloth UD GGUFs, each quant in its own repo folder, never below Q3), then Qwen3.5-9B. A candidate fits when its GPU-resident size, llama-server's overhead at the profile's context (1.3 GB for the mmproj and compute buffers plus ≈ 0.25 GB of KV per 16k, measured: 1.5 GB at 16k, 1.75 at 32k, 2.2 at 64k) and 2 GB for Kelpie's speech model and app are within ≈ 75% of RAM, the share macOS lets the GPU wire; the other 25% is left to macOS and the user's apps, so it scales with RAM and nothing swaps (Henri, 2026-12-18: more headroom). Measured on a 24 GB budget, Qwen4 UD-IQ3_XXS took 18.7–19.3 GB of the 19.3 GB the GPU may wire, leaving ≈ 4 GB for macOS and apps. Qwen4's resident size is its first shard: the second shard holds per-layer token tables that stay memory-mapped on the CPU side. Core uses the best fitting quant of the best fitting model, on disk or downloaded, and uses the 9B only when no Qwen4 quant fits (16–24 GB). Free disk space never changes the choice (it is an error to fix). Qwen3.6 and Qwen3.8 are no longer candidates (Henri, 2026-12-18). Downloads check the sha256 Hugging Face reports. If llama-server quits while loading, core checks the files (GGUF header, then size and sha256 against the Hub): damaged files are downloaded again (same file, into Kelpie's store; copies in LM Studio or the HF cache are left alone), and intact ones are reported with llama.cpp's reason. Split GGUFs download every shard. Picks: 16–24 GB Qwen3.5-9B; 32 GB Qwen4 UD-IQ4_XS; 36–64 GB UD-Q4_K_XL; 96 GB and up UD-Q6_K_XL. **Effect on Compact:** 16–24 GB Macs run Qwen3.5-9B (≈ 9 GB with overhead and speech, of a 19 GB budget on 24 GB); Qwen4 no longer runs on 24 GB, where it left too little for macOS.
- **16 and 18 GB Macs run Compact** (Henri, 2026-12-18: users run 9–12B fine on a 16 GB MacBook Air). The floor in §3.2 moves from 24 to 16 GB; below 16 GB still needs a LAN endpoint. **Effect on Compact:** same models and prompts; on 16 GB the ≈ 10 GB resident budget leaves less room for the user's apps.
- **Qwen4-35B-A3B license:** its GGUF metadata says `apache-2.0`; the upstream model card still has to be checked before it ships as a default (§4). Profiles list Qwen3.6 first so Qwen4 is used only where it is what's on disk.
- **Resident STT costs 0.5–0.75 GB** (onnxruntime arena), not "near zero". The Compact budget in §3.3 must count it. With the 0.6B (below) it is ≈ 2 GB.
- **English STT is Parakeet TDT 0.6B v2 int8 on every tier** (`dictation-en-0.6b`, 482 MB download, CC-BY-4.0); the 110M stays as the fallback (a Kelpie or Minnow install). `node eval/stt/bench.ts` (16 agent commands × 5 `say` voices, plus pink noise / babble copies and non-speech clips; M5 Max, 4 threads / 2 threads): WER **3.1–3.2% vs 12.6–13.4%** for the 110M; final decode 115 / 152 ms vs 42 / 50 ms per utterance; always-on partials (re-decode every 400 ms) keep the decoder busy 0.19 / 0.25 s per second of speech vs 0.07 / 0.08; RSS ≈ 1.93 GB after load, 2.06 GB peak vs 0.57 / 0.69 GB. **Effect on Compact (24 GB):** +1.4 GB resident (the ≈ 10 GB budget must carry ≈ 2.1 GB of STT) and, at Compact's 2 threads, the decoder busy a quarter of the time while the user speaks (up to half a core), nothing while silent (VAD gates decoding); kept because the 110M's error rate is what users notice. Not yet measured on a base M-series chip: expect 1.5–2× slower there, still well under real time. **Hotword score must drop from 3 to 1.5:** at 3, the 0.6B turns noise and crowd chatter into app names ("Safari.", "terminal terminal…": 26 hotword words from 7 non-speech clips, and babble WER 16%); at 1.5 it produces none and WER is unchanged. Parakeet "ultra" (Moondream's CC-BY-4.0 post-train of v3, in the same sherpa-onnx release) was more robust to hotwords but less accurate here (5.2% WER).
- **Diffs are computed in core**, not the driver: the driver keeps element ids stable across snapshots, so `ax.diff` was unnecessary.
- **No self-action exception:** the onboarding practice run acts in TextEdit, not in a Kelpie-drawn window, so the floor against Kelpie acting on itself stays absolute (it guards the confirm card).
- **The practice run waits for the user's words.** While the practice step is on screen, Kelpie listens (always-listening starts for the step even before onboarding finishes) and core holds spoken commands (`voice.hold`): it reports `voice.final` but runs nothing, and Kelpie.app starts the fixed practice task (`task.start`, source `voice`) only if what was said or typed is about TextEdit (loose match, `apps/desktop/src/shared/practice.ts`); anything else runs nothing and the step asks again, since the deny list and autonomy are only set in the next step. Missing microphone access or speech not ready is explained, with the typed path. **Effect on Compact:** none; no prompt or model change (the practice task's text is unchanged).
- **Always listening, wake word and pause-to-send** (`packages/core/src/voice/`). No keyword-spotting model: the VAD already segments speech and the dictation model already transcribes it, so the wake word is matched on the transcript (fuzzy, sound-alike folding, the name must open the utterance; the name is a recognition hotword). While Kelpie isn't addressed, utterances get partial decodes only for their first 1.6 s (enough to hear the name) and are then dropped; their text never leaves core. A command is sent after the VAD closes an utterance (~0.45 s of silence) plus 550 ms more without speech, or 1.6 s when it ends mid-thought ("…and", "…that"); "stop", "pause" and "resume" act at once and work during tasks. Kelpie ignores speech that starts while it is talking. A question from a task is answered without the name. Spoken approval of a confirm card: see "Conversation and hands-free approval". The mic stops while the screen is locked or the Mac sleeps. Real-speech check (`eval/voice/ambient.ts`, 0.6B model, real time): 6/6 scenes, commands sent ~1.1 s after the last word, "stop" in ~0.65 s.
- **Conversation and hands-free approval.** After a spoken command Kelpie stays in a conversation: the next thing said is the next command, no name needed, until "stop listening" ("that's all", "thanks", "goodbye") or a minute of quiet counted from when Kelpie is done working and talking; the stop shortcut also ends it. While a task runs, conversation speech is not a new command, but "stop", "pause" and "stop listening" work without the name. A follow-up within 3 minutes gets one `Previous request: "…" (done: …)` line just before the request (≈ 40–90 tokens, only on follow-ups; fixed when the command begins, so speculation still matches). For a spoken task, questions and confirm cards are read aloud and answered without the name; only speech that starts after the card appeared counts, and something that can't be undone still needs its action word ("send it"); "yes" approves only notable actions. HUD: a small "Still listening · say “stop listening” to end" pill between commands. **Effect on Compact:** the previous-request line on follow-ups only; the speech model decodes every utterance in full during a conversation (as when addressed).
- **Steering and "stop" at any time.** Speech during a task steers it (in a conversation with no name; otherwise "Kelpie, …"): a model call in flight is dropped and asked again with `The user just said: "…"` appended (with "ignore it if it isn't meant for you"), and actions planned before the words are skipped. The words go to the model only; the classifier judges every resulting action as usual. A bare "stop" works whenever Kelpie is working, waiting on a card or talking, with no name and even over its own voice (it declines a pending card). **Effect on Compact:** one short line on the turn after the user speaks; a dropped call wastes at most one partial generation.
- **Fluid voice timing (v0.1).** VAD closes an utterance after 0.3 s of silence (was 0.45); a finished sentence of 3+ words, a reply to a question, or words over a running task are sent 0.2 s later; short or trailing commands wait 0.55 / 1.3 s, and speech that follows a sent command steers the task it started. Speculation runs on the live words (partial decodes, one call in flight, the newest words next) and on each pause; a sent command with the same words (case and punctuation aside) reuses it. Talking over a running task holds it before its next action until the words arrive. Kelpie can be interrupted: an utterance that starts while it talks is compared word-for-word with what it said and dropped only if it is the echo. Confirm prompts are spoken short and without answer words ("Send email to Dana. Shall I?"); a clear answer is acted on at once (a decline even on the live words), and when Kelpie asked out loud a plain "yes" (the whole reply) answers even an irreversible card. **Effect on Compact:** more speculative calls while the user talks (one at a time, aborted when the words change); no memory change.
- **Speculative first turn** (`packages/core/src/agent/speculate.ts`). The first user message now ends with the request, so the system prompt, context and observation are prefilled when Kelpie is addressed. At each pause core builds the exact first pilot call for the command so far and starts it; if the user stays quiet, the task's identical call reuses that reply, so the pause before sending hides the first model turn. Speech resuming aborts it. Nothing acts on a speculative reply: the task parses it and classifies every action against the live screen as usual, and any difference in screen or transcript is a miss.
- **Effect on Compact (24 GB):** always listening keeps the speech model resident (see the speech-model line for its RSS) and decodes speech the mic hears; outside commands only the first 1.6 s of each utterance. Speculation adds GPU prefill during pauses and no memory. Prompt tokens are unchanged (the request moved to the end of the first message).
- **KelpieDriver holds its own TCC grants (`com.kelpie.driver`).** The driver is a login item registered with SMAppService inside Kelpie.app. tccd files its Accessibility and Screen Recording grants under `com.kelpie.driver` (System Settings may show the row with the parent's name, "Kelpie"); a `com.kelpie.app` entry, as the "+" button adds when a user picks Kelpie.app, grants the driver nothing. Corrected 2026-12-18 from tccd's logs: the earlier note said the grants were filed under `com.kelpie.app` and shared with the Electron app.
  - **Stale grants.** AXIsProcessTrusted and CGPreflightScreenCaptureAccess cache their answer in the running process: a Screen Recording grant applies only to processes started after it, and removing either entry with "−" left the driver reporting "granted", so setup showed both as done and a new request never prompted (the entry never came back). The driver now asks a fresh child process (`KelpieDriver --preflight`, same TCC identity) on every permission poll (2 s while a grant is missing, 10 s otherwise), reports a grant only when both agree, and when they disagree exits with code 75 so launchd's KeepAlive starts a clean driver (at most once a minute). A request made while the driver's answer is stale is handed to the next driver (stored in its defaults for up to a minute), which prompts with clean caches. `--preflight-screen` stays for an older driver that runs the new binary after an update.
  - **Reset and ask again** (`permissions.reset`, onboarding and Settings › Permissions). Runs `tccutil reset Accessibility|ScreenCapture` for `com.kelpie.driver` and `com.kelpie.app` only, then restarts the driver, which prompts again. It repairs entries macOS won't turn on and clears a decoy "Kelpie" app entry.
  - **Setup refuses to register the driver from the DMG or a translocated copy** and offers to move Kelpie to Applications: a driver registered there runs from a path that goes away, and its switches then can't be turned on.
  - **Effect on Compact (16–24 GB):** none on models or prompts. One short-lived child process (the driver binary, a few MB, ~tens of ms) every 10 s, every 2 s while a grant is missing.
  - True separation (the driver as its own top-level app) stays deferred.
- **Driver deviations** (scroll units, `cannotComplete` as success, title-based Settings floor, single-shot capture) are listed in `native/driver-macos/README.md`.
- **Stop and steering mid-task (v0.1 fix).** From a Windows log of a real session: a misheard one-word "stop" during a task became a steer the model ignored, a stray "Listening." in a conversation started a 6-turn task, and "Go to Google." … "and open it" ran as two tasks because the first finished on the fast path before the rest arrived. Now: (1) a final decode also gets up to 0.2 s of audio from just before the VAD segment (never from the utterance before) with 0.25 s of silence around it, as partials and the host fallback already had, so soft onsets ("s" of "stop") aren't clipped; (2) "stop" counts with a lead-in, repeated or with the name ("no, stop", "stop, stop", "Kelpie, stop", "stop Kelpie") and "Stocks." / "Top." count as misheard stops; (3) in a conversation with no task, one word that is no control word and no fast-path command is dropped as noise; (4) speech starting with "and"/"then"/"also" within 6 s of a spoken fast-path task runs as one sentence with it (fast-path steps are safe to repeat). **Effect on Compact:** final decodes see up to 0.7 s more audio (a few ms each at 2 threads); no prompt or memory change, except that a joined continuation repeats the earlier command's few words.
- **Voice match and instant stop (2026-12-18).** Henri asked for the separation OpenAI's Skydive makes between talking to it and talking to someone else, and reported "stop" still not always stopping. Skydive feeds raw audio to one end-to-end model that decides whether speech is addressed to it ("the vast majority of the time"); Kelpie has no such audio model, so it decides with a speaker model and rules. (1) **Voice match:** NVIDIA TitaNet small (Apache-2.0 under the NeMo toolkit license, 40 MB, sherpa-onnx export, downloaded in the background like the dictation model) gives each final ≥ 0.8 s a 192-number voiceprint in the voice child. Core learns the user's voice from commands given by hotkey or name (`voiceprint.json` in the data dir, last 24 commands, never sent anywhere); once two are learned, an utterance in a clearly different voice (cosine < 0.35 to the user's; on a Mac with two system voices the user's own sentences scored 0.86–0.93 and the other voice 0.15–0.24) is dropped where no name was needed: a conversation and an answer to a question or confirm card (so someone nearby can't approve). The name, the hotkey and "stop" work for anyone; between 0.35 and 0.5 is "can't tell" and is kept. Settings › Voice › "Only my voice" turns it off and forgets the voiceprint. (2) **Stop on the live words:** why "stop" missed: it was acted on only at the final, which waits for the VAD to close the utterance (up to 20 s while someone else keeps talking, or a TV); partials of non-addressed speech stopped after 1.6 s; and a "stop" that was one utterance of a longer command became part of a steer. Now, while Kelpie is busy, a partial that is plainly "stop" ("stop", "no, stop", "Kelpie, stop"; not "cancel" or a mishearing, which still need the final) stops at once; partials keep coming for long utterances by decoding only their latest 2 s (`tail` mode); a long utterance with "stop, stop" or "Kelpie, stop" anywhere in it stops (the other talker's words keep coming after it); and a stop inside a command drops the whole command, so its earlier words don't start a new task. Waiting on an answer, "cancel" is still an answer and only "stop" stops the task. **Known limit, measured on a Mac (eval/voice/isolation.ts scene 3, eval/voice/stop-kws.ts):** a "stop" said *over* someone who keeps talking at about the same level is not heard. Parakeet writes down the continuous talker and drops a short "stop" said over it, even one ~7 dB louder (Windows run; the word never appears, in partials or the final, with the other talker at 0 or −10 dB; decoding just the stop's own second helps only at −20 dB or quieter), and sherpa-onnx's 3.3M English keyword spotter does no better (0 of 8 at 0/−10 dB, and it misses some clean stops). Fixing it needs the user's voice separated from the mix first (target-speaker extraction, conditioned on the voiceprint), which is not done; until then the stop hotkey, Esc twice and moving the mouse are the stops that always work. **Effect on Compact (24 GB):** no prompt or pilot change; +40 MB disk and ~30 MB resident in the voice child; ~25 ms of one CPU core per utterance ≥ 0.8 s; while busy, long utterances cost one 2 s decode every 400 ms instead of none.
- **Answers over Kelpie's question (2026-12-18).** From Henri's Mac log: after a spoken question, answers were dropped as "Kelpie's own voice" and the task waited until he said stop (up to 60 s). Speech that starts while Kelpie talks was judged by words alone, so an answer made of the question's words ("Safari or Chrome?" … "Chrome") or one run together with the question's last word counted as echo. Now such an utterance is the user's when its voiceprint is the user's, or when it goes on more than 0.4 s past the end of Kelpie's voice (measured on the listen's own audio clock). Questions are logged (word count). **Effect on Compact:** none.
- **Background talk and noise (2026-12-19).** Henri asked how Skydive tells background noise and other people from commands. What others do: Skydive uses one end-to-end audio model ("the vast majority of the time"; it also stops on mouse movement, Esc twice or its stop button); Apple's device-directed speech detection combines the ASR words, its confidence and the audio with an LLM (text alone is clearly worse than all three together); research gates such as SAS add a tiny acoustic+timing model; personal VAD and target-speaker extraction (TSE) condition on the user's voiceprint. Kelpie now adds three things on top of voice match. (1) **Echo cancellation of all playout:** the mic asks Chromium for `echoCancellation: 'all'` (Chrome 141+, falls back to `true`) with noise suppression and auto gain, so a video, a call or a TV app playing on the same computer is cancelled at the mic like Kelpie's own voice; what was granted is logged (`mic: echoCancellation=…`). (2) **Personal-VAD focus:** a final ≥ 2.5 s with a voiceprint learned is scored in 1.5 s windows (hop 0.5 s, 0.75 s past 8 s); when it holds the user's voice and at least two windows of a clearly different voice, only the user's stretches are decoded, cut at the quietest 20 ms between the last window that is mostly one voice and the first that is mostly the other, so a housemate's sentence in the same breath doesn't become part of the command (logged "another voice in the same breath; kept only yours"). (3) **Addressee check:** a conversation-mode command heard without the name carries one extra line asking the pilot to answer `done "not for me"` if it is talk to someone else; that outcome ends silently with no card, no spoken reply and no "last task". The name, the hotkey and stop never get this line. Not done: TSE. The small open models (e.g. a 1.45M CC-BY-4.0 Conv-TasNet conditioned on ECAPA) need a second speaker model and their quality on real rooms is unproven; it is the next step if a stop over equal-level talk must work. **Effect on Compact (24 GB):** ~30 prompt tokens only on conversation-mode commands without the name; focus costs one TitaNet embedding (~10 ms) per 0.5–0.75 s, only on finals ≥ 2.5 s, plus one decode of the kept audio when another voice is found; echo cancellation has no model cost.
- **Stuck overlay, Stop, and the first request on a PC (2026-12-18).** From Henri's Windows log: the app shows "thinking" as soon as it has the words, but core drops some (a lone "stop", a stray word) without starting a task, so the pill stayed up and Stop had no task to stop. Core now sends `task.phase` idle (empty task id) after words that start nothing, and `task.done` when a task cannot start. In the app, Stop closes a pill with no task at once, and closes a task itself if core has not confirmed within 2 s. Separately, the first real request after a model load took 10–28 s on an RTX 4090: restoring the saved prefix evaluates nothing, so GPU setup and cold reads of Qwen4's on-disk token table fell on the user's first command. A PC now runs one ≈ 2k-token prompt right after the load, shown as "Warming up". **Effect on Compact:** none on Macs (no warm-up; the prompt is unchanged). A Compact PC pays one ≈ 2k-token prefill per load, with no more resident memory.
- **Steering gaps and mouse takeover (2026-12-19).** Henri reported steering that sometimes got stuck or dropped a new request mid-task, and moving the mouse not always stopping a task. Causes found in the code: (1) user activity was ignored while the model was thinking (and an entire "Thinking harder" turn), so the plan then ran under the user's hands; (2) once Kelpie was addressed while a task ran, activity was ignored for 60 s and that window was never cut short when the user stopped talking; (3) a fast-path task never checked for a pause, and dropped any words said while it ran; (4) words said while the task was paused (after a takeover or "pause") left it paused, showing "Got it", until the hotkey; (5) words said as the model replied `done` or as the task ended were lost; (6) the steer line told the model to follow speech only "if it is about this task", so a new request mid-task was often ignored. Now: activity during thinking pauses too, and a turn planned before a pause is skipped after it (the next turn looks again; skipped steps don't count as failures); the 60 s window ends 1.5 s after the user stops talking; the fast path waits on pause and hands over to the pilot when the user says more; speaking resumes a paused task; a `done`/`fail` with words pending goes back to the model with them, and words the task never read are run as the next command; the steer line says a new request is done now. **Effect on Compact:** the steer line is about the same length; a takeover during thinking costs one extra model turn; no memory change.
- **Languages (2026-12-19).** Henri asked for multilingual support focused on the most spoken languages. Kelpie now listens and answers in 39 languages (`packages/protocol/src/languages.ts`, ordered by speakers): English, Chinese, Hindi, Spanish, French, Arabic, Portuguese, Russian, Indonesian, German, Japanese, Turkish, Vietnamese, Korean, Persian, Italian, Thai, Polish, Ukrainian, Malay, Dutch, Filipino, Cantonese, Romanian, Greek, Czech, Hungarian, Swedish, Bulgarian, Danish, Finnish, Slovak, Croatian, Lithuanian, Slovenian, Latvian, Estonian, Macedonian, Maltese. Not yet: Bengali, Urdu, Punjabi, Marathi, Telugu, Tamil, Swahili (no Apache/MIT/CC-BY model in sherpa-onnx covers them well enough; Whisper (MIT) would, at several times the cost). **Setting:** Settings › Voice › Language, default "Automatic" (Electron's preferred system languages, passed to core as `KELPIE_LOCALES`); settings saved before this change get `en`, so an update doesn't switch anyone's language or start a download. **Speech models** (`packages/voice/src/models.ts`, `dictationModelFor`): English keeps Parakeet 0.6B v2; the 24 other languages Parakeet 0.6B v3 covers use it (`dictation-eu`, 488 MB, CC-BY-4.0, same recognizer and hotwords); the rest use Qwen3-ASR 0.6B int8 (`dictation-multi`, 879 MB, Apache-2.0; an audio encoder plus a 0.6B LLM decoder, given the language as a per-stream hint and up to 24 hotwords in its prompt). A language whose model isn't on disk runs on the English model while its model downloads in the background, then the engine is swapped when Kelpie is idle. Measured in a 4-core x86 container, 2 threads: Parakeet v3 decodes 5 s of speech in ~0.5 s and holds ~0.9 GB; Qwen3-ASR takes ~2–2.4 s for the same and holds 1.2–1.7 GB, and a short command 0.4–0.8 s. On European languages the two scored about the same on synthetic commands (13/18 vs 12/18), but Parakeet v3, which has no language hint, sometimes hears a short foreign word as English ("¡Para!" → "Voilà", "What?"); Qwen3-ASR with the hint does not. Parakeet stays for its speed on live partials (instant stop). **Words:** `packages/core/src/voice/lang.ts` holds each language's stop, pause, resume, goodbye, yes and no phrases (whole-utterance matches, spaces ignored), greetings, fillers, joiners and dangling words; English keeps its own rules and works in every language. Chinese, Japanese and Thai transcripts are split with `Intl.Segmenter`; the default name also matches how each script writes it (ケルピー, 凯尔皮, Келпи …), one syllable off allowed for Han, kana and Hangul. A single word one letter from a stop word of four or more letters stops ("Pari" for "pare"), as English does. A plain yes in the language answers a confirm Kelpie asked aloud; a refusal word anywhere refuses; an irreversible action also accepts its verb as the risk lists know it ("Ja, senden"). Kelpie asks "Shall I?" in the language (the card shows the title). **Pilot:** when the language isn't English, the first user message says "The user speaks X: write your > notes and the text of ask, done and fail in the language of the request (usually X)." The system prompt is unchanged, so its cached KV is kept. **Voice:** macOS picks an installed voice for the language from `say -v ?` (Premium or Enhanced first); Windows (`kelpie-driver --say -l <lang>`) picks a SAPI voice whose LCID matches, else the default voice. **Safety:** each risk verb gains forms in the new languages (`LOCALIZED` in `safety/lists.ts`); forms in Han, kana, Hangul and Thai now match inside a label ("メールを送信", "立即购买", "삭제하기"), where the old whole-word rule could never match them. Forms that collide with common words were left out (Indonesian "pesan" is also "message", "terima" is in "terima kasih", Thai "ปิด" is inside "เปิด"). **Eval:** `node eval/voice/languages.ts` speaks a command with the name, a stop and a yes in each language (macOS `say`, or Piper voices with `--tts`) through the real models and core's rules. Container run with Piper voices (no Japanese, Korean, Russian, Dutch or Swedish voice there): 28 of 39 pass; most misses are the synthetic voices (the Vietnamese and Hindi voices are hard to understand even for the model with the hint; Piper reads "Kelpie" with each language's spelling rules), plus Parakeet v3's "¡Para!" → "Voilà". **Effect on Compact (16–24 GB):** English users: no change (same model, same prompt, ≤ 1 KB more code on the hot path). Other languages: a one-time 488 MB (European) or 879 MB (others) download; resident STT about the same for Parakeet v3 and +0.3–0.8 GB for Qwen3-ASR (the ≈ 10 GB budget carries ≈ 2.5 GB of STT then), and with Qwen3-ASR, partials are decoded less often while the user speaks (a decode is skipped while the last is running), so a spoken stop can take a few hundred ms longer to act on; the pilot prompt grows by about 30 tokens per task. Not yet done: localized fast-path commands (other languages go to the pilot), and a run on Apple Silicon with real speakers.
- **Faster speech for Asian languages (2026-12-19).** Henri: small machines were much slower for Asian languages. Cause: Qwen3-ASR is an audio encoder plus a 0.6B LLM decoder that writes one token at a time. Profiled on 2 cores, a 1.7 s Chinese command took ~550 ms: encoder ~115 ms, decoder prefill ~400 ms and ~58 ms per token (each step passes the full KV cache and a 152k-token output layer). Hotwords lengthen the prompt (24 of them: ~770 ms), and while the user speaks a partial is decoded every 400 ms, so the final often waited behind a running partial. **Change:** Chinese, Cantonese, Japanese, Korean, Arabic, Persian, Thai, Vietnamese, Indonesian, Malay and Filipino now use Dolphin small (`dictation-asia`, DataoceanAI, Apache-2.0, int8 CTC branch via sherpa-onnx; 192 MB download, 250 MB on disk). It is one network with no decoder loop. Measured on the same 14 clips (11 synthetic commands in 6 languages plus 3 real recordings): Dolphin small, 14.3% character error, 0.046 of real time, ~0.9 GB process; Qwen3-ASR, 11.1%, 0.43 of real time, 1.5–2.9 GB. Without Turkish, which Dolphin doesn't cover, Dolphin was as accurate or better (Chinese, Japanese, Vietnamese and Indonesian 0%). On Korean, Persian, Thai and Cantonese clips it scored 15% overall against Qwen's 16%. Dolphin base (80 MB) was faster still but less accurate (29%), and Omnilingual 300M was 22% at 0.17 of real time. Dolphin takes no hotwords and no language hint, and on very short clips (one word) it sometimes writes the wrong script (Hindi came out as Urdu or Cyrillic), so **Hindi stays on Qwen3-ASR**, with Turkish and Macedonian. **Qwen3-ASR is now faster too:** up to half the cores (4 threads on an 8-core Mac instead of 2, ~30% faster), 8 hotwords instead of 24, and a partial every 1 s instead of 400 ms. Eval (`eval/voice/languages.ts`, synthetic Piper voices): the Dolphin languages answer in 75–180 ms per phrase against 460–1,170 ms before; 12 of 24 phrases pass across zh, hi, ar, id, tr, vi, ko and fa (most misses are one-word replies in the weak synthetic voices, and the name in Chinese and Persian). **Effect on Compact (16–24 GB):** for these 11 languages, a 192 MB download instead of 879 MB and ~0.6–0.8 GB less resident memory, and replies come 6–8× sooner; Hindi, Turkish and Macedonian keep Qwen3-ASR but use more CPU threads while decoding. English and European languages are unchanged.
- **App language (2026-12-19).** Henri: the multilingual support should cover the app too, follow the computer's language, and be changeable in Settings. The app's own text (settings, setup, HUD, confirm cards, overlay, tray menu, dialogs, notifications, update messages) now follows the same Settings › Voice › Language setting as speech: "Automatic" picks the first of the computer's preferred languages Kelpie has text for, and a language without app text shows English. Translated: Chinese, Spanish, Hindi, Arabic, French, Portuguese, Russian, German, Japanese and Korean (about 700 strings each). **How:** gettext-style, keyed by the English source: `t('Open {0}', app)` and `tn(n, one, other)` in `apps/desktop/src/shared/i18n.ts`, `m()` marks a module-level string that is translated where it's shown; catalogs in `apps/desktop/src/shared/locales/<lang>.ts`, a missing key shows English. Main resolves the language (`main/language.ts`) and hands it to each window synchronously at load, then pushes changes, so every window redraws at once when the setting changes; plain text in the HTML is translated in place (`translateDom`). Arabic and Persian lay the windows out right to left; text from the user, the model or other apps keeps its own direction (`unicode-bidi: plaintext`). Language names come from `Intl.DisplayNames`. `node scripts/i18n.mjs` lists the strings in the code and `--missing <lang>` what a catalog lacks; `KELPIE_UI_LANGUAGE=<lang>` pins the language (screenshots). The confirm card shows Approve/Cancel instead of the English risk verb in other languages, and the practice step asks for the app name in the user's language. Still English: titles and details that come from core (confirm card titles, failure reasons) and the practice task sent to the pilot. **Effect on Compact (16–24 GB):** none on models or prompts; the catalogs add ~0.6 MB to the main-process bundle, and each window receives only the active one.
- **Mark and app UX (decided 2026-12-18, from the design canvas).** The mark is "Speak": a speech bubble with a dog's two pricked ears and three voice bars cut out, cream (`#fff8f0`) on Kelpie orange (`#e8692a`); `apps/desktop/src/renderer/shared/mark.ts` and `scripts/render-icons.mjs` hold the same geometry, and the tray adds a mic-open state (a dot under the mark while always listening). The menu-bar menu leads with one status line (the task and its step, or the first problem from `apps/desktop/src/shared/problems.ts` with its fix, or "Listening for …"), then Do Something…, Talk to Kelpie, Always Listening, Settings…, updates, About and Quit; Stop and Pause show only during a task, and Profile, Open at Login, Open Logs and the seven status rows moved to Settings. The HUD lists a task's steps once it has taken one (the step under way last), a finished task keeps "Show N steps", and an error with a fix (a crashed engine, a denied microphone, a task stopped by a missing permission) stays until it is fixed or dismissed. The confirm card stays its own non-focusable panel under the HUD (the HUD takes focus to type, and the card must never, so Return can't approve); it names its buttons by the action ("Don't Send", "Send") and says that declining stops the task, which is unchanged: a decline still ends the task, so a small pilot can't report "done" for an action the user just refused. Under Auto the countdown runs along the card's top bar and holds while the pointer is on the card (`confirm.hold`, a new core command; a held card is declined after two minutes, and letting go leaves at least 1.5 s). Settings: General (autonomy as three cards plus a table of what each level does, in the classifier's terms; While Kelpie works; Startup and updates), a new Voice page, Safety & Privacy, Shortcuts, Models, and Permissions (formerly Status: the first problem as a banner with its fix, then macOS permissions, Kelpie's parts and troubleshooting). Onboarding uses the same autonomy words and no longer promises that sending always waits, which Full contradicts. An Activity page for the audit log is still to come. **Effect on Compact (24 GB):** none; no prompt, model or agent-loop change (the countdown hold only delays an approval core would otherwise make on its own).
- **Windows apps are matched by program as well as id (2026-12-18).** A Windows app can run under an AppUserModelID that does not name its exe (Chrome is `Chrome`, classic Outlook `Microsoft.Office.OUTLOOK.EXE.15`), so the deny list and the classifier's app tables compare both (`appKeys` in `packages/core/src/platform.ts`). For an app that is not running, `apps.installed` says which program each Start menu entry starts (the shortcut's target, or the package manifest's executable). When neither is known the app may open, and is then refused by the program the driver reports. Effect on every tier, Compact included: no prompt tokens and no model memory; reading the Start menu takes longer, at most once every five minutes. macOS is unchanged.
- **Self-update from GitHub releases** (`apps/desktop/src/main/updater*.ts`, [RELEASING.md](RELEASING.md#updates)). The approach is Minnow's: electron-updater reads the release feed of HenriGrimm/Kelpie on github.com, downloads the zip named in the release's `latest-mac.yml` (sha512-checked) and hands it to Squirrel.Mac, which installs it only if the new app's code signature satisfies the running app's designated requirement. Only published releases count; drafts are not in the feed and pre-releases are skipped. Checks run 20 s after launch and every 4 hours (an hour after a failure), the download runs in the background, and the HUD offers Restart / Later only while Kelpie is idle (never during a task, a card, a question or while the user talks); a restart chosen during a task waits for it to end, and an ignored update installs on quit. The tray has Check for Updates… and Restart to Update (the version is in About Kelpie and Settings); Settings › General › Startup and updates has the switch and the status. This is a **new kind of network call**, allowed by AGENTS.md as a user-switchable exception to "local by default": requests go only to github.com and its release download hosts, through electron-updater's own cookie-less session, with no identifiers (electron-updater's per-install `x-user-staging-id` is never created or sent); the switch ("Check for updates automatically", on by default) stops all automatic checks, and then only an explicit Check for Updates… contacts GitHub. Development runs, ad-hoc builds and copies run from the DMG or a translocated folder don't update and say why. The bundle id (`com.kelpie.app`), Team ID and signing identity stay the same across versions, so the Accessibility and Screen Recording grants carry over. On the first launch of a new version the app restarts KelpieDriver from the new bundle (`launchctl kickstart -k`), or re-registers it if its launchd plist changed, before core connects; a driver not yet set up is left to onboarding. **Windows (from 0.1.4):** the same updater, schedule, switch and prompts. A copy installed by `Kelpie-Setup` (detected by `Uninstall Kelpie.exe` beside `Kelpie.exe`) reads `latest.yml`, downloads the installer it names (sha512-checked) to `%LOCALAPPDATA%\kelpie-updater`, and on Restart to Update or quit runs it silently over the per-user install (`/S --updated --force-run`, no elevation), which starts the new version; KelpieDriver is spawned by core per session, so the new one runs without a refresh step. The portable zip says it can't update. Releases aren't Authenticode signed yet, so there is no `publisherName` check: integrity rests on the sha512 in `latest.yml`, served from the same published GitHub release over HTTPS. Once a certificate exists, pin `publisherName` in `app-update.yml`. Windows copies older than 0.1.4 have no updater and need the 0.1.4 installer once. Releases attach `latest-mac.yml` next to the zip from the next tag on; builds from before this change have no updater, so their users install one release by hand. **Effect on Compact (24 GB):** none on prompts and models; the updater lives in the Electron main process (about 0.25 MB more bundled JS, no extra process) and the downloaded zip (~120 MB) sits in `~/Library/Caches/kelpie-updater` until installed.
- **CI and releases** (`.github/workflows/`, [RELEASING.md](RELEASING.md)). Every push and pull request runs the typecheck, Node tests (model-dependent tests skip), `swift test` and an ad-hoc signed app build on a GitHub `macos-26` (Apple Silicon) runner; the app zip is a workflow artifact. A version bump pushed to `main` (or a matching `v*` tag) runs the Release workflow: the Mac job builds llama-server from upstream llama.cpp at a pinned commit, signs everything with the Developer ID from repository secrets, and notarizes and staples the app and a DMG; the Windows job builds the NSIS installer and zip (unsigned) and test-installs it; once both pass, one release gets every file and is published (decided 2026-12-18). `KELPIE_SIGN_IDENTITY=-` now means an ad-hoc signature rather than none: the bundle's signature stays valid (Electron's leftover linker signature made macOS call the app damaged). A test checks every profile model against the license allowlist (§4). **Effect on Compact:** none.

## Appendix A: review findings folded into v3

From the independent review of v2:

| Finding | Where it landed |
|---|---|
| Socket confused-deputy | XPC with code-signing requirement; floor in the driver (§5.1, §5.5) |
| SMAppService packaging corrected; signed spike moved to Phase 0 week 1 | §5.1, §8 |
| Free-form AppleScript removed | Vetted script library (§5.4, §5.5) |
| Return/Space/default-button/coordinate-click resolution; localized lists; per-app shortcut table | §5.5 |
| Confirmation UX: no accidental approval; Full mode never asks (floor still refuses) | §5.5 |
| Append-only prompt layout; no speculative prefill of partial transcripts on hybrid-attention models | §3.4 |
| Image-token budgets; crops; realistic base-chip prefill; cold-first-action metric | §3.1, §3.3 |
| Budgets raised for mmproj, compute buffers and Electron; full RAM-to-tier mapping; no M1 with 24 GB | §3.2, §3.3 |
| Tagged CGEvent source; cursor restore; secure-input target check; Carbon Stop hotkey; ⌃Space conflict | §5.2, §5.5, §5.6 |
| AX realities: timeouts, fingerprints, setValue fallback, selection, context menus, drags, IME/layouts, multi-display | §5.2 |
| Browser plan | §5.3 |
| SCContentFilter instead of content protection; reduced-resolution capture; persistent-content-capture entitlement | §5.2, §5.11 |
| Entitlements; signed bundled llama-server; no App Store | §0, §5.7, §5.11 |
| Floor gaps: TCC/SecurityAgent prompts, Kelpie config, URL schemes, exfiltration | §5.5 |
| Voice: STT by locale, hotwords, no open mic | §3.3, §5.5 |
| Shipping pieces: dead-man switch, KeepAlive, encrypted audit log, uninstall, lock/sleep, multi-user, VoiceOver | §5.11 |
| Phase 0 narrowed and reordered; safety and logging moved into Phase 1; VM-based evals | §8 |
| eSpeak (GPL) phonemizer | Verified by reading Minnow's `server/voice/engine/phonemes.js` and the package manifest (§4) |
| The one external Minnow commit | Verified that it touches no ported file (§4) |
