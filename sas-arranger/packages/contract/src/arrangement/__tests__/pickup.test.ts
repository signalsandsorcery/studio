/**
 * Pickup bars (S-385, contract 0.14.0; Steve: "I want to start the song on
 * bar 7 with no silence before it … I can imagine a fixed add bar button on
 * the left", then — the pickup is the song's, filled by whichever section
 * comes first — "Yes"): the arrangement's `pickupBars`, its op, and how the
 * lowering fills it from the first section's loop.
 */
import { describe, expect, it } from 'vitest';

import { exportScore } from '../../exportScore';
import { applyOps, validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import { layerCells } from '../clipboard';
import { opFieldKeys } from '../fieldKeys';
import { planGeometry } from '../geometry';
import { isPickupBlock, lowerLiteral, refillPickup, toContract } from '../lower';
import { orderedInstances } from '../order';
import { replaceDocOps } from '../replace';
import { seedOps } from '../seed';
import { wrapPhase } from '../phase';
import {
  asArrangementId,
  asSceneId,
  asTrackId,
  asVariantId,
  MAX_PICKUP_BARS,
  PICKUP_BLOCK_ID,
  type ArrangementDoc,
  type LoweredArrangement,
  type Op,
  type SceneCatalog,
} from '../types';
import type { SectionLane } from '../../types';
import { rng } from './helpers';
import { CATALOG, CATALOG_68 } from './scenarios';

const T = asTrackId;
const V = (n: number) => asVariantId(`arr-pu:v${n}`);
const ctx = { catalog: CATALOG };

function docOf(scenes: string[], edits: Op[] = [], catalog: SceneCatalog = CATALOG): ArrangementDoc {
  const seeded = applyOps(null, seedOps(catalog, scenes.map(asSceneId), { arrangementId: asArrangementId('arr-pu'), projectId: 'p', name: 'pu' }), { catalog });
  const result = applyOps(seeded.doc, edits, { catalog });
  if (result.dropped.length > 0 || !result.doc) throw new Error(JSON.stringify(result.dropped));
  return result.doc;
}

/** Apply ops; check none is dropped and the undo is exact; return the doc after. */
function apply(doc: ArrangementDoc, ops: Op[], catalog: SceneCatalog = CATALOG): ArrangementDoc {
  const result = applyOps(doc, ops, { catalog });
  expect(result.dropped).toEqual([]);
  expect(canonicalJson(applyOps(result.doc, result.inverse, { catalog }).doc)).toBe(canonicalJson(doc));
  return result.doc!;
}

const pickup = (n: number | null): Op => ({ op: 'set_pickup_bars', pickupBars: n });
const laneOf = (lanes: SectionLane[], ref: string) => lanes.find((l) => l.stem_ref === ref);

// ---------------------------------------------------------------------------
// The op
// ---------------------------------------------------------------------------

describe('set_pickup_bars', () => {
  it('sets, clears and undoes exactly; a no-op change has no undo', () => {
    const doc = docOf(['sc_b']);
    const one = apply(doc, [pickup(1)]);
    expect(one.pickupBars).toBe(1);
    const two = apply(one, [pickup(2)]);
    expect(two.pickupBars).toBe(2);
    expect(applyOps(two, [pickup(2)], ctx).inverse).toEqual([]);
    const none = apply(two, [pickup(null)]);
    expect('pickupBars' in none).toBe(false);
    expect(canonicalJson(apply(two, [pickup(0)]))).toBe(canonicalJson(doc));
  });

  it('refuses anything but a whole number from 0 to MAX_PICKUP_BARS', () => {
    const doc = docOf(['sc_b']);
    for (const bad of [-1, 1.5, MAX_PICKUP_BARS + 1, '2', true]) {
      expect(applyOps(doc, [{ op: 'set_pickup_bars', pickupBars: bad as never }], ctx).dropped).toHaveLength(1);
    }
    expect(applyOps(doc, [pickup(MAX_PICKUP_BARS)], ctx).dropped).toEqual([]);
  });

  it('a stored document is checked; an undone delete_arrangement brings the pickup back', () => {
    const doc = apply(docOf(['sc_b']), [pickup(3)]);
    expect(validateDoc(doc)).toEqual([]);
    expect(validateDoc({ ...doc, pickupBars: 0.5 })).toEqual([expect.stringContaining('pickupBars')]);
    apply(doc, [{ op: 'delete_arrangement', arrangementId: doc.id }]);
  });

  it('its own field key: it collides only with itself and whole-document ops', () => {
    expect(opFieldKeys(pickup(2))).toEqual(['arr:pickup']);
  });

  it('a version restore (replaceDocOps) brings the pickup with the timeline; keepPickup keeps ours', () => {
    const before = docOf(['sc_a', 'sc_b']);
    const after = apply(before, [pickup(2)]);
    expect(replaceDocOps(before, after)).toEqual([pickup(2)]);
    expect(replaceDocOps(after, before)).toEqual([pickup(null)]);
    expect(replaceDocOps(after, before, { keepPickup: true })).toEqual([]);
    const back = applyOps(after, replaceDocOps(after, before), ctx).doc!;
    expect(canonicalJson(back)).toBe(canonicalJson(before));
  });
});

// ---------------------------------------------------------------------------
// What plays
// ---------------------------------------------------------------------------

describe('the pickup plays the first section’s loop up to its downbeat (S-385)', () => {
  it('click 1, click 2 on an 8-bar chorus: A8 | A1 … then A7 A8 | A1 …; the chorus’s own bars stay on bar 1', () => {
    const base = lowerLiteral(docOf(['sc_b']), CATALOG);
    const one = lowerLiteral(docOf(['sc_b'], [pickup(1)]), CATALOG);
    const two = lowerLiteral(docOf(['sc_b'], [pickup(2)]), CATALOG);
    for (const [lowered, bars, offset] of [
      [one, 1, 28],
      [two, 2, 24],
    ] as const) {
      expect(lowered.pickup).toMatchObject({ bars, beats: bars * 4, instanceId: 'arr-pu:i1' });
      expect(lowered.pickup!.block).toMatchObject({ block_id: PICKUP_BLOCK_ID, kind: 'section', scene_id: 'sc_b', length_bars: bars, time_signature: '4/4' });
      expect(lowered.pickup!.block.section_handle).toBeUndefined();
      // Every chorus layer: loop beat 28 (its bar 8) or 24 (bar 7) at the song start, entering at the pickup's first bar.
      expect(lowered.pickup!.block.lanes).toEqual(
        ['t_b_kick', 't_b_lead', 't_b_chords'].map((ref) => ({ stem_ref: ref, enter_bar: 1, fade_in_beats: 0, source_offset_beats: offset }))
      );
      // The section is lowered exactly as without a pickup; only where it sits moves.
      expect(lowered.blocks).toEqual(base.blocks);
      expect(lowered.markers[0]).toEqual({ ...base.markers[0], startBeat: bars * 4 });
      expect([lowered.totalBars, lowered.totalBeats]).toEqual([8, 32 + bars * 4]);
    }
  });

  it('more pickup bars than the section’s loop wrap round it: six before a 4-bar verse play its bars 3 4 1 2 3 4', () => {
    const lowered = lowerLiteral(docOf(['sc_a'], [pickup(6)]), CATALOG);
    expect(laneOf(lowered.pickup!.block.lanes, 't_a_kick')!.source_offset_beats).toBe(8);
    expect(lowered.pickup!.block.length_bars).toBe(6);
  });

  it('a guest playing at the downbeat carries back in ITS phase: a pickup earlier than its run’s offset there', () => {
    const doc = docOf(['sc_a'], [
      { op: 'set_layer_play', variantId: V(1), trackId: T('t_b_lead'), play: 'on' },
      { op: 'set_layer_play', variantId: V(1), trackId: T('t_b_chords'), play: 'on' },
      { op: 'set_layer_phase', variantId: V(1), trackId: T('t_b_chords'), phase: null, offsetBeats: 4 },
      pickup(2),
    ]);
    const lowered = lowerLiteral(doc, CATALOG);
    // The chorus loop is 32 quarter notes: 0 − 8 → 24; 4 − 8 → 28.
    expect(laneOf(lowered.pickup!.block.lanes, 't_b_lead')!.source_offset_beats).toBe(24);
    expect(laneOf(lowered.pickup!.block.lanes, 't_b_chords')!.source_offset_beats).toBe(28);
    expect(laneOf(lowered.blocks[0].lanes, 't_b_chords')!.source_offset_beats).toBe(4);
  });

  it('a phase segment at the downbeat leads the pickup in too', () => {
    const doc = docOf(['sc_b'], [{ op: 'set_layer_phase', variantId: V(1), trackId: T('t_b_kick'), phase: null, segments: [{ fromBar: 1, offsetBeats: 12 }] }, pickup(1)]);
    expect(laneOf(lowerLiteral(doc, CATALOG).pickup!.block.lanes, 't_b_kick')!.source_offset_beats).toBe(8);
  });

  it('a layer silent at the downbeat stays silent in the pickup: off, entering later, starting inside bar 1, or a resting take', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_play', variantId: V(1), trackId: T('t_b_kick'), play: { mask: '01111111' } },
      { op: 'set_layer_play', variantId: V(1), trackId: T('t_b_lead'), play: 'off' },
      { op: 'set_layer_sub_bar', variantId: V(1), trackId: T('t_b_chords'), subBar: { play: { '1': '0011' } } },
      pickup(2),
    ]);
    expect(lowerLiteral(doc, CATALOG).pickup!.block.lanes).toEqual([]);
  });

  it('the fade-in moves to the pickup’s start with the run — no dip at the downbeat — and no longer than the pickup', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_fade', variantId: V(1), trackId: T('t_b_kick'), fadeInBeats: 2, fadeInCurve: 'sCurve' },
      { op: 'set_layer_fade', variantId: V(1), trackId: T('t_b_lead'), fadeInBeats: 12 },
      { op: 'set_clip_fade', variantId: V(1), trackId: T('t_b_chords'), bar: 1, atBeats: 0, fadeInBeats: 3 },
    ]);
    const lowered = lowerLiteral(apply(doc, [pickup(1)]), CATALOG);
    const p = lowered.pickup!.block.lanes;
    expect([laneOf(p, 't_b_kick'), laneOf(p, 't_b_lead'), laneOf(p, 't_b_chords')].map((l) => [l!.fade_in_beats, l!.fade_in_curve])).toEqual([
      [2, 'sCurve'],
      [4, undefined],
      [3, undefined],
    ]);
    for (const ref of ['t_b_kick', 't_b_lead', 't_b_chords']) {
      const lane = laneOf(lowered.blocks[0].lanes, ref)!;
      expect([lane.fade_in_beats, lane.fade_in_curve]).toEqual([0, undefined]);
    }
  });

  it('the pickup plays at the first clip’s level: lane and clip gain, scene gain, and the gain envelope’s value at the downbeat', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_gain', variantId: V(1), trackId: T('t_b_kick'), gainDb: -3 },
      { op: 'set_clip_gain', variantId: V(1), trackId: T('t_b_lead'), bar: 1, atBeats: 0, gainDb: -6 },
      { op: 'set_scene_gain', sceneId: asSceneId('sc_b'), gain: { gainDb: 2, source: 'manual' } },
      { op: 'set_layer_gain_envelope', variantId: V(1), trackId: T('t_b_chords'), points: [{ beat: 2, db: -4 }, { beat: 8, db: 0 }] },
      pickup(1),
    ]);
    const lowered = lowerLiteral(doc, CATALOG);
    const p = lowered.pickup!.block.lanes;
    expect(laneOf(p, 't_b_kick')!.gain_db).toBe(laneOf(lowered.blocks[0].lanes, 't_b_kick')!.gain_db);
    expect([laneOf(p, 't_b_kick')!.gain_db, laneOf(p, 't_b_lead')!.gain_db]).toEqual([-1, -4]);
    expect(laneOf(p, 't_b_chords')!.gain_points).toEqual([
      { beat: 0, db: -4 },
      { beat: 4, db: -4 },
    ]);
  });

  it('a missing first scene gives a silent pickup; no sections, no pickup (and nothing to export)', () => {
    const missing: SceneCatalog = { scenes: CATALOG.scenes.filter((s) => s.id !== 'sc_b'), tracks: CATALOG.tracks };
    const lowered = lowerLiteral(docOf(['sc_b', 'sc_a'], [pickup(2)]), missing);
    expect(lowered.pickup).toMatchObject({ bars: 2, beats: 8 });
    expect(lowered.pickup!.block.lanes).toEqual([]);
    expect(lowered.pickup!.block.time_signature).toBe('4/4');

    const empty = docOf(['sc_b'], [pickup(2)]);
    const cleared = apply(empty, [{ op: 'delete_instance', instanceId: orderedInstances(empty)[0].id }]);
    expect(cleared.pickupBars).toBe(2);
    const none = lowerLiteral(cleared, CATALOG);
    expect([none.pickup, none.totalBeats, none.blocks.length]).toEqual([undefined, 0, 0]);
  });
});

describe('the pickup is the song’s: whichever section comes first fills it (S-385)', () => {
  it('on an empty arrangement it waits; a section dropped in fills it, its downbeat on bar 1', () => {
    const empty = apply(docOf([]), [pickup(2)]);
    expect(lowerLiteral(empty, CATALOG).pickup).toBeUndefined();
    const filled = apply(empty, [{ op: 'insert_instance', instanceId: 'arr-pu:i9' as never, orderKey: 'a0', newVariant: { variantId: V(9), sceneId: asSceneId('sc_b') } }]);
    const lowered = lowerLiteral(filled, CATALOG);
    expect(lowered.pickup).toMatchObject({ bars: 2, instanceId: 'arr-pu:i9' });
    expect(lowered.markers[0]).toMatchObject({ startBar: 1, startBeat: 8 });
    expect(laneOf(lowered.pickup!.block.lanes, 't_b_kick')!.source_offset_beats).toBe(24);
  });

  it('reorder, replace or delete the first section: the pickup stays and refills from the new first', () => {
    const doc = docOf(['sc_a', 'sc_b'], [pickup(2)]);
    const [verse, chorus] = orderedInstances(doc);
    expect(lowerLiteral(doc, CATALOG).pickup!.block.scene_id).toBe('sc_a');
    const moved = apply(doc, [{ op: 'move_instance', instanceId: chorus.id, orderKey: 'Zz' }]);
    expect(orderedInstances(moved)[0].id).toBe(chorus.id);
    const m = lowerLiteral(moved, CATALOG);
    expect([m.pickup!.block.scene_id, m.pickup!.instanceId, laneOf(m.pickup!.block.lanes, 't_b_kick')!.source_offset_beats]).toEqual(['sc_b', chorus.id, 24]);
    const deleted = lowerLiteral(apply(doc, [{ op: 'delete_instance', instanceId: verse.id }]), CATALOG);
    expect(deleted.pickup!.block.scene_id).toBe('sc_b');
    const replaced = lowerLiteral(apply(doc, [{ op: 'set_instance_variant', instanceId: verse.id, variantId: chorus.variantId }]), CATALOG);
    expect(replaced.pickup!.block.scene_id).toBe('sc_b');
  });

  it('the first section’s own content — its cells, clips, treatments — and every bar number from 1 on never move', () => {
    const edits: Op[] = [
      { op: 'set_layer_splits', variantId: V(1), trackId: T('t_b_kick'), splits: [3, 5] },
      { op: 'set_layer_play', variantId: V(1), trackId: T('t_b_lead'), play: { mask: '00111100' } },
      { op: 'set_treatment', variantId: V(1), trackId: T('t_b_kick'), treatment: { id: 'x', type: 'stutter', bar: 4 } },
    ];
    const before = lowerLiteral(docOf(['sc_b', 'sc_a'], edits), CATALOG);
    const after = lowerLiteral(docOf(['sc_b', 'sc_a'], [...edits, pickup(3)]), CATALOG);
    expect(after.blocks.slice(1)).toEqual(before.blocks.slice(1));
    expect(after.blocks[0].treatments).toEqual(before.blocks[0].treatments);
    expect(after.markers.map((m) => m.startBar)).toEqual(before.markers.map((m) => m.startBar));
    expect(after.markers.map((m) => m.startBeat)).toEqual(before.markers.map((m) => m.startBeat + 12));
  });
});

// ---------------------------------------------------------------------------
// Downstream: the contract, geometry, the score
// ---------------------------------------------------------------------------

describe('the pickup downstream', () => {
  const doc = docOf(['sc_b', 'sc_a'], [{ op: 'set_layer_fade', variantId: V(1), trackId: T('t_b_kick'), fadeInBeats: 2 }, pickup(2)]);
  const lowered = lowerLiteral(doc, CATALOG);

  it('toContract: the pickup block first, then a block per section', () => {
    const contract = toContract(lowered, CATALOG, { bpm: 120, sampleRate: 48000, bundleHash: 'h', stems: Object.fromEntries(Object.keys(lowered.stems).map((r) => [r, { content_hash: r }])) });
    expect(contract.blocks.map((b) => b.block_id)).toEqual([PICKUP_BLOCK_ID, ...lowered.blocks.map((b) => b.block_id)]);
  });

  it('geometry: the pickup is laid out first (block −1); blocks stay paired with markers; a carried layer runs from the song start straight on into the section', () => {
    const g = planGeometry(lowered, CATALOG, { bpm: 120, sampleRate: 48000 });
    expect(g.pickup).toMatchObject({ blockId: PICKUP_BLOCK_ID, startBeat: 0, lengthBeats: 8, lengthBars: 2, startFrame: 0 });
    expect(g.blocks.map((b) => [b.blockId, b.startBeat])).toEqual(lowered.markers.map((m) => [m.blockId, m.startBeat]));
    expect(g.totalBeats).toBe(lowered.totalBeats);
    const kick = g.layers.find((l) => l.stemRef === 't_b_kick')!.runs;
    expect(kick[0]).toMatchObject({ blockId: PICKUP_BLOCK_ID, blockIndex: -1, startBeat: 0, lengthBeats: 8, sourceOffsetBeats: 24, exit: 'continue', startFrame: 0 });
    expect(kick[0].envelope!.at(-1)).toMatchObject({ beat: 2, gain: 1 }); // the 2-beat fade-in, at the song start
    expect(kick[1]).toMatchObject({ blockId: lowered.markers[0].blockId, startBeat: 8, sourceOffsetBeats: 0, continues: true });
    expect(kick[1].envelope).toBeUndefined();
    // The same audio as a contract's geometry (the cloud render's input), frames included.
    for (const frames of ['j15', 'compiler'] as const) {
      const contract = toContract(lowered, CATALOG, { bpm: 120, sampleRate: 48000, bundleHash: 'h', stems: Object.fromEntries(Object.keys(lowered.stems).map((r) => [r, { content_hash: r }])) });
      expect(planGeometry(contract, CATALOG, { bpm: 120, sampleRate: 48000 }, { frames })).toEqual(planGeometry(lowered, CATALOG, { bpm: 120, sampleRate: 48000 }, { frames }));
    }
  });

  it('the score: song bars −1 and 0 before bar 1, the maps from the song start, spans in section "pickup" carried on into the section', () => {
    const score = exportScore({ lowered, catalog: CATALOG, bpm: 120, sampleRate: 48000 });
    expect(score.pickup).toEqual({ firstBar: -1, bars: 2, instanceId: lowered.markers[0].instanceId, sourceSceneId: 'sc_b' });
    expect(score.bars.slice(0, 3).map((b) => b.index)).toEqual([-1, 0, 1]);
    expect([score.tempoMap[0].bar, score.meterMap[0].bar]).toEqual([-1, -1]);
    expect(score.sections[0]).toMatchObject({ firstBar: 1 });
    const spans = score.layers.find((l) => l.layerId === 't_b_kick')!.spans;
    expect(spans[0]).toMatchObject({ section: PICKUP_BLOCK_ID, startBar: -1, endBar: 1, startFrame: 0, endFrame: 192000, fadeIn: { frames: 48000 } });
    expect(spans[1]).toMatchObject({ startBar: 1, startFrame: 192000, continues: true });
  });

  it('refillPickup (the brain’s refill after a first-section reroll) is the lowering’s rule: from the section as lowered without a pickup, it gives the pickup as lowered with one', () => {
    const stems = Object.fromEntries(Object.keys(lowered.stems).map((r) => [r, { content_hash: r }]));
    const opts = { bpm: 120, sampleRate: 48000, bundleHash: 'h', stems };
    const withPickup = toContract(lowered, CATALOG, opts);
    const without = toContract(lowerLiteral(apply(doc, [pickup(null)]), CATALOG), CATALOG, opts);
    // Start from the pickup block, but the section's lanes as a fresh (un-moved) section has them.
    const refilled = refillPickup([{ ...withPickup.blocks[0], lanes: [] }, ...without.blocks], withPickup.stem_refs);
    expect(refilled).toEqual(withPickup.blocks);
    expect(refillPickup(without.blocks, without.stem_refs)).toEqual(without.blocks); // no pickup: unchanged
    expect([isPickupBlock(withPickup.blocks[0]), isPickupBlock(withPickup.blocks[1]), isPickupBlock(null)]).toEqual([true, false, false]);
  });

  it('cells (what the editor reads) are unchanged by a pickup: it lives before them', () => {
    const plain = docOf(['sc_b', 'sc_a']);
    for (const t of CATALOG.tracks) expect(layerCells(apply(plain, [pickup(3)]), CATALOG, t.id)).toEqual(layerCells(plain, CATALOG, t.id));
  });
});

// ---------------------------------------------------------------------------
// Properties over random documents
// ---------------------------------------------------------------------------

function randomDoc(seed: number, catalog: SceneCatalog): ArrangementDoc {
  const r = rng(seed);
  const pick = <X,>(xs: readonly X[]): X => xs[Math.floor(r() * xs.length)];
  const scenes = Array.from({ length: 1 + Math.floor(r() * 4) }, () => pick(catalog.scenes).id);
  let doc = applyOps(null, seedOps(catalog, scenes, { arrangementId: asArrangementId('arr-r'), projectId: 'p', name: 'r' }), { catalog }).doc!;
  const variants = Object.keys(doc.variants) as Array<ReturnType<typeof asVariantId>>;
  doc = applyOps(doc, variants.filter(() => r() < 0.6).map((v) => ({ op: 'set_variant_length', variantId: v, lengthBars: 1 + Math.floor(r() * 10) }) as Op), { catalog }).doc!;
  const more: Op[] = [];
  for (const v of variants) {
    const len = doc.variants[v].lengthBars;
    for (const t of catalog.tracks) {
      if (r() < 0.45) more.push({ op: 'set_layer_play', variantId: v, trackId: t.id, play: { mask: Array.from({ length: len }, () => (r() < 0.6 ? '1' : '0')).join('') } });
      if (r() < 0.12) more.push({ op: 'set_layer_play', variantId: v, trackId: t.id, play: 'on' });
      if (r() < 0.15) more.push({ op: 'set_layer_phase', variantId: v, trackId: t.id, phase: r() < 0.5 ? 'run' : null, offsetBeats: Math.floor(r() * 8) });
      if (r() < 0.1) more.push({ op: 'set_layer_phase', variantId: v, trackId: t.id, phase: null, segments: [{ fromBar: 1 + Math.floor(r() * len), offsetBeats: Math.floor(r() * 12) }] });
      if (r() < 0.15) more.push({ op: 'set_layer_fade', variantId: v, trackId: t.id, fadeInBeats: Math.floor(r() * 12), fadeOutBeats: Math.floor(r() * 6), fadeInCurve: r() < 0.3 ? 'linear' : null });
      if (r() < 0.15) more.push({ op: 'set_layer_gain', variantId: v, trackId: t.id, gainDb: Math.round((r() * 12 - 6) * 10) / 10 });
      if (r() < 0.06) more.push({ op: 'set_layer_gain_envelope', variantId: v, trackId: t.id, points: [{ beat: Math.floor(r() * 4), db: -3 }, { beat: 4 + Math.floor(r() * 8), db: 2 }] });
      if (r() < 0.08) more.push({ op: 'set_clip_fade', variantId: v, trackId: t.id, bar: 1, atBeats: 0, fadeInBeats: Math.floor(r() * 6) });
      if (r() < 0.08) more.push({ op: 'set_clip_gain', variantId: v, trackId: t.id, bar: 1, atBeats: 0, gainDb: -6 });
    }
  }
  const result = applyOps(doc, more, { catalog });
  return result.doc!;
}

/** Each lane of a lowering as it sounds: absolute start / end beats, the phase at its start, level and fades (by stem, timeline order). */
function sounds(lowered: LoweredArrangement): Map<string, Array<{ from: number; to: number; phase: number; gain: number; in: number; out: number }>> {
  const out = new Map<string, Array<{ from: number; to: number; phase: number; gain: number; in: number; out: number }>>();
  const placed: Array<[SectionLane[], number, number, number]> = [];
  const qpbOf = (meter: string) => Number(meter.split('/')[0]) * (4 / Number(meter.split('/')[1]));
  if (lowered.pickup) placed.push([lowered.pickup.block.lanes, 0, qpbOf(lowered.pickup.block.time_signature), lowered.pickup.block.length_bars]);
  lowered.blocks.forEach((b, i) => placed.push([b.lanes, lowered.markers[i].startBeat, qpbOf(b.time_signature), b.length_bars]));
  for (const [lanes, start, qpb, bars] of placed) {
    for (const lane of lanes) {
      const from = start + (lane.enter_bar - 1) * qpb + (lane.enter_inset_beats ?? 0);
      const to = start + ((lane.exit_bar ?? bars + 1) - 1) * qpb - (lane.exit_inset_beats ?? 0);
      const list = out.get(lane.stem_ref) ?? [];
      list.push({ from, to, phase: (lane.source_offset_beats ?? 0) + (lane.enter_inset_beats ?? 0), gain: lane.gain_db ?? 0, in: lane.fade_in_beats, out: lane.fade_out_beats ?? 0 });
      out.set(lane.stem_ref, list);
    }
  }
  return out;
}

describe('properties: a pickup only adds a lead-in', () => {
  const SEEDS = 400;
  it(`${SEEDS} random documents × 1–9 pickup bars: the sections sound as before, a pickup later; each layer sounding at the first downbeat carries back in phase; undo is exact`, () => {
    let carried = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const catalog = seed % 5 === 0 ? CATALOG_68 : CATALOG;
      const doc = randomDoc(seed, catalog);
      const n = 1 + (seed % 9);
      const result = applyOps(doc, [pickup(n)], { catalog });
      expect(canonicalJson(applyOps(result.doc, result.inverse, { catalog }).doc)).toBe(canonicalJson(doc));
      const before = lowerLiteral(doc, catalog);
      const after = lowerLiteral(result.doc!, catalog);
      const first = before.markers[0];
      if (!first) {
        expect(after.pickup).toBeUndefined();
        continue;
      }
      const beats = after.pickup!.beats;
      expect(beats).toBe(n * Number(first.meter.split('/')[0]) * (4 / Number(first.meter.split('/')[1])));
      expect(after.markers).toEqual(before.markers.map((m) => ({ ...m, startBeat: m.startBeat + beats })));
      expect(after.phaseJumps).toEqual(before.phaseJumps.map((j) => ({ ...j, beat: j.beat + beats })));
      expect(after.deferred).toEqual(before.deferred);
      const was = sounds(before);
      const now = sounds(after);
      for (const [ref, list] of was) {
        const loop = after.stems[ref].loopBars * Number(after.stems[ref].meter.split('/')[0]) * (4 / Number(after.stems[ref].meter.split('/')[1]));
        const got = now.get(ref)!;
        const head = list[0].from === 0 ? 1 : 0; // it sounds at the first downbeat: one pickup lane in front
        expect(got.length).toBe(list.length + head);
        if (head) {
          carried++;
          expect(got[0]).toEqual({ from: 0, to: beats, phase: wrapPhase(list[0].phase - beats, loop), gain: list[0].gain, in: Math.min(list[0].in, beats), out: 0 });
          expect(got[1]).toEqual({ ...list[0], from: beats, to: list[0].to + beats, in: 0 });
        }
        list.slice(head).forEach((s, i) => expect(got[i + 2 * head]).toEqual({ ...s, from: s.from + beats, to: s.to + beats }));
      }
      for (const ref of now.keys()) expect(was.has(ref)).toBe(true);
    }
    expect(carried).toBeGreaterThan(SEEDS); // most documents carry several layers back
  }, 60_000); // random documents: generous under a loaded machine
});
