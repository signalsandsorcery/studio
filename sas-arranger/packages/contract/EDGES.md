# Exact run edges (S-063c)

This covers how a layer's runs start and stop, rendered exactly on the desktop instead of approximated. The consumers are the desktop engine's windowed layer renders (S-063c) and sas-app's arrangement planner (S-063b).

The authority is the code: `src/arrangement/edges.ts`, plus the `GeometryRun` edge fields and `EdgeRender` in `src/arrangement/types.ts`. The golden is `fixtures/literal/edges/exact.json`, asserted by `edges.test.ts`.

## J14, and what it approximates

A lane run plays its stem's renders: COLD (from silence at loop beat 0), CYCLIC (steady state), and TAIL (the decay after a loop end). J14 has two approximations:
- **Mid-loop entry.** A run starting mid-loop reads `cold[offset…]`. Notes from the bars BEFORE the entry were rendered too, so their decay rings in as ghost tails.
- **Mid-pass exit.** A run stopping mid-pass is hard-cut with a de-click. Its decay and its effects' tail are chopped.

J14 stays the default: `planGeometry(…)` with no options. The cloud compiler keeps it too, so cloud previews still approximate.

## Opting in

```ts
const geometry = planGeometry(lowerLiteral(doc, catalog), catalog, { bpm, sampleRate }, { edges: 'exact' });
geometry.edgeRenders // every windowed render the runs need, once each
```

- **Additive.** Reads, passes and frames are identical to the default: only the lane runs' edge marks change, and `edgeRenders` appears.
- **Ignored for the cloud.** Under `frames: 'compiler'` (the cloud render), `edges` is ignored.
- **Version.** CONTRACT_VERSION is unchanged: ops and lowering are untouched.

## The marks (lane runs)

| Field | Values |
|---|---|
| `entry` | **`'cold'`**: starts from silence at loop beat 0; the cold sidecar is exact there. **`'entry'`**: starts from silence at `entryLoopBeat` ≠ 0; plays the ENTRY render `entryKey`. **`'cyclic'`**: carries on the previous block's run of the same stem (`continues`). |
| `coldEndBeat` / `coldEndFrame` | The end of the from-silence segment, for `'cold'` and `'entry'`: the first pass seam, clamped to the run end. After it: CYCLIC for `'cold'`; for `'entry'`, a COLD pass with the entry tail, then CYCLIC (see Segments). |
| `exit` | **`'tail'`**: ends on a pass seam; plays the tail sidecar from `endFrame`. **`'exitTail'`**: ends mid-pass at `exitLoopBeat`; plays the EXIT render `exitKey` from `endFrame`, which may overlap the track's next run (they sum). **`'continue'`**: the next block carries it on. **`'cut'`**: only where nothing is left to render (below). |

**After an entry.** An `'entry'` run does not go CYCLIC at its first seam:
- CYCLIC assumes the previous pass was full.
- After an entry it wasn't, so CYCLIC would wrap in tails of notes from before the entry.

The exact sequence is:
1. The ENTRY window, from the run start to the first seam.
2. The next full pass plays **COLD**, with the ENTRY render's own **tail** summed over it. That tail is the decay of the in-window notes, read from the same render past its window.
3. **CYCLIC** only from the following seam.

If the run ends before that pass completes, the usual exit rules apply, and the entry tail still rings.

**One pass, its own tail.** The TAIL sidecar is the STEADY-STATE decay (S-088): it carries the tails of earlier passes too. A run that is ONE pass from silence, ending on its seam, decays as that pass's own tail instead: the ENTRY render named by `tailKey`, read past its window. Its exit mark stays `'tail'`. There are two such runs:
- **An entry-only window.** `tailKey` = its `entryKey`.
- **One full pass from loop beat 0.** `tailKey` names an `entry` render at loop beat 0, deduplicated like the others. COLD itself is unchanged, since it equals that render's window.

A run of two or more passes ending on a seam keeps the steady-state TAIL. `fixtures/literal/one-pass` pins both.

**Inside one pass, a span.** Take a run that starts from silence (`'cold'` at 0, or `'entry'` at beat *e*) AND stops mid-pass (`'exitTail'`) without crossing a seam, for example a layer painted on bars 3–6 of an 8-bar loop. It plays ONE `'span'` render, named by `spanKey`: a single pass from silence over [start, exit), whose decay past the exit is its tail.
- The steady-state EXIT render would assume earlier passes, so the span replaces it.
- Such a run needs no entry or exit render: its `entryKey` and `exitKey` are absent.
- Its marks still say `'cold'`/`'entry'` and `'exitTail'`, with their loop beats.
- An exit in a LATER pass keeps the steady-state exit render.

`fixtures/literal/span` pins this.

**Phase jumps.** A home run whose instance isn't a whole number of loops re-anchors at the next instance of its scene. J14 spliced it (`continue` → `cyclic`, with a de-click on each side). Exact edges make it EXIT at its phase (`'exitTail'`, or `'tail'` on a seam) and ENTER fresh (`'cold'` or `'entry'`, no `continues`). That is what the layer would really do: the old notes decay, and the loop restarts from silence. Its frames follow (S-370): the entering run's `sourceOffsetFrames` and seams come from its own phase, and the exiting run ends like any free end. Before, they kept J15's carried-on phase, and a span after a jump to a nonzero phase (a pasted run) read its tail from before 0.

**Beat-resolution regions (S-373, contract 0.12.0).** A lane can start or stop on a beat inside a bar (`LayerLane.subBar`; lowered as covering bars plus `enter_inset_beats` / `exit_inset_beats`). Nothing new for the edges: a run starting mid-bar ENTERS at its loop beat (an `'entry'` render there, or a span), one stopping mid-bar EXITS at its loop beat (`'exitTail'`). A run never carries on across a section boundary it doesn't reach exactly, so a mid-bar end before a boundary means the next section's run enters fresh. `fixtures/literal/beats` and `beats-6-8` pin this.

**Per-clip fades and level (S-381, contract 0.13.0).** A clip's own fade at a clip edge inside the audio (a split, a section boundary played through), or a change of level there, lowers as two butt-joined lanes, the second's `source_offset_beats` carrying the phase on. To the edges that is an ordinary run end and run start (an `'exitTail'` and an `'entry'` there), exactly as if silence had cut it. `fixtures/literal/clip-fades` and `clip-gains` pin this.

**Phase segments (S-098).** A lane's `phaseSegments` put a phase change INSIDE a section: a paste of bars 1–2 over bars 7–8 of the same verse. The lowering splits the run at the segment's bar into two lanes, and records a phase jump. Exact edges treat it like any other jump: the first part EXITS at its phase and the second ENTERS at its new loop position. Under J14 it's a cut and a de-click. A segment that continues the run doesn't split it. `fixtures/literal/phase-segments` pins this.

**When `'cut'` remains:**
- The catalog says the host can't render the layer at all (`CatalogTrack.edgeRenders: false`). That layer keeps J14's marks entirely.
- The run fades out to silence (its envelope ends at 0). Nothing is left to ring, so no render is needed.

**Audio layers (`edgeRenders: 'exit-only'`).** A recording, such as a Loops or stems track, can't start from silence mid-sound, so an entry or span window would be no better than J14. Its stop, though, IS exact: the recording up to the exit, then its insert-FX tail decaying. So an exit-only layer:
- keeps J14's entries: a mid-loop start is `'cold'`, reading `cold[offset…]`, with no entry render;
- gets `'exitTail'` exit renders for its mid-pass stops, phase jumps included;
- never gets a span: a run inside one pass is a J14 entry plus an exit render;
- never gets an own-tail render: a single pass ending on its seam keeps the tail sidecar.

`fixtures/literal/exit-only` pins this.

## Segments: placing a run

Under exact edges every lane run carries `segments`, the renders that play it, in order. They are the source of truth for placement; the marks summarise them. Each segment is `{source, key?, startBeat/startFrame, endBeat/endFrame (absent: the render plays out), sourceOffsetBeats/Frames, loops?}`.

| `source` | What plays |
|---|---|
| `'entry'` | The ENTRY render `key`. Its window runs from the run start; its tail is the same file read from `sourceOffset`, starting at the seam and playing out. `sourceOffset` is the render's window length (`loopFrames − loopFrame` frames). |
| `'cold'` | The stem's cold render: a pass from silence. It plays after an entry, or as a run's first pass at loop beat 0. A layer without edge renders reads `cold[offset…]` here, as J14 does. |
| `'cyclic'` | The steady-state loop from `sourceOffset`, `loops` (it wraps at the loop end). It only ever follows a full pass, or carries on the previous block's run. |
| `'tail'` / `'exit'` | At the run end: the steady-state tail sidecar (on a seam), or the EXIT render `key` (mid-pass), played out. An exit render can be 0 frames. A single pass from silence decays as an `'entry'` segment instead: its own tail (`tailKey`). |
| `'span'` | The SPAN render `key`, for a run that starts and stops inside one pass. Its window runs from the run start to the exit; then the same file, read from its window's length (`toFrame − loopFrame`), is its own decay, played out. |

Segments may overlap, for example an entry tail under the cold pass, or an exit tail under the next run. They sum.

For example, a bass entering at bar 3 of a 4-bar loop, for 10 bars (`fixtures/literal/entry-passes`):

```
entry  [8, 16)  window
cold   [16, 32)             + entry [16, …) tail (render offset 8)
cyclic [32, 48)  loops
tail   [48, …)
```

## The renders (`EdgeRender`)

```ts
{ kind: 'entry' | 'exit' | 'span', stemRef, trackId, sceneId,
  loopBeat,              // quarter notes, in [0, loopBeats); exact beats (6 decimals); an entry at 0 only for its tail
  toBeat, toFrame,       // span only: where its window ends (loop-local), and jsRound(toBeat × fpb)
  loopBeats,             // the stem's loop
  loopFrame, loopFrames, // J15: jsRound(loopBeat × fpb) mod N, and N
  uses,                  // how many runs play it
  key }                  // canonical JSON {kind, loopBeat, toBeat (span), v}
```

**`'entry'`** is the layer over `[loopBeat, loopBeats)` of its loop, from silence: no notes before `loopBeat`, and effects starting clean. It is rendered WITH its tail (`withTail: true`), the decay of just those notes past the loop end.
- Its window is `loopFrames − loopFrame` frames.
- The window plays from a run's `startFrame` to its first seam, and the tail rings on from there.

**`'exit'`** is a steady-state pass with every note at or after `loopBeat` removed, kept from `loopBeat` until it decays.
- Play it from the run's `endFrame`.

**Cache.** Store renders under `sha256(stemRecipeHash + '\n' + key)`. The key never names the stem.
- `EDGE_RENDER_VERSION` is in every key. Version 2 added the tail to entry renders.
- Linked copies, and repeats that enter or exit at the same loop beat, share one render.
- A cross-meter guest's off-grid phase gets its own render.

**Loop beats are exact, not bar-quantised.** Masks are per bar of the HOST scene, so a home lane's edges fall on its own bar grid. A guest in another meter can stop mid-bar of its own loop, and that beat is what is rendered.

## The engine's render

An `EdgeRender` maps one to one onto the engine's `scene.renderOnly` layer cut (S-063c engine):

| EdgeRender | Engine layer cut |
|---|---|
| `{kind: 'entry', loopBeat}` | `layerCut: {kind: 'entry', beat: loopBeat, withTail: true}` |
| `{kind: 'exit', loopBeat}` | `layerCut: {kind: 'exit', beat: loopBeat, …}` |
| `{kind: 'span', loopBeat, toBeat}` | `layerCut: {kind: 'entry', beat: loopBeat, toBeat, withTail: true}`: an entry with a window end |

The result's `cut {startFrame, endFrame, frames, loopFrames, sampleRate, bpm}` reports what was rendered. An entry's window is `loopFrames − jsRound(loopBeat × fpb)` frames; what follows is its tail.
