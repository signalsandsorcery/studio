---
name: mir-bpm-detection
description: Detect the tempo (BPM) of an audio file. Use when the user asks "what BPM is this?" / "find the tempo of X.wav" / before time-stretching audio to a target BPM (call this first to know the source BPM).
---

# MIR — BPM / Tempo Detection

Detect tempo in BPM. Pure analysis — does not modify the file.

## When to invoke

- User asks "what BPM is this?" of an audio file.
- Before `dsp-time-stretch` — the time-stretch ratio depends on the source BPM, so detect it first.
- When cataloging a folder of loops (see `dsp-loop-finder`) — BPM is the most important metadata.

## How — use the existing registered tool

Call **`sas_analyze_audio`** with `analyses=['bpm']`:

```json
{
  "path": "/absolute/path/to/audio.wav",
  "analyses": ["bpm"]
}
```

The path supports `~`. Consent is requested once and reused for subsequent analyses on the same file.

**Output shape (on success):**
```json
{
  "changes": {
    "resolvedPath": "/absolute/path/audio.wav",
    "features": {
      "bpm": 120.0,
      "durationSeconds": 8.0,
      "sampleRate": 44100,
      "channels": 2
    },
    "analysesRun": ["bpm"]
  }
}
```

The detector is the bundled `sas-audio-tool analyze` (comb-filter onset cross-correlation, MIT-licensed Signalsmith FFT). It's ~175× faster than a librosa-based alternative and accurate to ~1.5 BPM on real material. **No Python required — the binary ships with the app.**

## Output interpretation

- `bpm` is a float. Round to the nearest integer for display unless the user explicitly asked for sub-integer precision.
- Watch for half-time / double-time ambiguity. If the detected BPM seems suspiciously low (≤80 for a "fast" sample) or high (≥160 for a slow sample), say so — the user usually knows which they prefer.
- For drum-heavy material the detector is reliable. For pad / drone material with no clear pulse, confidence is implicit (the tool returns a value but it's meaningless); mention the genre caveat in your reply.

## Composing with other skills

Common chain — "find loops in ~/Drops and time-stretch all to 120":
1. `scan_audio_directory` (or `dsp-loop-finder`) to enumerate audio files in the directory — it runs `sas_analyze_audio` automatically per file.
2. `dsp-time-stretch` (calls `process_audio` with op `time-stretch`) with `target_bpm=120` and the detected source BPM.
3. Optionally `dsp-audio-chop` to split each into 2-bar segments.

## Bulk-detection shortcut

For a whole directory, **don't** call `sas_analyze_audio` per file in a loop. Call `scan_audio_directory({rootPath, withBpm: true})` once — it does the per-file fan-out internally and returns one structured list.
