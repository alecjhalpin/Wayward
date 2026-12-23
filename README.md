<!-- Modified for Wayward v0.1.0. See ATTRIBUTION.md. -->
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="build/wayward-logo-dark.png">
  <img src="build/wayward-logo.png" width="440" alt="Wayward">
</picture>

# Wayward v0.1.0

**Your computer. Your AI. Your rules.**

A local voice agent for Windows 11 x64 and Apple Silicon Macs.

**[Download Wayward for Windows 11 x64 (.exe)](https://github.com/alecjhalpin/Wayward/releases/download/v0.1.0/Wayward-Setup-0.1.0-x64.exe)** · [Installation](#install) · [Release notes](https://github.com/alecjhalpin/Wayward/releases/tag/v0.1.0)

[Website source](website/) · [Build report](docs/BUILD-REPORT.md) · [Build from source](#build-from-source) · [Attribution](ATTRIBUTION.md)

You talk to Wayward the way you'd talk to a person sitting next to you:

> *"Wayward, open my calendar and add lunch with Sam tomorrow at noon."*
>
> *"Wayward, rename the screenshots on my Desktop to trip-01, trip-02…"*
>
> *"Wayward, email the Q4 report to Dana."*

Then you pause. Wayward reads the screen, and clicks, types and moves between your apps until the job is done, showing every step as it goes. Speech recognition, the language model and screen understanding all run on your own machine. With local models, screen data stays on your device. An optional external model endpoint receives the input sent to it.

> [!NOTE]
> **Wayward is v0.1, an early build.** It already does real work in real apps, and it is careful about it, but expect rough edges. Bug reports are very welcome in [Issues](https://github.com/alecjhalpin/Wayward/issues).

## Contents

- [Highlights](#highlights)
- [Install](#install)
- [Using Wayward](#using-wayward)
- [Safety and privacy](#safety-and-privacy)
- [Which model runs on my machine?](#which-model-runs-on-my-machine)
- [How it works](#how-it-works)
- [Command line and MCP](#command-line-and-mcp)
- [Build from source](#build-from-source)
- [Repository layout](#repository-layout)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

## Highlights

<table>
<tr valign="top">
<td width="33%">

### 🎙️ Just talk
Wayward listens for its name, and a natural pause sends. Keep talking to steer it mid-task, or say "stop" at any moment. You can also type.

</td>
<td width="33%">

### 🔒 Local by default
Speech recognition and the default model run on your device without a cloud account. An external endpoint receives model inputs if you configure one.

</td>
<td width="33%">

### 🛡️ Careful by design
Fixed rules decide what needs your OK. In Auto mode, sending, deleting, paying and installing wait for you.

</td>
</tr>
<tr valign="top">
<td>

### 👀 You can watch
A small HUD lists each step, and an outline cursor shows exactly where Wayward is about to click. Touch the mouse or keyboard and it pauses.

</td>
<td>

### ⚡ Fits your hardware
Wayward measures your memory and graphics card, then picks the best model that fits, from 16 GB laptops to 128 GB workstations.

</td>
<td>

### 🧩 Works with your tools
A command line for scripting, and an MCP server so other AI apps can hand tasks to Wayward.

</td>
</tr>
</table>

## Install

### Windows 11 x64

1. **[Download Wayward-Setup-0.1.0-x64.exe](https://github.com/alecjhalpin/Wayward/releases/download/v0.1.0/Wayward-Setup-0.1.0-x64.exe)** from [GitHub Releases](https://github.com/alecjhalpin/Wayward/releases/tag/v0.1.0).
2. Open the EXE. It installs Wayward for your Windows account and starts the app. No administrator account, command line or separate runtime installer is required.
3. Stay online for setup. Wayward selects the models for your hardware and language. Allow microphone access if you want to use voice.

The installer includes the desktop app, Windows driver, Microsoft Visual C++ runtime, local AI engine and speech engine. You do not need to install Node.js, Python, Rust or a separate model server.

**Hardware for local AI** — Windows 11 x64, 16 GB RAM and an NVIDIA, AMD or Intel GPU with at least 8 GB of video memory and a current Vulkan-capable driver. Allow space for the initial speech and AI model downloads, typically about 6–50 GB depending on your hardware. Wayward can reuse matching files from LM Studio or the Hugging Face cache.

> [!IMPORTANT]
> This early Windows build is unsigned. SmartScreen may warn you. Verify the [SHA-256 checksum](https://github.com/alecjhalpin/Wayward/releases/download/v0.1.0/SHA256SUMS.txt) before running the installer. [Verification instructions](docs/RELEASING.md#windows-11-x64)

### macOS

Apple silicon (M1 or later), macOS 14 or later and 16 GB of unified memory are required. The [macOS workflow](https://github.com/alecjhalpin/Wayward/actions/workflows/ci.yml) produces a build for compilation checks only. A signed, notarized DMG is pending a Wayward Developer ID. See [release instructions](docs/RELEASING.md).

## Using Wayward

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/onboarding-1-dark.png">
  <img src="docs/assets/onboarding-1-light.png" width="620" alt="Wayward setup and permissions in demo mode">
</picture>

**Say its name, then the task.** "Wayward, …" and a pause is all it takes. After that, Wayward stays in the conversation, so your next request needs no name until you say "that's all" or go quiet for a minute.

**Steer as it works.** Talking during a task changes its course ("no, the other Dana"). "Stop" works any time, even over Wayward's own voice.

**Type instead.** Press <kbd>⌃</kbd><kbd>⌥</kbd><kbd>K</kbd> to type a task.

**Rename it.** Wayward answers to any name you choose in Settings › Voice.

**Speak your language.** Wayward listens and answers in 39 languages, including Chinese, Hindi, Spanish, French, Arabic, Portuguese, Russian, Japanese, German and Korean. It follows your system language; pick another in Settings › Voice › Language.

### Shortcuts

| Shortcut | What it does |
|---|---|
| <kbd>⌃</kbd> <kbd>⌥</kbd> <kbd>Space</kbd> | Talk to Wayward without saying its name, or send what you just said |
| <kbd>⌃</kbd> <kbd>⌥</kbd> <kbd>K</kbd> | Type a task |
| <kbd>⌃</kbd> <kbd>⌥</kbd> <kbd>Return</kbd> | Approve the confirm card |
| <kbd>⌃</kbd> <kbd>⌥</kbd> <kbd>Esc</kbd> | Stop at once |

On Windows, <kbd>⌃</kbd> is <kbd>Ctrl</kbd> and <kbd>⌥</kbd> is <kbd>Alt</kbd>. Every shortcut can be changed in Settings › Shortcuts.

## Safety and privacy

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/settings-general-dark.png">
  <img src="docs/assets/settings-general-light.png" width="620" alt="Wayward approval settings in demo mode">
</picture>

Wayward acts in your real apps, so it is built to be predictable.

**The default Auto mode** checks every action the model proposes with a deterministic classifier before it reaches your screen. The classifier works out what a click or keystroke will really do (which button <kbd>Return</kbd> presses, what a shortcut means in this app) and sorts it:

- **Ordinary steps** such as typing, clicking and opening apps go ahead.
- **Changes you may want back**, like moving files to the Trash, are shown with a short countdown under *Auto*.
- **Things that can't be undone**, like sending, deleting, paying and installing, wait for your OK on a confirm card that shows exactly what will happen.
- **Hard limits:** password managers, the system password prompt and security settings are never touched, at any autonomy level.

**Ask first** waits for approval on more changes. **Full** skips prompts, including for irreversible actions. The hard limits still apply.

**You stay in control.** Move the mouse or type and Wayward pauses. The stop shortcut ends a task instantly. Declining a card stops the task.

**Network access and logs.** Wayward makes no network calls except model downloads, a model server you configure yourself, and checking GitHub for updates (no identifiers sent; turn it off in Settings). Every action is kept in an encrypted local log you can read with `wayward audit`.

## Which model runs on my machine?

Wayward sorts machines into four tiers and picks the best model that fits **before** it downloads anything. It prefers **Qwen4-35B-A3B**, a fast mixture-of-experts model, at the highest quality that fits, and never goes below 3-bit. Smaller machines get **Qwen3.5-9B**.

**Mac** (unified memory; the model plus Wayward stays within about 75% of it, so macOS and your apps keep the rest):

| Memory | Tier | Language model |
|---|---|---|
| 16–24 GB | Compact | Qwen3.5-9B |
| 32 GB | Standard | Qwen4-35B-A3B, UD-IQ4_XS |
| 36–48 GB | Standard | Qwen4-35B-A3B, UD-Q4_K_XL |
| 64 GB | Pro | Qwen4-35B-A3B, UD-Q4_K_XL |
| 96 GB and up | Max | Qwen4-35B-A3B, UD-Q6_K_XL |

**Windows** (graphics memory first, then RAM): Wayward runs the best Qwen4 quant that fits entirely on the graphics card (for example UD-IQ4_XS on a 24 GB card). If none fits, it splits the smallest one between the card and RAM when there's room, and otherwise uses Qwen3.5-9B. The floor is 8 GB of graphics memory with 16 GB of RAM. Below that, Wayward can use a model on another computer you own (Settings › Models).

Speech recognition runs on every tier with Silero voice activity detection, and the model follows your language: Parakeet TDT 0.6B v2 for English, Parakeet TDT 0.6B v3 for 24 more European languages, Dolphin small for Chinese, Japanese, Korean, Arabic and 7 more Asian languages, and Qwen3-ASR 0.6B for Hindi, Turkish and Macedonian. Every model Wayward ships by default is Apache-2.0, MIT or CC-BY-4.0 licensed.

## How it works

```mermaid
flowchart TD
    voice["🗣️ <b>Voice</b><br/>speech to text, on device"] -- "your words" --> pilot["<b>Pilot</b><br/>a local LLM in llama.cpp"]
    pilot -- "proposed actions" --> safety{"<b>Safety check</b><br/>deterministic"}
    safety -- "ordinary step" --> driver
    safety -- "can't be undone" --> card["<b>Confirm card</b><br/>waits for your OK"]
    card -- "approved" --> driver["🖥️ <b>WaywardDriver</b><br/>clicks and types in your apps"]
    driver -. "what's on screen now" .-> pilot
```

- **WaywardDriver** is a small native helper: Swift on macOS, Rust on Windows. It reads the front window through the accessibility tree (UI Automation on Windows), and performs clicks and keystrokes. On the Mac it holds the Accessibility and Screen Recording grants. It has no network code.
- **wayward-core** runs the agent loop. A local model, the *pilot*, reads a compact text view of the window and answers in a small action language that a grammar constrains, so its output is always well-formed.
- **The safety classifier** checks every action after the model and before the driver, and doesn't depend on the model to decide.
- **Voice** runs speech recognition and voice activity detection locally, biased toward the names of your apps. While you pause, Wayward already starts thinking about what you said, so it often answers as soon as you stop.
- **Wayward.app** is the menu-bar (or tray) app: the HUD, the confirm card, the outline cursor, setup and Settings.

The full design, including the per-tier budgets and trade-offs, is in [docs/PLAN.md](docs/PLAN.md).

## Command line and MCP

The same engine is available from a terminal. From a source checkout, run these as `npm run wayward -- <command>`.

| Command | What it does |
|---|---|
| `wayward run "…"` | Do a task; confirmations are asked on the terminal |
| `wayward doctor` | Check the driver, permissions, tier, models and voice |
| `wayward snapshot` | Print the front window as the pilot sees it |
| `wayward bench` | Measure prefill and decode speed |
| `wayward models [prepare]` | Show or download the tier's models |
| `wayward memory [add … \| rm N]` | Facts Wayward may use ("my manager is Dana") |
| `wayward audit [YYYY-MM-DD]` | Read the encrypted action log |
| `wayward mcp` | Serve `wayward_do`, `wayward_observe` and `wayward_stop` over MCP (stdio) |
| `wayward uninstall` | Remove the login item, grants and data |

To let an MCP client such as Claude Desktop hand tasks to Wayward, point it at `wayward mcp`. Confirmations come back to that client as questions, so the same safety rules apply.

## Build from source

**Requirements:** Node 24 or later. On a Mac: Apple Silicon, macOS 14+, Xcode 16+ (Swift 6). For Windows builds, use Windows 11 x64, Rust and Visual Studio C++ x64 build tools with the redistributable files.

```bash
npm ci
npm run typecheck
npm test
# macOS only (ad-hoc compilation check)
WAYWARD_SIGN_IDENTITY=- npm run build:driver
# Windows only
cargo build --release --locked --manifest-path native/driver-windows/Cargo.toml
```

Wayward needs a recent `llama-server` from [llama.cpp](https://github.com/ggml-org/llama.cpp) (release builds pin b13465 on the Mac and b13435 Vulkan on Windows). If it isn't found, set `WAYWARD_LLAMA_DIR` to its folder. Then check everything and try a task:

```bash
npm run wayward -- doctor
npm run wayward -- run "open Safari and search for Australian herding dogs"
```

<details>
<summary><b>Running the driver directly during development</b></summary>

<br>

The CLI can start the driver itself, without installing the login item. That driver then needs its own Accessibility grant (System Settings › Privacy & Security › Accessibility):

```bash
WAYWARD_DRIVER_STDIO=native/driver-macos/build/WaywardDriver.app/Contents/MacOS/WaywardDriver npm run wayward -- snapshot
```

</details>

<details>
<summary><b>The desktop app</b></summary>

<br>

```bash
npm run dev:app -w apps/desktop        # run against the real core
npm run dev:app:mock -w apps/desktop   # scripted mock: every HUD state, no models needed
npm run build:app                      # Mac: ad-hoc unless WAYWARD_SIGN_IDENTITY is set
npm run build:app:win                  # Windows: NSIS installer and portable zip
```

More in [apps/desktop/README.md](apps/desktop/README.md). Signing, notarization and releases are in [docs/RELEASING.md](docs/RELEASING.md).

</details>

<details>
<summary><b>Evaluating the agent</b></summary>

<br>

```bash
node eval/sim/run.ts --tier max --repeat 2
```

This runs the real pilot, prompt, loop and safety classifier against simulated apps, including traps: a "close this dialog" whose default button is Delete, and a prompt injection on a web page. Results go to `eval/results/<tier>/`. The latest scores are in the [implementation status](docs/PLAN.md#implementation-status-v01-2026-12-17).

</details>

## Repository layout

| Path | What's there |
|---|---|
| [`packages/protocol`](packages/protocol) | The driver wire protocol and core ⇄ app messages, shared by every side |
| [`packages/driver-client`](packages/driver-client) | Node client for WaywardDriver, plus a mock driver for tests |
| [`packages/core`](packages/core) | Agent loop, action language, observations, safety classifier, models, CLI and MCP |
| [`packages/voice`](packages/voice) | Speech recognition, voice activity detection, hotwords, text to speech |
| [`apps/desktop`](apps/desktop) | The Electron menu-bar app |
| [`native/driver-macos`](native/driver-macos) | WaywardDriver for macOS (Swift) and wayward-bridge |
| [`native/driver-windows`](native/driver-windows) | WaywardDriver for Windows (Rust) |
| [`profiles`](profiles) | Per-tier model profiles and the license allowlist |
| [`eval`](eval) | Simulated scenes and results |

TypeScript runs directly on Node 24 with type stripping; there is no compile step.

## Documentation

| Document | About |
|---|---|
| [docs/PLAN.md](docs/PLAN.md) | The product and architecture plan, per-tier model stacks, and the implementation status. The source of truth. |
| [docs/RELEASING.md](docs/RELEASING.md) | CI, signing, notarization, releases and updates |
| [apps/desktop/README.md](apps/desktop/README.md) | The desktop app: running it, its environment variables and layout |
| [native/driver-macos/README.md](native/driver-macos/README.md) | WaywardDriver for macOS |
| [docs/research/windows-port.md](docs/research/windows-port.md) | Research behind the Windows port |
| [docs/research/skydive.md](docs/research/skydive.md) | Notes on OpenAI Skydive, the system Wayward is measured against |
| [AGENTS.md](AGENTS.md) | Ground rules for anyone (or any AI agent) changing the code |

## Contributing

Issues and pull requests are welcome. Before you start on something big, read [AGENTS.md](AGENTS.md) and [docs/PLAN.md](docs/PLAN.md). A few rules shape every change:

- **Local by default.** No telemetry, and no network calls beyond model downloads, endpoints the user configured, and update checks.
- **Every tier counts.** Changes to models, prompts or the agent loop must say what they do to the Compact (16–24 GB) tier.
- **Safety stays deterministic.** The classifier must never depend on model output.
- **Licenses:** default models must be Apache-2.0, MIT or CC-BY-4.0.

Run `npm run typecheck` and `npm test` before you open a pull request (plus `swift test` in `native/driver-macos` or `cargo test` in `native/driver-windows` if you touched a driver).

## License

Wayward is licensed under the [Apache License 2.0](LICENSE). Keep the [copyright and modification notices](ATTRIBUTION.md) and [third-party notices](THIRD_PARTY_NOTICES.md) with copies. Models and artwork have separate terms.
