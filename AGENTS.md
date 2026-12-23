<!-- Modified for Wayward v0.1.0. See ATTRIBUTION.md. -->
# AGENTS.md

Guidance for AI coding agents working in the Wayward repo.

## What Wayward is

A local, open-source, voice-driven desktop agent for Apple Silicon Macs. It is a standalone app that reuses code from [Minnow](../Minnow) (ported from Minnow commit `27dca8151`). The plan in [docs/PLAN.md](docs/PLAN.md) is the source of truth. Read it before making architectural changes, and update it when a decision changes.

## Non-negotiables

- **Local by default.** No telemetry, and no network calls except model downloads, endpoints the user configured, and the app's own update checks. Update checks go only to github.com (alecjhalpin/Wayward releases) and its release download hosts, carry no identifiers, and stop entirely when the user turns off Settings › General › "Check for updates automatically" (only an explicit Check for Updates… then contacts GitHub). See [docs/PLAN.md](docs/PLAN.md), implementation-status decisions.
- **Four tiers: 16–24 / 32 / 64 / 128 GB.** Every change that touches models, prompts or the agent loop must state its effect on the Compact (16–24 GB) tier. Prompt tokens and resident memory are budgets, not suggestions.
- **Safety is deterministic.** The action classifier runs after the model and before the driver, and must not depend on model output to decide.
- **The driver stays small.** WaywardDriver (Swift) holds Accessibility and Screen Recording grants. Keep it free of network code and third-party dependencies where possible.
- **Licenses:** the project is Apache-2.0 ([LICENSE](LICENSE)). Models shipped in profiles must be Apache-2.0, MIT or CC-BY-4.0. No non-commercial weights in defaults.

## Layout

See [docs/PLAN.md § 7](docs/PLAN.md) and its implementation-status section.

- `packages/protocol`: the driver wire protocol and core⇄app messages (source of truth for both sides)
- `packages/driver-client`: the Node client for WaywardDriver, plus `MockDriver` for tests
- `packages/core`: agent loop, action language, observations, safety classifier, models, CLI, MCP
- `packages/voice`: speech recognition, VAD, hotwords, TTS
- `apps/desktop`: Electron menu-bar app
- `native/driver-macos`: WaywardDriver (Swift) and wayward-bridge
- `profiles/`: per-tier model profiles and the license allowlist
- `eval/`: simulated scenes and results

TypeScript runs directly on Node 24 (type stripping): erasable syntax only, `.ts` import specifiers. Check with `npm run typecheck` and `npm test`; Swift with `swift test` in `native/driver-macos`. In this repo the model that acts is the **pilot**; "driver" means WaywardDriver.
