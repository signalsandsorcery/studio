---
name: dsp-time-stretch
description: Time-stretch an audio file to a target BPM while preserving pitch (Signalsmith Stretch). Use when the user asks to "stretch this to 120bpm" / "match this loop to the project tempo" / "speed up this sample without pitching it up."
---

# DSP — Time-Stretch (pitch-preserving)

Stretch audio in time without changing pitch. Output is a NEW file — the source is never overwritten.

## When to invoke

- User asks "stretch this to N BPM" / "match this to the project BPM" / "make this faster/slower without changing pitch."
- After `mir-bpm-detection` reports a source BPM that doesn't match the target.
- Part of the canonical `dsp-loop-finder` → `dsp-time-stretch` → `dsp-audio-chop` chain.

## How — use the existing registered tool

Call **`process_audio`** with a `time-stretch` operation:

```json
{
  "inputPath": "/absolute/path/to/source.wav",
  "operations": [
    {
      "tool": "time-stretch",
      "params": {
        "targetBpm": 120,
        "sourceBpm": 100
      }
    }
  ]
}
```

The output path is returned in `changes.outputPath` (a temp file). To keep it permanently, the agent should call a write op afterwards (e.g. copy via `fs_write_file` or `import_samples` to register it in the sample library).

**Output (on success):**
```json
{
  "changes": {
    "outputPath": "/tmp/sas-process-audio-XXXX/step-0-time-stretch.wav",
    "opsApplied": ["time-stretch"],
    "workDir": "/tmp/sas-process-audio-XXXX"
  }
}
```

Engine: bundled `sas-audio-tool time-stretch` using Signalsmith Stretch (MIT). Zero-cent pitch drift, ~real-time speed. **No Python, no rubberband.** Already shipping in the app.

## Quality notes

- The bundled stretch is high-quality by default; there's no quality-knob argument to set. Don't fall back to a "fast mode" — there isn't one and you don't need one.
- Stretch ratio is computed internally from `targetBpm / sourceBpm`. Pass both — don't try to pre-compute a ratio.

## Edge cases

- Stretch ratio outside `[0.25, 4.0]` → the tool will run but the result is likely useless. If the agent notices this ratio range, mention it to the user before proceeding.
- Source file is mono → output is mono.

## Chaining operations

`process_audio` runs ops in order, each producing a temp file that feeds the next. To stretch then normalize then trim in one shot:
```json
{
  "inputPath": "/in.wav",
  "operations": [
    {"tool": "time-stretch", "params": {"targetBpm": 120, "sourceBpm": 100}},
    {"tool": "normalize"},
    {"tool": "trim", "params": {"startSec": 0, "endSec": 4}}
  ]
}
```

## Composing with other skills

- Before: `mir-bpm-detection` (or `scan_audio_directory({withBpm: true})`) to know source BPM.
- Before: `mir-loudness-analysis` to know if peak headroom is a concern.
- After: `dsp-audio-chop` to slice the stretched output into N-bar segments.
- After: `mir-loudness-analysis` again to verify no peak clipping was introduced.
