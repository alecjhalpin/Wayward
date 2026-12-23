<!-- Modified for Wayward v0.1.0. See ATTRIBUTION.md. -->
# Wayward.app (Electron shell)

The menu bar app: tray, HUD, agent cursor overlay, confirm card, onboarding,
Settings and push-to-talk mic capture. It owns no agent logic. It forks
`wayward-core` (`packages/core/src/service.ts`) as an Electron utility process and
talks to it with `CoreCommand` / `CoreEvent` from `packages/protocol/src/core.ts`.

## Run it

From the repo root:

```sh
npm run dev:app -w apps/desktop          # real core (needs packages/core, models, WaywardDriver)
npm run dev:app:mock -w apps/desktop     # scripted mock core: every HUD state, cards, onboarding
npm run snapshots -w apps/desktop        # renders every screen to out/snapshots, then quits
npm run build:app                        # ad-hoc by default, release/mac-arm64/Wayward.app + zip
```

`dev:app` bundles with esbuild (`scripts/build-desktop.mjs`, about 30 ms) and
launches Electron on `apps/desktop/dist`. `npm run watch -w apps/desktop`
rebuilds on change; relaunch Electron to pick up main-process changes.

In development, `dist/resources/` symlinks `profiles/`, `packages/voice/resources/`
and a llama.cpp build so the core sees the same layout as the packaged app.

## Environment

| Variable | Effect |
| --- | --- |
| `WAYWARD_MOCK_CORE=1` or `--mock-core` | Use the mock core instead of forking `dist/core.js`. |
| `WAYWARD_MOCK_ONBOARDED=1` | Mock starts with setup finished and permissions granted. |
| `WAYWARD_MOCK_DRIVER=missing` | Mock reports WaywardDriver as not installed. |
| `WAYWARD_MOCK_PHRASE` | Text the mock "hears" on push-to-talk. |
| `WAYWARD_SNAPSHOT_DIR` | Snapshot tour: renders each state to PNGs in this folder and quits (forces the mock). |
| `WAYWARD_SNAPSHOT_THEMES` | `light,dark` (default), or one of them. |
| `WAYWARD_SNAPSHOT_ONLY` | Substring filter for snapshot names, e.g. `hud-`. |
| `WAYWARD_LLAMA_DIR` | llama.cpp build to link (dev) or bundle (`build:app`). Default `~/.unsloth/llama.cpp/build/bin`, then `~/.minnow/models-runtime/llama-cpp`. |
| `WAYWARD_SIGN_IDENTITY` | Codesign identity for `build:app`; `-` builds unsigned. |
| `APPLE_KEYCHAIN_PROFILE` | notarytool keychain profile; when set, `build:app` notarizes and staples. |

Logs: `~/Library/Logs/Wayward/app.log` (rotated at 5 MB; core output is prefixed `[core-log]`).

## Layout

```
src/main/        main process: controller (state + HUD view model), core-host (fork,
                 backoff restart), mock-core, hud, overlay, confirm, panels, mic, tray,
                 hotkeys, prefs, log, snapshot (tour), updater (+ updater-core: the
                 testable logic), driver-refresh (restarts WaywardDriver after an update)
src/preload/     window.wayward bridge (send / invoke / on), the only renderer API
src/renderer/    plain TS + CSS per window: hud, overlay, confirm, onboarding,
                 settings, sandbox (practice window), mic (hidden capture window)
src/shared/      IPC types, hotkey parsing/validation, plain-language step labels
assets/          tray template images and icon (scripts/render-icons.mjs)
```

Windows that float over other apps (HUD, overlay, confirm card) are non-activating
panels: they never take focus from the app Wayward is working in. The HUD becomes
key only while you type a task or an answer, then returns focus.

Regenerate icons after changing the mark: `npm run icons -w apps/desktop`.

## Updates

The private repository does not serve anonymous update checks. The updater targets published GitHub releases of alecjhalpin/Wayward with
electron-updater and Squirrel.Mac, like Minnow. Checks run 20 s after launch and
every 4 hours (Settings › General › Updates turns them off; the tray's Check for
Updates… requests a check). The download runs in the background; once Wayward is idle
the HUD offers Restart / Later, and an ignored update installs when Wayward quits.
A restart chosen during a task waits for the task to end. On the first launch of a
new version, WaywardDriver is restarted from the new bundle before core connects.

Only Developer ID signed copies in a writable folder update themselves: development
runs, ad-hoc (CI) builds and copies run from the DMG show why in Settings. How
releases feed the updater, and how to test one, is in
[docs/RELEASING.md](../../docs/RELEASING.md#updates).
