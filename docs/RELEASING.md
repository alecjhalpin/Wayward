<!-- Modified for Wayward v0.1.0. See ATTRIBUTION.md. -->
# Building and releasing Wayward

Wayward v0.1.0 is an internal build. Keep the repository private. No production signing identity, public hosting or release feed is configured. Never use another project's signing credentials.

## Internal artifacts

Open [Actions](https://github.com/alecjhalpin/Wayward/actions) while signed into an account with repository access. Check the commit and job results before using an artifact. Download the Windows app artifact from the run summary and extract the outer archive first. Artifacts expire after 14 days.

- **CI** runs Node 24 type checking and tests, Swift tests and the macOS build on macos-26. The ad-hoc arm64 ZIP is for build verification only. It omits llama.cpp. Gatekeeper and the driver's team check prevent normal use.
- **Windows** runs the driver tests and Notepad smoke test on windows-2025. The app job builds the x64 driver, runs core tests, checks the Vulkan runtime against the pinned digest, packages the app, and checks installation and launch. Use the artifact named `wayward-windows-app-<sha>`. The driver and app logs are separate artifacts.
- **Release** requires signing and notarization credentials. A manual dispatch builds artifacts only. A matching version tag can create a private draft after both builds pass. A branch push cannot publish a release. Do not tag, publish or change visibility without approval.

### Windows 11 x64

Compare the SHA-256 values with the accompanying `SHA256SUMS.txt` from the trusted workflow.

```powershell
Get-FileHash .\Wayward-Setup-0.1.0-x64.exe, .\Wayward-0.1.0-win-x64.zip -Algorithm SHA256
```

Run the verified installer as the current user. The expected location is `%LOCALAPPDATA%\Programs\Wayward\Wayward.exe`. Alternatively extract the complete portable ZIP and run Wayward.exe there. Neither artifact is Authenticode signed. Follow your organization's software policy if Windows blocks execution. The first run needs a network connection for missing models. Check microphone access and review blocked apps and approval settings in setup.

## Building locally

From a checkout with Node 24, run `npm ci`, `npm run typecheck` and `npm test`. No separate lint command exists. See the [README](../README.md) for requirements and model selection.

On Windows with Rust and MSVC build tools, run these in PowerShell. Point the environment variable at the extracted folder containing llama-server.exe, its DLLs and LICENSE. Follow the download and SHA-256 checks in [windows.yml](../.github/workflows/windows.yml) for the b13435 Vulkan x64 build.

```powershell
cargo test --locked --manifest-path native/driver-windows/Cargo.toml
cargo build --release --locked --manifest-path native/driver-windows/Cargo.toml
$env:WAYWARD_LLAMA_DIR = (Resolve-Path .\llama).Path
npm run build:app:win
```

On an Apple Silicon Mac with Xcode and Swift, an ad-hoc build check uses these commands.

```sh
(cd native/driver-macos && swift test)
export WAYWARD_SIGN_IDENTITY=-
npm run build:driver
npm run build:app
```

For a signed build use the same Wayward Developer ID Application identity on both commands and set `WAYWARD_TIMESTAMP=1`. Set `WAYWARD_LLAMA_DIR` to the arm64 runtime directory including its MIT license. The [release workflow](../.github/workflows/release.yml) builds b13465 with Metal. To notarize locally supply an existing `APPLE_KEYCHAIN_PROFILE`. Outputs go under `release/`.

## Release prerequisites

Set the verified 10-character Apple Team ID in both `WaywardIdentity.teamID` in [WaywardXPC.swift](../native/driver-macos/Sources/WaywardXPC/WaywardXPC.swift) and `RELEASE_TEAM_ID` in [updater-core.ts](../apps/desktop/src/main/updater-core.ts). Both are intentionally unset. The driver and bridge pin their actual signing team. Without a team, normal peer checks reject the connection. Never weaken peer checks for a distributable build.

The release job requires `MACOS_CERTIFICATE_P12_BASE64` (Developer ID Application certificate and private key) and `MACOS_CERTIFICATE_PASSWORD`. Use an App Store Connect Team key with `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER_ID` or the alternative `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. Store them only as protected GitHub Actions secrets. The interactive helper `scripts/set-release-secrets.sh` supports the Team key route. Review its target before use. Never commit signing material.

Keep root and workspace package versions and the npm lockfile synchronized. Review checksums, app identity, installation, permissions and the smoke tests on both platforms before considering any distribution.

## Updates

The upstream updater now targets only alecjhalpin/Wayward. It uses anonymous GitHub release requests. Private repositories, Actions artifacts and drafts cannot serve that feed. Install verified internal builds manually. Never embed a GitHub token in a client. The automatic checks switch is in Settings → General. Manual checks can report a network or unavailable-release error while private.

The existing feeds are latest-mac.yml for the signed Mac ZIP and latest.yml for the Windows installer. The updater checks the SHA-512 digest. Squirrel.Mac also requires the matching signing identity. Windows has no publisher signature yet. Portable Windows copies and ad-hoc Mac builds cannot update themselves.
