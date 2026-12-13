#!/usr/bin/env bash
# Errantry fixture bootstrap — gets you to a working blank-project.sasproj.
#
# Usage:
#   bash errantry-tests/scripts/setup-fixtures.sh           # check + walkthrough
#   bash errantry-tests/scripts/setup-fixtures.sh --copy <path>   # copy an existing .sasproj
#
# Exits 0 if fixtures are ready, 1 if user action needed.
set -euo pipefail

# Resolve the fixtures dir the same way src/main/index.ts does.
FIXTURES_DIR="${ERRANTRY_FIXTURES_DIR:-}"
if [ -z "$FIXTURES_DIR" ]; then
  case "$OSTYPE" in
    darwin*) FIXTURES_DIR="$HOME/Library/Application Support/Signals & Sorcery/errantry-fixtures" ;;
    linux*)  FIXTURES_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/Signals & Sorcery/errantry-fixtures" ;;
    msys*|cygwin*)
      # Git Bash on Windows — Electron userData lives under %APPDATA%.
      FIXTURES_DIR="$(cygpath -u "$APPDATA")/Signals & Sorcery/errantry-fixtures" ;;
    *) echo "Unsupported OSTYPE=$OSTYPE — set ERRANTRY_FIXTURES_DIR explicitly." >&2; exit 1 ;;
  esac
fi

BLANK="$FIXTURES_DIR/blank-project.sasproj"

echo "== Errantry fixture check =="
echo "Fixtures dir: $FIXTURES_DIR"
echo "Blank fixture: $BLANK"
echo

if [ "${1:-}" = "--copy" ] && [ -n "${2:-}" ]; then
  SOURCE="$2"
  if [ ! -e "$SOURCE" ]; then
    echo "❌ Source path does not exist: $SOURCE" >&2
    exit 1
  fi
  mkdir -p "$FIXTURES_DIR"
  cp -R "$SOURCE" "$BLANK"
  echo "✅ Copied $SOURCE → $BLANK"
  exit 0
fi

if [ -e "$BLANK" ]; then
  if [ -d "$BLANK" ]; then
    SIZE=$(du -sk "$BLANK" | cut -f1)
    echo "✅ Fixture present (directory, ${SIZE}KB)."
  else
    SIZE=$(wc -c < "$BLANK")
    echo "✅ Fixture present (${SIZE} bytes)."
  fi
  exit 0
fi

# No fixture — walk the user through creating one.
mkdir -p "$FIXTURES_DIR"

cat <<EOF
❌ No fixture at the expected path.

To create one:

  Option A — copy an existing project you have:
    bash errantry-tests/scripts/setup-fixtures.sh --copy /path/to/your-project.sasproj

  Option B — make a fresh empty project:
    1. Launch S&S normally:  npm run electron:dev
    2. Create a new empty project (no scenes / tracks needed)
    3. Save As:  $BLANK
    4. Quit S&S
    5. Re-run this script to confirm:  bash errantry-tests/scripts/setup-fixtures.sh

Once the fixture exists, you can boot S&S in test mode:
  ERRANTRY_TEST=1 ENABLE_TEST_SERVER=true npm run electron:dev

EOF
exit 1
