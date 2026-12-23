#!/usr/bin/env bash
# Modified for Wayward v0.1.0. See ATTRIBUTION.md.
# Builds and signs WaywardDriver.app and wayward-bridge into native/driver-macos/build/.
#
#   bash native/driver-macos/build.sh            release build, ad-hoc by default, hardened runtime
#
# Environment:
#   WAYWARD_SIGN_IDENTITY   codesign identity (default: ad-hoc);
#                          "-" for an ad-hoc build (peer pinning then needs WAYWARD_DRIVER_INSECURE_DEV=1)
#   WAYWARD_TIMESTAMP=1     request a secure timestamp (needed for notarization; slower)
#   WAYWARD_BUILD_CONFIG    release (default) | debug
#   WAYWARD_SKIP_TESTS=1    skip `swift test`
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

IDENTITY="${WAYWARD_SIGN_IDENTITY:--}"
CONFIG="${WAYWARD_BUILD_CONFIG:-release}"
OUT="$HERE/build"
APP="$OUT/WaywardDriver.app"
BRIDGE="$OUT/wayward-bridge"

if [[ "${WAYWARD_TIMESTAMP:-0}" == "1" ]]; then TS=(--timestamp); else TS=(--timestamp=none); fi

VERSION="$(sed -n 's/.*static let version = "\(.*\)".*/\1/p' Sources/WaywardXPC/WaywardXPC.swift | head -1)"
BUILD_NUMBER="$(git -C "$HERE" rev-list --count HEAD 2>/dev/null || echo 1)"
[[ -n "$VERSION" ]] || { echo "could not read version" >&2; exit 1; }

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }

log "swift build -c $CONFIG (WaywardDriver $VERSION, build $BUILD_NUMBER)"
swift build -c "$CONFIG" --arch arm64 --product WaywardDriver
swift build -c "$CONFIG" --arch arm64 --product wayward-bridge
BIN="$(swift build -c "$CONFIG" --arch arm64 --show-bin-path)"

if [[ "${WAYWARD_SKIP_TESTS:-0}" != "1" ]]; then
  log "swift test"
  swift test 2>&1 | grep -E "Executed [0-9]+ tests|error|failed" | tail -3
  [[ "${PIPESTATUS[0]}" == "0" ]] || { echo "tests failed" >&2; exit 1; }
fi

log "assembling $APP"
rm -rf "$APP" "$BRIDGE"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BIN/WaywardDriver" "$APP/Contents/MacOS/WaywardDriver"
sed -e "s/@VERSION@/$VERSION/" -e "s/@BUILD@/$BUILD_NUMBER/" Resources/WaywardDriver-Info.plist > "$APP/Contents/Info.plist"
printf 'APPL????' > "$APP/Contents/PkgInfo"
plutil -lint "$APP/Contents/Info.plist" >/dev/null
cp "$BIN/wayward-bridge" "$BRIDGE"
cp Resources/com.wayward.driver.plist "$OUT/com.wayward.driver.plist"

log "signing with: $IDENTITY"
codesign --force --options runtime "${TS[@]}" \
  --entitlements Resources/WaywardDriver.entitlements \
  --sign "$IDENTITY" "$APP"
codesign --force --options runtime "${TS[@]}" \
  --identifier com.wayward.bridge \
  --entitlements Resources/wayward-bridge.entitlements \
  --sign "$IDENTITY" "$BRIDGE"

codesign --verify --strict --verbose=2 "$APP"
codesign --verify --strict --verbose=2 "$BRIDGE"

# Development launchd plist: Program (absolute path) instead of BundleProgram. See dev-agent.sh.
cat > "$OUT/com.wayward.driver.dev.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>com.wayward.driver</string>
	<key>Program</key>
	<string>$APP/Contents/MacOS/WaywardDriver</string>
	<key>MachServices</key>
	<dict>
		<key>com.wayward.driver</key>
		<true/>
	</dict>
	<key>KeepAlive</key>
	<dict>
		<key>SuccessfulExit</key>
		<false/>
	</dict>
	<key>ProcessType</key>
	<string>Interactive</string>
	<key>LimitLoadToSessionType</key>
	<string>Aqua</string>
</dict>
</plist>
EOF
plutil -lint "$OUT/com.wayward.driver.dev.plist" >/dev/null

log "done"
echo "  $APP"
echo "  $BRIDGE"
echo "  $OUT/com.wayward.driver.plist      (production: Wayward.app/Contents/Library/LaunchAgents/)"
echo "  $OUT/com.wayward.driver.dev.plist  (development: bash dev-agent.sh load)"
