# sas-native-tools

Native Rust command-line audio tool (`sas-audio-tool`) spawned by Signals & Sorcery Studio, exposing a JSON contract over stdout/stderr.
`npm run build:native:tool` in `sas-app` builds it (`scripts/build-native-tool.js`) and stages it at
`resources/audio-tool/<arch>/sas-audio-tool`.

## Commands

| Command | Status |
|---|---|
| `ping` | done |
| `analyze --input <wav>` (bpm, duration, rate, channels) | done |
| `detect-key --input <wav>` (Krumhansl-Schmuckler) | done |
| `loudness --input <wav>` (BS.1770-4 / EBU R128 integrated, sample and true peak, EBU Tech 3342 LRA) | done |
| `trim --bpm --bars --meter` (bar-aligned cut from the first strong onset) | done |
| `trim-range`, sample form (`--start-sample --duration-samples`) and beat form (`--start-beat --duration-beats [--reverse] [--stutter-repeats n]`) | done |
| `filter-sweep --type highpass --curve exp` (RBJ cookbook biquad, exponential cutoff) | done |
| `tape-stop --direction stop\|start --curve lin` (linear speed ramp, linear interpolation; stop collapses the final span, start winds up the head) | done |
| `echo` (feedback delay line; the dry signal stays at full level, `--mix` scales the echoes) | done |
| `onset --input <wav>` (spectral-flux onsets) | done |
| `time-stretch --source-bpm --target-bpm` (WSOLA: tempo times target/source, pitch kept, stereo phase-coherent, streamed) | done |
| `convert --sample-rate <n> [--bit-depth 32] [--quality best]` (Kaiser-windowed sinc, 140 dB stopband, flat to 0.93 of the lower Nyquist, float32 out, streamed) | done |
| `decode --input <flac> --output <wav>` (the same samples as a 16 or 24-bit WAV; 1 to 8 channels, 4 to 24 bits, files up to 512 MB) | done |
| `master`, `vox` | done (#104, #105) |
| `process_audio` ops: `normalize` (-14 LUFS integrated, plain gain, overs kept), `gain --db`, `eq --freq 120\|1000\|8000 --gain-db` (RBJ shelf / peak), `filter --type lowpass\|highpass --cutoff-hz` (4th-order Butterworth), `limit` (-1 dBTP true-peak limiter), `reverb [--room-size] [--wet-level]` (8-line FDN, tail added), `pitch-shift --semitones` (WSOLA + resampler, length kept); all streamed | done |
| `process_audio` `compress` | not here: the app runs a pinned ffmpeg `acompressor` (D-868) |
| stem splitter `split` | pending |

Each success is one JSON line on stdout (exit 0). Each failure is one line
`{"type":"error","code","message","severity"}` on stderr (exit 1), except `echo`, whose whole stderr is
`{"error":{"message"}}` (the app parses it that way). Flags no live caller passes are refused with
`UNKNOWN_FLAG`. The chop family, `time-stretch`, `convert` and the `process_audio` ops write 32-bit float WAV at the input's rate (`convert`: the requested rate) and channel count. Input is WAV (integer PCM or 32-bit float) or AIFF /
AIFF-C (integer, `sowt`, `fl32`/`fl64`); other containers are refused with `AUDIO_FILE_ERROR`. `decode` alone reads FLAC. The algorithm and its published source are documented at the top
of each module in `audio-tool/src/`.

## Clean-room rule

Code here is written only from the app's callers (how `sas-app` spawns the tool and which fields it reads), the app's
tests and mocks of the tool's output, and published algorithm descriptions. Nobody writing it opens, reads, greps or
diffs the old tool trees (`sas-audio-tool/`, `sas-stem-splitter/`, `sas-audio-engine/`, any demucs folder). Test
expectations come from the standards and from how each fixture is built. Two behaviours were matched to the old tool by
measuring its output, without reading its code: the gain of `normalize` and the mix of `echo`. Code and
docs say "OE" / "OF", never the old products' names.

## Test

```sh
cd sas-native-tools
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
cargo deny check   # licence policy copied from the engine core (D-711)
```

The tests synthesize their own WAV fixtures (sines at known levels, click tracks, triad sequences, silence, malformed
files) in the system temp folder.

## License

MIT, see [LICENSE](LICENSE). The rest of this repository keeps its own licences.
