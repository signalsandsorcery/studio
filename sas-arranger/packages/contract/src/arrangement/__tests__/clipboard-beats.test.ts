/**
 * Region edits at beat resolution (S-373): trim either edge, split, join,
 * copy, paste and delete on the beat grid (eighths in 6/8). Every edit is the
 * lane's ordinary ops plus one set_layer_sub_bar; bar-aligned edits (the
 * other clipboard suites) never emit one.
 */
import { describe, expect, it } from 'vitest';

import { applyOps } from '../apply';
import {
  clipEdgeLimits,
  clipEdgeOps,
  clipRegion,
  clipStarts,
  copyRegion,
  deleteRegionOps,
  joinOps,
  layerCells,
  pasteRegionOps,
  splitOps,
  type RegionClipboardV2,
} from '../clipboard';
import { lowerLiteral } from '../lower';
import { seedOps } from '../seed';
import { asArrangementId, asSceneId, asTrackId, asVariantId, type ArrangementDoc, type Op, type SceneCatalog } from '../types';
import { CATALOG, CATALOG_68 } from './scenarios';

const T = asTrackId;
const V = (n: number) => asVariantId(`arr-cb:v${n}`);

function docOf(scenes: string[], edits: Op[] = [], catalog: SceneCatalog = CATALOG): ArrangementDoc {
  const seeded = applyOps(null, seedOps(catalog, scenes.map(asSceneId), { arrangementId: asArrangementId('arr-cb'), projectId: 'p', name: 'cb' }), { catalog });
  const result = applyOps(seeded.doc, edits, { catalog });
  if (result.dropped.length > 0 || !result.doc) throw new Error(JSON.stringify(result.dropped));
  return result.doc;
}

/** Apply ops; check their undo is exact; return the doc after. */
function apply(doc: ArrangementDoc, ops: Op[], catalog: SceneCatalog = CATALOG): ArrangementDoc {
  const result = applyOps(doc, ops, { catalog });
  expect(result.dropped).toEqual([]);
  expect(applyOps(result.doc, result.inverse, { catalog }).doc).toEqual(doc);
  return result.doc!;
}

/** The phase each beat of a lane plays (null = silent). */
const beats = (doc: ArrangementDoc, trackId: string, catalog: SceneCatalog = CATALOG) => layerCells(doc, catalog, T(trackId)).map((c) => (c.on ? c.phaseBeats : null));

const opNames = (ops: Op[]) => ops.map((o) => o.op);

describe('trim and extend a clip edge to a beat', () => {
  it("trim the end to 8.2: the covering mask stays, bar 8 plays its first two beats; the lowering stops 2 qn early", () => {
    const doc = docOf(['sc_b']);
    const edit = clipEdgeOps(doc, CATALOG, { trackId: T('t_b_lead'), bar: 1, edge: 'end', toBar: 8, toBeat: 2 });
    expect(edit.label).toBe('Trim lead1 to end at 8.2');
    expect(opNames(edit.ops)).toEqual(['set_layer_sub_bar']);
    expect(edit.span).toEqual({ trackId: 't_b_lead', fromBar: 1, toBar: 8, toBeat: 2 });
    const after = apply(doc, edit.ops);
    expect(after.variants[V(1)].layers[T('t_b_lead')].subBar).toEqual({ play: { '8': '1100' } });
    const [lane] = lowerLiteral(after, CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_b_lead');
    expect([lane.enter_bar, lane.exit_bar, lane.exit_inset_beats]).toEqual([1, undefined, 2]);
  });

  it('extend a start out to 2.3: the gained beats REVEAL the source before it (loop beats 6, 7), the rest unchanged', () => {
    const doc = docOf(['sc_b'], [{ op: 'set_layer_play', variantId: V(1), trackId: T('t_b_lead'), play: { mask: '00111111' } }]);
    const edit = clipEdgeOps(doc, CATALOG, { trackId: T('t_b_lead'), bar: 3, edge: 'start', toBar: 2, toBeat: 3 });
    expect(edit.label).toBe('Extend lead1 to start at 2.3');
    const after = apply(doc, edit.ops);
    expect(beats(after, 't_b_lead').slice(0, 12)).toEqual([null, null, null, null, null, null, 6, 7, 8, 9, 10, 11]);
    expect(after.variants[V(1)].layers[T('t_b_lead')].play).toEqual({ mask: '01111111' });
  });

  it('the limits come in beats too; a beat trim keeps at least 1 beat', () => {
    const doc = docOf(['sc_b'], [{ op: 'set_layer_play', variantId: V(1), trackId: T('t_b_lead'), play: { mask: '00111100' } }]);
    const limits = clipEdgeLimits(doc, CATALOG, T('t_b_lead'), 4, 'end')!;
    expect(limits.beats).toEqual({ at: { bar: 6, beat: 4 }, extendTo: { bar: 8, beat: 4 }, trimTo: { bar: 3, beat: 1 } });
    const tiny = clipEdgeOps(doc, CATALOG, { trackId: T('t_b_lead'), bar: 4, edge: 'end', toBar: 1, toBeat: 1 });
    expect(tiny.notes).toEqual(['a clip keeps at least 1 beat']);
    expect(tiny.span).toEqual({ trackId: 't_b_lead', fromBar: 3, toBar: 3, toBeat: 1 });
  });

  it('a treatment stays on a bar that is only partly trimmed (it plays its whole bar), and goes with a bar trimmed whole', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_treatment', variantId: V(1), trackId: T('t_b_lead'), treatment: { id: 'a', type: 'stutter', bar: 7 } },
      { op: 'set_treatment', variantId: V(1), trackId: T('t_b_lead'), treatment: { id: 'b', type: 'stutter', bar: 8 } },
    ]);
    const edit = clipEdgeOps(doc, CATALOG, { trackId: T('t_b_lead'), bar: 1, edge: 'end', toBar: 7, toBeat: 2 });
    const after = apply(doc, edit.ops);
    expect(after.variants[V(1)].layers[T('t_b_lead')].treatments?.map((t) => t.id)).toEqual(['a']);
  });

  it('6/8: an edge lands on an eighth', () => {
    const doc = docOf(['sc_d'], [], CATALOG_68);
    const edit = clipEdgeOps(doc, CATALOG_68, { trackId: T('t_d_fiddle'), bar: 1, edge: 'start', toBar: 1, toBeat: 4 });
    const after = apply(doc, edit.ops, CATALOG_68);
    expect(after.variants[asVariantId('arr-cb:v1')].layers[T('t_d_fiddle')].subBar).toEqual({ play: { '1': '000111' } });
    // Eighth 4 of bar 1 is 1.5 qn into the loop.
    expect(beats(after, 't_d_fiddle', CATALOG_68)).toEqual([null, null, null, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5]);
  });
});

describe('split and join at a beat', () => {
  it('⌘E at 3.2: a clip start off the downbeat (sub-bar split); the clip around it ends at 3.1; ⌘J joins it back', () => {
    const doc = docOf(['sc_b']);
    const split = splitOps(doc, CATALOG, [{ trackId: T('t_b_lead'), bar: 3, beat: 2 }]);
    expect(split.label).toBe('Split lead1 at 3.2');
    expect(split.ops).toEqual([{ op: 'set_layer_sub_bar', variantId: V(1), trackId: T('t_b_lead'), subBar: { splits: [{ bar: 3, atBeats: 1 }] } }]);
    const after = apply(doc, split.ops);
    expect(clipStarts(after, CATALOG, T('t_b_lead'))).toEqual([{ bar: 3, beat: 2 }]);
    expect(clipRegion(after, CATALOG, T('t_b_lead'), 1)).toEqual({ trackId: 't_b_lead', fromBar: 1, toBar: 3, toBeat: 1 });
    expect(clipRegion(after, CATALOG, T('t_b_lead'), 3, 2)).toEqual({ trackId: 't_b_lead', fromBar: 3, toBar: 8, fromBeat: 2 });
    const join = joinOps(after, CATALOG, { spans: [{ trackId: T('t_b_lead'), fromBar: 1, toBar: 8 }] });
    expect(join.ops).toEqual([{ op: 'set_layer_sub_bar', variantId: V(1), trackId: T('t_b_lead'), subBar: null }]);
    expect(apply(after, join.ops)).toEqual(doc);
  });
});

describe('copy, paste and delete beats', () => {
  it('a beat selection copies as a v2 clipboard (one cell per beat), labelled in beats', () => {
    const doc = docOf(['sc_b']);
    const clip = copyRegion(doc, CATALOG, { spans: [{ trackId: T('t_b_lead'), fromBar: 1, fromBeat: 3, toBar: 2, toBeat: 2 }] }) as RegionClipboardV2;
    expect([clip.v, clip.lengthBeats, clip.label]).toEqual([2, 4, 'lead1 (4 beats)']);
    expect(clip.lanes[0].cells.map((c) => c?.phaseBeats)).toEqual([2, 3, 4, 5]);
  });

  it('paste those beats at 6.3 on an empty lane: they play the beats they were copied from', () => {
    const doc = docOf(['sc_b'], [{ op: 'set_layer_play', variantId: V(1), trackId: T('t_b_lead'), play: 'off' }]);
    const source = docOf(['sc_b']);
    const clip = copyRegion(source, CATALOG, { spans: [{ trackId: T('t_b_lead'), fromBar: 1, fromBeat: 3, toBar: 2, toBeat: 2 }] })!;
    const paste = pasteRegionOps(doc, CATALOG, clip, 6, { newId: () => 'x', atBeat: 3 });
    expect(paste.selection.spans).toEqual([{ trackId: 't_b_lead', fromBar: 6, toBar: 7, fromBeat: 3, toBeat: 2 }]);
    const after = apply(doc, paste.ops);
    const got = beats(after, 't_b_lead');
    expect(got.slice(20, 30)).toEqual([null, null, 2, 3, 4, 5, null, null, null, null]);
    expect(after.variants[V(1)].layers[T('t_b_lead')].subBar?.play).toEqual({ '6': '0011', '7': '1100' });
  });

  it('paste beats into the middle of a playing clip: a phase change off the downbeat keeps both sides exact', () => {
    const doc = docOf(['sc_b']);
    const clip = copyRegion(doc, CATALOG, { spans: [{ trackId: T('t_b_lead'), fromBar: 1, toBar: 1, toBeat: 2 }] })!; // loop beats 0, 1
    const paste = pasteRegionOps(doc, CATALOG, clip, 4, { newId: () => 'x', atBeat: 2 });
    const after = apply(doc, paste.ops);
    const got = beats(after, 't_b_lead');
    // Bar 4 beat 1 still plays 12; beats 2–3 the pasted 0, 1; from beat 4 the lane carries on where it was (15, 16 …).
    expect(got.slice(12, 18)).toEqual([12, 0, 1, 15, 16, 17]);
    const sub = after.variants[V(1)].layers[T('t_b_lead')].subBar;
    expect(sub?.phaseSegments).toEqual([
      { fromBar: 4, atBeats: 1, offsetBeats: 0 },
      { fromBar: 4, atBeats: 3, offsetBeats: 15 },
    ]);
  });

  it('delete two beats inside a run: the bar goes partial, everything else keeps its loop beats', () => {
    const doc = docOf(['sc_b']);
    const edit = deleteRegionOps(doc, CATALOG, { spans: [{ trackId: T('t_b_lead'), fromBar: 2, fromBeat: 2, toBar: 2, toBeat: 3 }] });
    expect(edit.label).toBe('Delete lead1 (2 beats)');
    const after = apply(doc, edit.ops);
    expect(beats(after, 't_b_lead').slice(0, 10)).toEqual([0, 1, 2, 3, 4, null, null, 7, 8, 9]);
    expect(after.variants[V(1)].layers[T('t_b_lead')].subBar).toEqual({ play: { '2': '1001' } });
    // Two lanes in the lowering, both on loop phase.
    const lanes = lowerLiteral(after, CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_b_lead');
    expect(lanes.map((l) => [l.enter_bar, l.enter_inset_beats ?? 0, l.exit_bar ?? null, l.exit_inset_beats ?? 0, l.source_offset_beats])).toEqual([
      [1, 0, 3, 3, 0],
      [2, 3, null, 0, 4],
    ]);
  });

  it('deleting the rest of a partial bar turns it off whole (no sub-bar play left)', () => {
    const doc = docOf(['sc_b'], [{ op: 'set_layer_sub_bar', variantId: V(1), trackId: T('t_b_lead'), subBar: { play: { '8': '1100' } } }]);
    const edit = deleteRegionOps(doc, CATALOG, { spans: [{ trackId: T('t_b_lead'), fromBar: 8, toBar: 8, toBeat: 2 }] });
    const after = apply(doc, edit.ops);
    expect(after.variants[V(1)].layers[T('t_b_lead')]).toEqual({ play: { mask: '11111110' } });
  });
});

describe('whole bars stay whole', () => {
  it('a whole-bar selection of whole-bar content copies as v1, and bar edits emit no sub-bar op', () => {
    const doc = docOf(['sc_b']);
    expect(copyRegion(doc, CATALOG, { spans: [{ trackId: T('t_b_lead'), fromBar: 2, toBar: 3 }] })!.v).toBe(1);
    const edit = clipEdgeOps(doc, CATALOG, { trackId: T('t_b_lead'), bar: 1, edge: 'end', toBar: 6 });
    expect(opNames(edit.ops)).toEqual(['set_layer_play']);
  });

  it('whole bars of content that changes inside a bar copy as v2 (v1 would lose the partial bar)', () => {
    const doc = docOf(['sc_b'], [{ op: 'set_layer_sub_bar', variantId: V(1), trackId: T('t_b_lead'), subBar: { play: { '2': '0011' } } }]);
    expect(copyRegion(doc, CATALOG, { spans: [{ trackId: T('t_b_lead'), fromBar: 1, toBar: 3 }] })!.v).toBe(2);
  });
});
