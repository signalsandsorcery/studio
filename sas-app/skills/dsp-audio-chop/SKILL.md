---
name: dsp-audio-chop
description: Slice an audio file into equal-length bar-aligned segments. Given a BPM and target bar length (e.g. 2 bars), produce N output files. Use when the user asks to "chop this into 2-bar loops" / "split this into 8-bar sections."
---

# DSP — Audio Chop (bar-aligned)

Slice an audio file into segments. Backed by `process_audio` (bundled `sas-audio-tool trim`). Each output is a NEW file.

## When to invoke

- User asks to "chop this into N-bar loops" / "split into N sections."
- After `dsp-time-stretch` — break a long loop into reusable bar-length chunks for the sample library.
- The third step of the canonical bulk-loop workflow.

## How — chain `process_audio` trim ops

There's no single "chop into N segments" tool today, so the recipe is: compute the segment length in seconds, then call `process_audio` once per segment with a `trim` op pointing at that window.

```
secondsPerBar = 60 / bpm * 4    // 4 beats per bar
segmentSeconds = secondsPerBar * barsPerSegment
duration = features.durationSeconds   // from sas_analyze_audio
n = floor(duration / segmentSeconds)
for i in 0..n-1:
  process_audio({
    inputPath: source,
    operations: [{tool: 'trim', params: {startSec: i * segmentSeconds, endSec: (i+1) * segmentSeconds}}]
  })
  // → changes.outputPath holds segment i (in a temp file)
  // copy / import it to its permanent destination here
```

Each `process_audio` call returns a temp WAV in `changes.outputPath`. Move it to the final location with `fs_write_file` or register it via `import_samples` if the user wants the segments in the sample library.

`process_audio` internally calls the bundled `sas-audio-tool trim` (sample-indexed, accurate). The trim op accepts seconds; the bridge converts via the file's sample rate. **No Python.**

## Inputs the agent needs first

- `bpm` — from `sas_analyze_audio({analyses:['bpm']})` if not already known.
- `durationSeconds` — same call returns this in `features.durationSeconds`.
- `barsPerSegment` — usually 2, 4, or 8. From the user.

## Edge cases

- Source duration doesn't divide evenly into segments → the last partial segment is dropped (or you can keep it by adding one more trim op). Tell the user how many segments fit and what got dropped.
- Source is shorter than one segment → tell the user; no work to do.
- Onset-aligned chopping (slice on transients, not bars) is supported via the `mir-onset-detection` skill — call `sas_analyze_audio({analyses:['onset']})` to get the array of onset times, then chain `process_audio` trim ops between consecutive onsets. Particularly useful for drum-break slicing.

## Composing with other skills

- Canonical chain: `dsp-loop-finder` → `mir-bpm-detection` → `dsp-time-stretch` → **`dsp-audio-chop`**.
- After chopping: the user usually wants to audition or import. Suggest `import_samples` with the resulting list of temp paths.
