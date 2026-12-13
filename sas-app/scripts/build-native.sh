#!/bin/bash
set -e

# Build the native DSP tools (Rust audio tool, C++ stem splitter) for the
# current architecture, then copy them to resources/. The engine core is not
# built here: it is its own target, `npm run build:native:core`.
#
# Usage:
#   ./scripts/build-native.sh                    # Build all (stem splitter + audio tool)
#   ./scripts/build-native.sh --tool             # Build audio tool only
#   ./scripts/build-native.sh --stem-splitter    # Build stem splitter only
#   ./scripts/build-native.sh --dry-run [flags]  # Print what would be built; build nothing
#
# Also invokable via npm:
#   npm run build:native                         # All
#   npm run build:native:tool                    # Audio tool only
#   npm run build:native:stem-splitter           # Stem splitter only

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_DIR"

# Detect architecture
ARCH=$(uname -m)
if [ "$ARCH" = "arm64" ]; then
    ARCH_NAME="arm64"
else
    ARCH_NAME="x86_64"
fi

# Parse arguments — no target flag = build all
BUILD_STEM_SPLITTER=false
BUILD_TOOL=false
DRY_RUN=false

for arg in "$@"; do
    case $arg in
        --stem-splitter)  BUILD_STEM_SPLITTER=true ;;
        --tool)           BUILD_TOOL=true ;;
        --dry-run)        DRY_RUN=true ;;
        --engine)
            echo "--engine: the C++ audio engine is retired. The engine core is its own target: npm run build:native:core" >&2
            exit 1
            ;;
        --help|-h)
            echo "Usage: $0 [--stem-splitter] [--tool] [--dry-run]"
            echo "  No target flag = build all (stem splitter + audio tool). Pass one or more to be selective."
            echo "  --dry-run prints what would be built and builds nothing."
            echo "  The engine core is its own target: npm run build:native:core"
            exit 0
            ;;
        *)
            echo "Unknown option: $arg (use --help)"
            exit 1
            ;;
    esac
done

if [ "$BUILD_STEM_SPLITTER" = false ] && [ "$BUILD_TOOL" = false ]; then
    BUILD_STEM_SPLITTER=true
    BUILD_TOOL=true
fi

if [ "$DRY_RUN" = true ]; then
    echo "Dry run ($ARCH_NAME): nothing is built."
    if [ "$BUILD_STEM_SPLITTER" = true ]; then
        echo "  would build: C++ stem splitter (../sas-stem-splitter/build.sh) -> resources/stem-splitter/$ARCH_NAME/"
    fi
    if [ "$BUILD_TOOL" = true ]; then
        node "$SCRIPT_DIR/build-native-tool.js" --dry-run
    fi
    exit 0
fi

echo "Building native binaries for $ARCH_NAME"
echo ""

# --- Stem Splitter (C++ / CMake / demucs.cpp) ---
if [ "$BUILD_STEM_SPLITTER" = true ]; then
    SPLITTER_DIR="$PROJECT_DIR/../sas-stem-splitter"
    if [ ! -d "$SPLITTER_DIR" ]; then
        echo "WARNING: sas-stem-splitter directory not found at $SPLITTER_DIR, skipping"
    else
        STEM_PLATFORM=$(uname -s)
        if [ "$STEM_PLATFORM" = "Darwin" ]; then
            MODEL_STAGE="$SCRIPT_DIR/stage-stem-splitter-models.js"
            if [ ! -f "$MODEL_STAGE" ]; then
                echo "Studio macOS splitter staging requires the producer workspace. See sas-stem-splitter/README.md for the standalone source build." >&2
                exit 1
            fi
            node "$MODEL_STAGE" --optional "$PROJECT_DIR"
        fi

        echo "Building C++ stem splitter..."
        cd "$SPLITTER_DIR"
        ./build.sh
        cd "$PROJECT_DIR"

        # build.sh emits dist/sas-stem-splitter-{ARCH}/sas-stem-splitter
        # (single static binary; the legacy PyInstaller _internal/ tree is gone).
        SPLITTER_BUILD_OUTPUT="$SPLITTER_DIR/dist/sas-stem-splitter-$ARCH_NAME"
        if [ ! -d "$SPLITTER_BUILD_OUTPUT" ]; then
            SPLITTER_BUILD_OUTPUT="$SPLITTER_DIR/dist/sas-stem-splitter"
        fi

        DEST_SPLITTER="resources/stem-splitter/$ARCH_NAME"
        # Clean-room replace so leftover _internal/ from a prior PyInstaller
        # build doesn't confuse the installer's drift detection.
        rm -rf "$DEST_SPLITTER"
        mkdir -p "$DEST_SPLITTER"
        cp -R "$SPLITTER_BUILD_OUTPUT/"* "$DEST_SPLITTER/"

        # Stage architecture-agnostic ggml model weights once (shared across
        # arches): htdemucs on every platform (D-871, D-884; macOS was staged and
        # pin-checked above). Skipped if the source models/ tree is empty
        # (run sas-stem-splitter/scripts/fetch_weights.sh htdemucs to populate).
        if [ "$STEM_PLATFORM" != "Darwin" ] && [ -d "$SPLITTER_DIR/models/htdemucs" ]; then
            DEST_MODELS="resources/stem-splitter/models"
            mkdir -p "$DEST_MODELS"
            cp -R "$SPLITTER_DIR/models/htdemucs" "$DEST_MODELS/"
            echo "Stem splitter weights staged to $DEST_MODELS/htdemucs/"
        elif [ "$STEM_PLATFORM" != "Darwin" ]; then
            echo "NOTE: No htdemucs weights found at $SPLITTER_DIR/models/htdemucs."
            echo "      Runtime inference requires separately approved model weights."
        fi

        echo "Stem splitter built and copied to $DEST_SPLITTER/"
        echo ""
    fi
fi

# --- Audio Tool (Rust, ../sas-native-tools; T4, D-830) ---
# One pipeline on every platform: scripts/build-native-tool.js (cargo build --release, stage, ping).
if [ "$BUILD_TOOL" = true ]; then
    node "$SCRIPT_DIR/build-native-tool.js"
    echo ""
fi

echo "Native build complete."
