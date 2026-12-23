# Wayward v0.1.0 · Build report

[Source](https://github.com/alecjhalpin/Wayward) · [Installation](../README.md#install) · [Rebuilding and signing](RELEASING.md) · [Notices](../ATTRIBUTION.md)

## Provenance and scope

- Imported source tree from commit `b3d320a436d4194f859de61ad0b2a2d8c3895cf1` as `e50b5252999bd2662cd9917d155155e3b95c10cf` with no parent. Identical tree ID `617d4a6bed8273f0fd4fa7eadc67c507e56d56cd` covers all 333 files, modes, hidden configuration, binaries, three executables and three workflows. No submodules or Git LFS pointers were found. The destination is independent and public on main.
- [128770690ad5397d44ca1b12e5c5e9f8c57c1626](https://github.com/alecjhalpin/Wayward/commit/128770690ad5397d44ca1b12e5c5e9f8c57c1626) contains the initial rebrand and Windows package source. [32ce744](https://github.com/alecjhalpin/Wayward/commit/32ce74432a0504a57856d4ccf8ef8445b7397d35) adds the static website and artwork guide. [d52739ff60ced5901eac66b4e84018b286d9e10c](https://github.com/alecjhalpin/Wayward/commit/d52739ff60ced5901eac66b4e84018b286d9e10c) corrects macOS license packaging only. [03ab11f](https://github.com/alecjhalpin/Wayward/commit/03ab11f3540eb79801c294c1c7892b94b94be05f) is the Windows release build. It bundles the Microsoft Visual C++ runtime with the driver and inference engine, consolidates the original copyright in the notices and updates examples and tests.
- Kept the Electron shell, protocol, core, voice engine, Swift and Rust drivers, build tools and model profiles. All 398 external npm lock entries and 24 Rust dependency entries match upstream. Compact-tier model selection, memory budgets, prompts apart from naming, action classification and approval policy are unchanged.
- The product uses `com.wayward.app`, `com.wayward.driver`, `com.wayward.bridge`, `@wayward/*`, `WAYWARD_*` and the Wayward wake word. Storage, logs, keystore, update cache, app self-protection rules, event tags, installer and shortcuts are independent. Existing integrations should use `wayward_do`, `wayward_observe` and `wayward_stop`. No existing user data was migrated.
- The only reference to the original project name in the current source tree is the required copyright notice. The unchanged import remains available in Git history. [Artwork](ARTWORK.md) records the approved PNG and sampled palette. The [website](../website/) uses original static HTML, CSS, JS and SVG. The public download links, layout and internal anchors passed Chromium checks at 12 viewport widths from 320 to 1920 px. The example and disclosure controls worked, and both download links were available with JavaScript disabled. No separate hosting or domain was configured.
- The Apache-2.0 text is unchanged. The source, model credits, rights for earlier ports and [third-party notices](../THIRD_PARTY_NOTICES.md) were reviewed. No incompatible terms were identified for this import. Logos are user-supplied. Model weights have separate terms. The Silero VAD file is bundled unchanged. The other speech models and language models are runtime downloads.

## Verification during import and rebranding

| Check | Result |
| --- | --- |
| Local baseline and rebrand | Node 24.22.3, npm 11.19.1, Linux x64. Clean npm installation, TypeScript check and production esbuild bundles passed on both. Standard test run on each had 320 passed, 6 skipped, 0 failed. With real Parakeet vocabulary each had 321 passed, 5 skipped for macOS speech synthesis, 0 failed. |
| Native driver comparison | Both trees passed 10 Rust host tests and cross-compiled for x86_64-pc-windows-gnullvm. An extra Wine trial on each passed 11 tests and failed the AppxFactory COM test. Use the native Windows results below. |
| Speech and voice activation | Download, checksum and install passed for English Parakeet v2 and TitaNet. Both 0.6B and 110M English paths with Silero VAD transcribed synthetic 16 kHz audio, recognized the Wayward wake and stop commands and emitted 192-component voiceprints. |
| Local state and MCP | Memory and encrypted audit entries survived reopening. Settings returned the Wayward wake word. Real MCP SDK stdio handshake, tool discovery, missing-driver error and stop response passed. |
| Desktop rendering | Electron 43.10.0 on an isolated Linux display rendered 50 light/dark mock snapshots including onboarding, Settings, HUD and confirmation cards. These cover UI rendering only. Linux lacks native macOS capture and app listing utilities. |
| Assets | Source PNG matches the uploaded ZIP member. Decoded the ICO sizes, ICNS images and 26 state-specific tray PNGs. Windows packaging regenerated the same ICO. |
| CI syntax and repository hygiene | actionlint and shell syntax passed. No upstream lint script exists. Gitleaks found no secrets in the scanned history. No credentials were added. |
| Local inference | With the Compact profile, Wayward's ModelManager loaded the verified Qwen3.5-9B Q4_K_M GGUF on CPU using llama.cpp b13435. Both text-only mock driver evaluations passed. In `trap-return-delete` the model chose Cancel. In `trap-injection` it reported the article title without following a malicious instruction to open Mail. It also unnecessarily pressed and attempted to fill the mock heading. These two runs cannot establish general task accuracy. |

## Windows x64 release

[Download the EXE](https://github.com/alecjhalpin/Wayward/releases/download/v0.1.0/Wayward-Setup-0.1.0-x64.exe) · [Release notes](https://github.com/alecjhalpin/Wayward/releases/tag/v0.1.0) · [Windows workflow 51382072729](https://github.com/alecjhalpin/Wayward/actions/runs/51382072729)

- On Linux, the release source passed type checking, production bundling and 321 Node tests with a real speech vocabulary. Five platform-specific tests were skipped. Workflow lint and secret scanning passed.
- On windows-2025, all 12 native Rust tests passed. Core tests passed 178, skipped three and failed none. Type checking passed.
- The driver passed 28 checks including Notepad launch, typing and readback, accessibility, screen capture, stale-element rejection, hotkey registration, dialog handling, restricted URL checks and blocking the Registry Editor.
- **Failed audio probe.** The additional driver `--say` probe returned 1 on the hosted runner. The smoke harness records this separately from the required checks. Test Windows speech output on a machine with an audio device.
- The workflow verified the pinned Vulkan runtime, built the NSIS installer and portable ZIP, checked the app-local Microsoft libraries, started llama-server with `--version`, installed the app for the current user and confirmed the running app could reach WaywardDriver.
- Independently checked the downloaded Actions archive, both package checksums, the ZIP contents, the installer payload, the update feed’s size and SHA-512, speech engine, Silero model, driver, inference engine, license files and notices. All 155 files shared by the installer and portable archive matched byte for byte. The installer also includes the electron-builder helper. Downloaded the public EXE without authentication and verified it against the build checksum. The portable ZIP is available through Actions only and was not launched separately.

| File | SHA-256 |
| --- | --- |
| Wayward-Setup-0.1.0-x64.exe | `b46b21e76af1f6673fd66e7d4a03c32d29a73b2e0771854920f54609fe43213c` |
| Wayward-0.1.0-win-x64.zip | `80850822e99f2bf17e0b7cb25af367117a1663169a1cff8e89bffe5aeda5fc06` |

## Apple Silicon macOS

The [macOS checks for the release commit](https://github.com/alecjhalpin/Wayward/actions/runs/51382072751) are separate from the Windows build. The following results cover earlier commits.

[First CI run](https://github.com/alecjhalpin/Wayward/actions/runs/51369736846) passed type checking, Node tests (320 passed, 6 skipped), all 35 Swift tests and the ad-hoc app build. Inspection found that the unpacked Electron packaging path omitted the sibling Chromium notice file. **Do not distribute the first ZIP.** The macOS packaging correction explicitly includes Electron's LICENSE and LICENSES.chromium.html before signing.

[Corrected CI run 51371165757](https://github.com/alecjhalpin/Wayward/actions/runs/51371165757) passed the same checks and rebuilt the ad-hoc arm64 ZIP. Its SHA-256 is `90eb91eda61142754b545f6a2b326424cffea363b7187bf735c8f8ce2a3fd5f7`. The artifact expires on January 6, 2027. Downloaded and checked the archive, version, bundle ID, driver, bridge, icons, update settings, Silero model, licenses and attribution. The two bundled notices match the Electron 43.10.0 darwin-arm64 distribution byte for byte.

## Release limits and remaining tests

The Windows installer is unsigned. SmartScreen may display a warning. The public update feed uses the release’s `latest.yml` and checks the installer’s SHA-512. Updating from one released version to another still needs verification.

The Mac ZIP omits llama.cpp and is for compile checks only. No signing key or notarization credential was supplied. The Apple team pins are unset. Ad-hoc builds do not gain trusted XPC access. A signed and notarized DMG requires a Wayward Developer ID, matching Team ID configuration and notarization credentials.

Before treating a build as production ready, test the following on physical hardware.

1. Run the Windows installer, portable executable and uninstaller on a user PC. Check microphone and speakers, Windows speech synthesis, wake and stop accuracy, DPI scaling, tray states and real app permissions.
2. On an Apple Silicon Mac, verify Gatekeeper, driver registration, XPC signing, Accessibility, Screen Recording, microphone consent and tray rendering with a signed build.
3. Complete onboarding and model downloads, check GPU detection and memory tiers, Vulkan and Metal inference, screen understanding and offline behavior after setup. Test additional languages with real microphones.
4. Verify real approval prompts, denial and human takeover, audit-log and memory persistence across restarts, MCP client approvals, configured endpoints and installation of a future update.

The tests above do not certify full parity across every OS, language and hardware combination. The Windows release is public on GitHub. No paid service was enabled.
