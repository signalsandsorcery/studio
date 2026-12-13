/**
 * Fades from the run and section menus (S-100, D-049) → the exact op
 * batches: since S-381 each clip's own (set_clip_fade at the clip's start
 * point for a fade in, its end point for a fade out — never the lane, so no
 * other clip moves), at the runs' true edges, clamped, labelled "Fade out
 * kick1: 2 bars", with the linked-copy hint.
 */
import { describe, expect, it } from 'vitest';

import { buildTimelineModel, type LaneRun } from '../editor/model';
import { runFadeOps, sectionFadeOps } from '../editor/gestures';
import { applyAll, CATALOG, I, seeded, T, V } from './fixtures';

const runOf = (doc: Parameters<typeof buildTimelineModel>[0], trackId: string, index = 0): LaneRun =>
  buildTimelineModel(doc, CATALOG).runs.get(T(trackId))![index];

describe('run fades', () => {
  it('one run: its clip in its variant (the fade out at its end point), labelled with the length', () => {
    const doc = seeded();
    const model = buildTimelineModel(doc, CATALOG);
    expect(runFadeOps(model, [runOf(doc, 't_a_kick')], { out: { bars: 2 } })).toEqual({
      ops: [{ op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 5, atBeats: 0, fadeOutBeats: 8 }],
      label: 'Fade out kick1: 2 bars',
      notes: [],
    });
    expect(runFadeOps(model, [runOf(doc, 't_a_kick')], { in: { beats: 1 } }).label).toBe('Fade in kick1: 1 beat');
  });

  it('several runs: ONE batch, one op per clip; bars follow each run’s own meter', () => {
    const doc = seeded();
    const model = buildTimelineModel(doc, CATALOG);
    // a's kick (4/4) and c's bell (3/4): "1 bar" is 4 beats on one, 3 on the other.
    const edit = runFadeOps(model, [runOf(doc, 't_a_kick'), runOf(doc, 't_c_bell')], { in: { bars: 1 } });
    expect(edit.ops).toEqual([
      { op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 1, atBeats: 0, fadeInBeats: 4 },
      { op: 'set_clip_fade', variantId: 'arr:v3', trackId: 't_c_bell', bar: 1, atBeats: 0, fadeInBeats: 3 },
    ]);
    expect(edit.label).toBe('Fade in 2 layers: 1 bar');
  });

  it('a run carrying on across instances fades at its TRUE edges (first and last variant)', () => {
    const doc = seeded(['sc_a', 'sc_a']);
    const second = runOf(doc, 't_a_kick', 1); // the piece in the second a
    const edit = runFadeOps(buildTimelineModel(doc, CATALOG), [second], { in: { beats: 2 }, out: { beats: 2 } });
    expect(edit.ops).toEqual([
      { op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 1, atBeats: 0, fadeInBeats: 2 },
      { op: 'set_clip_fade', variantId: 'arr:v2', trackId: 't_a_kick', bar: 5, atBeats: 0, fadeOutBeats: 2 },
    ]);
  });

  it('clamps to the clip (and says so); removing; nothing to change', () => {
    const doc = seeded();
    const model = buildTimelineModel(doc, CATALOG);
    const clamped = runFadeOps(model, [runOf(doc, 't_a_kick')], { in: { bars: 8 } });
    expect([clamped.ops, clamped.notes]).toEqual([
      [{ op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 1, atBeats: 0, fadeInBeats: 16 }],
      ['shortened to fit the clip'],
    ]);
    const faded = applyAll(doc, [{ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 2, fadeOutBeats: 4 }]);
    const fm = buildTimelineModel(faded, CATALOG);
    // The lane's fades were its only clip's: removing both just drops them (no clip entry is needed).
    expect(runFadeOps(fm, [runOf(faded, 't_a_kick')], { in: null, out: null })).toEqual({
      ops: [{ op: 'set_layer_fade', variantId: 'arr:v1', trackId: 't_a_kick', fadeInBeats: null, fadeOutBeats: null, fadeInCurve: null, fadeOutCurve: null }],
      label: 'Remove fades kick1',
      notes: [],
    });
    expect(runFadeOps(fm, [runOf(faded, 't_a_kick')], { out: null }).label).toBe('Remove fade out kick1');
    const same = runFadeOps(fm, [runOf(faded, 't_a_kick')], { in: { beats: 2 } });
    expect([same.ops, same.notes]).toEqual([[], ['already faded like that']]);
  });

  it('a linked variant: the hint names the other copies', () => {
    const doc = applyAll(seeded(), [{ op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('copy'), orderKey: 'a9', linked: true }]);
    const edit = runFadeOps(buildTimelineModel(doc, CATALOG), [runOf(doc, 't_a_kick')], { out: { beats: 2 } });
    expect(edit.label).toBe('Fade out kick1: 2 beats — also changes 1 linked copy');
    expect(edit.notes).toEqual(['also changes 1 linked copy']);
  });
});

describe('section fades (plan §1.3: "fade out all layers" writes per-layer fades)', () => {
  it('every layer ending at the last bar fades out, as one batch', () => {
    const doc = seeded();
    const edit = sectionFadeOps(buildTimelineModel(doc, CATALOG), I('arr:i2'), 'out', { bars: 2 });
    expect(edit).toEqual({
      ops: [
        { op: 'set_clip_fade', variantId: 'arr:v2', trackId: 't_b_kick', bar: 9, atBeats: 0, fadeOutBeats: 8 },
        { op: 'set_clip_fade', variantId: 'arr:v2', trackId: 't_b_lead', bar: 9, atBeats: 0, fadeOutBeats: 8 },
        { op: 'set_clip_fade', variantId: 'arr:v2', trackId: 't_b_chords', bar: 9, atBeats: 0, fadeOutBeats: 8 },
      ],
      label: 'Fade out section chorus: 2 bars',
      notes: [],
    });
  });

  it('a layer carrying on across the boundary has no edge there: skipped, and said', () => {
    // a's kick carries on into the chorus as a guest.
    const doc = applyAll(seeded(), [{ op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: 'on' }]);
    const edit = sectionFadeOps(buildTimelineModel(doc, CATALOG), I('arr:i2'), 'in', { beats: 4 });
    expect(edit.ops.map((op) => (op.op === 'set_clip_fade' ? op.trackId : null))).toEqual(['t_b_kick', 't_b_lead', 't_b_chords']);
    expect(edit.notes).toEqual(['1 layer carries on from the previous section: no fade there']);
    // A layer that starts later in the section isn't at its first bar: untouched.
    const late = applyAll(seeded(), [{ op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_b_lead'), play: { mask: '00111111' } }]);
    expect(sectionFadeOps(buildTimelineModel(late, CATALOG), I('arr:i2'), 'in', { beats: 4 }).ops).toHaveLength(2);
  });
});

describe('clip fades from the menus (S-381): one clip only', () => {
  it('two clips on one lane with lane fades: fading the second leaves the first exactly as it plays', () => {
    const doc = applyAll(seeded(), [
      { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 16 },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '1111000011110000' } },
      { op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('t_a_kick'), fadeInBeats: 12.5, fadeOutBeats: 12.5 },
    ]);
    const model = buildTimelineModel(doc, CATALOG);
    const second = model.runs.get(T('t_a_kick'))![1];
    const edit = runFadeOps(model, [second], { out: { beats: 4 } });
    const after = buildTimelineModel(applyAll(doc, edit.ops), CATALOG);
    expect(after.clips.get(T('t_a_kick'))!.map((c) => [c.startBeat, c.fadeInBeats, c.fadeOutBeats])).toEqual([
      [0, 12.5, 12.5],
      [32, 12.5, 4],
    ]);
  });

  it('a selection inside a split run: the clips whose edges it holds fade, not the run’s other clips', () => {
    const doc = applyAll(seeded(), [{ op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_a_kick'), splits: [3] }]);
    const model = buildTimelineModel(doc, CATALOG);
    const run = model.runs.get(T('t_a_kick'))![0];
    const edit = runFadeOps(model, [run], { in: { beats: 1 } }, { within: { spans: [{ trackId: T('t_a_kick'), fromBar: 3, toBar: 4 }] } });
    expect(edit.ops).toEqual([{ op: 'set_clip_fade', variantId: 'arr:v1', trackId: 't_a_kick', bar: 3, atBeats: 0, fadeInBeats: 1 }]);
    const clips = buildTimelineModel(applyAll(doc, edit.ops), CATALOG).clips.get(T('t_a_kick'))!;
    expect(clips.map((c) => [c.startBeat, c.fadeInBeats])).toEqual([
      [0, 0],
      [8, 1],
    ]);
  });
});
