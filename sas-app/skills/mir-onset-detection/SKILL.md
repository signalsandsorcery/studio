---
name: mir-onset-detection
description: Detect transient onset times in an audio file (spectral-flux peak picking via bundled sas-audio-tool). Use when the user asks to "find the hits in this drum break", "slice on transients", "count beats in this loop", or before onset-aligned chopping.
---

# MIR — Onset Detection

Detect transient (note-attack / drum-hit) times in seconds. Pure analysis — does not modify the file.

## When to invoke

- User asks "find the hits in this drum break" / "where are the snares?" / "count the kicks."
- Before onset-aligned chopping (drum-break slicing) — pair with `dsp-audio-chop` using onset times instead of bar boundaries.
- When aligning edits to transients — quote the closest onset to a user-specified time.
- When BPM detection is unreliable (sustained / ambient material), onset counts can still give a sense of density.

## How — use the existing registered tool

Call **`sas_analyze_audio`** with `analyses=['onset']`:

```json
{
  "path": "/absolute/path/to/audio.wav",
  "analyses": ["onset"]
}
```

Combine with `bpm`, `key`, `loudness` in the same call to amortize consent: `analyses=['bpm','onset']` is a common pair (BPM + transient grid).

**Output shape (on success):**
```json
{
  "changes": {
    "features": {
      "onsets": [0.232, 0.488, 0.731, 0.859, 0.987, 1.115, 1.231, ...],
      "onsetCount": 23
    },
    "analysesRun": ["onset"]
  }
}
```

Engine: bundled `sas-audio-tool onset` (spectral-flux envelope + adaptive median threshold + local-max peak picking over Signalsmith FFT — all MIT). **No Python, no external dependencies.**

## Output interpretation

- `onsetCount` is a quick summary the agent should usually quote.
- `onsets[]` is the full array of times in seconds, sorted ascending. The first onset is rarely at exactly t=0 (the detector needs a preceding magnitude reference).
- For a clean drum loop, expect dense onsets (kicks + snares + hats → 5–10 onsets/sec at typical tempos).
- For sustained pad / drone material, expect few or zero onsets — that's correct, not a bug.

## Tuning knobs (advanced — not yet plumbed through `sas_analyze_audio`)

The CLI surface (`sas-audio-tool onset`) supports `--threshold` (median multiplier, default 1.5) and `--min-interval-ms` (default 30). The TS service `extractOnsets(path, {threshold, minIntervalMs})` exposes both. If the agent really needs to tune (e.g. for rolls / flams that get merged at 30 ms), call `process_audio` is the wrong tool — there's no agent-facing pass-through for these yet. Flag the limitation to the user and proceed with defaults.

## Composing with other skills

- Paired with **`mir-bpm-detection`**: get BPM + onsets in one consent. Useful for verifying that detected onsets fall on the beat grid (a sanity check on the BPM detector).
- **Before `dsp-audio-chop`**: instead of bar-aligned chopping, you can chop on onset boundaries — pass `onsets[i]` as the `startSec` and `onsets[i+1]` as the `endSec` of each `process_audio({operations:[{tool:'trim',params:{...}}]})` call. The result is one segment per detected transient — the canonical "slice a drum break" workflow.
- **After `audio-stem-split`**: run onset detection on the isolated drums stem rather than the full mix. The drums stem yields much cleaner onsets (no harmonic content masking the spectral flux).

## Onset-aligned chopping recipe

User: "slice this drum break into individual hits"

```
1. sas_analyze_audio({path, analyses: ['onset']})
   → features.onsets = [0.232, 0.488, 0.731, ...]
   → features.onsetCount = 23

2. For i in 0..onsetCount-2:
     startSec = onsets[i]
     endSec = onsets[i+1]
     process_audio({
       inputPath: path,
       operations: [{tool: 'trim', params: {startSec, endSec}}]
     })
     → segment[i] = result.changes.outputPath

3. Last segment (from onsets[N-1] to end-of-file):
     process_audio({inputPath: path, operations: [{tool: 'trim', params: {startSec: onsets[N-1], endSec: durationSeconds}}]})

4. Tell the user: "Sliced into N segments aligned to detected transients."
```

## Edge cases

- File shorter than ~50 ms (the STFT minimum) → zero onsets returned. Surface as "too short to analyze."
- All-silent input → zero onsets. Correct, not an error.
- Very dense material (busy hi-hats at 16ths above 200 BPM) — some closely-spaced transients merge into one onset because of the 30 ms minimum interval. Mention this when relevant.
