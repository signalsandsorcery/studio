#!/usr/bin/env bash
# Errantry launch + scenario runner for the sas CLI.
#
# Subcommands:
#   up          Kill any running Electron, relaunch with ENABLE_TEST_SERVER=true ERRANTRY_TEST=1,
#               wait until the bridge is reachable.
#   down        Kill the running Electron (only the dev one launched by this script family).
#   smoke       Run the canonical happy-path-create scenario.
#   run <path|pattern>
#               Run a single scenario by relative path or grep-style pattern.
#               Pattern: matched against scenarios/sas/**/*.yaml; first hit wins.
#   all         Run every scenario under scenarios/sas/.
#
# Env:
#   OPENAI_API_KEY        required (unless using --mock paths in the YAML).
#   ERRANTRY_BRIDGE_PORT  optional, default 7656.
#   ERRANTRY_CWD          optional, default /tmp/errantry-sandbox (cwd for the agent's bash).
#
# Examples:
#   ./scripts/errantry.sh up
#   ./scripts/errantry.sh smoke
#   ./scripts/errantry.sh run make/bass-and-pads
#   ./scripts/errantry.sh run scenarios/sas/scene/happy-path-create.yaml -- --show-trace --json
#   ./scripts/errantry.sh all

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SAS_APP="$REPO_ROOT/sas-app"
ERRANTRY="$REPO_ROOT/Errantry"
BRIDGE_PORT="${ERRANTRY_BRIDGE_PORT:-7656}"
BRIDGE_URL="http://127.0.0.1:${BRIDGE_PORT}"
SANDBOX_CWD="${ERRANTRY_CWD:-/tmp/errantry-sandbox}"
ERRANTRY_BIN="$ERRANTRY/packages/cli/dist/bin/errantry.js"

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || { echo "ERROR: $1 not on PATH" >&2; exit 1; }
}

# pkill doesn't exist in Git Bash — on Windows match the dev Electron's
# command line via CIM instead (same approach as scripts/rebuild-electron.js).
kill_prior_electron() {
  case "$OSTYPE" in
    msys*|cygwin*)
      powershell.exe -NoProfile -Command 'Get-CimInstance Win32_Process | Where-Object { $_.Name -eq "electron.exe" -and $_.CommandLine -match "dist.main.index\.js" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }' >/dev/null 2>&1 || true
      ;;
    *)
      pkill -f "electron ./dist/main/index.js" 2>/dev/null || true
      ;;
  esac
}

cmd_up() {
  echo "[errantry] killing prior Electron..."
  kill_prior_electron
  sleep 2
  echo "[errantry] starting sas-app with ENABLE_TEST_SERVER=true ERRANTRY_TEST=1..."
  cd "$SAS_APP"
  rm -f output.log
  ENABLE_TEST_SERVER=true ERRANTRY_TEST=1 SAS_STRICT_EVENT_CONTRACT=1 nohup npm run electron:dev > output.log 2>&1 &
  disown 2>/dev/null || true
  echo "[errantry] waiting for bridge at $BRIDGE_URL ..."
  local deadline=$(( $(date +%s) + 90 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if curl -s -o /dev/null -w "%{http_code}" "$BRIDGE_URL/errantry/health" 2>/dev/null | grep -q "200"; then
      echo "[errantry] bridge UP"
      return 0
    fi
    sleep 2
  done
  echo "ERROR: bridge did not come up in 90s" >&2
  echo "Last 30 lines of output.log:" >&2
  tail -30 "$SAS_APP/output.log" >&2 || true
  exit 1
}

cmd_down() {
  echo "[errantry] stopping Electron..."
  kill_prior_electron
  echo "[errantry] done."
}

cmd_smoke() {
  ensure_bridge
  mkdir -p "$SANDBOX_CWD"
  cd "$ERRANTRY"
  exec node "$ERRANTRY_BIN" run \
    scenarios/sas/scene/happy-path-create.yaml \
    --bridge "$BRIDGE_URL" \
    --cwd "$SANDBOX_CWD"
}

cmd_run() {
  ensure_bridge
  if [ "$#" -lt 1 ]; then
    echo "Usage: errantry.sh run <scenario-path-or-pattern> [-- <extra errantry flags>]" >&2
    exit 1
  fi
  local target="$1"; shift || true
  # Strip optional leading "scenarios/sas/" so user can pass either form.
  local resolved=""
  if [ -f "$ERRANTRY/$target" ]; then
    resolved="$target"
  elif [ -f "$ERRANTRY/scenarios/sas/$target" ]; then
    resolved="scenarios/sas/$target"
  elif [ -f "$ERRANTRY/scenarios/sas/${target}.yaml" ]; then
    resolved="scenarios/sas/${target}.yaml"
  else
    # Grep-style: find first match under scenarios/sas/
    resolved=$(find "$ERRANTRY/scenarios/sas" -name "*.yaml" 2>/dev/null \
      | grep -i -- "$target" | head -1 || true)
    if [ -n "$resolved" ]; then
      resolved="${resolved#$ERRANTRY/}"
    fi
  fi
  if [ -z "$resolved" ] || [ ! -f "$ERRANTRY/$resolved" ]; then
    echo "ERROR: no scenario matched '$target' under $ERRANTRY/scenarios/sas/" >&2
    exit 1
  fi
  # Drop leading "--" separator if present.
  if [ "${1:-}" = "--" ]; then shift; fi
  mkdir -p "$SANDBOX_CWD"
  cd "$ERRANTRY"
  echo "[errantry] running: $resolved"
  exec node "$ERRANTRY_BIN" run "$resolved" \
    --bridge "$BRIDGE_URL" \
    --cwd "$SANDBOX_CWD" "$@"
}

cmd_all() {
  ensure_bridge
  mkdir -p "$SANDBOX_CWD"
  cd "$ERRANTRY"
  local failures=0
  local total=0
  # Restart the Electron app every N scenarios. Long sweeps accumulate state
  # in the audio engine subprocess (plugin host, MIDI buffers, render cache);
  # an observed crash at scenario ~56 in a 73-scenario sweep made the second
  # half unrunnable. Periodic restart keeps the engine fresh.
  local restart_every="${ERRANTRY_RESTART_EVERY:-20}"
  while IFS= read -r yaml; do
    rel="${yaml#$ERRANTRY/}"
    total=$((total+1))
    if [ "$total" -gt 1 ] && [ $(( (total - 1) % restart_every )) -eq 0 ]; then
      echo ""
      echo "============================================================"
      echo "[errantry] periodic restart after $((total-1)) scenarios"
      echo "============================================================"
      ( cmd_up >/dev/null 2>&1 ) || true
    fi
    echo ""
    echo "============================================================"
    echo "[errantry] $rel"
    echo "============================================================"
    if ! node "$ERRANTRY_BIN" run "$rel" \
        --bridge "$BRIDGE_URL" \
        --cwd "$SANDBOX_CWD"; then
      # Distinguish "bridge died" from "scenario failed assertions" — only
      # the former needs a recovery restart. Probe the bridge; if it's down,
      # restart and retry the scenario once. Real assertion failures pass
      # through normally.
      if ! curl -s -o /dev/null -w "%{http_code}" "$BRIDGE_URL/errantry/health" 2>/dev/null | grep -q "200"; then
        echo ""
        echo "============================================================"
        echo "[errantry] bridge unreachable mid-sweep — restarting and retrying $rel"
        echo "============================================================"
        ( cmd_up >/dev/null 2>&1 ) || true
        if ! node "$ERRANTRY_BIN" run "$rel" \
            --bridge "$BRIDGE_URL" \
            --cwd "$SANDBOX_CWD"; then
          failures=$((failures+1))
        fi
      else
        failures=$((failures+1))
      fi
    fi
  done < <(find "$ERRANTRY/scenarios/sas" -name "*.yaml" | sort)
  echo ""
  echo "============================================================"
  echo "[errantry] $((total-failures))/$total scenarios passed"
  echo "============================================================"
  exit $failures
}

ensure_bridge() {
  require_cmd curl
  require_cmd node
  if ! curl -s -o /dev/null -w "%{http_code}" "$BRIDGE_URL/errantry/health" 2>/dev/null | grep -q "200"; then
    echo "ERROR: bridge $BRIDGE_URL is not reachable. Run \`./scripts/errantry.sh up\` first." >&2
    exit 1
  fi
  ensure_auth
  if [ ! -f "$ERRANTRY_BIN" ]; then
    echo "ERROR: Errantry CLI not built. Run: cd $ERRANTRY && npx tsc -b packages/core packages/cli packages/electron-bridge packages/playwright" >&2
    exit 1
  fi
}

# Verify an API key is set; if not, prompt for one (interactive only).
# Tokens cost real money to use — fail loudly when one isn't configured rather
# than partway through a 20-scenario sweep.
ensure_auth() {
  # Default to OpenAI; respect ERRANTRY_PROVIDER if set.
  local provider="${ERRANTRY_PROVIDER:-openai}"
  local var
  case "$provider" in
    openai) var="OPENAI_API_KEY" ;;
    anthropic) var="ANTHROPIC_API_KEY" ;;
    *) echo "ERROR: unknown ERRANTRY_PROVIDER='$provider' (expected openai|anthropic)" >&2; exit 1 ;;
  esac
  if [ -n "${!var:-}" ]; then
    return 0
  fi
  # Not set — if stdin is a TTY, prompt; otherwise fail.
  if [ -t 0 ]; then
    echo ""
    echo "[errantry] $var is not set in this shell."
    echo "Errantry runs the agent against $provider and needs a key."
    echo "Paste your key (or set $var in your shell + re-run):"
    read -r -s -p "$var: " key
    echo ""
    if [ -z "$key" ]; then
      echo "ERROR: empty key — aborting." >&2
      exit 1
    fi
    export "$var=$key"
    echo "[errantry] $var captured for this run only (not persisted)."
  else
    echo "ERROR: $var not set and stdin is not interactive — cannot prompt." >&2
    echo "Either export $var in your shell or run interactively." >&2
    exit 1
  fi
}

case "${1:-}" in
  up) shift; cmd_up "$@" ;;
  down) shift; cmd_down "$@" ;;
  smoke) shift; cmd_smoke "$@" ;;
  run) shift; cmd_run "$@" ;;
  all) shift; cmd_all "$@" ;;
  *)
    cat <<USAGE
Usage: errantry.sh <subcommand> [args]

Subcommands:
  up                      Kill old Electron, relaunch with ERRANTRY_TEST=1, wait for bridge.
  down                    Kill the dev Electron.
  smoke                   Run scenarios/sas/scene/happy-path-create.yaml.
  run <path|pattern> [--] [errantry flags]
                          Run a single scenario.
  all                     Run every scenario under scenarios/sas/.

Env:
  OPENAI_API_KEY           required for non-mock runs
  ERRANTRY_BRIDGE_PORT     default 7656
  ERRANTRY_CWD             default /tmp/errantry-sandbox
USAGE
    exit 1
    ;;
esac
