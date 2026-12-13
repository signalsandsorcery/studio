#!/usr/bin/env bash
# =============================================================================
# Signals & Sorcery — E2E Integration Test
#
# Downloads the latest DMG from signalsandsorcery.com, installs it on a fully
# clean system (app data + Surge XT VST3 wiped), launches the app, completes
# the setup wizard automatically, runs smoke checks, and exercises real tool
# operations via the REST API to prove all subsystems are connected.
#
# Usage:  ./scripts/e2e-integration-test.sh
# Cron:   0 * * * * /path/to/scripts/e2e-integration-test.sh >> ~/sas-e2e-test/cron.log 2>&1
# =============================================================================
set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
NOTIFY_EMAIL="${SAS_NOTIFY_EMAIL:-}"  # Set SAS_NOTIFY_EMAIL to enable email notifications; unset = no notify.
TEST_SERVER_PORT=7654
API_SERVER_PORT=7655
HEALTH_TIMEOUT=120        # seconds to wait for /health
WIZARD_TIMEOUT=300        # seconds to wait for wizard + Surge XT install
API_READY_TIMEOUT=30      # seconds to wait for API server after health check
APP_NAME="Signals & Sorcery"
APP_PATH="/Applications/${APP_NAME}.app"
APP_BINARY="${APP_PATH}/Contents/MacOS/${APP_NAME}"
APP_DATA_DIR="${HOME}/Library/Application Support/signals-and-sorcery"
SURGE_VST3="/Library/Audio/Plug-Ins/VST3/Surge XT.vst3"
SURGE_AU="/Library/Audio/Plug-Ins/Components/Surge XT.component"
DMG_TMP="/tmp/sas-e2e-test.dmg"
LOCKFILE="/tmp/sas-e2e-test.lock"
RESULTS_DIR="${HOME}/sas-e2e-test"
RESULTS_LOG="${RESULTS_DIR}/results.log"
CRON_LOG="${RESULTS_DIR}/cron.log"
LOG_TMP=$(mktemp /tmp/sas-e2e-log.XXXXXX)
WEBSITE_URL="https://signalsandsorcery.com/"

APP_PID=""
DMG_MOUNT=""
VERSION="unknown"
TEST_PASSED=false
FAILED_PHASE=""
LAST_RESPONSE=""

# ---------------------------------------------------------------------------
# Logging
# ---------------------------------------------------------------------------
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG_TMP"; }
die() { FAILED_PHASE="$*"; log "FATAL: $*"; exit 1; }

# ---------------------------------------------------------------------------
# Lockfile — prevent overlapping runs (macOS-compatible)
# ---------------------------------------------------------------------------
if [ -f "$LOCKFILE" ]; then
  OLD_PID=$(cat "$LOCKFILE" 2>/dev/null)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "Another E2E test is running (PID ${OLD_PID}). Exiting."
    exit 0
  else
    # Stale lockfile from a crashed run — remove it
    rm -f "$LOCKFILE"
  fi
fi
echo $$ > "$LOCKFILE"

# ---------------------------------------------------------------------------
# Ensure results directory
# ---------------------------------------------------------------------------
mkdir -p "$RESULTS_DIR"

# ---------------------------------------------------------------------------
# Log rotation — keep logs from growing unbounded
# ---------------------------------------------------------------------------
if [[ -f "$CRON_LOG" ]]; then
  LINES=$(wc -l < "$CRON_LOG")
  if (( LINES > 10000 )); then
    tail -n 5000 "$CRON_LOG" > "${CRON_LOG}.tmp" && mv "${CRON_LOG}.tmp" "$CRON_LOG"
  fi
fi
if [[ -f "$RESULTS_LOG" ]]; then
  LINES=$(wc -l < "$RESULTS_LOG")
  if (( LINES > 1000 )); then
    tail -n 500 "$RESULTS_LOG" > "${RESULTS_LOG}.tmp" && mv "${RESULTS_LOG}.tmp" "$RESULTS_LOG"
  fi
fi

# ---------------------------------------------------------------------------
# Admin password — retrieved from macOS Keychain
# Store once with:
#   security add-generic-password -a sas-e2e -s sas-e2e-admin -w 'YOUR_PASSWORD'
# ---------------------------------------------------------------------------
ADMIN_PASSWORD=""
if security find-generic-password -a sas-e2e -s sas-e2e-admin -w 2>/dev/null; then
  ADMIN_PASSWORD=$(security find-generic-password -a sas-e2e -s sas-e2e-admin -w 2>/dev/null)
  log "Admin password retrieved from Keychain"
else
  log "WARNING: No admin password in Keychain (sas-e2e-admin). Surge XT cleanup/install may fail."
  log "Store with: security add-generic-password -a sas-e2e -s sas-e2e-admin -w 'PASSWORD'"
fi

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

  # Kill any leftover processes
  pkill -f "${APP_NAME}" 2>/dev/null || true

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
    result_line="FAIL [${FAILED_PHASE:-unknown}]"
  fi
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] v${VERSION} ${result_line}" >> "$RESULTS_LOG"

  # Send email on failure
  if ! $TEST_PASSED; then
    send_failure_email
  fi

  rm -f "$LOG_TMP"
  rm -f "$LOCKFILE"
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
    echo "Subject: [SAS E2E FAILED] v${VERSION} - $(date '+%Y-%m-%d %H:%M')"
    echo "To: ${NOTIFY_EMAIL}"
    echo "Content-Type: text/plain; charset=utf-8"
    echo ""
    echo "Signals & Sorcery E2E integration test FAILED"
    echo ""
    echo "Version:      ${VERSION}"
    echo "Timestamp:    $(date)"
    echo "Host:         $(hostname)"
    echo "Failed Phase: ${FAILED_PHASE:-unknown}"
    echo ""
    echo "=== Last API Response ==="
    echo "${LAST_RESPONSE:-<none>}"
    echo ""
    echo "=== Full Log ==="
    cat "$LOG_TMP"
  } | msmtp "$NOTIFY_EMAIL" 2>/dev/null || log "WARNING: Failed to send email"
}

# ---------------------------------------------------------------------------
# API helper functions
# ---------------------------------------------------------------------------
api_execute() {
  local action="$1"
  local params="$2"
  LAST_RESPONSE=$(curl -sf -X POST "http://localhost:${API_SERVER_PORT}/api/v1/execute" \
    -H "Content-Type: application/json" \
    -d "{\"action\": \"${action}\", \"params\": ${params}}" \
    --max-time 30 2>&1) || {
    LAST_RESPONSE="<curl failed: $?>"
    return 1
  }
  echo "$LAST_RESPONSE"
}

# Check if response indicates success (both outer envelope and inner data)
check_success() {
  local response="$1"
  local test_name="$2"

  # Check outer success
  local outer_success
  outer_success=$(echo "$response" | python3 -c "import json,sys; print(json.load(sys.stdin).get('success', False))" 2>/dev/null || echo "parse_error")

  if [[ "$outer_success" != "True" ]]; then
    die "INTEGRATION TEST: ${test_name} — outer success=false. Response: ${response}"
  fi

  # Check inner data.success (if present)
  local inner_success
  inner_success=$(echo "$response" | python3 -c "
import json, sys
d = json.load(sys.stdin).get('data', {})
if isinstance(d, dict):
    print(d.get('success', True))
else:
    print(True)
" 2>/dev/null || echo "True")

  if [[ "$inner_success" == "False" ]]; then
    local error_msg
    error_msg=$(echo "$response" | python3 -c "import json,sys; print(json.load(sys.stdin).get('data',{}).get('error','unknown'))" 2>/dev/null || echo "unknown")
    die "INTEGRATION TEST: ${test_name} — inner success=false: ${error_msg}"
  fi

  log "  PASS: ${test_name}"
}

# Extract a field from JSON response
json_field() {
  local response="$1"
  local field_path="$2"
  echo "$response" | python3 -c "
import json, sys
data = json.load(sys.stdin)
keys = '${field_path}'.split('.')
for key in keys:
    if isinstance(data, dict):
        data = data.get(key)
    else:
        data = None
        break
print(data if data is not None else '')
" 2>/dev/null || echo ""
}

# =====================================================================
# Phase 1: CLEANUP — simulate completely fresh install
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

# Remove Surge XT system plugins (requires admin)
if [[ -d "$SURGE_VST3" ]] || [[ -d "$SURGE_AU" ]]; then
  log "Removing Surge XT system plugins..."
  if [[ -n "$ADMIN_PASSWORD" ]]; then
    echo "$ADMIN_PASSWORD" | sudo -S rm -rf "$SURGE_VST3" 2>/dev/null || log "WARNING: Failed to remove Surge XT VST3"
    echo "$ADMIN_PASSWORD" | sudo -S rm -rf "$SURGE_AU" 2>/dev/null || log "WARNING: Failed to remove Surge XT AU"
  else
    log "WARNING: No admin password — cannot remove Surge XT system plugins"
  fi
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

# Launch with env vars for automated testing
ENABLE_TEST_SERVER=true \
  AUTO_COMPLETE_WIZARD=true \
  TEST_MACOS_PASSWORD="${ADMIN_PASSWORD}" \
  "$APP_BINARY" &>"${LOG_TMP}.app" &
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
# Phase 6: WAIT FOR WIZARD + FIRST-RUN INSTALLERS
# =====================================================================
log "=== Phase 6: WAITING for wizard completion + first-run installers ==="

# The AUTO_COMPLETE_WIZARD env var triggers:
#   1. Audio engine auto-start (already done before window)
#   2. Surge XT download + install (~150MB, 1-2 min)
#   3. Preset installation
#   4. setupComplete flag set
#
# We poll the /smoke endpoint until all checks pass, with a generous timeout
# to account for the Surge XT download.

ELAPSED=0
SMOKE_PASSED=false
while (( ELAPSED < WIZARD_TIMEOUT )); do
  # Check if app is still alive
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    die "App crashed during wizard/first-run installation (PID ${APP_PID})"
  fi

  # Try smoke check
  SMOKE_RESPONSE=$(curl -sf "http://localhost:${TEST_SERVER_PORT}/smoke" 2>/dev/null) || {
    sleep 10
    ELAPSED=$(( ELAPSED + 10 ))
    continue
  }

  SMOKE_STATUS=$(echo "$SMOKE_RESPONSE" | python3 -c "import json,sys; print(json.load(sys.stdin)['status'])" 2>/dev/null || echo "unknown")

  if [[ "$SMOKE_STATUS" == "pass" ]]; then
    SMOKE_PASSED=true
    log "Smoke checks passed after ${ELAPSED}s"
    break
  fi

  # Log which checks are still failing
  FAILED_CHECKS=$(echo "$SMOKE_RESPONSE" | python3 -c "import json,sys; print(', '.join(json.load(sys.stdin).get('failedChecks',[])))" 2>/dev/null || echo "unknown")
  log "  Waiting... (${ELAPSED}s) — still failing: ${FAILED_CHECKS}"

  sleep 10
  ELAPSED=$(( ELAPSED + 10 ))
done

if ! $SMOKE_PASSED; then
  LAST_RESPONSE="$SMOKE_RESPONSE"
  die "Smoke checks did not pass within ${WIZARD_TIMEOUT}s — failed: ${FAILED_CHECKS:-unknown}"
fi

# =====================================================================
# Phase 7: SMOKE CHECK (detailed)
# =====================================================================
log "=== Phase 7: SMOKE CHECK ==="

SMOKE_RESPONSE=$(curl -sf "http://localhost:${TEST_SERVER_PORT}/smoke" 2>&1) || {
  SMOKE_RESPONSE="<curl failed: $?>"
  die "Failed to reach /smoke endpoint"
}

log "Smoke response: ${SMOKE_RESPONSE}"

SMOKE_STATUS=$(echo "$SMOKE_RESPONSE" | python3 -c "import json,sys; print(json.load(sys.stdin)['status'])" 2>/dev/null || echo "unknown")

if [[ "$SMOKE_STATUS" != "pass" ]]; then
  FAILED_CHECKS=$(echo "$SMOKE_RESPONSE" | python3 -c "import json,sys; print(', '.join(json.load(sys.stdin).get('failedChecks',[])))" 2>/dev/null || echo "unknown")
  LAST_RESPONSE="$SMOKE_RESPONSE"
  die "SMOKE CHECK FAILED — failed checks: ${FAILED_CHECKS}"
fi

log "All smoke checks passed."

# =====================================================================
# Phase 8: WAIT FOR API SERVER
# =====================================================================
log "=== Phase 8: API SERVER READINESS ==="

ELAPSED=0
while (( ELAPSED < API_READY_TIMEOUT )); do
  if curl -sf "http://localhost:${API_SERVER_PORT}/api/v1/health" >/dev/null 2>&1; then
    log "API server is up after ${ELAPSED}s"
    break
  fi
  sleep 2
  ELAPSED=$(( ELAPSED + 2 ))
done

if (( ELAPSED >= API_READY_TIMEOUT )); then
  die "API server did not respond within ${API_READY_TIMEOUT}s"
fi

# =====================================================================
# Phase 8.5: CREATE PROJECT (required before any scene/track operations)
# =====================================================================
# A core project, through the same headless tool path as the tests below (the old
# test server's /bind-project bound a legacy-DB project, retired by D-672).
log "=== Phase 8.5: CREATE PROJECT ==="

PROJECT_RESPONSE=$(api_execute "create_project" '{"name": "E2E-Test-Project"}')
check_success "$PROJECT_RESPONSE" "create_project"
log "Project created and open."

# =====================================================================
# Phase 9: INTEGRATION TESTS
# =====================================================================
log "=== Phase 9: INTEGRATION TESTS ==="

# Give the engine a moment to finish plugin scanning
sleep 5

# --- Test 9.1: Verify tool registry ---
log "Test 9.1: Verify tool registry..."
ACTIONS_RESPONSE=$(curl -sf "http://localhost:${API_SERVER_PORT}/api/v1/actions" --max-time 10 2>&1) || die "Failed to fetch /api/v1/actions"
ACTION_COUNT=$(echo "$ACTIONS_RESPONSE" | python3 -c "import json,sys; d=json.load(sys.stdin); print(len(d.get('data',[])))" 2>/dev/null || echo "0")
if (( ACTION_COUNT < 5 )); then
  die "INTEGRATION TEST: Tool registry has only ${ACTION_COUNT} actions (expected 5+)"
fi
log "  PASS: Tool registry has ${ACTION_COUNT} actions"

# --- Test 9.2: Create a scene ---
log "Test 9.2: Create scene..."
SCENE_RESPONSE=$(api_execute "scene_create" '{"name": "E2E-Test-Scene"}')
check_success "$SCENE_RESPONSE" "scene_create"
SCENE_ID=$(json_field "$SCENE_RESPONSE" "data.changes.sceneId")
if [[ -z "$SCENE_ID" ]]; then
  die "INTEGRATION TEST: scene_create returned no sceneId"
fi
log "  Scene ID: ${SCENE_ID}"

# --- Test 9.3: Create a track in the scene ---
log "Test 9.3: Create track..."
TRACK_RESPONSE=$(api_execute "dsl_track_create" "{\"name\": \"e2e-bass\", \"role\": \"bass\", \"sceneId\": \"${SCENE_ID}\"}")
check_success "$TRACK_RESPONSE" "dsl_track_create"
TRACK_ID=$(json_field "$TRACK_RESPONSE" "data.guid")
if [[ -z "$TRACK_ID" ]]; then
  die "INTEGRATION TEST: dsl_track_create returned no track guid"
fi
log "  Track ID: ${TRACK_ID}"

# --- Test 9.4: Load Surge XT plugin on the track ---
log "Test 9.4: Load Surge XT plugin..."
PLUGIN_RESPONSE=$(api_execute "rack_set_instrument" "{\"trackGuid\": \"${TRACK_ID}\", \"presetPath\": \"SurgeXT\"}")
check_success "$PLUGIN_RESPONSE" "rack_set_instrument (Surge XT)"

# --- Test 9.5: List tracks to verify track exists ---
log "Test 9.5: Verify track exists..."
LIST_RESPONSE=$(api_execute "dsl_list_tracks" '{}')
check_success "$LIST_RESPONSE" "dsl_list_tracks"

# --- Test 9.6: Start transport playback ---
log "Test 9.6: Start transport..."
PLAY_RESPONSE=$(api_execute "dsl_play" '{}')
check_success "$PLAY_RESPONSE" "dsl_play"

# Let the engine process for a moment
sleep 2

# --- Test 9.7: Stop transport ---
log "Test 9.7: Stop transport..."
STOP_RESPONSE=$(api_execute "dsl_stop" '{}')
check_success "$STOP_RESPONSE" "dsl_stop"

# --- Test 9.8: Delete track ---
log "Test 9.8: Delete track..."
DEL_TRACK_RESPONSE=$(api_execute "dsl_track_delete" "{\"trackId\": \"${TRACK_ID}\"}")
check_success "$DEL_TRACK_RESPONSE" "dsl_track_delete"

# --- Test 9.9: Delete scene ---
log "Test 9.9: Delete scene..."
DEL_SCENE_RESPONSE=$(api_execute "scene_delete" "{\"sceneId\": \"${SCENE_ID}\"}")
check_success "$DEL_SCENE_RESPONSE" "scene_delete"

# =====================================================================
# ALL TESTS PASSED
# =====================================================================
TEST_PASSED=true
log ""
log "=========================================="
log "  ALL E2E TESTS PASSED (v${VERSION})"
log "=========================================="

# =====================================================================
# Phase 10: CLEANUP (handled by trap)
# =====================================================================
log "=== Phase 10: CLEANUP (via trap) ==="
