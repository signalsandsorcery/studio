#!/bin/bash
# Build sas-stem-splitter (C++ port using demucs.cpp). Output goes to
# dist/sas-stem-splitter-$ARCH/sas-stem-splitter — the same path shape that
# sas-app/scripts/build-native.sh expects.
#
# Cross-arch: pass ARCH=arm64 or ARCH=x86_64 to override auto-detection.
# On macOS, Apple Accelerate covers both arches natively — no homebrew
# toolchain needed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

if [ -n "${ARCH:-}" ]; then
    ARCH_NAME="$ARCH"
else
    case "$(uname -m)" in
        arm64|aarch64) ARCH_NAME="arm64" ;;
        x86_64|amd64)  ARCH_NAME="x86_64" ;;
        *) echo "Unsupported host arch: $(uname -m)" >&2; exit 1 ;;
    esac
fi

BUILD_DIR="build-$ARCH_NAME"
DIST_DIR="dist/sas-stem-splitter-$ARCH_NAME"

# Verify demucs.cpp submodule was initialised (vendor/ subdirs populated).
if [ ! -f "third_party/demucs.cpp/src/model.hpp" ] || \
   [ ! -d "third_party/demucs.cpp/vendor/eigen/Eigen" ]; then
    echo "ERROR: demucs.cpp submodule not fully initialised."
    echo "Run from the repo root:"
    echo "  git submodule update --init --recursive sas-stem-splitter/third_party/demucs.cpp"
    exit 1
fi

echo "Configuring sas-stem-splitter for $ARCH_NAME..."
cmake -B "$BUILD_DIR" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_OSX_ARCHITECTURES="$ARCH_NAME"

echo "Building..."
cmake --build "$BUILD_DIR" --parallel

echo "Staging dist/..."
mkdir -p "$DIST_DIR"
cp "$BUILD_DIR/sas-stem-splitter" "$DIST_DIR/sas-stem-splitter"

echo ""
echo "Built: $SCRIPT_DIR/$DIST_DIR/sas-stem-splitter"
ls -lh "$DIST_DIR/sas-stem-splitter"
file "$DIST_DIR/sas-stem-splitter"

echo ""
echo "Smoke test:"
"$DIST_DIR/sas-stem-splitter" ping
