# @signalsandsorcery/mix-assets

Mix Assets panel for Signals & Sorcery — a per-project palette of one-shot
mix assets the cloud Arranger can place at section seams. Two families,
divided in the panel: **MIDI** (top) and **Audio samples** (bottom).

## MIDI family (top section)

Hits / Risers / Shots as ordinary instrument tracks (the built-in synth by default —
swap in any rompler/synth via the row's 🎹 drawer, or open its native editor)
carrying one **deterministic** root note. No LLM is involved:

| Kind | Note written |
|---|---|
| **MIDI Hit** | the root, quarter note on the scene downbeat (16+ bar scenes add a second hit at the loop midpoint) |
| **MIDI Riser** | the root held across the **last bar** of the loop |
| **MIDI Shot** | the root, quarter note at a user-chosen beat offset |

The root pitch **doubles the scene's first bass note** (first `role='bass'`
track with MIDI, earliest note, octave included) and falls back to the
downbeat chord's root — else the key tonic — in the bass octave. The row's 🎲
rotates the synth preset through the same exclude-history model the audio
rows use for samples (custom instruments keep their own patch — change it in
the instrument's editor instead).

## Audio family (bottom section) — the three kinds

| Kind | Placement in the scene | Library folders |
|---|---|---|
| **Hit** | one pitch-60 note on the scene downbeat (16+ bar scenes add a second hit at the loop midpoint); the openEnded sampler rings the impact to its natural end | `impact`, `hit`, `sub-drop` |
| **Riser** | note positioned so the sample's natural **end** lands exactly on the loop boundary (`start = loopEnd − sampleDuration`, via `host.getAudioFileInfo`) | `riser`, `sweep` |
| **Shot** | note at a user-chosen beat offset — voice samples, scratches, zaps; import your own audio per track | `zap`, `texture`, `downlifter` |

Each kind × family is its own track group; members are ordinary `fx`-role
tracks (audio: the engine's single-sound sampler; MIDI: a real instrument),
so VST/AU FX inserts work like on any track and get **baked into the frozen
stem at arranger push** — freezing needs nothing plugin-specific.

## Rotation + Lock

Sounds rotate through an exclude-history per kind (project-scoped; MIDI
presets use a parallel `midi:<kind>` deck), so a different variant lands in
different scenes — that per-scene variety is the arranger's placement
palette. The per-row **Lock** pins the current sound against every rotation
path (manual shuffle, Shuffle All, scene-duplication auto-rotate), so the
same hit repeats verbatim while you audition FX presets.

## Turns — one asset per kind at a time

Members of a kind — **MIDI and audio together** (a MIDI hit and a sample hit
are alternatives, never layered) — are one group of the host's alternatives
(`host.groupTrackAlternatives`). One of them is audible (accent-marked ●);
each time the scene goes round it is the next one's turn. The host keeps the
turn: nothing is written to the project, so there is no Undo step for it, and
**M** is the musician's own mute. The Arranger and the exports know the group.

A project from before this has the panel's own mutes and a `roundRobin` key in
its scene data: when such a scene is opened, its rows become alternatives, the
mutes go, and so does the key.

## Arranger contract

One scene-scoped plugin_data key per member track:

```
key:   track:<tracks.id>:mixAsset
value: { version: 1, kind, medium?, slotIndex, samplePath, sampleName, locked,
         source, offsetBeats?, rootPitch?, sampleDurationSeconds?, truncated?,
         appliedInSceneId }
```

`medium` is `'midi' | 'audio'`, absent = `'audio'` (pre-MIDI metas parse
unchanged). For MIDI rows `samplePath` is always null and `sampleName`
carries the current preset / instrument display name.

The arranger push service reads this (main-side, plugin not running) to tag
the frozen per-scene stems with `asset_kind`, which the cloud brain uses to
place hits/risers/shots — never two of the same kind at once.

## Known v1 limitations

- **Imported samples are per-machine** (they live in the plugin data dir).
  The frozen stems carry the audio to the arranger, but on another machine
  the raw file is missing until re-imported — the row shows a warning.
- **Riser trailing silence**: a sample with encoded tail silence will sound
  early even though its file end is aligned to the boundary.
- A riser longer than the scene is placed on the downbeat instead, with a
  "too long" badge (the pick loop tries up to 5 candidates that fit first).

## Development

```bash
npm install
npm test          # jest — pure placement/rotation/meta/resolver logic
npm run build     # tsup → dist/ (the app consumes dist, not src)
```

Requires host SDK ≥ 2.65.0 (`host.getAudioFileInfo`).
