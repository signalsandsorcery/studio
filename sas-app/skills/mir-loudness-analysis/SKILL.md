---
name: mir-loudness-analysis
description: Measure integrated LUFS and peak (BS.1770 / ITU-R) of an audio file. Use before mastering, when checking streaming-platform compliance (Spotify -14, YouTube -14, Apple -16), or when the user asks "how loud is this?"
---

# MIR — Loudness Analysis (LUFS)

Measure ITU-R BS.1770 integrated loudness and sample peak. Pure analysis — does not modify the file.

## When to invoke

- User asks "how loud is this?" / "what's the LUFS?" of an audio file.
- Before recommending or applying mastering — quote current loudness, target loudness, and gain delta.
- After a master bounce — verify the result hit the target.
- When the user mentions a streaming platform (each has a target — see below).

## How — use the existing registered tool

Call **`sas_analyze_audio`** with `analyses=['loudness']`:

```json
{
  "path": "/absolute/path/to/audio.wav",
  "analyses": ["loudness"]
}
```

Combine with `bpm` and `key` in the same call to amortize consent: `analyses=['bpm','key','loudness']`.

**Output shape (on success):**
```json
{
  "changes": {
    "features": {
      "lufs": -18.2,
      "peakDb": -1.4,
      "durationSeconds": 217.4,
      "sampleRate": 44100
    },
    "analysesRun": ["loudness"]
  }
}
```

Engine: bundled `sas-audio-tool loudness` using libebur128 (MIT). Reference-quality BS.1770 implementation, ~real-time analysis speed. **No Python.**

## Platform targets (quote when relevant)

| Platform | Target LUFS | Max Peak |
|----------|-------------|----------|
| Spotify | -14 LUFS | -1 dBFS |
| YouTube | -14 LUFS | -1 dBFS |
| Apple Music | -16 LUFS | -1 dBFS |
| Tidal | -14 LUFS | -1 dBFS |
| Amazon Music | -14 LUFS | -2 dBFS |
| CD master | -9 to -12 LUFS | -0.3 dBFS |
| Broadcast (EBU R128) | -23 LUFS | -1 dBFS |

## Interpretation

- Gain-to-target = `targetLufs - lufs`. Positive = boost; negative = attenuate.
- If `peakDb > 0` → clipping present; warn the user before any further loudness work.
- The bundled tool exposes `lufs` (integrated) and `peakDb` (sample peak). True-peak (dBTP, inter-sample) is NOT yet measured — for streaming compliance, treat `peakDb` as conservative (true peak ≥ sample peak).

## Mastering recipe (apply gain + limit to hit a target)

1. Measure: `sas_analyze_audio({path, analyses: ['loudness']})`.
2. Compute `gain = targetLufs - features.lufs`.
3. Apply: `process_audio({inputPath: path, operations: [{tool: 'gain', params: {db: gain}}, {tool: 'limit', params: {ceilingDb: -1}}]})`.
4. Re-measure on the output to verify.

(`gain` and `limit` are the registered `process_audio` ops backed by the bundled `sas-audio-tool gain` and `sas-audio-tool limit`.)
