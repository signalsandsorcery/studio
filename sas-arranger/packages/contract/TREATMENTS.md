# Placed treatments: the render-job contract (S-063)

This is what a host renders and places so a placed treatment plays on the desktop exactly as it plays in the cloud. The consumer is sas-app, for S-063b.

The authority is the code: `src/arrangement/treatments.ts` and the `TreatmentJob` types in `src/arrangement/types.ts`. The golden fixtures pin it read for read against sas-gateway's compiler (see *Parity* below).

## What the user places

A treatment belongs to one layer's lane in one variant: `LayerLane.treatments`, as `{id, type, bar, params?}`.

**How it gets there.** Only by hand. The ops are `set_treatment` and `clear_treatment`. Nothing is placed automatically (D15). An imported cloud draft leaves the brain's automatic treatments behind, and says so in its notes.

**Who hears it.** Linked copies share it, like every other part of a variant. A variant resized shorter keeps it, silent: `lowerLiteral(...).deferred` lists it with `past_end`, and it plays again when the variant grows.

**Types.** `TREATMENT_SPECS` holds every type's params, their ranges and their defaults.

| Mode | Types | What it does |
|---|---|---|
| **replace** | `fill_roll8` `fill_roll16` `fill_accel` `stutter` `reverse_bar` `gap` `hp_sweep` `lp_sweep` `tape_stop` `loop` | The lane is silent under it; the treatment's audio takes its place. |
| **add** | `crash_wash` `impact_hit` | The layer's own downbeat, reverbed and echoed, on top of whatever plays. |
| **add** (asset) | `asset_hit` `asset_shot` `asset_riser` | A mix-assets stem: a hit or shot from its start, or a riser that resolves at the end of its bar. It is placed on the ASSET track's lane. `CatalogTrack.assetKind` marks those tracks. |

**Rules** (`applyOps` drops anything else as `invalid`):
- The type must be one of the above.
- Params must be known for the type, and each value must be in its range.
- Replacing treatments on one lane never overlap.
- A lane holds at most 64 treatments, the gateway's cap.

**Source phase.** A treatment reads its layer's stem at the block-anchored phase: block bar *n* reads loop bar ((n − 1) mod bars) + 1. That is what a home layer plays in its own scene's instance.

## Getting the jobs

```ts
const lowered = lowerLiteral(doc, catalog);                    // treatments → block.treatments (ContractTreatment)
const geometry = planGeometry(lowered, catalog, { bpm, sampleRate }, { carve: 'all' });
geometry.layers     // lane runs, CARVED around every replacing treatment, plus `loop` runs for bar loops
geometry.treatments // one TreatmentJob per other treatment that makes sound
```

- Without `carve: 'all'`, the geometry is unchanged from before S-063. Nothing is carved except bar loops, there are no jobs, and treatments are listed in `renderedOnly`.
- Bar loops never become jobs. They are ordinary `loop` runs of the stem, so play them like lane clips.

## A job

The full types are `TreatmentJob`, `TreatmentStep` and `TreatmentClip`.

```ts
{
  blockId, blockIndex,            // the instance (block_id = instance id)
  stemRef, trackId, sceneId,      // the SOURCE layer; place the clips through ITS fader, pan and home bus
  type, bar, bars, params,        // what was placed; `bars` = the bars a replacing one carves (else 1)
  mode: 'replace' | 'add',
  startBeat, lengthBeats,         // the audible span (a riser starts bars before its bar)
  startFrame, lengthFrames,       // J15: startFrame = jsRound(startBeat × 60·sr/bpm), absolute
  steps: TreatmentStep[],         // render these, in order, with sas-audio-tool
  clips: TreatmentClip[],         // then place these
  key: string,                    // the cache key
}
```

### 1. Render: `steps`

Each step is the compiler's own plan-step shape: `trim-range`, `concat`, `filter-sweep`, `tape-stop` or `reverb`.
- Inputs and outputs are job-local names. `'stem'` is the layer's stem file; any other name is an earlier step's output.
- `treatmentArgv(step, path)` gives the exact sas-audio-tool arguments, the same flags the gateway worker's `render.py` passes. `path(name)` maps a name to a file.
- A job with `steps: []` renders nothing. That is a whole-bar `gap`: the carve alone is the effect.

### 2. Cache: `key`

The renders depend only on the stem file and `key`, which is the canonical JSON of the job version plus its steps.
- Store them under `sha256(stemContentHash + '\n' + key)`.
- The same treatment recurring renders once: a linked copy, or a repeat on the same loop bar.
- `TREATMENT_JOB_VERSION` is inside every key.

### 3. Place: `clips`

Each clip plays its `source` output from the file's first frame:
- at `job.startFrame + clip.offsetFrames`;
- for `clip.lengthFrames` frames;
- at linear `clip.gain`.

**Overlaps.** Clips may overlap (a crash wash's echo taps). They sum, as the compiler's mix does.

**Envelopes.** `envelope` is the compiler's envelope, in frames from the clip start: linear between points, holding after the last. Every treatment envelope is a 5 ms de-click ramp, so `fadeInFrames` / `fadeOutFrames` give the same ramps as clip fades.

**Gain.** `clip.gain` already includes the lane's level in that block (`ContractTreatment.gain_db`, the variant's layer gain): a treatment plays at its lane's level.
- It leaves out only the stem's mix gain, which the track fader supplies.
- If the host applies lane gain as a volume curve on the layer's track, that curve must NOT also apply to these clips: it would count the lane gain twice. Two ways to avoid that:
  - place the clips on a companion track that has the layer's fader, pan and bus, but not its lane curve;
  - or hold the curve at 0 dB over each job's span.

**Block edges.** Clips never pass their block's end; the compiler's block mix cuts them there, and so do jobs.

## Parity

`src/arrangement/__tests__/treatments.test.ts` takes every job made under `frames: 'compiler'` and compares it with the compiler's plan, one treatment at a time. Steps must be equal, landing frames equal, envelopes equal, and gains equal to 6 places with the stem gain applied. The goldens are:
- `fixtures/geometry/*.compiler.json` (`treatments` key): the brain's own fills and impacts in the cycle fixtures;
- sas-gateway's kitchen-sink input, which has every type, 6/8 and 7/8 blocks, and a riser on a blend, at two tempos;
- `fixtures/literal/treatments`: every type placed by hand, lowered, at 113 BPM / 44.1 kHz.

`fixtures/geometry/compile_goldens.py` regenerates them. `--check` shows which goldens a compiler change would move; `--only=` rewrites just those.
