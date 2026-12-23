<!-- Modified for Wayward v0.1.0. See ATTRIBUTION.md. -->
# Building and releasing Wayward

The [Wayward repository](https://github.com/alecjhalpin/Wayward) is public. [Download the Windows installer](https://github.com/alecjhalpin/Wayward/releases/download/v0.1.0/Wayward-Setup-0.1.0-x64.exe) or review the [v0.1.0 release](https://github.com/alecjhalpin/Wayward/releases/tag/v0.1.0). The Windows installer is unsigned. macOS builds are for verification until signing and notarization are configured.

## Build artifacts

Open [Actions](https://github.com/alecjhalpin/Wayward/actions) while signed into an account with repository access. Check the commit and job results before using an artifact. Download the Windows app artifact from the run summary and extract the outer archive first. Artifacts expire after 14 days.

- **CI** runs Node 24 type checking and tests, Swift tests and the macOS build on macos-26. The ad-hoc arm64 ZIP is for build verification only. It omits llama.cpp. Gatekeeper and the driver's team check prevent normal use.
- **Windows** runs the driver tests and Notepad smoke test on windows-2025. The app job builds the x64 driver, runs core tests, checks the Vulkan runtime against the pinned digest, packages the app, and checks installation and launch. Use the artifact named `wayward-windows-app-<sha>`. The driver and app logs are separate artifacts.
- **Release** requires signing and notarization credentials. A manual dispatch builds artifacts only. The combined release workflow skips public tags. Neither a branch push nor a public tag publishes a release.

### Windows 11 x64

Download [SHA256SUMS.txt](https://github.com/alecjhalpin/Wayward/releases/download/v0.1.0/SHA256SUMS.txt) alongside the installer. In PowerShell, open the folder containing your download and compare the following result with the entry in that file. If they differ, discard the download.

```powershell
Get-FileHash .\Wayward-Setup-0.1.0-x64.exe -Algorithm SHA256
```

Open the verified installer. It installs for your account at `%LOCALAPPDATA%\Programs\Wayward\Wayward.exe` and launches Wayward. The Start menu also contains Wayward. Follow your organization's software policy if Windows blocks execution. Setup downloads missing models and asks for microphone access for voice. Review blocked apps and approval settings in setup.

The portable ZIP is available separately in the Windows Actions artifact. Check its SHA-256 against the artifact’s own checksum file, extract the complete archive and run Wayward.exe. Portable copies are also unsigned.

## Publishing a Windows build

Use the successful Windows workflow for the exact release commit. Verify the installer and ZIP against the build checksums. Check the installer name, size and SHA-512 against `latest.yml`. Stage the installer, its SHA-256 entry and the matching `latest.yml` together in a draft release targeting that commit. After approval, publish the draft and check the public download against the build checksum. Update the links in the README and website together.

## Building locally

From a checkout with Node 24, run `npm ci`, `npm run typecheck` and `npm test`. No separate lint command exists. See the [README](../README.md) for requirements and model selection.

For packaging on Windows, install Rust and the Visual Studio C++ x64 build tools including redistributable files. The packager uses `vswhere` or `VCToolsRedistDir` to locate `VC/Redist/MSVC/<version>` and copies the runtime alongside the driver and inference engine. Run these commands in PowerShell. Point the environment variable at the extracted folder containing llama-server.exe, its DLLs and LICENSE. Follow the download and SHA-256 checks in [windows.yml](../.github/workflows/windows.yml) for the b13435 Vulkan x64 build.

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

## macOS release prerequisites

Set the verified 10-character Apple Team ID in both `WaywardIdentity.teamID` in [WaywardXPC.swift](../native/driver-macos/Sources/WaywardXPC/WaywardXPC.swift) and `RELEASE_TEAM_ID` in [updater-core.ts](../apps/desktop/src/main/updater-core.ts). Both are intentionally unset. The driver and bridge pin their actual signing team. Without a team, normal peer checks reject the connection. Never weaken peer checks for a distributable build.

The release job requires `MACOS_CERTIFICATE_P12_BASE64` (Developer ID Application certificate and private key) and `MACOS_CERTIFICATE_PASSWORD`. Use an App Store Connect Team key with `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER_ID` or the alternative `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`. Store them only as protected GitHub Actions secrets. The interactive helper `scripts/set-release-secrets.sh` supports the Team key route. Review its target before use. Never commit signing material.

Keep root and workspace package versions and the npm lockfile synchronized. Review checksums, app identity, installation, permissions and the smoke tests on both platforms before considering any distribution.

## Updates

The updater uses anonymous requests to [Wayward releases](https://github.com/alecjhalpin/Wayward/releases). The automatic checks switch is in Settings → General. Never embed a GitHub token in a client.

The existing feeds are latest-mac.yml for the signed Mac ZIP and latest.yml for the Windows installer. The updater checks the SHA-512 digest. Squirrel.Mac also requires the matching signing identity. Windows has no publisher signature yet. Portable Windows copies and ad-hoc Mac builds cannot update themselves.
