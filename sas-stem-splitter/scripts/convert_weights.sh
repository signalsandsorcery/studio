#!/bin/bash
# One-time weight conversion from PyTorch htdemucs / htdemucs_ft checkpoints
# into the ggml binary format consumed by demucs.cpp.
#
# Outputs land in models/<variant>/ — committed via Git LFS so subsequent
# build.sh runs don't need a Python environment.
#
# Requirements:
#   * Python 3.9+ with PyTorch + demucs installed
#       pip install -r third_party/demucs.cpp/scripts/requirements.txt
#   * ~5 GB of free disk for the checkpoint cache + ggml outputs
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SCRIPT_DIR"

CONVERT="third_party/demucs.cpp/scripts/convert-pth-to-ggml.py"
if [ ! -f "$CONVERT" ]; then
    echo "ERROR: $CONVERT not found. Run: git submodule update --init --recursive" >&2
    exit 1
fi

# Pick variant from first arg; default htdemucs_ft (4 fine-tuned models).
VARIANT="${1:-htdemucs_ft}"

case "$VARIANT" in
    htdemucs)
        OUT="models/htdemucs"
        mkdir -p "$OUT"
        echo "Converting htdemucs (single 4-source model) → $OUT"
        python3 "$CONVERT" "$OUT"
        ;;
    htdemucs_ft)
        OUT="models/htdemucs_ft"
        mkdir -p "$OUT"
        for stem in drums bass other vocals; do
            echo "Converting htdemucs_ft_$stem → $OUT"
            python3 "$CONVERT" "$OUT" --ft-"$stem"
        done
        ;;
    htdemucs_6s)
        OUT="models/htdemucs_6s"
        mkdir -p "$OUT"
        echo "Converting htdemucs_6s (6-source model) → $OUT"
        python3 "$CONVERT" "$OUT" --six-source
        ;;
    *)
        echo "Unknown variant: $VARIANT (expected: htdemucs, htdemucs_ft, htdemucs_6s)" >&2
        exit 1
        ;;
esac

echo ""
echo "Converted weights:"
ls -lh "$OUT"

echo ""
echo "Next step: stage these into sas-app resources via"
echo "  cd ../sas-app && npm run build:native:stem-splitter"
