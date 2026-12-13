#!/bin/bash
set -e

# Local test build script - creates unsigned DMG for testing installer
# Mirrors the release build process but skips signing/notarization.
#
# The app ships the engine core: resources/sas-core/<arch>/sas-core and its
# plugin-host child sas-host-child must be staged first (the release stage;
# `npm run build:native:core` stages a dev tree), and the Rust release contract
# (scripts/rust-release-contract.js) must accept that stage. Without them the
# script refuses before it cleans or builds anything: a packaged app without a
# production core exits at boot.

echo "Building Signals & Sorcery (LOCAL TEST - UNSIGNED)"
echo "=================================================="
echo ""

# Detect architecture
ARCH=$(uname -m)
if [ "$ARCH" = "arm64" ]; then
    APP_DIR="dist/mac-arm64"
    ARCH_FLAG="--arm64"
    ARCH_NAME="arm64"
else
    APP_DIR="dist/mac"
    ARCH_FLAG="--x64"
    ARCH_NAME="x86_64"
fi

# Parse arguments
BUILD_TOOL=false
SKIP_BINARIES=false

for arg in "$@"; do
    case $arg in
        --build-engine)
            echo "--build-engine: the C++ audio engine is retired. Stage the engine core first" >&2
            echo "  (the release stage, or npm run build:native:core for a dev tree), then run this again." >&2
            exit 1
            ;;
        --build-tool|--build-all)
            BUILD_TOOL=true
            ;;
        --skip-binary-check)
            SKIP_BINARIES=true
            ;;
        --help)
            echo "Usage: $0 [options]"
            echo ""
            echo "Options:"
            echo "  --build-tool        Build the C++ audio tool before packaging"
            echo "  --build-all         Same as --build-tool (the engine core is staged separately)"
            echo "  --skip-binary-check Skip the audio tool check (the engine core is always checked)"
            echo "  --help              Show this help"
            echo ""
            echo "Needs the engine core staged at resources/sas-core/$ARCH_NAME/ (sas-core + sas-host-child),"
            echo "accepted by scripts/rust-release-contract.js. Uses the existing binaries from resources/."
            exit 0
            ;;
    esac
done

# The engine core: required, never skipped (a packaged app without it exits at boot).
CORE_DIR="resources/sas-core/$ARCH_NAME"
for name in sas-core sas-host-child; do
    if [ ! -f "$CORE_DIR/$name" ]; then
        echo "ERROR: the engine core is not staged: $CORE_DIR/$name not found" >&2
        echo "  Stage it first (the release stage, or npm run build:native:core for a dev tree)." >&2
        exit 1
    fi
done
echo "OK: engine core staged ($CORE_DIR)"

# Build audio tool if requested (the Rust CLI for file→file audio ops, ../sas-native-tools)
if [ "$BUILD_TOOL" = true ]; then
    node scripts/build-native-tool.js || exit 1
    echo ""
fi

# Check for required binaries (unless skipped)
if [ "$SKIP_BINARIES" = false ]; then
    echo "Checking for required binaries..."

    TOOL_BIN="resources/audio-tool/$ARCH_NAME/sas-audio-tool"

    MISSING=false

    if [ ! -f "$TOOL_BIN" ]; then
        echo "  WARNING: Audio tool not found at $TOOL_BIN"
        MISSING=true
    else
        echo "  OK: Audio tool found"
    fi

    if [ "$MISSING" = true ]; then
        echo ""
        echo "Some binaries are missing. Options:"
        echo "  1. Run with --build-tool to build the audio tool"
        echo "  2. Run with --skip-binary-check to proceed anyway"
        echo "  3. Build them manually first"
        echo ""
        read -p "Continue anyway? (y/N): " -n 1 -r
        echo
        if [[ ! $REPLY =~ ^[Yy]$ ]]; then
            exit 1
        fi
    fi
    echo ""
fi

# The Rust release contract: the staged core must be a stage it accepts (the
# same check npm run dist:local-test runs first; repeated here so a direct run
# of this script cannot package without it).
echo "Checking the Rust release contract..."
if ! node scripts/rust-release-contract.js; then
    echo "ERROR: the Rust release contract refused the staged resources (see above); nothing was built." >&2
    exit 1
fi
echo ""

# Clean previous builds
echo "Cleaning previous builds..."
rm -rf dist/mac* dist/*.dmg dist/*.zip

# Build the app (TypeScript compilation)
echo ""
echo "Building app (TypeScript)..."
npm run build

# Build Electron app WITHOUT signing
echo ""
echo "Building Electron app (unsigned)..."
CSC_IDENTITY_AUTO_DISCOVERY=false \
npx electron-builder --mac $ARCH_FLAG \
    --config.mac.identity=null \
    --config.mac.target.target=dir

# Check if build succeeded
if [ ! -d "$APP_DIR" ]; then
    echo "Build failed - no app directory found at $APP_DIR"
    exit 1
fi

# Create DMG
echo ""
echo "Creating DMG..."
npx create-dmg "$APP_DIR/Signals & Sorcery.app" dist/ \
    --overwrite \
    --dmg-title="Signals & Sorcery (Test)" \
    --skip-jenkins \
    || echo "Note: create-dmg warnings are normal"

# Find the created DMG
DMG_FILE=$(ls dist/*.dmg 2>/dev/null | head -n 1)

if [ -n "$DMG_FILE" ]; then
    echo ""
    echo "=================================================="
    echo "BUILD COMPLETE"
    echo "=================================================="
    echo ""
    echo "DMG created: $DMG_FILE"
    echo ""
    echo "To test the installer:"
    echo "  1. Double-click the DMG to mount it"
    echo "  2. Drag app to Applications"
    echo "  3. Run: xattr -cr '/Applications/Signals & Sorcery.app'"
    echo "  4. Open the app"
    echo ""
    echo "Or test directly from the build:"
    echo "  xattr -cr '$APP_DIR/Signals & Sorcery.app'"
    echo "  open '$APP_DIR/Signals & Sorcery.app'"
    echo ""
else
    echo ""
    echo "DMG creation failed. You can still test the app directly:"
    echo "  xattr -cr '$APP_DIR/Signals & Sorcery.app'"
    echo "  open '$APP_DIR/Signals & Sorcery.app'"
fi
