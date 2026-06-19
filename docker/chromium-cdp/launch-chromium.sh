#!/usr/bin/env bash
set -euo pipefail

resolve_playwright_browser() {
  node - <<'NODE'
const fs = require('fs');
try {
  const { chromium } = require('/workspace/node_modules/playwright-core');
  const value = typeof chromium.executablePath === 'function' ? chromium.executablePath() : '';
  if (value && fs.existsSync(value)) {
    process.stdout.write(value);
  }
} catch {}
NODE
}

find_chromium_bin() {
  find /ms-playwright /root/.cache/ms-playwright /home/pwuser/.cache/ms-playwright \
    -maxdepth 3 \
    \( -type f -o -type l \) \
    \( -path '*/chromium-*/chrome-linux*/chrome' -o -path '*/chromium_headless_shell-*/chrome-linux*/headless_shell' \) \
    2>/dev/null \
    | sort -V \
    | tail -n 1
}

BROWSER_BIN="${PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:-}"
if [[ -z "${BROWSER_BIN}" ]]; then
  BROWSER_BIN="$(resolve_playwright_browser)"
fi
if [[ -z "${BROWSER_BIN}" ]]; then
  BROWSER_BIN="$(find_chromium_bin)"
fi

if [[ -z "${BROWSER_BIN}" || ! -x "${BROWSER_BIN}" ]]; then
  echo "Could not locate a Chromium executable inside the Playwright image." >&2
  exit 1
fi

mkdir -p /data/chromium

WINDOW_WIDTH="${CDP_WINDOW_WIDTH:-2560}"
WINDOW_HEIGHT="${CDP_WINDOW_HEIGHT:-2000}"
DEVICE_SCALE_FACTOR="${CDP_DEVICE_SCALE_FACTOR:-}"

echo "[chromium-cdp] browser=${BROWSER_BIN}" >&2
echo "[chromium-cdp] cdp_port=${CDP_PORT:-9222}" >&2
echo "[chromium-cdp] window_size=${WINDOW_WIDTH}x${WINDOW_HEIGHT}" >&2
if [[ -n "${DEVICE_SCALE_FACTOR}" ]]; then
  echo "[chromium-cdp] device_scale_factor=${DEVICE_SCALE_FACTOR}" >&2
fi

BROWSER_ARGS=(
  --headless=new
  --remote-debugging-address=0.0.0.0
  --remote-debugging-port="${CDP_PORT:-9222}"
  --window-size="${WINDOW_WIDTH},${WINDOW_HEIGHT}"
  --no-first-run
  --no-default-browser-check
  --disable-background-networking
  --disable-component-update
  --metrics-recording-only
  --disable-software-rasterizer
  --no-sandbox
  --disable-dev-shm-usage
  --disable-gpu
  --user-data-dir=/data/chromium
)

if [[ -n "${DEVICE_SCALE_FACTOR}" ]]; then
  BROWSER_ARGS+=(
    --force-device-scale-factor="${DEVICE_SCALE_FACTOR}"
    --high-dpi-support=1
  )
fi

exec "${BROWSER_BIN}" "${BROWSER_ARGS[@]}" about:blank
