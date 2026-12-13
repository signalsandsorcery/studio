# Wave edits: fade shapes and gain envelopes (S-102, contract 0.6.0)

> Since contract 0.13.0 (S-381) the wave edit view edits ONE CLIP: its fade lengths and shapes are
> that clip's own (`LayerLane.clips`, written by `clipEditOps` as `set_clip_fade`); the lane's
> `fadeInCurve` / `fadeOutCurve` below stay the default for clips without their own. The gain
> envelope is still the variant's.

This covers the per-lane fade shapes and gain envelopes that the wave edit view writes. The consumers are:
- the desktop engine's lane stage, which takes arbitrary envelope points;
- sas-app's arrangement planner;
- the cloud compiler (sas-gateway S-103).

The authority is the code:
- `LayerLane.fadeInCurve` / `fadeOutCurve` / `gainEnvelope` and the ops, in `src/arrangement/types.ts` and `apply.ts`;
- the lowering, in `lower.ts`;
- `runEnvelope` and the run model, in `geometry.ts`.

`fixtures/literal/wave-edits` pins it, and the compiler parity tests assert it read for read, envelope point for envelope point, and clip for clip.

## The document

| Field | Meaning |
|---|---|
| `fadeInCurve` / `fadeOutCurve` | `'equalPower'` (absent: the default, today's), `'linear'`, `'exponential'`, `'sCurve'`. A name this contract doesn't know, written by a newer peer, is kept and plays equal-power. |
| `gainEnvelope` | `[{beat, db}]`: variant-local quarter notes, strictly increasing, dB in −24…+24, at most 256 points. It sits on top of `gainDb`, is linear in dB between points, and holds its first and last values beyond them. It belongs to the variant: linked copies share it, and it applies wherever the lane plays in that variant. Points past the variant's end are inert. |

Two ops set these fields. Both have exact inverses.
- `set_layer_fade` gains `fadeInCurve?` / `fadeOutCurve?`. Absent leaves a shape unchanged; null resets it to the default.
- `set_layer_gain_envelope {variantId, trackId, points | null}` replaces the whole list; null or `[]` clears it.

## The shapes

Each shape gives the gain at t ∈ [0, 1] of the fade, sampled at the usual 17 breakpoints (k/16, gain rounded to 6 dp):

| Shape | In | Out |
|---|---|---|
| equalPower | sin(tπ/2) | cos(tπ/2) |
| linear | t | 1 − t |
| exponential | t³ | (1 − t)³ |
| sCurve | (1 − cos tπ)/2 | (1 + cos tπ)/2 |

`fadeShapeGain(t, shape, kind)` and `fadeCurve(kind, start, end, shape)` give these shapes. `equalPowerFade` is unchanged.

## Lowering

`SectionLane` gains three optional fields. Old documents lower byte-identically.
- **`fade_in_curve` / `fade_out_curve`:** present only when the shape isn't equal-power and that fade is > 0.
- **`gain_points`:** block beats and dB, clipped to the lane's span. There's a point at its start, one at its end, and every point strictly between.

## The run model (compiler.py `_run_envelope`, J22)

A lane is on the RUN model iff either:
- it has `gain_points`; or
- it has a fade AND a treatment of its stem whose `bar` falls in [enter_bar, audible_end].

Every other lane keeps the per-span fades, byte-identical.

On the run model, the lane has ONE envelope over its run [enter_bar, audible_end]. Its breakpoints are:
- the run's start and end;
- its fades' breakpoints, each clamped to the run. Fade-in points at or past the fade-out's start are dropped.
- its gain points;
- k/16 of every changing dB segment. The mix is linear in gain between breakpoints, so this keeps a ramp within about 0.2 dB of dB-linear.

Each breakpoint's value is fade × 10^(dB/20), rounded to 6 dp.

Under `frames: 'compiler'` all of this is in block frames, rounded as the compiler rounds: `jsRound(qn × fpq)` for the run's bounds, fade lengths and gain points, and `jsRound(start + t × (end − start))` for curve points. Under J15 it's in beats, and frames come from the beats.

The envelope then applies three ways:
- **Plain reads.** Each read carries the envelope's slice over its own extent: the value at both ends, plus every breakpoint strictly between. A GeometryRun's `envelope` is the union of its passes' slices.
- **Treatments.** A treatment whose bar lies inside such a run plays at the run's level. Each of its inputs (job clips) becomes its own envelope × the run's slice over the bars it covers, sampled at the union of breakpoints:
  - a loop covers its range;
  - a sweep covers `params.bars`;
  - anything else covers its bar.

  Clip fades no longer describe the result, so `fadeInFrames` / `fadeOutFrames` are dropped.
- **Loop repeats.** Each bar-loop repeat carries the slice over the loop's range.

A J14 tail at the run's end rings on at the envelope's last value, held.

## The editor (arranger-ui)

- **The lanes.** They draw each fade in its own shape, and the gain envelope as a line: +12 dB at the top of the row, −24 dB at the bottom.
- **The wave edit view.** Double-click a run, or choose "Edit fades & gain…" from its right-click menu. It's a drawer under the timeline that shows that run:
  - its waveform in detail, through the whole envelope;
  - its fade handles, and a shape selector for each fade;
  - the envelope's points: click adds, drag moves (never past a neighbour), Delete removes. Points snap to 1/16 beat; Alt places them freely.
  - a dB readout, Reset, and the playhead.
- **One gesture, one op.** Each gesture emits one op, labelled like "Gain envelope kick1: 3 points", "Fade out shape kick1: S-curve" or "Reset kick1 envelope". Undo is the host's op log.
