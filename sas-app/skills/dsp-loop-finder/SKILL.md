---
name: dsp-loop-finder
description: Find and catalog audio loops in a directory — recursively discover audio files with BPM and key already attached. Wraps the registered `scan_audio_directory` tool. Use when the user asks to "find the loops in ~/X" or before any bulk-DSP workflow.
---

# DSP — Loop Finder / Cataloging

Recursive audio-file discovery with BPM + key metadata. The entry point for bulk-audio workflows.

## When to invoke

- User asks "find the loops in ~/X" / "list all the .wav files in Y" / "what loops do I have?"
- Before any bulk-DSP operation (`dsp-time-stretch`, `dsp-audio-chop`) — you need the file list first.
- When ingesting a sample library before the user can browse / play / select.

## How — use the existing registered tools

**For preview without import:** call **`scan_audio_directory`**:
```json
{
  "rootPath": "~/Loops",
  "withBpm": true,
  "withKey": false
}
```

**For filter-and-import in one shot** (e.g. "find every 120 BPM loop in ~/Music and import"): call **`import_samples_by_criteria`**:
```json
{
  "rootPath": "~/Music",
  "bpm": 120,
  "bpmTolerance": 2
}
```
or
```json
{
  "rootPath": "~/Loops",
  "keyTonic": "A",
  "keyMode": "minor"
}
```

Both tools use the bundled `sas-audio-tool` for BPM and key detection internally. **No Python.** Both ask for ONE consent on the root directory (not per file).

**Output shape (scan_audio_directory):**
```json
{
  "changes": {
    "resolvedPath": "/example/Loops",
    "scanned": 247,
    "files": [
      {"path": "/example/Loops/Drums/loop1.wav", "durationSeconds": 8.0, "bpm": 120.0, "key": null, "mode": null},
      ...
    ]
  }
}
```

## The reference workflow ("find the loops in ~/Drops and time-stretch all to 120 and chop into 2 bars")

```
1. scan_audio_directory({rootPath: "~/Drops", withBpm: true})
   → list of {path, bpm, durationSeconds, ...}

2. For each file where bpm exists and bpm != 120:
     process_audio({
       inputPath: file.path,
       operations: [{tool: 'time-stretch', params: {targetBpm: 120, sourceBpm: file.bpm}}]
     })
     → stretchedPath = result.changes.outputPath

3. For each stretchedPath:
     secondsPerBar = 60/120 * 4 = 2.0
     segmentSeconds = 2.0 * 2 = 4.0       // 2 bars at 120 BPM
     n = floor(file.durationSeconds / segmentSeconds)
     for i in 0..n-1:
       process_audio({
         inputPath: stretchedPath,
         operations: [{tool: 'trim', params: {startSec: i*4, endSec: (i+1)*4}}]
       })
       → segment[i] = result.changes.outputPath
     // copy / import the segments to a permanent location

4. Report total: N files found, M stretched, K segments produced.
```

Every step uses already-registered tools. No new code paths. No external dependencies.

## Inputs you can pass

| Param | Default | Notes |
|-------|---------|-------|
| `rootPath` | required | Supports `~`. |
| `withBpm` | true (when calling scan_audio_directory) | Costs ~30ms per file via `sas-audio-tool`. |
| `withKey` | false | Costs another ~30ms per file. Enable when key is the filter criterion. |
| `extensions` | `["wav","aif","flac","mp3"]` | Narrow only if user specifies. |
| `maxFiles` | tool default (a few thousand) | Hit ceiling = narrow `rootPath`. |

## Consent

- One dialog per directory — the consent dialog should read "Scan ~/X recursively (audio files only)."
- DO NOT call `sas_analyze_audio` per file in a loop — that pops a dialog per file. Use `scan_audio_directory` which fans out internally under a single approval.

## Edge cases

- Files with no detectable BPM → return `bpm: null` in that row. Don't fail the batch.
- Symlinks → followed once; cycle-protected.
- Very long files (>10 min) → likely not loops; flag in your reply.
