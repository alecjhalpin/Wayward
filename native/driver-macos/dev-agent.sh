#!/usr/bin/env bash
# Modified for Wayward v0.1.0. See ATTRIBUTION.md.
# Runs the freshly built driver as a launchd agent without SMAppService (development only).
#
#   bash dev-agent.sh load      bootstrap build/com.wayward.driver.dev.plist into gui/<uid>
#   bash dev-agent.sh unload    bootout (stops the driver; it restores AX flags on SIGTERM)
#   bash dev-agent.sh status
#   bash dev-agent.sh test      load, send hello through wayward-bridge, unload
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLIST="$HERE/build/com.wayward.driver.dev.plist"
DOMAIN="gui/$(id -u)"
LABEL="com.wayward.driver"

load() {
  [[ -f "$PLIST" ]] || { echo "build first: bash $HERE/build.sh" >&2; exit 1; }
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  wait_gone
  launchctl bootstrap "$DOMAIN" "$PLIST"
  echo "loaded $LABEL"
}

# bootout returns before the old instance has finished its SIGTERM cleanup; wait for launchd to forget it.
wait_gone() {
  for _ in $(seq 1 50); do
    launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || return 0
    sleep 0.1
  done
}

unload() {
  if launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null; then
    wait_gone
    echo "unloaded $LABEL"
  else
    echo "$LABEL was not loaded"
  fi
}

status() {
  launchctl print "$DOMAIN/$LABEL" 2>/dev/null | grep -E "state =|pid =|program =|last exit code" || echo "$LABEL is not loaded"
}

case "${1:-status}" in
  load) load ;;
  unload) unload ;;
  status) status ;;
  test)
    load
    trap unload EXIT
    printf '%s\n' '{"id":1,"method":"hello","params":{"client":"dev-agent","protocol":1}}' \
      '{"id":2,"method":"permissions.status","params":{}}' | "$HERE/build/wayward-bridge"
    ;;
  *) echo "usage: $0 load|unload|status|test" >&2; exit 64 ;;
esac
