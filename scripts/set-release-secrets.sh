#!/usr/bin/env bash
# Modified for Wayward v0.1.0. See ATTRIBUTION.md.
# Stores the five secrets the Release workflow needs in the GitHub repo.
# Run it yourself in a terminal: it asks for each value, checks it, and
# uploads it with `gh secret set`. Nothing is echoed or written to history.
# See docs/RELEASING.md for how to get the .p12 and the .p8.
set -euo pipefail

REPO="${WAYWARD_REPO:-alecjhalpin/Wayward}"
TEAM_ID="$(sed -nE 's/.*static let teamID = "([A-Z0-9]{10})".*/\1/p' "$(dirname "$0")/../native/driver-macos/Sources/WaywardXPC/WaywardXPC.swift")"
[[ -n "$TEAM_ID" ]] || { echo "Configure the Wayward release Team ID first." >&2; exit 1; }

# An exported GITHUB_TOKEN may lack scopes; use gh's stored sign-in.
unset GITHUB_TOKEN GH_TOKEN

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }
ask_yes() { local a; read -r -p "$1 [y/N] " a; [[ "$a" == [yY]* ]]; }
expand() { local p="$1"; p="${p/#\~/$HOME}"; p="${p%\"}"; p="${p#\"}"; p="${p%\'}"; p="${p#\'}"; printf '%s' "$p"; }

command -v gh >/dev/null || fail "gh is not installed."
gh auth status -h github.com >/dev/null 2>&1 || fail "gh is not signed in. Run: gh auth login"
gh repo view "$REPO" >/dev/null 2>&1 || fail "Can't reach $REPO with the current gh sign-in."
echo "Storing release secrets in $REPO."

# ── 1. Developer ID certificate ──────────────────────────────────────────
say "1/2  Developer ID certificate (.p12)"
echo "Export it from Keychain Access first (docs/RELEASING.md, 'The certificate')."
read -r -p "Path to the .p12 (you can drag the file here): " P12
P12="$(expand "$P12")"
[[ -f "$P12" ]] || fail "No file at $P12"

read -r -s -p "The password you set when exporting it: " P12_PASSWORD; echo
[[ -n "$P12_PASSWORD" ]] || fail "The password can't be empty."

# Check the password opens the file and the certificate is Wayward's team.
SUBJECT="$(KP="$P12_PASSWORD" openssl pkcs12 -in "$P12" -nokeys -passin env:KP 2>/dev/null \
  | openssl x509 -noout -subject 2>/dev/null || true)"
if [[ -z "$SUBJECT" ]]; then
  echo "Couldn't open the .p12 with that password (or this openssl can't read it)."
  ask_yes "Upload it anyway?" || fail "Stopped. Nothing was uploaded."
elif [[ "$SUBJECT" != *"Developer ID Application"* || "$SUBJECT" != *"$TEAM_ID"* ]]; then
  echo "This certificate is not 'Developer ID Application' for team $TEAM_ID:"
  echo "  $SUBJECT"
  fail "Stopped. Nothing was uploaded."
else
  echo "Checked: Developer ID Application, team $TEAM_ID."
fi

base64 -i "$P12" | gh secret set MACOS_CERTIFICATE_P12_BASE64 --repo "$REPO"
printf '%s' "$P12_PASSWORD" | gh secret set MACOS_CERTIFICATE_PASSWORD --repo "$REPO"
unset P12_PASSWORD
echo "Stored MACOS_CERTIFICATE_P12_BASE64 and MACOS_CERTIFICATE_PASSWORD."

if ask_yes "Delete $P12 now? It holds your private key."; then
  rm -f "$P12" && echo "Deleted."
fi

# ── 2. App Store Connect API key ─────────────────────────────────────────
say "2/2  App Store Connect API key (.p8), for notarization"
echo "Create a Team key with the Developer role in App Store Connect"
echo "(Users and Access › Integrations › App Store Connect API) and download it."
read -r -p "Path to AuthKey_XXXXXXXXXX.p8 (you can drag the file here): " P8
P8="$(expand "$P8")"
[[ -f "$P8" ]] || fail "No file at $P8"
grep -q 'BEGIN PRIVATE KEY' "$P8" || fail "$P8 doesn't look like an API key file."

KEY_ID="$(basename "$P8" | sed -nE 's/^AuthKey_([A-Z0-9]{10})\.p8$/\1/p')"
if [[ -z "$KEY_ID" ]]; then
  read -r -p "Key ID (10 characters): " KEY_ID
fi
[[ "$KEY_ID" =~ ^[A-Z0-9]{10}$ ]] || fail "'$KEY_ID' isn't a 10-character Key ID."
echo "Key ID: $KEY_ID"

read -r -p "Issuer ID (the UUID above the keys list): " ISSUER_ID
ISSUER_ID="$(printf '%s' "$ISSUER_ID" | tr -d '[:space:]')"
[[ "$ISSUER_ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] \
  || fail "'$ISSUER_ID' isn't a UUID."

gh secret set APPLE_API_KEY_P8 --repo "$REPO" < "$P8"
printf '%s' "$KEY_ID" | gh secret set APPLE_API_KEY_ID --repo "$REPO"
printf '%s' "$ISSUER_ID" | gh secret set APPLE_API_ISSUER_ID --repo "$REPO"
echo "Stored APPLE_API_KEY_P8, APPLE_API_KEY_ID and APPLE_API_ISSUER_ID."
echo "Keep the .p8 somewhere safe (a password manager): Apple won't let you download it again."

say "Done. Secrets now in $REPO:"
gh secret list --repo "$REPO"
