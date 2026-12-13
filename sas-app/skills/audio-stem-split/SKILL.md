---
name: audio-stem-split
description: Separate a mixed audio file into vocals / drums / bass / other stems (Demucs). Use when the user asks "split this track into stems" / "isolate the vocals" / "get just the drums from this loop" / "remix this — start with stem separation."
---

# Audio — Stem Separation (Demucs)

Separate a mixed audio file into four stems: vocals, drums, bass, other. Pure analysis — does not modify the source.

## When to invoke

- User asks "split this into stems" / "isolate the vocals" / "extract the drums."
- Before re-mixing — if the user wants to modify one element of an existing track (e.g. "replace the drums with a new beat"), stem-split first.
- When importing a reference track for sampling — split first, then `dsp-loop-finder` can catalog the individual stems.

## How — use the existing registered tool

Call **`sas_split_stems`**:

```json
{
  "path": "/absolute/path/to/track.wav"
}
```

The path supports `~`. The tool asks for consent on the source path and the output directory.

**Output (on success):**
```json
{
  "changes": {
    "stems": {
      "vocals": "/path/to/output/vocals.wav",
      "drums": "/path/to/output/drums.wav",
      "bass": "/path/to/output/bass.wav",
      "other": "/path/to/output/other.wav"
    }
  }
}
```

Engine: bundled `sas-stem-splitter` — demucs.cpp port of Meta's htdemucs (MIT), one model for all four stems (~84 MB GGML weights bundled), run across the processor cores (on Apple silicon the performance cores). **No Python runtime needed — the C++ port replaced the previous PyInstaller bundle.**

## Availability check

Before quoting the tool to the user, optionally verify via the plugin host — `host.isStemSplitterAvailable()` returns false on systems where the model weights or binary failed to install. If unavailable, tell the user (it's almost always a fresh install / partial download).

## Supported inputs

- `.wav` (best — already in the target format)
- `.flac`, `.mp3`, `.ogg`

`.aac` / `.m4a` are deliberately NOT supported (LGPL / patent boundary in the bundled minimp3 / stb_vorbis stack). If the user has an AAC file, ask them to convert it first.

## Output format

44.1 kHz, 32-bit float WAV per stem. ~real-time speed on Apple Silicon, ~3× real-time on Intel.

## Composing with other skills

- **Stem split → analyze each stem**: `sas_split_stems → sas_analyze_audio({path: stems.drums, analyses: ['bpm']})` gets you a clean BPM read from the drums stem alone (often more reliable than the full mix).
- **Stem split → catalog as samples**: after splitting, register each stem in the sample library via `import_samples`. The user can then trigger them as scene tracks.
- **Stem split → time-stretch one stem → recombine**: split, then `dsp-time-stretch` on the drums alone (for example), then `process_audio` with a mix op (if available) to recombine. The "recombine" step is not yet a registered tool — flag this to the user and offer to drop the other stems into separate tracks instead.

## Cost / latency note

A 3-minute track takes ~3 minutes on Apple Silicon (real-time). The user is waiting — set expectations explicitly and don't block other work on it.
