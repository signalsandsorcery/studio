#!/usr/bin/env bash
# =============================================================================
# Signals & Sorcery — Install Smoke Test
#
# Downloads the latest DMG from signalsandsorcery.com, installs it on a clean
# system (all app data wiped), launches the app, and verifies that every
# bundled dependency loads correctly via the /smoke endpoint.
#
# Usage:  ./scripts/smoke-test-install.sh
# Cron:   0 * * * * /path/to/scripts/smoke-test-install.sh >> ~/sas-smoke-test/cron.log 2>&1
# =============================================================================
set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
NOTIFY_EMAIL="${SAS_NOTIFY_EMAIL:-}"  # Set SAS_NOTIFY_EMAIL to enable email notifications; unset = no notify.
TEST_SERVER_PORT=7654
HEALTH_TIMEOUT=120        # seconds to wait for /health
INSTALL_WAIT=45           # seconds to wait for first-run installers after /health
APP_NAME="Signals & Sorcery"
APP_PATH="/Applications/${APP_NAME}.app"
APP_BINARY="${APP_PATH}/Contents/MacOS/${APP_NAME}"
APP_DATA_DIR="${HOME}/Library/Application Support/signals-and-sorcery"
DMG_TMP="/tmp/sas-smoke-test.dmg"
LOCKFILE="/tmp/sas-smoke-test.lock"
RESULTS_DIR="${HOME}/sas-smoke-test"
RESULTS_LOG="${RESULTS_DIR}/results.log"
LOG_TMP=$(mktemp /tmp/sas-smoke-log.XXXXXX)
WEBSITE_URL="https://signalsandsorcery.com/"

APP_PID=""
DMG_MOUNT=""
VERSION="unknown"
SMOKE_RESPONSE=""
TEST_PASSED=false

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG_TMP"; }
die() { log "FATAL: $*"; exit 1; }

# ---------------------------------------------------------------------------
# Lockfile — prevent overlapping runs
# ---------------------------------------------------------------------------
exec 200>"$LOCKFILE"
flock -n 200 || { echo "Another smoke test is running. Exiting."; exit 0; }

# ---------------------------------------------------------------------------
# Ensure results directory
# ---------------------------------------------------------------------------
mkdir -p "$RESULTS_DIR"

# ---------------------------------------------------------------------------
# Cleanup trap — always runs on exit
# ---------------------------------------------------------------------------
cleanup() {
  log "Cleanup starting..."

  # Kill the app if we started it
  if [[ -n "$APP_PID" ]] && kill -0 "$APP_PID" 2>/dev/null; then
    log "Killing app (PID $APP_PID)..."
    kill "$APP_PID" 2>/dev/null || true
    sleep 2
    kill -9 "$APP_PID" 2>/dev/null || true
  fi

  # Detach DMG if mounted
  if [[ -n "$DMG_MOUNT" ]] && [[ -d "$DMG_MOUNT" ]]; then
    log "Detaching DMG at ${DMG_MOUNT}..."
    hdiutil detach "$DMG_MOUNT" -force 2>/dev/null || true
  fi

  # Remove temp DMG
  rm -f "$DMG_TMP"

  # Append result to log
  local result_line
  if $TEST_PASSED; then
    result_line="PASS"
  else
    result_line="FAIL"
  fi
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] v${VERSION} ${result_line}" >> "$RESULTS_LOG"

  # Send email on failure
  if ! $TEST_PASSED; then
    send_failure_email
  fi

  rm -f "$LOG_TMP"
  log "Cleanup done."
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Email notification
# ---------------------------------------------------------------------------
send_failure_email() {
  if ! command -v msmtp &>/dev/null; then
    log "WARNING: msmtp not installed — cannot send failure email"
    return
  fi

  log "Sending failure email to ${NOTIFY_EMAIL}..."
  {
    echo "Subject: [SAS Smoke Test FAILED] v${VERSION} - $(date '+%Y-%m-%d %H:%M')"
    echo "To: ${NOTIFY_EMAIL}"
    echo "Content-Type: text/plain; charset=utf-8"
    echo ""
    echo "Signals & Sorcery install smoke test FAILED"
    echo ""
    echo "Version:   ${VERSION}"
    echo "Timestamp: $(date)"
    echo "Host:      $(hostname)"
    echo ""
    echo "=== Smoke Response ==="
    echo "${SMOKE_RESPONSE:-<no response>}"
    echo ""
    echo "=== Full Log ==="
    cat "$LOG_TMP"
  } | msmtp "$NOTIFY_EMAIL" 2>/dev/null || log "WARNING: Failed to send email"
}

# =====================================================================
# Phase 1: CLEANUP — simulate fresh install
# =====================================================================
log "=== Phase 1: CLEANUP ==="

# Kill any running instance
if pgrep -f "${APP_NAME}" >/dev/null 2>&1; then
  log "Killing existing ${APP_NAME} processes..."
  pkill -f "${APP_NAME}" 2>/dev/null || true
  sleep 5
fi

# Remove all app data
if [[ -d "$APP_DATA_DIR" ]]; then
  log "Removing app data: ${APP_DATA_DIR}"
  rm -rf "$APP_DATA_DIR"
fi

# Remove installed app
if [[ -d "$APP_PATH" ]]; then
  log "Removing app: ${APP_PATH}"
  rm -rf "$APP_PATH"
fi

# Verify clean state
[[ ! -d "$APP_DATA_DIR" ]] || die "Failed to remove app data directory"
[[ ! -d "$APP_PATH" ]]     || die "Failed to remove app"
log "Clean state verified."

# =====================================================================
# Phase 2: FETCH LATEST DMG URL from website
# =====================================================================
log "=== Phase 2: FETCH DMG URL ==="

PAGE_HTML=$(curl -sf "$WEBSITE_URL") || die "Failed to fetch ${WEBSITE_URL}"

DMG_URL=$(echo "$PAGE_HTML" | grep -oE 'https://storage\.googleapis\.com/docs-assets/signals-and-sorcery-[0-9_]+-arm64\.dmg' | head -1)
[[ -n "$DMG_URL" ]] || die "Could not extract DMG URL from website"

# Extract version from URL (e.g., "2_27_0" -> "2.27.0")
VERSION_RAW=$(echo "$DMG_URL" | grep -oE '[0-9]+(_[0-9]+)+' | head -1)
VERSION=${VERSION_RAW//_/.}

log "Latest DMG: ${DMG_URL}"
log "Version:    ${VERSION}"

# =====================================================================
# Phase 3: DOWNLOAD DMG
# =====================================================================
log "=== Phase 3: DOWNLOAD ==="

curl -L -o "$DMG_TMP" "$DMG_URL" 2>&1 | tail -3 | tee -a "$LOG_TMP"

# Sanity check — DMG should be at least 50 MB
DMG_SIZE=$(stat -f%z "$DMG_TMP" 2>/dev/null || echo 0)
if (( DMG_SIZE < 50000000 )); then
  die "Downloaded DMG is too small (${DMG_SIZE} bytes). Possible bad download."
fi
log "DMG downloaded: $(( DMG_SIZE / 1048576 )) MB"

# =====================================================================
# Phase 4: INSTALL
# =====================================================================
log "=== Phase 4: INSTALL ==="

# Mount DMG
MOUNT_OUTPUT=$(hdiutil attach "$DMG_TMP" -nobrowse -noverify 2>&1) || die "Failed to mount DMG: ${MOUNT_OUTPUT}"
DMG_MOUNT=$(echo "$MOUNT_OUTPUT" | grep -oE '/Volumes/[^\t]+' | head -1 | sed 's/[[:space:]]*$//')
[[ -n "$DMG_MOUNT" ]] || die "Could not determine mount point"
log "Mounted at: ${DMG_MOUNT}"

# Copy app to /Applications
APP_IN_DMG=$(find "$DMG_MOUNT" -maxdepth 1 -name "*.app" -type d | head -1)
[[ -n "$APP_IN_DMG" ]] || die "No .app found in DMG"
log "Copying ${APP_IN_DMG} to /Applications/"
cp -R "$APP_IN_DMG" /Applications/ || die "Failed to copy app"

# Detach DMG
hdiutil detach "$DMG_MOUNT" -force 2>/dev/null || true
DMG_MOUNT=""

# Remove quarantine attribute
xattr -rd com.apple.quarantine "$APP_PATH" 2>/dev/null || true

[[ -d "$APP_PATH" ]] || die "App not found at ${APP_PATH} after install"
log "App installed successfully."

# =====================================================================
# Phase 5: LAUNCH & WAIT FOR READINESS
# =====================================================================
log "=== Phase 5: LAUNCH ==="

ENABLE_TEST_SERVER=true "$APP_BINARY" &>"${LOG_TMP}.app" &
APP_PID=$!
log "App launched (PID ${APP_PID})"

# Poll /health until ready
ELAPSED=0
while (( ELAPSED < HEALTH_TIMEOUT )); do
  if curl -sf "http://localhost:${TEST_SERVER_PORT}/health" >/dev/null 2>&1; then
    log "Test server is up after ${ELAPSED}s"
    break
  fi
  sleep 5
  ELAPSED=$(( ELAPSED + 5 ))
done

if (( ELAPSED >= HEALTH_TIMEOUT )); then
  die "Test server did not respond within ${HEALTH_TIMEOUT}s"
fi

# =====================================================================
# Phase 6: WAIT FOR FIRST-RUN INSTALLERS
# =====================================================================
log "=== Phase 6: WAITING ${INSTALL_WAIT}s for first-run installers ==="
sleep "$INSTALL_WAIT"

# Verify app is still running
if ! kill -0 "$APP_PID" 2>/dev/null; then
  die "App crashed during first-run installation"
fi

# =====================================================================
# Phase 7: SMOKE TEST
# =====================================================================
log "=== Phase 7: SMOKE TEST ==="

SMOKE_RESPONSE=$(curl -sf "http://localhost:${TEST_SERVER_PORT}/smoke" 2>&1) || {
  SMOKE_RESPONSE="<curl failed: $?>"
  die "Failed to reach /smoke endpoint"
}

log "Smoke response: ${SMOKE_RESPONSE}"

# Parse result
SMOKE_STATUS=$(echo "$SMOKE_RESPONSE" | python3 -c "import json,sys; print(json.load(sys.stdin)['status'])" 2>/dev/null || echo "unknown")

if [[ "$SMOKE_STATUS" == "pass" ]]; then
  TEST_PASSED=true
  log "=== SMOKE TEST PASSED (v${VERSION}) ==="
else
  FAILED_CHECKS=$(echo "$SMOKE_RESPONSE" | python3 -c "import json,sys; print(', '.join(json.load(sys.stdin).get('failedChecks',[])))" 2>/dev/null || echo "unknown")
  log "=== SMOKE TEST FAILED (v${VERSION}) — failed checks: ${FAILED_CHECKS} ==="
fi

# =====================================================================
# Phase 8: CLEANUP (handled by trap)
# =====================================================================
log "=== Phase 8: CLEANUP (via trap) ==="
