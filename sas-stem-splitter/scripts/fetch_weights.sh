#!/bin/bash
# Fetch pre-converted ggml weights for demucs.cpp from Hugging Face.
#
# Supply chain: demucs.cpp's upstream maintainer (Retrobear) publishes
# f16-quantized weights at huggingface.co/datasets/Retrobear/demucs.cpp.
# We pull them straight in rather than running the PyTorch → ggml conversion
# locally, which avoids needing Python + a 1.6 GB checkpoint download.
#
# Output lands in models/<variant>/, ready to be staged into
# sas-app/resources/stem-splitter/models/<variant>/ by
# `npm run build:native:stem-splitter`.
#
# Usage:
#   ./scripts/fetch_weights.sh                # default: htdemucs_ft
#   ./scripts/fetch_weights.sh htdemucs_ft    # 4 fine-tuned models, ~320 MB
#   ./scripts/fetch_weights.sh htdemucs       # single 4-source model, ~80 MB
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$SCRIPT_DIR"

VARIANT="${1:-htdemucs_ft}"
SHA256S=()
HF_BASE="https://huggingface.co/datasets/Retrobear/demucs.cpp/resolve/main"

case "$VARIANT" in
    htdemucs_ft)
        OUT="models/htdemucs_ft"
        FILES=(
            "ggml-model-htdemucs_ft_drums-4s-f16.bin"
            "ggml-model-htdemucs_ft_bass-4s-f16.bin"
            "ggml-model-htdemucs_ft_other-4s-f16.bin"
            "ggml-model-htdemucs_ft_vocals-4s-f16.bin"
        )
        SHA256S=(
            "cda268755cc80deb5f4616a99f9d09f26bc5ce3882aa35e0bc504708a12604bb"
            "e6ded215aa15fb4eff7a37f3a51fd596ee17c94ae0ddb7ef3f2f6ecf8b86cdb5"
            "cbc315571584d512e7853c9d40a499182393a7f4155cb8723a9040a685c2435b"
            "19186500a45a551a034d96e9500415ebe73c8bd570bf55337ddc8cc8f53a9120"
        )
        ;;
    htdemucs)
        OUT="models/htdemucs"
        FILES=("ggml-model-htdemucs-4s-f16.bin")
        SHA256S=("72b17c42d308982ddb5069bc3bf48b81a5aac4cb6516e4366c0fa7cef6df0064")
        ;;
    htdemucs_6s)
        OUT="models/htdemucs_6s"
        FILES=("ggml-model-htdemucs-6s-f16.bin")
        ;;
    hdemucs_mmi)
        OUT="models/hdemucs_mmi"
        FILES=("ggml-model-hdemucs_mmi-v3-f16.bin")
        ;;
    *)
        echo "Unknown variant: $VARIANT" >&2
        echo "Expected: htdemucs_ft, htdemucs, htdemucs_6s, hdemucs_mmi" >&2
        exit 1
        ;;
esac

mkdir -p "$OUT"

sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# The bundled variants (htdemucs_ft on macOS, htdemucs on Linux and Windows) are
# pinned by SHA-256: a file that does not match is removed and the fetch fails.
for i in "${!FILES[@]}"; do
    FILE="${FILES[$i]}"
    DEST="$OUT/$FILE"
    if [ -f "$DEST" ]; then
        echo "Already present: $DEST"
    else
        echo "Fetching $FILE -> $DEST"
        curl -L --fail --progress-bar -o "$DEST.part" "$HF_BASE/$FILE"
        mv "$DEST.part" "$DEST"
    fi
    if [ -n "${SHA256S[$i]:-}" ]; then
        GOT="$(sha256_of "$DEST")"
        if [ "$GOT" != "${SHA256S[$i]}" ]; then
            echo "SHA-256 mismatch for $DEST: expected ${SHA256S[$i]}, got $GOT (removed)" >&2
            rm -f "$DEST"
            exit 1
        fi
        echo "SHA-256 ok: $FILE"
    fi
done

echo ""
echo "Fetched weights:"
ls -lh "$OUT"

echo ""
echo "Next step: stage these into sas-app resources via"
echo "  cd ../sas-app && npm run build:native:stem-splitter"
