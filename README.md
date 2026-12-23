<div align="center">

<img src="docs/assets/icon.png" width="112" alt="Kelpie icon: a speech bubble with a dog's two pricked ears">

# Kelpie

**Say it. Your computer does it.**

A voice agent that runs entirely on your Mac or PC.<br>
No account, no cloud, no usage caps.

[![Latest release](https://img.shields.io/github/v/release/HenriGrimm/Kelpie?label=release&color=e8692a)](https://github.com/HenriGrimm/Kelpie/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)
![macOS 14+ on Apple Silicon](https://img.shields.io/badge/macOS-14%2B%20%C2%B7%20Apple%20Silicon-black?logo=apple)
![Windows 11 x64](https://img.shields.io/badge/Windows-11%20x64-0078d4)

[**Download**](https://github.com/HenriGrimm/Kelpie/releases/latest) · [Website](https://saykelpie.com) · [How it works](#how-it-works) · [Build from source](#build-from-source) · [Plan](docs/PLAN.md)

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
  <img src="docs/assets/hero-light.png" width="900" alt="Kelpie's HUD listening, then working through 'Email the Q4 report to Dana' step by step, next to the confirm card that waits for an OK before the email is sent">
</picture>

</div>

<br>

You talk to Kelpie the way you'd talk to a person sitting next to you:

> *"Kelpie, open my calendar and add lunch with Sam tomorrow at noon."*
>
> *"Kelpie, rename the screenshots on my Desktop to trip-01, trip-02…"*
>
> *"Kelpie, email the Q4 report to Dana."*

Then you pause. Kelpie reads the screen, and clicks, types and moves between your apps until the job is done, showing every step as it goes. Speech recognition, the language model and screen understanding all run on your own machine. Nothing is uploaded.

> [!NOTE]
> **Kelpie is v0.1, an early release.** It already does real work in real apps, and it is careful about it, but expect rough edges. Bug reports are very welcome in [Issues](https://github.com/HenriGrimm/Kelpie/issues).

## Contents

- [Highlights](#highlights)
- [Install](#install)
- [Using Kelpie](#using-kelpie)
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
Kelpie listens for its name, and a natural pause sends. Keep talking to steer it mid-task, or say "stop" at any moment. You can also type.

</td>
<td width="33%">

### 🔒 Entirely local
Speech, screens and models stay on your machine. No account, no telemetry, no cloud bill.

</td>
<td width="33%">

### 🛡️ Careful by design
A deterministic safety check, not the model, decides what needs your OK. Sending, deleting, paying and installing wait for you.

</td>
</tr>
<tr valign="top">
<td>

### 👀 You can watch
A small HUD lists each step, and an outline cursor shows exactly where Kelpie is about to click. Touch the mouse or keyboard and it pauses.

</td>
<td>

### ⚡ Fits your hardware
Kelpie measures your memory and graphics card, then picks the best model that fits, from 16 GB laptops to 128 GB workstations.

</td>
<td>

### 🧩 Works with your tools
A command line for scripting, and an MCP server so other AI apps can hand tasks to Kelpie.

</td>
</tr>
</table>

## Install

Download the latest build from **[Releases](https://github.com/HenriGrimm/Kelpie/releases/latest)** or [saykelpie.com](https://saykelpie.com).

<table>
<tr>
<th width="50%">🍎 Mac</th>
<th width="50%">🪟 Windows</th>
</tr>
<tr valign="top">
<td>

**Needs:** Apple Silicon (M1 or later), macOS 14 or later, 16 GB of memory or more.

1. Download `Kelpie-<version>-arm64.dmg`.
2. Drag Kelpie to Applications and open it.
3. Setup walks you through the microphone, Accessibility and Screen Recording permissions, and downloads the right model for your Mac.

The Mac app is signed and notarized, and **updates itself** from GitHub releases (you can turn that off in Settings).

</td>
<td>

**Needs:** Windows 11 x64, a graphics card with 8 GB of memory or more, and 16 GB of RAM. Works with NVIDIA, AMD and Intel GPUs.

1. Download `Kelpie-Setup-<version>-x64.exe` (or the portable `.zip`).
2. Run it. It installs for your user only, with no admin prompt.
3. Setup downloads the right model for your PC.

> [!WARNING]
> The Windows build isn't code-signed yet, so SmartScreen says *"Windows protected your PC"*. Choose **More info › Run anyway**. Once installed, Kelpie updates itself on Windows as it does on the Mac (the portable zip doesn't).

</td>
</tr>
</table>

The first run downloads the speech model and one language model, from about 6 GB on smaller machines up to about 50 GB on the largest. Kelpie reuses weights you already have in LM Studio or the Hugging Face cache instead of downloading them twice.

## Using Kelpie

<table>
<tr>
<td width="55%">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/onboarding-1-dark.png">
  <img src="docs/assets/onboarding-1-light.png" alt="Kelpie's setup window: Meet Kelpie. Everything stays on this Mac, no account, no telemetry, it asks before anything you can't undo, and you can always take over.">
</picture>

</td>
<td>

**Say its name, then the task.** "Kelpie, …" and a pause is all it takes. After that, Kelpie stays in the conversation, so your next request needs no name until you say "that's all" or go quiet for a minute.

**Steer as it works.** Talking during a task changes its course ("no, the other Dana"). "Stop" works any time, even over Kelpie's own voice.

**Type instead.** Press <kbd>⌃</kbd><kbd>⌥</kbd><kbd>K</kbd> to type a task.

**Rename it.** Kelpie answers to any name you choose in Settings › Voice.

**Speak your language.** Kelpie listens and answers in 39 languages, including Chinese, Hindi, Spanish, French, Arabic, Portuguese, Russian, Japanese, German and Korean. It follows your system language; pick another in Settings › Voice › Language.

</td>
</tr>
</table>

### Shortcuts

| Shortcut | What it does |
|---|---|
| <kbd>⌃</kbd> <kbd>⌥</kbd> <kbd>Space</kbd> | Talk to Kelpie without saying its name, or send what you just said |
| <kbd>⌃</kbd> <kbd>⌥</kbd> <kbd>K</kbd> | Type a task |
| <kbd>⌃</kbd> <kbd>⌥</kbd> <kbd>Return</kbd> | Approve the confirm card |
| <kbd>⌃</kbd> <kbd>⌥</kbd> <kbd>Esc</kbd> | Stop at once |

On Windows, <kbd>⌃</kbd> is <kbd>Ctrl</kbd> and <kbd>⌥</kbd> is <kbd>Alt</kbd>. Every shortcut can be changed in Settings › Shortcuts.

## Safety and privacy

Kelpie acts in your real apps, so it is built to be predictable.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/settings-general-dark.png">
  <img src="docs/assets/settings-general-light.png" width="620" align="right" alt="Settings › General: three autonomy levels (Ask first, Auto, Full) and a table of what each does">
</picture>

**The model never decides what's safe.** Every action the model proposes passes a deterministic classifier before it reaches your screen. The classifier works out what a click or keystroke will really do (which button <kbd>Return</kbd> presses, what a shortcut means in this app) and sorts it:

- **Ordinary steps** such as typing, clicking and opening apps go ahead.
- **Changes you may want back**, like moving files to the Trash, are shown with a short countdown under *Auto*.
- **Things that can't be undone**, like sending, deleting, paying and installing, wait for your OK on a confirm card that shows exactly what will happen.
- **Hard limits:** password managers, the system password prompt and security settings are never touched, at any autonomy level.

You choose how much Kelpie does on its own: **Ask first**, **Auto** (the default) or **Full**.

**You stay in control.** Move the mouse or type and Kelpie pauses. The stop shortcut ends a task instantly. Declining a card stops the task.

**Your data stays home.** Kelpie makes no network calls except model downloads, a model server you configure yourself, and checking GitHub for updates (no identifiers sent; turn it off in Settings). Every action is kept in an encrypted local log you can read with `kelpie audit`.

<br clear="right">

## Which model runs on my machine?

Kelpie sorts machines into four tiers and picks the best model that fits **before** it downloads anything. It prefers **Qwen4-35B-A3B**, a fast mixture-of-experts model, at the highest quality that fits, and never goes below 3-bit. Smaller machines get **Qwen3.5-9B**.

**Mac** (unified memory; the model plus Kelpie stays within about 75% of it, so macOS and your apps keep the rest):

| Memory | Tier | Language model |
|---|---|---|
| 16–24 GB | Compact | Qwen3.5-9B |
| 32 GB | Standard | Qwen4-35B-A3B, UD-IQ4_XS |
| 36–48 GB | Standard | Qwen4-35B-A3B, UD-Q4_K_XL |
| 64 GB | Pro | Qwen4-35B-A3B, UD-Q4_K_XL |
| 96 GB and up | Max | Qwen4-35B-A3B, UD-Q6_K_XL |

**Windows** (graphics memory first, then RAM): Kelpie runs the best Qwen4 quant that fits entirely on the graphics card (for example UD-IQ4_XS on a 24 GB card). If none fits, it splits the smallest one between the card and RAM when there's room, and otherwise uses Qwen3.5-9B. The floor is 8 GB of graphics memory with 16 GB of RAM. Below that, Kelpie can use a model on another computer you own (Settings › Models).

Speech recognition runs on every tier with Silero voice activity detection, and the model follows your language: Parakeet TDT 0.6B v2 for English, Parakeet TDT 0.6B v3 for 24 more European languages, Dolphin small for Chinese, Japanese, Korean, Arabic and 7 more Asian languages, and Qwen3-ASR 0.6B for Hindi, Turkish and Macedonian. Every model Kelpie ships by default is Apache-2.0, MIT or CC-BY-4.0 licensed.

## How it works

```mermaid
flowchart TD
    voice["🗣️ <b>Voice</b><br/>speech to text, on device"] -- "your words" --> pilot["<b>Pilot</b><br/>a local LLM in llama.cpp"]
    pilot -- "proposed actions" --> safety{"<b>Safety check</b><br/>deterministic"}
    safety -- "ordinary step" --> driver
    safety -- "can't be undone" --> card["<b>Confirm card</b><br/>waits for your OK"]
    card -- "approved" --> driver["🖥️ <b>KelpieDriver</b><br/>clicks and types in your apps"]
    driver -. "what's on screen now" .-> pilot
```

- **KelpieDriver** is a small native helper: Swift on macOS, Rust on Windows. It reads the front window through the accessibility tree (UI Automation on Windows), and performs clicks and keystrokes. On the Mac it holds the Accessibility and Screen Recording grants. It has no network code.
- **kelpie-core** runs the agent loop. A local model, the *pilot*, reads a compact text view of the window and answers in a small action language that a grammar constrains, so its output is always well-formed.
- **The safety classifier** checks every action after the model and before the driver, and doesn't depend on the model to decide.
- **Voice** runs speech recognition and voice activity detection locally, biased toward the names of your apps. While you pause, Kelpie already starts thinking about what you said, so it often answers as soon as you stop.
- **Kelpie.app** is the menu-bar (or tray) app: the HUD, the confirm card, the outline cursor, setup and Settings.

The full design, including the per-tier budgets and trade-offs, is in [docs/PLAN.md](docs/PLAN.md).

## Command line and MCP

The same engine is available from a terminal. From a source checkout, run these as `npm run kelpie -- <command>`.

| Command | What it does |
|---|---|
| `kelpie run "…"` | Do a task; confirmations are asked on the terminal |
| `kelpie doctor` | Check the driver, permissions, tier, models and voice |
| `kelpie snapshot` | Print the front window as the pilot sees it |
| `kelpie bench` | Measure prefill and decode speed |
| `kelpie models [prepare]` | Show or download the tier's models |
| `kelpie memory [add … \| rm N]` | Facts Kelpie may use ("my manager is Dana") |
| `kelpie audit [YYYY-MM-DD]` | Read the encrypted action log |
| `kelpie mcp` | Serve `kelpie_do`, `kelpie_observe` and `kelpie_stop` over MCP (stdio) |
| `kelpie uninstall` | Remove the login item, grants and data |

To let an MCP client such as Claude Desktop hand tasks to Kelpie, point it at `kelpie mcp`. Confirmations come back to that client as questions, so the same safety rules apply.

## Build from source

**Requirements:** Node 24 or later. On a Mac: Apple Silicon, macOS 14+, Xcode 16+ (Swift 6). On Windows: Windows 11 x64 and a Rust toolchain.

```bash
npm install
npm run build:driver      # KelpieDriver for macOS
npm test
```

Kelpie needs a recent `llama-server` from [llama.cpp](https://github.com/ggml-org/llama.cpp) (release builds pin b13465 on the Mac and b13435 Vulkan on Windows). If it isn't found, set `KELPIE_LLAMA_DIR` to its folder. Then check everything and try a task:

```bash
npm run kelpie -- doctor
npm run kelpie -- run "open Safari and search for kelpie dogs"
```

<details>
<summary><b>Running the driver directly during development</b></summary>

<br>

The CLI can start the driver itself, without installing the login item. That driver then needs its own Accessibility grant (System Settings › Privacy & Security › Accessibility):

```bash
KELPIE_DRIVER_STDIO=native/driver-macos/build/KelpieDriver.app/Contents/MacOS/KelpieDriver npm run kelpie -- snapshot
```

</details>

<details>
<summary><b>The desktop app</b></summary>

<br>

```bash
npm run dev:app -w apps/desktop        # run against the real core
npm run dev:app:mock -w apps/desktop   # scripted mock: every HUD state, no models needed
npm run build:app                      # Mac: signed Kelpie.app and zip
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
| [`packages/driver-client`](packages/driver-client) | Node client for KelpieDriver, plus a mock driver for tests |
| [`packages/core`](packages/core) | Agent loop, action language, observations, safety classifier, models, CLI and MCP |
| [`packages/voice`](packages/voice) | Speech recognition, voice activity detection, hotwords, text to speech |
| [`apps/desktop`](apps/desktop) | The Electron menu-bar app |
| [`native/driver-macos`](native/driver-macos) | KelpieDriver for macOS (Swift) and kelpie-bridge |
| [`native/driver-windows`](native/driver-windows) | KelpieDriver for Windows (Rust) |
| [`profiles`](profiles) | Per-tier model profiles and the license allowlist |
| [`eval`](eval) | Simulated scenes and results |

TypeScript runs directly on Node 24 with type stripping; there is no compile step.

## Documentation

| Document | About |
|---|---|
| [docs/PLAN.md](docs/PLAN.md) | The product and architecture plan, per-tier model stacks, and the implementation status. The source of truth. |
| [docs/RELEASING.md](docs/RELEASING.md) | CI, signing, notarization, releases and updates |
| [apps/desktop/README.md](apps/desktop/README.md) | The desktop app: running it, its environment variables and layout |
| [native/driver-macos/README.md](native/driver-macos/README.md) | KelpieDriver for macOS |
| [docs/research/windows-port.md](docs/research/windows-port.md) | Research behind the Windows port |
| [docs/research/skydive.md](docs/research/skydive.md) | Notes on OpenAI Skydive, the system Kelpie is measured against |
| [AGENTS.md](AGENTS.md) | Ground rules for anyone (or any AI agent) changing the code |

## Contributing

Issues and pull requests are welcome. Before you start on something big, read [AGENTS.md](AGENTS.md) and [docs/PLAN.md](docs/PLAN.md). A few rules shape every change:

- **Local by default.** No telemetry, and no network calls beyond model downloads, endpoints the user configured, and update checks.
- **Every tier counts.** Changes to models, prompts or the agent loop must say what they do to the Compact (16–24 GB) tier.
- **Safety stays deterministic.** The classifier must never depend on model output.
- **Licenses:** default models must be Apache-2.0, MIT or CC-BY-4.0.

Run `npm run typecheck` and `npm test` before you open a pull request (plus `swift test` in `native/driver-macos` or `cargo test` in `native/driver-windows` if you touched a driver).

## License

Kelpie is licensed under the [Apache License 2.0](LICENSE). Anyone, including companies, can use, modify and redistribute it, commercially or not, as long as they keep the license and copyright notices.

The models Kelpie downloads have their own licenses. Every default in `profiles/` is Apache-2.0, MIT or CC-BY-4.0, and the app's About window lists them.
