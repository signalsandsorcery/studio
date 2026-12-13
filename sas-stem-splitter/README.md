# SAS Stem Splitter

Audio stem-separation binary used by [Signals & Sorcery](https://signalsandsorcery.com). Wraps [`sevagh/demucs.cpp`](https://github.com/sevagh/demucs.cpp) (a C++17 port of Meta's [Demucs](https://github.com/facebookresearch/demucs)) into a small native binary that the Electron app spawns as a subprocess.

Splits a track into four stems: **vocals**, **drums**, **bass**, **other**.

The previous implementation was a PyInstaller bundle around Python Demucs (~hundreds of MB per arch with a 1.6 GB first-run weight download). This C++ port ships a ~1–5 MB statically-linked binary, no Python runtime, no first-run download — model weights are bundled with the app.

## Default model: `htdemucs_ft`

Quality over speed. The `htdemucs_ft` variant runs four fine-tuned models (one per stem) sequentially, which is materially slower than plain `htdemucs` but produces the highest published SDR in the Demucs family. The `htdemucs` single-model path is still selectable via `--model htdemucs` for fast preview / parity testing against the old Python output. Studio runs `htdemucs_ft` on macOS and `htdemucs` across the cores on Linux and Windows, where the four-model pass is too slow on desktop CPUs.

## What's in here

| Path | Purpose |
|------|---------|
| `src/` | C++ source — CLI, audio I/O (dr_libs / minimp3 / stb_vorbis / libsamplerate), demucs.cpp wrapper |
| `third_party/demucs.cpp/` | Submodule — the C++ inference library |
| `third_party/{dr_libs,minimp3,stb,libsamplerate}/` | Vendored audio decoders + resampler |
| `scripts/convert_weights.sh` | Driver for `demucs.cpp/scripts/convert-pth-to-ggml.py` — only needed if adding a new model variant (see below) |
| `models/htdemucs_ft/` | ggml weights (~320 MB total, 4 × ~80 MB f16 files). **Not in git** — fetched from Hugging Face by `scripts/fetch_weights.sh` |
| `CMakeLists.txt`, `build.sh` | Build pipeline |

## CLI

```bash
sas-stem-splitter ping
# {"type":"ping","status":"ok","version":"0.2.0"}

sas-stem-splitter split \
  --input  /path/to/track.wav \
  --output-dir /path/to/output \
  --model htdemucs_ft \
  --model-path /path/to/models/htdemucs_ft
```

Output is the `--output-dir` containing four stem files (`vocals.wav`, `drums.wav`, `bass.wav`, `other.wav`, all 32-bit float WAV @ 44.1 kHz) plus a line-delimited JSON progress stream on stdout. Errors land on stderr with `{"type":"error","code":"...","message":"...","severity":"fatal"}` and exit code 1.

`--model-path` is a directory holding the ggml weight files. The binary scans it for files whose names contain stem tokens (`htdemucs_ft_drums`, `_bass`, `_other`, `_vocals`). The path can also be supplied via `SAS_STEM_SPLITTER_MODEL_PATH` for ad-hoc runs.

`--threads N` (1–64, default 1) cuts the input into N overlapping segments and separates them in parallel, then cross-fades them back together (adapted from demucs.cpp's `cli-apps/threaded_inference.hpp`). Inputs shorter than about 8 s per thread use fewer threads. Each thread holds its own working memory, about 2 GB at 44.1 kHz, so pick N from physical cores and free memory. One thread is the plain single pass. The driver's own test runs without weights: `cmake -DSAS_STEM_SPLITTER_TESTS=ON`, then `ctest`.

### Supported input formats

`.wav`, `.flac`, `.mp3`, `.ogg`. **`.m4a` / AAC is NOT supported** — convert to one of the above first. Dropping AAC is intentional: bundling libfdk-aac trips the LGPL/patent boundary and bundling ffmpeg defeats the binary-size win that motivated this rewrite.

## Building

Prerequisites: CMake ≥ 3.22, Apple clang (Xcode CLT) on macOS, ~1 GB of free disk for the build tree.

```bash
git submodule update --init --recursive third_party/demucs.cpp
./build.sh                    # current arch
ARCH=x86_64 ./build.sh        # cross-arch (Apple Accelerate covers both)
```

Output: `dist/sas-stem-splitter-{arch}/sas-stem-splitter`. The CMake `POST_BUILD` step also stages directly into `../sas-app/resources/stem-splitter/{arch}/`. Linux and Windows Studio development can use `npm run build:native:stem-splitter` from `sas-app`. Studio macOS splitter staging uses the producer workspace.

## Runtime model weights

The standalone C++ executable uses GGML-format weights for inference. The source build does not download weights. Acquire and stage only artifacts approved for the intended runtime and distribution. The Studio producer workspace verifies the exact checkpoint, converted file and installation source before admitting weights.

## License

MIT for this subproject's source. All vendored libraries ship under permissive licenses (MIT-0 / public domain / BSD-2-Clause). demucs.cpp itself is MIT. Check the terms for the exact checkpoint and converted weights separately.
