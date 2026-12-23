# Building and releasing Kelpie

Three GitHub Actions workflows build Kelpie, on GitHub's Apple Silicon runner (`macos-26`) and Windows runner (`windows-2025`):

| Workflow | Runs on | Produces | Secrets |
|---|---|---|---|
| [CI](../.github/workflows/ci.yml) | every push to a branch, every pull request, manual | Mac checks + an ad-hoc signed app zip (workflow artifact) | none |
| [Windows](../.github/workflows/windows.yml) | pushes that touch the app or driver, every pull request, manual | the Windows driver smoke test, an unsigned installer and zip (workflow artifacts) | none |
| [Release](../.github/workflows/release.yml) | a version bump pushed to `main`, a pushed `v*` tag, manual | the Mac app (Developer ID signed, notarized and stapled zip and DMG, plus the update feed file `latest-mac.yml`) **and** the Windows installer (plus its update feed file `latest.yml`) and portable zip, attached to one release and published | the Mac secrets below |

## What CI does on each push

Three jobs run in parallel. A newer push to the same branch cancels a run still in progress.

1. **Typecheck and Node tests:** `npm ci`, `npm run typecheck`, `npm test`. Tests that need the real speech models (`packages/voice/test/e2e.test.ts`, and the Parakeet vocabulary test) skip themselves on the runner, because no models are installed there. Nothing downloads models, uses the microphone or needs macOS permissions.
2. **Swift tests:** `swift test` in `native/driver-macos`.
3. **App build:**
   - Builds KelpieDriver and kelpie-bridge, then Kelpie.app, with `KELPIE_SIGN_IDENTITY=-` (an ad-hoc signature).
   - No llama.cpp runtime is bundled, so the app looks for a `llama-server` at run time.
   - Uploads `Kelpie-<version>-<sha>-adhoc-arm64.zip` as a workflow artifact, kept 14 days. Download it from the run's **Summary** page.

The CI app is for checking the build, not for handing out:
- Gatekeeper blocks it. Right-click › Open, or use System Settings › Privacy & Security › Open Anyway.
- The installed KelpieDriver refuses it: the driver accepts only peers signed with Kelpie's Team ID.

## One-time setup: repository secrets

**Quickest way:** Minnow's maintainer script uploads the same Developer ID certificate and Apple ID notarization login (from Minnow's `.env.signing`) to this repo. macOS asks you to allow the keychain export; nothing is printed:

```bash
cd ../Minnow && npm run signing:upload-secrets -- --repo HenriGrimm/Kelpie
```

That sets `MACOS_CERTIFICATE_P12_BASE64`, `MACOS_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`. The workflow notarizes with the Apple ID when no API key is set.

Or add them by hand under **Settings › Secrets and variables › Actions › New repository secret**, or with `gh secret set` (`scripts/set-release-secrets.sh` walks through the API-key form). The Release workflow checks for the certificate and one set of notarization credentials first, and fails with a list of the missing ones. It never publishes an unsigned release.

| Secret | What it is |
|---|---|
| `MACOS_CERTIFICATE_P12_BASE64` | The **Developer ID Application** certificate *with its private key*, exported as .p12, base64-encoded |
| `MACOS_CERTIFICATE_PASSWORD` | The password you set when exporting the .p12 |
| `APPLE_API_KEY_P8` | The contents of the App Store Connect API key file `AuthKey_<KEYID>.p8` (the whole text, including the BEGIN/END lines) |
| `APPLE_API_KEY_ID` | That key's Key ID (10 characters, also in the file name) |
| `APPLE_API_ISSUER_ID` | The Issuer ID (a UUID) shown above the keys list in App Store Connect |

The **Team ID** is not a secret. The workflow reads it from the certificate and checks it against the team that KelpieDriver pins in `native/driver-macos/Sources/KelpieXPC/KelpieXPC.swift` (`9JX6P6RFB6`). A certificate from another team would build an app that the driver refuses, so the workflow stops.

### The certificate (.p12)

1. In **Keychain Access**, open the *login* keychain › *My Certificates*.
2. Find `Developer ID Application: Henri Grimm (9JX6P6RFB6)` and expand it to check that a private key sits under it.
3. Right-click the certificate › **Export…**, choose **Personal Information Exchange (.p12)**, and set a strong password.
4. Store both secrets:

```bash
base64 -i DeveloperID.p12 | gh secret set MACOS_CERTIFICATE_P12_BASE64 --repo HenriGrimm/Kelpie
```

```bash
gh secret set MACOS_CERTIFICATE_PASSWORD --repo HenriGrimm/Kelpie
```

(`gh secret set` without a value prompts for it, so it stays out of your shell history.)

5. Then delete the .p12 file.

### The App Store Connect API key (notarization)

1. In [App Store Connect › Users and Access › Integrations › App Store Connect API](https://appstoreconnect.apple.com/access/integrations/api), create a **Team key**. The *Developer* role is enough for notarization.
2. Download `AuthKey_<KEYID>.p8`. Apple lets you download it only once.
3. Note the **Key ID** and the **Issuer ID**.

```bash
gh secret set APPLE_API_KEY_P8 --repo HenriGrimm/Kelpie < AuthKey_ABC123DEFG.p8
```

```bash
gh secret set APPLE_API_KEY_ID --repo HenriGrimm/Kelpie --body ABC123DEFG
```

```bash
gh secret set APPLE_API_ISSUER_ID --repo HenriGrimm/Kelpie --body 00000000-0000-0000-0000-000000000000
```

4. Keep the .p8 somewhere safe, such as a password manager, or revoke and recreate it later.

Optional hardening: create a `release` environment (Settings › Environments) with required reviewers, and move the five secrets into it. Then add `environment: release` to the job in `release.yml`.

## Cutting a release

1. Bump the version in `apps/desktop/package.json` and in the root `package.json` (the workflow fails if they differ).
2. Commit the bump and push it to `main` (directly or by merging a pull request).

That's it. The **Release** workflow sees that `v<version>` has no tag yet and builds and releases it. A push to `main` that doesn't change the version builds nothing in this workflow. Pushing a `v*` tag yourself still works too; the tag must match the version.

The workflow then runs four jobs:

1. **version** reads the version, checks both `package.json` files agree, and decides whether to release (a new version on `main`, or a matching tag).
2. **mac** and **windows** run in parallel.
   - **mac** checks the secrets, runs the typecheck and Node tests, imports the certificate into a temporary keychain and checks the Team ID, builds `llama-server` from llama.cpp at `LLAMA_CPP_REF` (portable: baseline Apple Silicon CPU flags, Metal shaders embedded, macOS 14 minimum), builds and signs KelpieDriver with a secure timestamp (`swift test` runs inside `build.sh`), builds, signs, notarizes, staples and zips Kelpie.app with `latest-mac.yml` next to the zip (checked against it), then packs the DMG and signs, notarizes and staples it. The keychain and key file are deleted at the end.
   - **windows** runs `cargo test`, builds `kelpie-driver.exe`, runs the core tests on Windows, downloads the pinned llama.cpp Vulkan build (sha256-checked), builds the NSIS installer and portable zip (`npm run build:app:win`), then installs the app silently, launches it and checks that core reaches the driver. A broken installer stops the release.
3. **publish** runs only when both succeed. It writes `SHA256SUMS.txt` for every file, creates the release (and, for a version bump on `main`, the `v<version>` tag on that commit) as a draft, attaches the DMG, the Mac zip, `latest-mac.yml`, `Kelpie-Setup-<version>-x64.exe`, `latest.yml`, `Kelpie-<version>-win-x64.zip` and the checksums with generated notes, then **publishes** it. Files go on a draft first so neither updater sees a release without its files (`latest-mac.yml` and the zip; `latest.yml` and the installer). A release that is already published is never changed.

**Publishing is what ships the update:** every installed Mac copy, and every Windows copy put in place by `Kelpie-Setup` (not the portable zip), with automatic checks on finds it within about 4 hours and downloads it. On Windows the update is the new installer, checked against the sha512 in `latest.yml` and run silently per user (no admin) on Restart to Update or quit. The Windows build isn't Authenticode signed yet, so there is no publisher check beyond that hash. The generated notes are what the update prompt shows; edit them on GitHub right after if they need it. Copies older than 0.1.4 on Windows don't update themselves; they need the 0.1.4 installer once.

If a release run fails (for example, before the signing secrets were added), fix the cause and either re-run its failed jobs in Actions or push any commit to `main`: until `v<version>` exists, every push to `main` tries that version again.

To review a draft before anything ships, set `PUBLISH: 'false'` at the top of `release.yml`. The release then stays a draft (GitHub creates the tag only when you publish it), and a later push to `main` with the same version rebuilds and replaces the draft's files.

**Windows builds are not code-signed yet.** There is no Authenticode certificate, so SmartScreen shows "Windows protected your PC" (More info › Run anyway). See [research/windows-port.md](research/windows-port.md) §2.4.

Notarization usually takes a few minutes per submission, and there are two: the app and the DMG. The job times out after 90 minutes.

**Dry run:** start **Actions › Release › Run workflow** on a branch. It builds both platforms but releases nothing; the signed Mac files and the Windows installer and zip are workflow artifacts on the run's Summary page.

**Updating llama.cpp:** on the Mac, change `LLAMA_CPP_REF` in the `mac` job of `release.yml` to the commit of a newer upstream `bNNNN` tag. Windows uses upstream's prebuilt Vulkan zip: change `LLAMA_CPP_TAG`, `LLAMA_CPP_REF`, `LLAMA_CPP_ASSET` and both checksums in the `windows` job of `release.yml` and in `windows.yml` together. To find that commit:

```bash
git ls-remote https://github.com/ggml-org/llama.cpp refs/tags/bNNNN
```

Check that the new build still serves the tier models (Qwen4 needs a recent build).

## Updates

Kelpie.app updates itself from this repository's **published** releases (`apps/desktop/src/main/updater.ts`; the approach is Minnow's).

**What the app does**

1. 20 s after launch, then every 4 hours (an hour after a failure), it reads `https://github.com/HenriGrimm/Kelpie/releases.atom` and GitHub's latest-release redirect, then the newest release's `latest-mac.yml`. Drafts are not in the feed; pre-releases are skipped.
2. If that version is newer than its own, it downloads the zip named in `latest-mac.yml` in the background (from github.com, which redirects to GitHub's release download host), checks it against the sha512, and hands it to Squirrel.Mac. Squirrel.Mac checks that the new app's signature satisfies the running app's designated requirement (Developer ID, team `9JX6P6RFB6`, bundle id `com.kelpie.app`), so only our signed builds can install.
3. Once Kelpie is idle (no task, card, question, or the user talking), the HUD shows "Kelpie x.y.z is ready to install" with an excerpt of the notes, **What's new**, **Later** and **Restart**. Restart quits, swaps the app and relaunches it. If the user ignores it, the update installs when Kelpie quits. Restart to Update from the tray during a task waits for the task to end.
4. On the first launch of the new version the app restarts KelpieDriver from the new bundle (`launchctl kickstart -k gui/<uid>/com.kelpie.driver`), or re-registers it if `com.kelpie.driver.plist` changed, before core connects. Accessibility and Screen Recording grants carry over because the bundle id, Team ID and signing identity never change. **Don't change them**, or every user has to grant the permissions again.

Users control it in **Settings › General › Startup and updates** ("Check for updates automatically", on by default; turning it off stops all automatic checks) and from the tray (**Check for Updates…**, **Restart to Update**, **What's New**; the version is in About Kelpie). Requests carry nothing beyond a plain HTTP request: no cookies, and electron-updater's per-install `x-user-staging-id` is never created or sent.

Copies that can't update say why (Settings › General › Startup and updates and the tray): development runs, ad-hoc signed CI builds (Squirrel.Mac would refuse them), and copies run from the DMG or a translocated folder ("Move Kelpie to the Applications folder").

**Rules for releases**

- The version must go up (semver); the app ignores a release that isn't newer.
- `latest-mac.yml` belongs to the zip it was written with. Never replace the zip on a release by hand; re-run the workflow, which uploads both.
- Deleting or unpublishing a release stops new downloads of it; copies that already downloaded it still install it on quit.
- Builds from before the updater (0.1.0 and earlier) can't update themselves. Their users install the first release with the updater from the DMG once; from then on updates are automatic.

**Testing an update**

There is no private test channel: pre-releases are ignored, so the full path (download, prompt, restart, KelpieDriver restart) can only be seen with a published, signed release.

1. Before publishing, check the draft lists the zip, the DMG and `latest-mac.yml` (the workflow already checked that the yml matches the zip).
2. Keep a Mac with the previous release installed in /Applications.
3. Publish, then on that Mac choose **Check for Updates…** in the tray. Watch the HUD prompt, choose **Restart**, and check the new version starts with KelpieDriver connected (Settings › Permissions). `~/Library/Logs/Kelpie/app.log` shows the `[updater]` and `[driver-refresh]` lines.

Everyone else gets the release within about 4 hours of publishing, so publish when it's ready.

**Troubleshooting:** the app logs every check and failure under `[updater]` in `~/Library/Logs/Kelpie/app.log`. The download waits in `~/Library/Caches/kelpie-updater/`. Squirrel.Mac's own log is at `~/Library/Caches/com.kelpie.app.ShipIt/ShipIt_stderr.log`.

## Building locally

`npm run build:app` signs with `Developer ID Application: Henri Grimm (9JX6P6RFB6)` from your login keychain by default. It writes `release/Kelpie-<version>-arm64.zip` and `release/latest-mac.yml` for it.

| Variable | Effect |
|---|---|
| `KELPIE_SIGN_IDENTITY=-` | Ad-hoc signature (what CI uses). Also pass it to `npm run build:driver`. |
| `APPLE_KEYCHAIN_PROFILE=<profile>` | Notarize and staple with a stored `notarytool` profile (`xcrun notarytool store-credentials`). |
| `APPLE_API_KEY=<path to .p8>`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` | Notarize with an API key instead (what the Release workflow uses). |
| `KELPIE_LLAMA_DIR=<dir>` | Bundle the `llama-server` from this folder. |

For a notarizable local build, sign the driver with a timestamp first:

```bash
KELPIE_TIMESTAMP=1 npm run build:driver
```

```bash
APPLE_KEYCHAIN_PROFILE=kelpie npm run build:app
```
