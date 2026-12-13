/**
 * Dragging a clip's edge (S-286, Steve's D-111 / D-112): REVEAL, a DAW trim —
 * the bars a clip gains play the source continuing its own (backward before
 * its first bar, forward after its last), every bar it keeps plays exactly
 * what it played (host-anchored, a guest's run anchor, a pasted clip's phase
 * segment alike); the edge stops at its section and at the neighbouring clip
 * (abutting, never overlapping); trimming keeps at least 1 bar and takes the
 * treatments in the cut bars; whole bars; existing ops only, one undo step.
 */
import { describe, expect, it } from 'vitest';

import { applyOps } from '../apply';
import { canonicalJson } from '../canonical';
import { clipEdgeLimits, clipEdgeOps, clipRegion, copyRegion, deleteRegionOps, layerBars, layerCells, pasteRegionOps, splitOps, timelineSlots } from '../clipboard';
import { beatsPerBar } from '../subBar';
import { wrapPhase } from '../phase';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type Op, type SceneId, type TrackId, type VariantId } from '../types';
import { CATALOG, SCENARIOS } from './scenarios';

const T = (s: string) => s as TrackId;
const V = (s: string) => s as VariantId;
const S = (s: string) => s as SceneId;
const ctx = { catalog: CATALOG };
const apply = (d: ArrangementDoc, ops: Op[]): ArrangementDoc => {
  const r = applyOps(d, ops, ctx);
  expect(r.dropped).toEqual([]);
  return r.doc!;
};
/** One section of the chorus (8 bars, an 8-bar loop at 4/4: 32 beats). */
const chorus = (): ArrangementDoc => seedDoc(CATALOG, [S('sc_b')], { arrangementId: asArrangementId('arr'), projectId: 'p' });
const phases = (d: ArrangementDoc, trackId: string) => layerBars(d, CATALOG, T(trackId)).map((b) => (b.on ? b.phaseBeats : null));
/** Apply an edge edit; check its undo is exact; the doc after. */
const drag = (d: ArrangementDoc, args: { trackId: string; bar: number; edge: 'start' | 'end'; toBar: number }) => {
  const edit = clipEdgeOps(d, CATALOG, { ...args, trackId: T(args.trackId) });
  const r = applyOps(d, edit.ops, ctx);
  expect(r.dropped).toEqual([]);
  expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(d));
  return { edit, doc: r.doc! };
};

describe('Steve’s example: split an 8-bar track at bar 5, delete bars 1–4, drag the start back to bar 1', () => {
  it('bars 1–4 come back playing exactly what they did, as ONE clip again', () => {
    const original = chorus();
    const split = apply(original, splitOps(original, CATALOG, [{ trackId: T('t_b_kick'), bar: 5 }]).ops);
    const deleted = apply(split, deleteRegionOps(split, CATALOG, { spans: [{ trackId: T('t_b_kick'), fromBar: 1, toBar: 4 }] }).ops);
    expect(phases(deleted, 't_b_kick')).toEqual([null, null, null, null, 16, 20, 24, 28]);
    const { edit, doc } = drag(deleted, { trackId: 't_b_kick', bar: 6, edge: 'start', toBar: 1 });
    expect(edit.label).toBe('Extend kick2 to start at bar 1');
    expect(edit.span).toEqual({ trackId: 't_b_kick', fromBar: 1, toBar: 8 });
    expect(phases(doc, 't_b_kick')).toEqual(phases(original, 't_b_kick'));
    expect(clipRegion(doc, CATALOG, T('t_b_kick'), 1)).toEqual({ trackId: 't_b_kick', fromBar: 1, toBar: 8 });
  });
});

describe('a split left behind by erasing (Draw paints bars off, keeping the lane’s splits)', () => {
  it('extending across it makes one clip again — at either edge', () => {
    const original = chorus();
    const split = apply(original, splitOps(original, CATALOG, [{ trackId: T('t_b_kick'), bar: 5 }]).ops);
    // Erase bars 1–4 the way paint does: the play mask only; splits [5] stay.
    const left = apply(split, [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_b_kick'), play: { mask: '00001111' } }]);
    expect(left.variants[V('arr:v1')].layers[T('t_b_kick')]?.splits).toEqual([5]);
    const start = drag(left, { trackId: 't_b_kick', bar: 5, edge: 'start', toBar: 1 }).doc;
    expect(clipRegion(start, CATALOG, T('t_b_kick'), 1)).toEqual({ trackId: 't_b_kick', fromBar: 1, toBar: 8 });
    expect(start.variants[V('arr:v1')].layers[T('t_b_kick')]?.splits).toBeUndefined();
    expect(phases(start, 't_b_kick')).toEqual(phases(original, 't_b_kick'));
    // The mirror: erase bars 5–8, drag the end back out to bar 8.
    const right = apply(split, [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_b_kick'), play: { mask: '11110000' } }]);
    const end = drag(right, { trackId: 't_b_kick', bar: 1, edge: 'end', toBar: 8 }).doc;
    expect(clipRegion(end, CATALOG, T('t_b_kick'), 8)).toEqual({ trackId: 't_b_kick', fromBar: 1, toBar: 8 });
    expect(phases(end, 't_b_kick')).toEqual(phases(original, 't_b_kick'));
  });
});

describe('reveal, not stretch', () => {
  it('a pasted clip (its own phase) extends backward from ITS first bar; the clip before keeps its place and stays its own clip', () => {
    // Bars 1–2 play, then a paste of those two bars at bar 5: the pasted clip plays loop bars 1–2 again.
    const base = apply(chorus(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_b_kick'), play: { mask: '11000000' } }]);
    const clip = copyRegion(base, CATALOG, { spans: [{ trackId: T('t_b_kick'), fromBar: 1, toBar: 2 }] })!;
    const pasted = apply(base, pasteRegionOps(base, CATALOG, clip, 5, { newId: () => 'n' }).ops);
    expect(phases(pasted, 't_b_kick')).toEqual([0, 4, null, null, 0, 4, null, null]);
    expect(clipEdgeLimits(pasted, CATALOG, T('t_b_kick'), 5, 'start')).toMatchObject({ at: 5, extendTo: 3, trimTo: 6 });
    const { doc } = drag(pasted, { trackId: 't_b_kick', bar: 5, edge: 'start', toBar: 3 });
    // Bars 3–4 continue backward from the pasted clip's first bar (0): 32 − 8, 32 − 4.
    expect(phases(doc, 't_b_kick')).toEqual([0, 4, 24, 28, 0, 4, null, null]);
    // It abuts the clip before: a boundary keeps the two apart.
    expect(clipRegion(doc, CATALOG, T('t_b_kick'), 3)).toEqual({ trackId: 't_b_kick', fromBar: 3, toBar: 6 });
    expect(clipRegion(doc, CATALOG, T('t_b_kick'), 1)).toEqual({ trackId: 't_b_kick', fromBar: 1, toBar: 2 });
  });

  it('a guest run (anchored at its start): the bars it had keep their phase; the new ones lead into them', () => {
    // The verse kick (a 4-bar loop, 16 beats) visiting the chorus at bars 3–6: run-anchored, so bar 3 plays loop beat 0.
    const base = apply(chorus(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '00111100' } }]);
    expect(phases(base, 't_a_kick')).toEqual([null, null, 0, 4, 8, 12, null, null]);
    const { doc } = drag(base, { trackId: 't_a_kick', bar: 4, edge: 'start', toBar: 1 });
    expect(phases(doc, 't_a_kick')).toEqual([8, 12, 0, 4, 8, 12, null, null]);
  });

  it('the end edge extends forward, continuing the clip', () => {
    const base = apply(chorus(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_b_kick'), play: { mask: '11110000' } }]);
    const { doc, edit } = drag(base, { trackId: 't_b_kick', bar: 2, edge: 'end', toBar: 6 });
    expect(edit.label).toBe('Extend kick2 to end at bar 6');
    expect(phases(doc, 't_b_kick')).toEqual([0, 4, 8, 12, 16, 20, null, null]);
  });
});

describe('trim, limits, and nothing to do', () => {
  it('trimming in: the cut bars go silent, their treatments go, the rest is untouched', () => {
    const base = apply(chorus(), [{ op: 'set_treatment', variantId: V('arr:v1'), trackId: T('t_b_kick'), treatment: { id: 'f', type: 'fill_roll8', bar: 2 } }]);
    const { doc, edit } = drag(base, { trackId: 't_b_kick', bar: 4, edge: 'start', toBar: 3 });
    expect(edit.label).toBe('Trim kick2 to start at bar 3');
    expect(phases(doc, 't_b_kick')).toEqual([null, null, 8, 12, 16, 20, 24, 28]);
    expect(doc.variants[V('arr:v1')].layers[T('t_b_kick')]?.treatments).toBeUndefined();
  });

  it('the edge stops at its section, at the neighbouring clip, and at 1 bar — and says so', () => {
    const two = seedDoc(CATALOG, [S('sc_a'), S('sc_b')], { arrangementId: asArrangementId('arr'), projectId: 'p' });
    // The chorus kick starts at its section's start (bar 5): it can't reach into the verse.
    const atSection = clipEdgeOps(two, CATALOG, { trackId: T('t_b_kick'), bar: 6, edge: 'start', toBar: 1 });
    expect([atSection.ops, atSection.notes]).toEqual([[], ['stopped at the start of its section']]);
    // Past the clip's other end: 1 bar left.
    const tiny = drag(chorus(), { trackId: 't_b_kick', bar: 2, edge: 'start', toBar: 99 });
    expect([tiny.edit.notes, tiny.edit.span]).toEqual([['a clip keeps at least 1 bar'], { trackId: 't_b_kick', fromBar: 8, toBar: 8 }]);
    // Towards a neighbouring clip: it stops beside it.
    const gap = apply(chorus(), [{ op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_b_kick'), play: { mask: '11000111' } }]);
    const stop = drag(gap, { trackId: 't_b_kick', bar: 7, edge: 'start', toBar: 1 });
    expect([stop.edit.notes, stop.edit.span]).toEqual([['stopped at the previous clip'], { trackId: 't_b_kick', fromBar: 3, toBar: 8 }]);
    const stopEnd = drag(gap, { trackId: 't_b_kick', bar: 1, edge: 'end', toBar: 8 });
    expect([stopEnd.edit.notes, stopEnd.edit.span]).toEqual([['stopped at the next clip'], { trackId: 't_b_kick', fromBar: 1, toBar: 5 }]);
    // Where it already is: nothing.
    expect(clipEdgeOps(chorus(), CATALOG, { trackId: T('t_b_kick'), bar: 3, edge: 'end', toBar: 8 })).toMatchObject({ ops: [], notes: ['already there'] });
    // No clip under the bar.
    expect(clipEdgeOps(gap, CATALOG, { trackId: T('t_b_kick'), bar: 4, edge: 'start', toBar: 1 })).toMatchObject({ ops: [], span: null });
  });
});

/** The absolute beat cells of bar `b` that a clip span covers (S-373: spans can start / end on a beat). */
function clipCellsIn(slots: ReturnType<typeof timelineSlots>, clip: { fromBar: number; toBar: number; fromBeat?: number; toBeat?: number }, b: number): number[] {
  let start = 0;
  for (const slot of slots) {
    const n = beatsPerBar(slot.scene?.meter ?? '4/4');
    if (b >= slot.startBar && b < slot.startBar + slot.lengthBars) {
      const first = b === clip.fromBar ? (clip.fromBeat ?? 1) : 1;
      const last = b === clip.toBar ? (clip.toBeat ?? n) : n;
      const at = start + (b - slot.startBar) * n;
      return Array.from({ length: last - first + 1 }, (_, k) => at + first - 1 + k);
    }
    start += slot.lengthBars * n;
  }
  return [];
}

describe('every clip of every literal scenario, both edges', () => {
  it('kept bars keep their sound, gained bars continue the clip, the clip is one clip, undo is exact', () => {
    let checked = 0;
    for (const make of SCENARIOS) {
      const scenario = make();
      if (scenario.catalog !== CATALOG) continue;
      const doc = scenario.doc;
      const slots = timelineSlots(doc, CATALOG);
      for (const track of CATALOG.tracks) {
        const before = layerBars(doc, CATALOG, track.id);
        const seen = new Set<number>();
        for (let bar = 1; bar <= before.length; bar++) {
          if (!before[bar - 1].on || seen.has(bar)) continue;
          const clip = clipRegion(doc, CATALOG, track.id, bar)!;
          for (let b = clip.fromBar; b <= clip.toBar; b++) seen.add(b);
          for (const edge of ['start', 'end'] as const) {
            const limits = clipEdgeLimits(doc, CATALOG, track.id, bar, edge)!;
            for (const toBar of new Set([limits.extendTo, limits.trimTo, limits.at - 1, limits.at + 1])) {
              const edit = clipEdgeOps(doc, CATALOG, { trackId: track.id, bar, edge, toBar });
              const r = applyOps(doc, edit.ops, ctx);
              expect(r.dropped).toEqual([]);
              expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(doc));
              if (edit.ops.length === 0) continue;
              const after = layerBars(r.doc!, CATALOG, track.id);
              const span = edit.span!;
              const slot = slots.find((s) => s.startBar <= span.fromBar && span.fromBar < s.startBar + s.lengthBars)!;
              const loop = (CATALOG.scenes.find((sc) => sc.id === track.homeSceneId)!.loopBars) * slot.qpb;
              for (let b = slot.startBar; b < slot.startBar + slot.lengthBars; b++) {
                const was = before[b - 1];
                const now = after[b - 1];
                const inClip = b >= span.fromBar && b <= span.toBar;
                if (inClip && b >= clip.fromBar && b <= clip.toBar) expect([b, now.phaseBeats]).toEqual([b, was.phaseBeats]);
                else if (inClip && b < clip.fromBar)
                  expect(Math.abs(wrapPhase(now.phaseBeats! - (before[clip.fromBar - 1].phaseBeats! - (clip.fromBar - b) * slot.qpb), loop)) % loop).toBeLessThan(1e-6);
                else if (inClip && b > clip.toBar)
                  expect(Math.abs(wrapPhase(now.phaseBeats! - (before[clip.toBar - 1].phaseBeats! + (b - clip.toBar) * slot.qpb), loop)) % loop).toBeLessThan(1e-6);
                else if (b >= clip.fromBar && b <= clip.toBar) {
                  // Trimmed: every beat of it the old clip played is silent now (S-373: a bar can be shared with the next clip,
                  // one ending after a beat and the other starting later in it — that clip's beats still play).
                  const cells = layerCells(r.doc!, CATALOG, track.id);
                  for (const c of clipCellsIn(slots, clip, b)) expect([b, c, cells[c].on]).toEqual([b, c, false]);
                }
                else expect([b, now.on, now.phaseBeats]).toEqual([b, was.on, was.phaseBeats]); // the rest of the section
              }
              // The clip found again at its first beat (S-373: a bar can hold the end of one clip and the start of the next).
              expect(clipRegion(r.doc!, CATALOG, track.id, span.fromBar, span.fromBeat)).toEqual(span);
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(100);
  });
});
