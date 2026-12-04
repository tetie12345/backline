#!/usr/bin/env bash
# Backline desktop launcher: opens the app in a native window (Electron shell).
# First run installs the Electron runtime (node_modules/) and the Python venv.
set -euo pipefail
cd "$(dirname "$0")"

ELECTRON_DIR="electron/node_modules/electron"

# Native Wayland when the session has it; the flag must be a real CLI argument
# (Electron initializes the ozone platform before any JS runs). Without it we
# run under XWayland if an X server exists, else the app cannot start.
WAYLAND_ARGS=()
if [ -n "${WAYLAND_DISPLAY:-}" ] || [ "${XDG_SESSION_TYPE:-}" = "wayland" ]; then
  WAYLAND_ARGS=(--ozone-platform=wayland)
fi

if [ ! -x electron/node_modules/.bin/electron ]; then
  echo "[backline] installing desktop runtime (first run only)…"
  (cd electron && npm install --no-audit --no-fund)
fi

if [ ! -x "$ELECTRON_DIR/dist/electron" ]; then
  echo "[backline] fetching the Electron binary…"
  (cd "$ELECTRON_DIR" && node install.js) || true
  if [ ! -x "$ELECTRON_DIR/dist/electron" ]; then
    # @electron/get sometimes extracts a truncated zip from a corrupted cache —
    # clear the cache and try once more.
    rm -rf "${XDG_CACHE_HOME:-$HOME/.cache}/electron"
    (cd "$ELECTRON_DIR" && node install.js) || true
  fi
  if [ ! -x "$ELECTRON_DIR/dist/electron" ] && ls "${XDG_CACHE_HOME:-$HOME/.cache}/electron"/*/electron-*.zip >/dev/null 2>&1; then
    mkdir -p "$ELECTRON_DIR/dist"
    (cd "$ELECTRON_DIR/dist" && unzip -qo ${XDG_CACHE_HOME:-$HOME/.cache}/electron/*/electron-*.zip)
  fi
fi

if [ ! -x "$ELECTRON_DIR/dist/electron" ]; then
  echo "[backline] ERROR: Electron runtime could not be installed. Run:" >&2
  echo "  cd electron && npm install && cd node_modules/electron && node install.js" >&2
  exit 1
fi

exec electron/node_modules/.bin/electron electron "${WAYLAND_ARGS[@]}" "$@"
