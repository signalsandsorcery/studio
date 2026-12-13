---
name: mir-key-detection
description: Detect the musical key and mode of an audio file (Krumhansl-Schmuckler). Use when the user asks "what key is this in?" / "find the key of X.wav" / "what's the harmonic content of this stem?"
---

# MIR — Key Detection

Detect the most likely key and major/minor mode of an audio file. Pure analysis — does not modify the file.

## When to invoke

- User asks "what key is this?" of an audio file or stem.
- User asks to find samples or loops "in the key of X" — first call this (or `scan_audio_directory` with `withKey: true`) to label what's on disk.
- Before `compose_contract` / `compose_scene` on a project that imports user audio — detect the imported audio's key so generated material harmonizes.

## How — use the existing registered tool

Call **`sas_analyze_audio`** with `analyses=['key']`:

```json
{
  "path": "/absolute/path/to/audio.wav",
  "analyses": ["key"]
}
```

The path supports `~`. Combine with `bpm` and `loudness` in the same call to amortize the consent dialog: `analyses=['bpm','key','loudness']`.

**Output shape (on success):**
```json
{
  "changes": {
    "features": {
      "key": "C",
      "mode": "minor",
      "keyConfidence": 0.82
    },
    "analysesRun": ["key"]
  }
}
```

Detector: bundled `sas-audio-tool detect-key` using Krumhansl-Schmuckler over Signalsmith FFT (MIT). **No Python.**

## Output interpretation

- `keyConfidence ≥ 0.75` → quote the key directly.
- `0.50 ≤ keyConfidence < 0.75` → say it's the best guess but ambiguous; the secondary candidate is usually the relative major/minor.
- `keyConfidence < 0.50` → say the key is indeterminate; don't guess.

## Edge cases

- Files shorter than 8 seconds → confidence will be low; warn the user.
- Drum-heavy material → confidence very low (no clear tonal center); say so.
- Polytonal / modulating material → the key returned is the *most prevalent* over the duration; mention this on borderline confidence.

## Composing with other skills

- For a directory of samples, call `scan_audio_directory({rootPath, withKey: true})` once instead of per-file loops — it does the fan-out.
- Pair with `import_samples_by_criteria({rootPath, keyTonic: "A", keyMode: "minor"})` to filter-then-import in one shot.
