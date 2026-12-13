/**
 * Clips (S-117, D-054, contract 0.7.0): user-visible clip boundaries inside a
 * continuous run — LayerLane.splits — so a duplicated stretch stays its own
 * selectable, deletable block. Pure editing structure: the render stays one
 * per continuous run (lowering and geometry byte-identical with splits).
 */
import { describe, expect, it } from 'vitest';

import { applyOps } from '../apply';
import { canonicalJson } from '../canonical';
import { clipBoundaries, clipRegion, copyRegion, deleteRegionOps, joinOps, layerBars, pasteRegionOps, splitOps } from '../clipboard';
import { planGeometry } from '../geometry';
import { lowerLiteral } from '../lower';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type InstanceId, type Op, type TrackId, type VariantId } from '../types';
import { CATALOG, CATALOG_FX, SCENARIOS } from './scenarios';

const V = (s: string) => s as VariantId;
const T = (s: string) => s as TrackId;
const I = (s: string) => s as InstanceId;
const ctx = { catalog: CATALOG };
const counter = () => {
  let n = 0;
  return () => `n${++n}`;
};
const apply = (d: ArrangementDoc, ops: Op[]): ArrangementDoc => {
  const r = applyOps(d, ops, ctx);
  expect(r.dropped).toEqual([]);
  return r.doc!;
};
const seeded = (order: string[]): ArrangementDoc =>
  seedDoc(CATALOG, order as never, { arrangementId: asArrangementId('arr'), projectId: 'p' });
const clipsOf = (d: ArrangementDoc, trackId: string): Array<[number, number]> => {
  const played = layerBars(d, CATALOG, T(trackId));
  const out: Array<[number, number]> = [];
  for (let bar = 1; bar <= played.length; bar++) {
    if (!played[bar - 1].on) continue;
    const c = clipRegion(d, CATALOG, T(trackId), bar)!;
    if (!out.some(([a]) => a === c.fromBar)) out.push([c.fromBar, c.toBar]);
  }
  return out;
};

describe("Steve's case (D-054): a 16-bar run, duplicated after itself", () => {
  // A 32-bar verse; the kick plays its first 16 bars (A).
  const start = (): ArrangementDoc =>
    apply(seeded(['sc_a']), [
      { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 32 },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '1'.repeat(16) + '0'.repeat(16) } },
    ]);

  it('duplicate A → B is its own clip; click B selects only B; delete B → A remains; undo → B and its boundary back', () => {
    const d = start();
    const a = clipRegion(d, CATALOG, T('t_a_kick'), 5)!;
    expect(a).toEqual({ trackId: 't_a_kick', fromBar: 1, toBar: 16 });
    const dup = pasteRegionOps(d, CATALOG, copyRegion(d, CATALOG, { spans: [a] })!, 17, { newId: counter() });
    expect(dup.ops.at(-1)).toEqual({ op: 'set_layer_splits', variantId: 'arr:v1', trackId: 't_a_kick', splits: [17] }); // same batch: one undo
    const withB = apply(d, dup.ops);
    expect(clipsOf(withB, 't_a_kick')).toEqual([
      [1, 16],
      [17, 32],
    ]);
    // One render all the same: the lowering is one continuous lane, as without the boundary.
    expect(lowerLiteral(withB, CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_a_kick')).toHaveLength(1);
    // Click B, Delete: exactly its bars go, A stays, the boundary goes with B.
    const b = clipRegion(withB, CATALOG, T('t_a_kick'), 20)!;
    expect(b).toEqual({ trackId: 't_a_kick', fromBar: 17, toBar: 32 });
    const del = deleteRegionOps(withB, CATALOG, { spans: [b] });
    const r = applyOps(withB, del.ops, ctx);
    expect(clipsOf(r.doc!, 't_a_kick')).toEqual([[1, 16]]);
    expect(r.doc!.variants[V('arr:v1')].layers[T('t_a_kick')]!.splits).toBeUndefined();
    // Undo: B and its boundary are back, exactly.
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(withB));
  });

  it('duplicated into the NEXT section: the section start is the clip edge — no split needed (S-120)', () => {
    const d = apply(seeded(['sc_a', 'sc_a']), [
      { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 16 },
      { op: 'set_variant_length', variantId: V('arr:v2'), lengthBars: 16 },
      { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: 'off' },
    ]);
    const a = clipRegion(d, CATALOG, T('t_a_kick'), 3)!;
    const withB = apply(d, pasteRegionOps(d, CATALOG, copyRegion(d, CATALOG, { spans: [a] })!, 17, { newId: counter() }).ops);
    expect(withB.variants[V('arr:v2')].layers[T('t_a_kick')]?.splits).toBeUndefined(); // sections always split clips (D-055)
    expect(clipsOf(withB, 't_a_kick')).toEqual([
      [1, 16],
      [17, 32],
    ]);
  });
});

describe('split and join', () => {
  const verse16 = (): ArrangementDoc => apply(seeded(['sc_a']), [{ op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 16 }]);

  it('split at bar 9 → two clips; join over them → one again, the doc exactly as before', () => {
    const d = verse16();
    const split = splitOps(d, CATALOG, [{ trackId: T('t_a_kick'), bar: 9 }]);
    expect(split).toEqual({
      ops: [{ op: 'set_layer_splits', variantId: 'arr:v1', trackId: 't_a_kick', splits: [9] }],
      notes: [],
      label: 'Split kick1 at bar 9',
    });
    const two = apply(d, split.ops);
    expect(clipsOf(two, 't_a_kick')).toEqual([
      [1, 8],
      [9, 16],
    ]);
    const join = joinOps(two, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 16 }] });
    expect(join.label).toBe('Join kick1 clips');
    expect(canonicalJson(apply(two, join.ops))).toBe(canonicalJson(d));
  });

  it('nothing to split at a clip edge or where the lane is silent; joining nothing says so', () => {
    const d = verse16();
    expect(splitOps(d, CATALOG, [{ trackId: T('t_a_kick'), bar: 1 }]).ops).toEqual([]);
    expect(splitOps(d, CATALOG, [{ trackId: T('t_a_kick'), bar: 1 }]).notes).toEqual(['nothing to split there: pick a bar inside a clip']);
    expect(joinOps(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 16 }] }).notes).toEqual(['no clip boundaries inside the selection']);
  });

  it('paste in the middle: the pasted bars are their own clip between two', () => {
    const d = verse16();
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 2 }] })!;
    const after = apply(d, pasteRegionOps(d, CATALOG, clip, 7, { newId: counter() }).ops);
    expect(clipsOf(after, 't_a_kick')).toEqual([
      [1, 6],
      [7, 8],
      [9, 16],
    ]);
  });

  it('copy carries the clips inside it: A+B pasted elsewhere is still two clips', () => {
    const d = apply(verse16(), [
      { op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_a_kick'), splits: [5] },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '11111111' + '00000000' } },
    ]);
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 8 }] })!;
    expect(clip.lanes[0].splits).toEqual([5]);
    const after = apply(d, pasteRegionOps(d, CATALOG, clip, 9, { newId: counter() }).ops);
    expect(clipsOf(after, 't_a_kick')).toEqual([
      [1, 4],
      [5, 8],
      [9, 12],
      [13, 16],
    ]);
  });

  it('linked copies share their variant’s clips, and the edit says so', () => {
    const d = apply(verse16(), [{ op: 'duplicate_instance', sourceInstanceId: I('arr:i1'), newInstanceId: I('copy'), orderKey: 'a9', linked: true }]);
    const split = splitOps(d, CATALOG, [{ trackId: T('t_a_kick'), bar: 9 }]);
    expect(split.label).toBe('Split kick1 at bar 9 — also changes 1 linked copy');
    // Both copies split at their bar 9, and the copies' boundary is a clip edge too (sections always split clips, S-120).
    expect(clipsOf(apply(d, split.ops), 't_a_kick')).toEqual([
      [1, 8],
      [9, 16],
      [17, 24],
      [25, 32],
    ]);
  });
});

describe('set_layer_splits', () => {
  it('sorted whole bars, exact inverses; bad values are invalid', () => {
    const d = seeded(['sc_a']);
    const r = applyOps(d, [{ op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_a_kick'), splits: [3, 2] }], ctx);
    expect(r.doc!.variants[V('arr:v1')].layers[T('t_a_kick')]!.splits).toEqual([2, 3]);
    expect(r.inverse).toEqual([{ op: 'set_layer_splits', variantId: 'arr:v1', trackId: 't_a_kick', splits: null }]);
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(d));
    const bad = (splits: unknown) =>
      applyOps(d, [{ op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_a_kick'), splits } as Op], ctx).dropped[0]?.reason;
    expect([bad([0]), bad([2.5]), bad([3, 3]), bad('x')]).toEqual(['invalid', 'invalid', 'invalid', 'invalid']);
  });
});

describe('no audio effect: every scenario lowers and plans byte-identically with splits everywhere', () => {
  it.each(SCENARIOS.map((make) => make()))('$name', (s) => {
    // A boundary ADDED at every other bar of every lane of every variant (S-381: a lane's own splits stay — a
    // faded split is a real edge, so removing one is an audible edit).
    const ops: Op[] = [];
    for (const variant of Object.values(s.doc.variants)) {
      const every = [...Array(variant.lengthBars).keys()].map((k) => k + 1).filter((b) => b % 2 === 0);
      if (every.length === 0) continue;
      for (const track of s.lowerCatalog.tracks) {
        const splits = [...new Set([...(variant.layers[track.id]?.splits ?? []), ...every])].sort((a, b) => a - b);
        ops.push({ op: 'set_layer_splits', variantId: variant.id, trackId: track.id, splits });
      }
    }
    const split = applyOps(s.doc, ops, { catalog: s.lowerCatalog });
    expect(split.dropped).toEqual([]);
    expect(split.doc!.variants).not.toEqual(s.doc.variants); // teeth: the splits are there
    const plain = lowerLiteral(s.doc, s.lowerCatalog);
    const withSplits = lowerLiteral(split.doc!, s.lowerCatalog);
    expect(canonicalJson(withSplits)).toBe(canonicalJson(plain));
    const tempo = { bpm: s.bpm, sampleRate: s.sampleRate };
    for (const opts of [{}, { edges: 'exact' as const }, { carve: 'all' as const, frames: 'compiler' as const }]) {
      expect(canonicalJson(planGeometry(withSplits, s.lowerCatalog, tempo, opts))).toBe(canonicalJson(planGeometry(plain, s.lowerCatalog, tempo, opts)));
    }
    void CATALOG_FX;
  });
});

describe('boundaries only count inside continuous content', () => {
  it('a split where the lane is silent (or at a run start) is no boundary', () => {
    const d = apply(seeded(['sc_a']), [
      { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 8 },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '11001111' } },
      { op: 'set_layer_splits', variantId: V('arr:v1'), trackId: T('t_a_kick'), splits: [2, 4, 5, 7] },
    ]);
    expect([...clipBoundaries(d, CATALOG, T('t_a_kick'))].sort((a, b) => a - b)).toEqual([2, 7]);
  });
});

describe('sections always split clips (S-120, D-055)', () => {
  // The kick plays straight through the verse (8 bars) into the chorus (a guest there, 8 bars).
  const through = (): ArrangementDoc =>
    apply(seeded(['sc_a', 'sc_b']), [
      { op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 8 },
      { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: 'on' },
    ]);

  it('the chorus kick is its own clip: delete it → the verse kick stays; undo → back', () => {
    const d = through();
    expect(clipsOf(d, 't_a_kick')).toEqual([
      [1, 8],
      [9, 16],
    ]);
    const chorus = clipRegion(d, CATALOG, T('t_a_kick'), 12)!;
    expect(chorus).toEqual({ trackId: 't_a_kick', fromBar: 9, toBar: 16 });
    const r = applyOps(d, deleteRegionOps(d, CATALOG, { spans: [chorus] }).ops, ctx);
    expect(layerBars(r.doc!, CATALOG, T('t_a_kick')).map((b) => (b.on ? 1 : 0)).join('')).toBe('11111111' + '00000000');
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(d));
    // Still one continuous run to render: the lowering carries the phase across, as before.
    expect(lowerLiteral(d, CATALOG).blocks[1].lanes.find((l) => l.stem_ref === 't_a_kick')!.source_offset_beats).toBe(0);
  });

  it('Join can’t remove a section edge — it says so; a split there is nothing to add', () => {
    const d = through();
    const join = joinOps(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 1, toBar: 16 }] });
    expect([join.ops, join.notes]).toEqual([[], ['sections always split clips: clips stay separate where a section starts']]);
    expect(splitOps(d, CATALOG, [{ trackId: T('t_a_kick'), bar: 9 }]).ops).toEqual([]);
  });

  it('copying across sections pastes separate clips, even into one long section', () => {
    const d = apply(through(), [
      { op: 'insert_instance', instanceId: I('long'), orderKey: 'a9', newVariant: { variantId: V('long'), sceneId: 'sc_a' as never, lengthBars: 16, newLayers: 'off' } },
    ]);
    const clip = copyRegion(d, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 5, toBar: 12 }] })!;
    expect(clip.lanes[0].splits).toEqual([5]); // the section edge, 4 bars in
    const after = apply(d, pasteRegionOps(d, CATALOG, clip, 17, { newId: counter() }).ops);
    expect(clipsOf(after, 't_a_kick').filter(([a]) => a >= 17)).toEqual([
      [17, 20],
      [21, 24],
    ]);
  });
});
