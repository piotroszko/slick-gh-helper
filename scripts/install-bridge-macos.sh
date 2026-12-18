#!/usr/bin/env bash
set -euo pipefail

LABEL="com.slick-gh-helper.bridge"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BIN_DIR="${HOME}/Library/Application Support/slick-gh-helper"
BIN_PATH="${BIN_DIR}/slick-gh-bridge"
AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${AGENTS_DIR}/${LABEL}.plist"
LOG_PATH="${HOME}/Library/Logs/slick-gh-helper-bridge.log"
UID_VALUE="$(id -u)"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/${UID_VALUE}/${LABEL}" 2>/dev/null || true
  rm -f "${PLIST_PATH}" "${BIN_PATH}"
  echo "Uninstalled ${LABEL}. Bridge binary and LaunchAgent removed."
  exit 0
fi

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  echo "Usage: $0 [--uninstall]"
  exit 0
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This installer is for macOS. On other platforms build with: cargo build --release --manifest-path \"${ROOT}/bridge/Cargo.toml\""
  exit 1
fi

if [[ -n "$(command -v cargo || true)" ]]; then
  cargo build --release --quiet --manifest-path "${ROOT}/bridge/Cargo.toml"
else
  echo "cargo is required to build the Rust bridge." >&2
  exit 1
fi

mkdir -p "${BIN_DIR}" "${AGENTS_DIR}" "$(dirname "${LOG_PATH}")"
install -m 0755 "${ROOT}/bridge/target/release/slick-gh-bridge" "${BIN_PATH}"

GH_PATH="$(command -v gh || true)"
GH_DIR=""
if [[ -n "${GH_PATH}" ]]; then
  GH_DIR="$(dirname "${GH_PATH}")"
fi
SEARCH_PATH="${GH_DIR:+${GH_DIR}:}/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
SEARCH_PATH="${SEARCH_PATH#:}"

cat > "${PLIST_PATH}" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${BIN_PATH}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${SEARCH_PATH}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>Nice</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${LOG_PATH}</string>
  <key>StandardErrorPath</key>
  <string>${LOG_PATH}</string>
</dict>
</plist>
PLIST

plutil -lint "${PLIST_PATH}" >/dev/null
launchctl bootout "gui/${UID_VALUE}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_VALUE}" "${PLIST_PATH}"
launchctl enable "gui/${UID_VALUE}/${LABEL}"
launchctl kickstart -k "gui/${UID_VALUE}/${LABEL}"

echo "Installed ${LABEL}."
echo "Binary: ${BIN_PATH}"
echo "LaunchAgent: ${PLIST_PATH}"
echo "Log: ${LOG_PATH}"
echo "Health check: curl http://127.0.0.1:47821/health"
if [[ -z "${GH_PATH}" ]]; then
  echo "Warning: gh CLI was not found on PATH at install time. Make sure gh is available before using bridge mode." >&2
fi
