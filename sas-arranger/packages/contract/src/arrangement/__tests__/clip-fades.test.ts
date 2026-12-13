/**
 * Per-clip fades and gain (S-381, contract 0.13.0; Steve: "each paste
 * instance needs to have its own fade information. Current adjusting the
 * fade on one instance affect the others." and, for gain, "ya, get it in"):
 * the set_clip_fade / set_clip_gain ops, how lowering plays a clip's own
 * fades and level beside the lane's, clipFadeOps (the editor's and the
 * agent's clip edit), and every region edit carrying each clip's settings.
 */
import { describe, expect, it } from 'vitest';

import { applyOps, validateDoc } from '../apply';
import { canonicalJson } from '../canonical';
import {
  clipEdgeOps,
  clipFadeOps,
  copyRegion,
  deleteRegionOps,
  joinOps,
  layerCells,
  pasteRegionOps,
  splitOps,
  timelineSlots,
  type LayerCell,
  type RegionSelection,
} from '../clipboard';
import { fieldKeysOverlap, opFieldKeys } from '../fieldKeys';
import { lowerLiteral } from '../lower';
import { planGeometry } from '../geometry';
import { exportArrangementPayload } from '../../export';
import { beatsPerBar } from '../subBar';
import { seedOps } from '../seed';
import { asArrangementId, asSceneId, asTrackId, asVariantId, type ArrangementDoc, type Op, type SceneCatalog, type TrackId } from '../types';
import { rng } from './helpers';
import { CATALOG, CATALOG_68, SCENARIOS, clipFades, clipGains } from './scenarios';

const T = asTrackId;
const V = (n: number) => asVariantId(`arr-cf:v${n}`);
const ctx = { catalog: CATALOG };

function docOf(scenes: string[], edits: Op[] = [], catalog: SceneCatalog = CATALOG): ArrangementDoc {
  const seeded = applyOps(null, seedOps(catalog, scenes.map(asSceneId), { arrangementId: asArrangementId('arr-cf'), projectId: 'p', name: 'cf' }), { catalog });
  const result = applyOps(seeded.doc, edits, { catalog });
  if (result.dropped.length > 0 || !result.doc) throw new Error(JSON.stringify(result.dropped));
  return result.doc;
}

/** Apply ops; check none is dropped and their undo is exact; return the doc after. */
function apply(doc: ArrangementDoc, ops: Op[], catalog: SceneCatalog = CATALOG): ArrangementDoc {
  const result = applyOps(doc, ops, { catalog });
  expect(result.dropped).toEqual([]);
  expect(canonicalJson(applyOps(result.doc, result.inverse, { catalog }).doc)).toBe(canonicalJson(doc));
  return result.doc!;
}

/** The lowered lanes of a track: [block, start, end, fade in, fade out, shapes]. */
function lanesOf(doc: ArrangementDoc, trackId: string, catalog: SceneCatalog = CATALOG) {
  return lowerLiteral(doc, catalog).blocks.flatMap((b) =>
    b.lanes
      .filter((l) => l.stem_ref === trackId)
      .map((l) => ({ block: b.block_id.split(':').pop(), enter: l.enter_bar, exit: l.exit_bar ?? null, in: l.fade_in_beats, out: l.fade_out_beats ?? 0, inCurve: l.fade_in_curve, outCurve: l.fade_out_curve, offset: l.source_offset_beats }))
  );
}

/** Each cell's fades and level (null: off), for comparing what every clip plays. */
const fades = (cells: readonly LayerCell[]) =>
  cells.map((c) => (c.on ? [c.fadeInBeats ?? 0, c.fadeInCurve ?? '', c.fadeOutBeats ?? 0, c.fadeOutCurve ?? '', c.gainDb ?? 0] : null));

/** A verse (16 bars) whose kick plays two clips — bars 1–4 and 9–12, as a cut and a paste leave it — on lane fades of 12.5 beats. */
const twoClips = (): ArrangementDoc =>
  docOf(['sc_a'], [
    { op: 'set_variant_length', variantId: V(1), lengthBars: 16 },
    { op: 'set_layer_play', variantId: V(1), trackId: T('t_a_kick'), play: { mask: '1111000011110000' } },
    { op: 'set_layer_fade', variantId: V(1), trackId: T('t_a_kick'), fadeInBeats: 12.5, fadeOutBeats: 12.5 },
  ]);

describe("Steve's bug (S-381): one clip's fade moves only that clip", () => {
  it('before: a lane fade is every clip’s fade (why the bug happened)', () => {
    expect(lanesOf(twoClips(), 't_a_kick').map((l) => [l.enter, l.in, l.out])).toEqual([
      [1, 12.5, 12.5],
      [9, 12.5, 12.5],
    ]);
  });

  it('clipFadeOps on the second clip: it fades out over 4 beats, the first still over 12.5; one undo step', () => {
    const doc = twoClips();
    const edit = clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 10, fadeOut: { beats: 4 } }]);
    expect(edit.label).toBe('Fade out kick1 at bar 9');
    const after = apply(doc, edit.ops);
    expect(lanesOf(after, 't_a_kick').map((l) => [l.enter, l.in, l.out])).toEqual([
      [1, 12.5, 12.5],
      [9, 12.5, 4],
    ]);
    // The lane's own fades went to its clips: the lane holds none now, each clip its own.
    const lane = after.variants[V(1)].layers[T('t_a_kick')]!;
    expect([lane.fadeInBeats, lane.fadeOutBeats]).toEqual([undefined, undefined]);
    expect(lane.clips).toEqual([
      { bar: 1, atBeats: 0, fadeInBeats: 12.5 },
      { bar: 5, atBeats: 0, fadeOutBeats: 12.5 },
      { bar: 9, atBeats: 0, fadeInBeats: 12.5 },
      { bar: 13, atBeats: 0, fadeOutBeats: 4 },
    ]);
    // A clip painted later starts clean: it never inherits a fade.
    const painted = apply(after, [{ op: 'set_layer_play', variantId: V(1), trackId: T('t_a_kick'), play: { mask: '1111000011110011' } }]);
    expect(lanesOf(painted, 't_a_kick').map((l) => [l.enter, l.in, l.out])).toEqual([
      [1, 12.5, 12.5],
      [9, 12.5, 4],
      [15, 0, 0],
    ]);
  });

  it('then the first clip’s fade-in: only it moves', () => {
    const doc = apply(twoClips(), clipFadeOps(twoClips(), CATALOG, [{ trackId: T('t_a_kick'), bar: 10, fadeOut: { beats: 4 } }]).ops);
    const after = apply(doc, clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 2, fadeIn: { beats: 1, curve: 'linear' } }]).ops);
    expect(lanesOf(after, 't_a_kick').map((l) => [l.enter, l.in, l.inCurve ?? '', l.out])).toEqual([
      [1, 1, 'linear', 12.5],
      [9, 12.5, '', 4],
    ]);
  });

  it('the same fade again changes nothing (no ops); a clip that isn’t there says so', () => {
    const doc = twoClips();
    expect(clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 10, fadeOut: { beats: 12.5 } }])).toMatchObject({ ops: [], notes: ['already plays like that'] });
    expect(clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 6, fadeIn: { beats: 2 } }]).ops).toEqual([]);
  });

  it('linked copies share their clips’ fades, and the label says so', () => {
    const doc = apply(twoClips(), [{ op: 'duplicate_instance', sourceInstanceId: 'arr-cf:i1' as never, newInstanceId: 'arr-cf:i9' as never, orderKey: 'a1', linked: true }]);
    const edit = clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 10, fadeOut: { beats: 4 } }]);
    expect(edit.label).toBe('Fade out kick1 at bar 9 — also changes 1 linked copy');
    expect(lanesOf(apply(doc, edit.ops), 't_a_kick').map((l) => [l.block, l.enter, l.out])).toEqual([
      ['i1', 1, 12.5],
      ['i1', 9, 4],
      ['i9', 1, 12.5],
      ['i9', 9, 4],
    ]);
  });
});

describe('set_clip_fade', () => {
  const base = () => docOf(['sc_a'], [{ op: 'set_layer_play', variantId: V(1), trackId: T('t_a_kick'), play: { mask: '1101' } }]);
  const set = (fields: Record<string, unknown>): Op => ({ op: 'set_clip_fade', variantId: V(1), trackId: T('t_a_kick'), bar: 4, atBeats: 0, ...fields }) as Op;

  it('sets one point’s fields (0 and an explicit equalPower kept), undoes exactly, and the same again is a no-op', () => {
    const doc = base();
    const r = applyOps(doc, [set({ fadeInBeats: 0, fadeInCurve: 'equalPower', fadeOutBeats: 1.5 })], ctx);
    expect(r.dropped).toEqual([]);
    expect(r.doc!.variants[V(1)].layers[T('t_a_kick')]!.clips).toEqual([{ bar: 4, atBeats: 0, fadeInBeats: 0, fadeOutBeats: 1.5, fadeInCurve: 'equalPower' }]);
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(doc));
    const again = applyOps(r.doc, [set({ fadeOutBeats: 1.5 })], ctx);
    expect([again.inverse, again.doc === r.doc]).toEqual([[], true]);
  });

  it('null clears a field; an entry left with nothing goes; omitted fields stay', () => {
    let doc = apply(base(), [set({ fadeInBeats: 2, fadeOutBeats: 1 })]);
    doc = apply(doc, [set({ fadeInBeats: null })]);
    expect(doc.variants[V(1)].layers[T('t_a_kick')]!.clips).toEqual([{ bar: 4, atBeats: 0, fadeOutBeats: 1 }]);
    doc = apply(doc, [set({ fadeOutBeats: null })]);
    expect(doc.variants[V(1)].layers[T('t_a_kick')]!.clips).toBeUndefined();
  });

  it('points: inside the variant, its end (lengthBars + 1 at 0) included; nothing past it', () => {
    const reason = (fields: Record<string, unknown>) => applyOps(base(), [set(fields)], ctx).dropped[0]?.reason;
    expect(reason({ bar: 5, atBeats: 0, fadeOutBeats: 2 })).toBeUndefined();
    expect(reason({ bar: 5, atBeats: 1, fadeOutBeats: 2 })).toBe('invalid');
    expect(reason({ bar: 6, atBeats: 0, fadeOutBeats: 2 })).toBe('invalid');
    expect(reason({ bar: 0, fadeOutBeats: 2 })).toBe('invalid');
    expect(reason({ atBeats: -1, fadeOutBeats: 2 })).toBe('invalid');
    expect(reason({ fadeOutBeats: -1 })).toBe('invalid');
    expect(reason({ fadeInCurve: 'wobbly' })).toBe('invalid');
    expect(reason({})).toBe('invalid');
    expect(applyOps(base(), [{ ...set({ fadeInBeats: 1 }), trackId: T('t_nope') } as Op], ctx).dropped[0]?.reason).toBe('unknown_track');
  });

  it('a shorter variant drops the points past its end; the undo puts each back', () => {
    const doc = apply(base(), [set({ bar: 5, fadeOutBeats: 2 }), set({ bar: 2, atBeats: 1, fadeInBeats: 1 })]);
    const shorter = apply(doc, [{ op: 'set_variant_length', variantId: V(1), lengthBars: 3 }]);
    expect(shorter.variants[V(1)].layers[T('t_a_kick')]!.clips).toEqual([{ bar: 2, atBeats: 1, fadeInBeats: 1 }]);
  });

  it('its field key is the point’s fades: it collides with the same point and the whole lane, never another point or the lane fade', () => {
    const keys = opFieldKeys(set({ fadeInBeats: 1 }));
    expect(keys).toEqual(['var:arr-cf:v1:layer:t_a_kick:clip:4:0:fade']);
    expect(fieldKeysOverlap(keys, opFieldKeys(set({ fadeOutBeats: 2 })))).toBe(true);
    expect(fieldKeysOverlap(keys, opFieldKeys({ op: 'clear_layer', variantId: V(1), trackId: T('t_a_kick') }))).toBe(true);
    expect(fieldKeysOverlap(keys, opFieldKeys(set({ bar: 2, fadeInBeats: 1 })))).toBe(false);
    expect(fieldKeysOverlap(keys, opFieldKeys({ op: 'set_layer_fade', variantId: V(1), trackId: T('t_a_kick'), fadeInBeats: 1 }))).toBe(false);
  });

  it('documents carry entries through validateDoc, put_layer and a newer peer’s fields', () => {
    const doc = apply(base(), [set({ fadeInBeats: 2 })]);
    expect(validateDoc(doc)).toEqual([]);
    const lane = { ...doc.variants[V(1)].layers[T('t_a_kick')]!, clips: [{ bar: 4, atBeats: 0, fadeInBeats: 2, gainDb: -3 }] };
    const put = apply(doc, [{ op: 'put_layer', variantId: V(1), trackId: T('t_a_kick'), lane } as Op]);
    expect(put.variants[V(1)].layers[T('t_a_kick')]!.clips).toEqual([{ bar: 4, atBeats: 0, fadeInBeats: 2, gainDb: -3 }]);
  });
});

describe('lowering plays each clip’s own fades', () => {
  it('fixtures/literal/clip-fades: own fades beside lane fades; faded edges inside the audio are real edges, their phase carried on', () => {
    const s = clipFades();
    const kick = lanesOf(s.doc, 't_a_kick');
    expect(kick.map((l) => [l.enter, l.in, l.out, l.outCurve ?? ''])).toEqual([
      [1, 2, 1, ''],
      [4, 0.5, 3, 'sCurve'],
    ]);
    // A faded split at bar 3: two lanes, the second reading on from where the first stopped (8 quarter notes on).
    expect(lanesOf(s.doc, 't_a_bass').map((l) => [l.enter, l.exit, l.in, l.out, l.offset])).toEqual([
      [1, 3, 0, 2, 0],
      [3, null, 1, 0, 8],
    ]);
    // Played through into the chorus, faded in there: the verse lane runs to its end unfaded; the chorus one fades in, phase carried.
    expect(lanesOf(s.doc, 't_a_pad').map((l) => [l.block, l.in, l.out, l.offset])).toEqual([
      ['i1', 0, 0, 0],
      ['i2', 2, 0, 0],
    ]);
    // The chorus kick's own clip names equal-power over the lane's s-curve: the wire carries no shape.
    expect(lanesOf(s.doc, 't_b_kick').map((l) => [l.in, l.inCurve ?? ''])).toEqual([[2, '']]);
    expect(lowerLiteral(s.doc, s.lowerCatalog).phaseJumps).toEqual([]);
  });

  it('a shape this contract doesn’t know (a newer peer’s) stays in the doc and lowers as equal-power: no curve on the wire, lane or clip', () => {
    const base = docOf(['sc_a'], [{ op: 'set_layer_play', variantId: V(1), trackId: T('t_a_kick'), play: { mask: '1101' } }]);
    const lane = { ...base.variants[V(1)].layers[T('t_a_kick')]!, fadeInBeats: 2, fadeInCurve: 'wobbly', clips: [{ bar: 4, atBeats: 0, fadeInBeats: 1, fadeInCurve: 'zigzag' }] };
    const doc = apply(base, [{ op: 'put_layer', variantId: V(1), trackId: T('t_a_kick'), lane } as Op]);
    expect(doc.variants[V(1)].layers[T('t_a_kick')]).toMatchObject({ fadeInCurve: 'wobbly', clips: [{ bar: 4, atBeats: 0, fadeInBeats: 1, fadeInCurve: 'zigzag' }] });
    const lowered = lowerLiteral(doc, CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_a_kick');
    expect(lowered.map((l) => [l.enter_bar, l.fade_in_beats, l.fade_in_curve ?? null])).toEqual([
      [1, 2, null],
      [4, 1, null],
    ]);
    // A known shape still goes on the wire.
    const known = apply(doc, [{ op: 'set_clip_fade', variantId: V(1), trackId: T('t_a_kick'), bar: 4, atBeats: 0, fadeInCurve: 'linear' }]);
    expect(lowerLiteral(known, CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_a_kick').map((l) => l.fade_in_curve ?? null)).toEqual([null, 'linear']);
  });

  it('an entry where no clip edge is changes nothing, on every scenario', () => {
    for (const make of SCENARIOS) {
      const s = make();
      const variant = Object.values(s.doc.variants)[0];
      const track = s.lowerCatalog.tracks.find((t) => t.homeSceneId === variant.sceneId)!;
      const lane = variant.layers[track.id];
      // A point a quarter note after bar 1's downbeat: never a clip edge in these scenarios unless a sub-bar split puts one there.
      if (lane?.subBar?.splits?.some((p) => p.bar === 1)) continue;
      const res = applyOps(s.doc, [{ op: 'set_clip_fade', variantId: variant.id, trackId: track.id, bar: 1, atBeats: 1, fadeInBeats: 3, fadeOutBeats: 3 }], { catalog: s.lowerCatalog });
      expect(res.dropped).toEqual([]);
      expect(canonicalJson(lowerLiteral(res.doc!, s.lowerCatalog))).toBe(canonicalJson(lowerLiteral(s.doc, s.lowerCatalog)));
    }
  });

  it('a faded edge inside a run plays like the same cut made by silence: butt-joined lanes the geometry reads contiguously', () => {
    const s = clipFades();
    const g = planGeometry(lowerLiteral(s.doc, s.lowerCatalog), s.lowerCatalog, { bpm: s.bpm, sampleRate: s.sampleRate }, { frames: 'j15' });
    const bass = g.layers.find((l) => l.trackId === T('t_a_bass'))!.runs.filter((r) => r.kind === 'lane');
    expect(bass).toHaveLength(2);
    expect(bass[1].startFrame).toBe(bass[0].endFrame);
    expect(bass[1].sourceOffsetBeats).toBe(8);
  });
});

describe('region edits carry each clip’s fades', () => {
  /** A verse (16 bars): the kick plays bars 1–4 (in 2) and 9–12 (in 12.5, out 6, s-curve out); the lane's own fades are 1 / 1. A silent second verse (12 bars). */
  const verse = (): ArrangementDoc =>
    docOf(['sc_a', 'sc_a'], [
      { op: 'set_variant_length', variantId: V(1), lengthBars: 16 },
      { op: 'set_layer_play', variantId: V(1), trackId: T('t_a_kick'), play: { mask: '1111000011110000' } },
      { op: 'set_layer_fade', variantId: V(1), trackId: T('t_a_kick'), fadeInBeats: 1, fadeOutBeats: 1 },
      { op: 'set_variant_length', variantId: V(2), lengthBars: 12 },
      { op: 'set_layer_play', variantId: V(2), trackId: T('t_a_kick'), play: 'off' },
      { op: 'set_clip_fade', variantId: V(1), trackId: T('t_a_kick'), bar: 1, atBeats: 0, fadeInBeats: 2 },
      { op: 'set_clip_fade', variantId: V(1), trackId: T('t_a_kick'), bar: 9, atBeats: 0, fadeInBeats: 12.5 },
      { op: 'set_clip_fade', variantId: V(1), trackId: T('t_a_kick'), bar: 13, atBeats: 0, fadeOutBeats: 6, fadeOutCurve: 'sCurve' },
    ]);
  const kick = (doc: ArrangementDoc) => lanesOf(doc, 't_a_kick').map((l) => [l.block, l.enter, l.exit, l.in, l.out, l.outCurve ?? '']);

  it('copy a clip, paste it into the silent second verse: the copy plays its own fades; the lane there has none of its own', () => {
    const doc = verse();
    const clip = copyRegion(doc, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 9, toBar: 12 }] })!;
    expect(clip.v === 1 && clip.lanes[0].bars[0]).toMatchObject({ fadeInBeats: 12.5 });
    const edit = pasteRegionOps(doc, CATALOG, clip, 21, { newId: () => 'x' });
    const after = apply(doc, edit.ops);
    expect(kick(after)).toEqual([
      ['i1', 1, 5, 2, 1, ''],
      ['i1', 9, 13, 12.5, 6, 'sCurve'],
      ['i2', 5, 9, 12.5, 6, 'sCurve'],
    ]);
  });

  it('paste a clean copy into a lane with lane fades: the pasted clip stays clean, the lane’s other clips keep theirs', () => {
    const doc = apply(verse(), [
      { op: 'set_layer_play', variantId: V(2), trackId: T('t_a_kick'), play: { mask: '111100000000' } },
      { op: 'set_layer_fade', variantId: V(2), trackId: T('t_a_kick'), fadeInBeats: 3, fadeOutBeats: 3 },
    ]);
    const clip = copyRegion(doc, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 2, toBar: 3 }] })!;
    const after = apply(doc, pasteRegionOps(doc, CATALOG, clip, 25, { newId: () => 'x' }).ops);
    expect(kick(after).filter((l) => l[0] === 'i2')).toEqual([
      ['i2', 1, 5, 3, 3, ''],
      ['i2', 9, 11, 0, 0, ''],
    ]);
  });

  it('cut the middle of a faded clip: the edges the cut makes are clean, the clip’s own fades stay where they were', () => {
    const doc = verse();
    const after = apply(doc, deleteRegionOps(doc, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 10, toBar: 11 }] }).ops);
    expect(kick(after)).toEqual([
      ['i1', 1, 5, 2, 1, ''],
      ['i1', 9, 10, 12.5, 0, ''],
      ['i1', 12, 13, 0, 6, 'sCurve'],
    ]);
  });

  it('split a faded clip: nothing plays differently; join it back: still nothing', () => {
    const doc = verse();
    const split = apply(doc, splitOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 11 }]).ops);
    expect(canonicalJson(lowerLiteral(split, CATALOG))).toBe(canonicalJson(lowerLiteral(doc, CATALOG)));
    const joined = apply(split, joinOps(split, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 9, toBar: 12 }] }).ops);
    expect(canonicalJson(lowerLiteral(joined, CATALOG))).toBe(canonicalJson(lowerLiteral(doc, CATALOG)));
  });

  it('join across a faded split: the fades at the split go, the outer ones stay', () => {
    const doc = apply(verse(), [
      { op: 'set_layer_splits', variantId: V(1), trackId: T('t_a_kick'), splits: [11] },
      { op: 'set_clip_fade', variantId: V(1), trackId: T('t_a_kick'), bar: 11, atBeats: 0, fadeOutBeats: 2, fadeInBeats: 2 },
    ]);
    expect(kick(doc).filter((l) => l[1] !== 1)).toEqual([
      ['i1', 9, 11, 12.5, 2, ''],
      ['i1', 11, 13, 2, 6, 'sCurve'],
    ]);
    const joined = apply(doc, joinOps(doc, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 9, toBar: 12 }] }).ops);
    expect(kick(joined).filter((l) => l[1] !== 1)).toEqual([['i1', 9, 13, 12.5, 6, 'sCurve']]);
    expect(joined.variants[V(1)].layers[T('t_a_kick')]!.clips!.some((c) => c.bar === 11)).toBe(false);
  });

  it('drag a clip’s end: its fade-out goes with it; drag its start: its fade-in does', () => {
    const doc = verse();
    const longer = apply(doc, clipEdgeOps(doc, CATALOG, { trackId: T('t_a_kick'), bar: 12, edge: 'end', toBar: 14 }).ops);
    expect(kick(longer)[1]).toEqual(['i1', 9, 15, 12.5, 6, 'sCurve']);
    const later = apply(doc, clipEdgeOps(doc, CATALOG, { trackId: T('t_a_kick'), bar: 9, edge: 'start', toBar: 10, toBeat: 3 }).ops);
    expect(lanesOf(later, 't_a_kick')[1]).toMatchObject({ enter: 10, in: 12.5, out: 6 });
  });
});

// ---------------------------------------------------------------------------
// Properties over random documents with clip fades
// ---------------------------------------------------------------------------

function randomDoc(seed: number, catalog: SceneCatalog) {
  const r = rng(seed);
  const pick = <X,>(xs: readonly X[]): X => xs[Math.floor(r() * xs.length)];
  const scenes = Array.from({ length: 2 + Math.floor(r() * 3) }, () => pick(catalog.scenes).id);
  let doc = applyOps(null, seedOps(catalog, scenes, { arrangementId: asArrangementId('arr-p'), projectId: 'p', name: 'p' }), { catalog }).doc!;
  const variants = Object.keys(doc.variants);
  const ops: Op[] = [];
  for (const v of variants) ops.push({ op: 'set_variant_length', variantId: v as never, lengthBars: 3 + Math.floor(r() * 8) });
  doc = applyOps(doc, ops, { catalog }).doc!;
  const more: Op[] = [];
  for (const v of variants) {
    const len = doc.variants[v as never].lengthBars;
    for (const t of catalog.tracks) {
      if (r() < 0.6) more.push({ op: 'set_layer_play', variantId: v as never, trackId: t.id, play: { mask: Array.from({ length: len }, () => (r() < 0.65 ? '1' : '0')).join('') } });
      if (r() < 0.3) more.push({ op: 'set_layer_fade', variantId: v as never, trackId: t.id, fadeInBeats: 1 + Math.floor(r() * 6), fadeOutBeats: 1 + Math.floor(r() * 6) });
      if (r() < 0.3 && len > 2) more.push({ op: 'set_layer_splits', variantId: v as never, trackId: t.id, splits: [2 + Math.floor(r() * (len - 1))] });
      if (r() < 0.25) more.push({ op: 'set_layer_gain', variantId: v as never, trackId: t.id, gainDb: Math.round((r() * 12 - 6) * 10) / 10 });
    }
  }
  doc = applyOps(doc, more, { catalog }).doc!;
  // Clip fades through the editor's own edit, on random clips.
  const total = timelineSlots(doc, catalog).reduce((n, s) => n + s.lengthBars, 0);
  for (let i = 0; i < 6; i++) {
    const trackId = pick(catalog.tracks).id;
    const gainDb = r() < 0.4 ? Math.round((r() * 18 - 9) * 10) / 10 : undefined;
    const edit = clipFadeOps(doc, catalog, [
      { trackId, bar: 1 + Math.floor(r() * total), fadeIn: r() < 0.5 ? { beats: Math.floor(r() * 5) } : undefined, fadeOut: { beats: Math.floor(r() * 5), curve: r() < 0.3 ? 'sCurve' : undefined }, gainDb },
    ]);
    const res = applyOps(doc, edit.ops, { catalog });
    expect(res.dropped).toEqual([]);
    doc = res.doc!;
  }
  return { doc, r, total };
}

describe('properties: every region edit keeps every other clip’s fades and gain', () => {
  const SEEDS = 120;
  const cellsAt = (doc: ArrangementDoc, catalog: SceneCatalog, track: TrackId) => layerCells(doc, catalog, track);

  it(`${SEEDS} random documents: a split never changes what plays; a delete leaves every clip edge outside it fading as it did`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const catalog = seed % 4 === 0 ? CATALOG_68 : CATALOG;
      const { doc, r, total } = randomDoc(seed, catalog);
      for (let i = 0; i < 3; i++) {
        const track = catalog.tracks[Math.floor(r() * catalog.tracks.length)].id;
        const bar = 1 + Math.floor(r() * total);
        const split = applyOps(doc, splitOps(doc, catalog, [{ trackId: track, bar, beat: 1 + Math.floor(r() * 3) }]).ops, { catalog }).doc!;
        expect(canonicalJson(lowerLiteral(split, catalog))).toBe(canonicalJson(lowerLiteral(doc, catalog)));
        const sel: RegionSelection = { spans: [{ trackId: track, fromBar: bar, toBar: Math.min(total, bar + Math.floor(r() * 3)), fromBeat: 1 + Math.floor(r() * 2) }] };
        const before = cellsAt(doc, catalog, track);
        const cut = applyOps(doc, deleteRegionOps(doc, catalog, sel).ops, { catalog }).doc!;
        const after = cellsAt(cut, catalog, track);
        const lo = before.findIndex((_, c) => !after[c]?.on && before[c]?.on);
        const removed = new Set(before.map((_, c) => c).filter((c) => before[c].on && !after[c].on));
        if (lo < 0) continue;
        before.forEach((cell, c) => {
          if (removed.has(c)) return;
          // Fades only: a cut can end a run that a guest in the next section carried on, which then starts afresh (as ever).
          expect([c, fades([after[c]])[0]]).toEqual([c, fades([cell])[0]]);
        });
      }
    }
  }, 60_000); // random documents: generous under a loaded machine

  it(`${SEEDS} random documents: a pasted clip plays the clipboard’s fades and level exactly; every cell outside it is as it was`, () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const catalog = seed % 4 === 0 ? CATALOG_68 : CATALOG;
      const { doc, r, total } = randomDoc(seed + 1000, catalog);
      for (let i = 0; i < 3; i++) {
        const track = catalog.tracks[Math.floor(r() * catalog.tracks.length)].id;
        const a = 1 + Math.floor(r() * total);
        const b = Math.min(total, a + Math.floor(r() * 3));
        const clip = copyRegion(doc, catalog, { spans: [{ trackId: track, fromBar: a, toBar: b, fromBeat: 1 + Math.floor(r() * 2) }] });
        if (!clip || clip.v !== 2) continue;
        const at = 1 + Math.floor(r() * total);
        const paste = pasteRegionOps(doc, catalog, clip, at, { newId: () => `n${seed}`, atBeat: 1 + Math.floor(r() * 2) });
        const res = applyOps(doc, paste.ops, { catalog });
        expect(res.dropped).toEqual([]);
        const span = paste.selection.spans[0];
        if (!span) continue;
        // Linked copies or a pasted span on a missing scene: the other instance changes too — skip those.
        const slots = timelineSlots(doc, catalog);
        if (new Set(slots.map((s) => s.variant.id)).size !== slots.length) continue;
        const back = copyRegion(res.doc!, catalog, { spans: [span] });
        const strip = (cells: readonly unknown[]) => cells.map((c) => (c ? { ...(c as object) } : null));
        const pastedCells = clip.lanes[0].cells.slice(0, back && back.v === 2 ? back.lanes[0].cells.length : undefined);
        if (back?.v === 2 && back.lanes[0].cells.length === clip.lanes[0].cells.length) expect(strip(back.lanes[0].cells)).toEqual(strip(pastedCells));
        // Outside the pasted cells: every clip edge as it was.
        const before = cellsAt(doc, catalog, track);
        const after = cellsAt(res.doc!, catalog, track);
        const grid = new Set<number>();
        let first = -1;
        for (let c = 0; c < after.length && first < 0; c++) if (JSON.stringify(after[c]) !== JSON.stringify(before[c])) first = c;
        if (first < 0) continue;
        const lengthCells = clip.lanes[0].cells.length;
        // The paste footprint: from its first changed cell's span start to its length.
        const startCell = (() => {
          const slotsAfter = timelineSlots(res.doc!, catalog);
          let cell = 0;
          for (const s of slotsAfter) {
            const n = s.scene ? (s.scene.meter === '6/8' ? 6 : s.qpb === 3 ? 3 : 4) : 4;
            if (span.fromBar < s.startBar + s.lengthBars) return cell + (span.fromBar - s.startBar) * n + (span.fromBeat ?? 1) - 1;
            cell += s.lengthBars * n;
          }
          return cell;
        })();
        for (let c = startCell; c < startCell + lengthCells; c++) grid.add(c);
        before.forEach((cell, c) => {
          if (grid.has(c)) return;
          expect([c, fades([after[c]])[0]]).toEqual([c, fades([cell])[0]]);
        });
      }
    }
  }, 60_000); // random documents: generous under a loaded machine
});

describe('per-clip gain (S-381)', () => {
  const base = () => docOf(['sc_a'], [{ op: 'set_layer_play', variantId: V(1), trackId: T('t_a_kick'), play: { mask: '1101' } }]);
  const gain = (fields: Record<string, unknown>): Op => ({ op: 'set_clip_gain', variantId: V(1), trackId: T('t_a_kick'), bar: 4, atBeats: 0, ...fields }) as Op;

  it('set_clip_gain: sets (clamped ±24 dB, an explicit 0 kept), undoes exactly, clears with null; it needs gainDb', () => {
    const doc = base();
    const r = applyOps(doc, [gain({ gainDb: 30 })], ctx);
    expect(r.doc!.variants[V(1)].layers[T('t_a_kick')]!.clips).toEqual([{ bar: 4, atBeats: 0, gainDb: 24 }]);
    expect(canonicalJson(applyOps(r.doc, r.inverse, ctx).doc)).toBe(canonicalJson(doc));
    const zero = apply(doc, [gain({ gainDb: 0 })]);
    expect(zero.variants[V(1)].layers[T('t_a_kick')]!.clips).toEqual([{ bar: 4, atBeats: 0, gainDb: 0 }]);
    expect(apply(zero, [gain({ gainDb: null })]).variants[V(1)].layers[T('t_a_kick')]!.clips).toBeUndefined();
    expect(applyOps(doc, [gain({})], ctx).dropped[0]?.reason).toBe('invalid');
    expect(applyOps(doc, [gain({ bar: 6, gainDb: 1 })], ctx).dropped[0]?.reason).toBe('invalid');
  });

  it('its field key is the point’s gain: never its fades, nor the lane gain; the whole lane collides', () => {
    const keys = opFieldKeys(gain({ gainDb: 1 }));
    expect(keys).toEqual(['var:arr-cf:v1:layer:t_a_kick:clip:4:0:gain']);
    expect(fieldKeysOverlap(keys, opFieldKeys({ op: 'set_clip_fade', variantId: V(1), trackId: T('t_a_kick'), bar: 4, atBeats: 0, fadeInBeats: 1 }))).toBe(false);
    expect(fieldKeysOverlap(keys, opFieldKeys({ op: 'set_layer_gain', variantId: V(1), trackId: T('t_a_kick'), gainDb: 1 }))).toBe(false);
    expect(fieldKeysOverlap(keys, opFieldKeys({ op: 'put_layer', variantId: V(1), trackId: T('t_a_kick'), lane: null }))).toBe(true);
  });

  it('a shorter variant drops a clip gain past its end; the undo puts it back', () => {
    const doc = apply(base(), [gain({ gainDb: -3 })]);
    // Bar 4's downbeat is a 3-bar variant's end point (kept); a 2-bar one drops it.
    expect(apply(doc, [{ op: 'set_variant_length', variantId: V(1), lengthBars: 3 }]).variants[V(1)].layers[T('t_a_kick')]?.clips).toEqual([{ bar: 4, atBeats: 0, gainDb: -3 }]);
    const shorter = apply(doc, [{ op: 'set_variant_length', variantId: V(1), lengthBars: 2 }]);
    expect(shorter.variants[V(1)].layers[T('t_a_kick')]?.clips).toBeUndefined();
  });

  it('fixtures/literal/clip-gains: a clip’s own level beside the lane’s; a gain edge is a real edge; a treatment plays at its clip’s level', () => {
    const s = clipGains();
    const lowered = lowerLiteral(s.doc, s.lowerCatalog);
    const lanes = (id: string) => lowered.blocks.flatMap((b) => b.lanes.filter((l) => l.stem_ref === id).map((l) => [l.enter_bar, l.source_offset_beats, l.gain_db ?? 0]));
    expect(lanes('t_a_kick')).toEqual([
      [1, 0, -1.5],
      [4, 12, 3.5],
    ]);
    expect(lanes('t_a_bass')).toEqual([
      [1, 0, 1.5],
      [3, 8, -4.5],
    ]);
    expect(lowered.blocks[0].treatments?.find((t) => t.stem_ref === 't_a_bass')?.gain_db).toBe(-4.5);
    expect(lanes('t_b_kick')).toEqual([[1, 0, -2]]);
    expect(lanes('t_b_lead')).toEqual([[1, 0, 0]]);
  });

  it('a split hands both halves the gain it had: nothing plays differently', () => {
    const s = clipGains();
    const split = apply(s.doc, [{ op: 'set_layer_splits', variantId: asVariantId('arr-clip-gains:v1'), trackId: T('t_a_bass'), splits: [3, 4] }]);
    expect(canonicalJson(lowerLiteral(split, s.lowerCatalog))).toBe(canonicalJson(lowerLiteral(s.doc, s.lowerCatalog)));
  });

  it('clipFadeOps gain on one pasted clip: only it moves; the lane gain becomes each clip’s own; a painted clip starts at 0 dB', () => {
    const doc = apply(twoClips(), [{ op: 'set_layer_gain', variantId: V(1), trackId: T('t_a_kick'), gainDb: -4 }]);
    const edit = clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 9, gainDb: 2 }]);
    expect(edit.label).toBe('Gain kick1 at bar 9');
    const after = apply(doc, edit.ops);
    const levels = (d: ArrangementDoc) => lowerLiteral(d, CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_a_kick').map((l) => [l.enter_bar, l.gain_db ?? 0]);
    expect(levels(after)).toEqual([
      [1, -4],
      [9, 2],
    ]);
    expect(after.variants[V(1)].layers[T('t_a_kick')]!.gainDb).toBeUndefined();
    const painted = apply(after, [{ op: 'set_layer_play', variantId: V(1), trackId: T('t_a_kick'), play: { mask: '1111000011110011' } }]);
    expect(levels(painted)).toEqual([
      [1, -4],
      [9, 2],
      [15, 0],
    ]);
  });

  it('a treatment on a bar no clip plays keeps the lane gain it sounds at', () => {
    const doc = apply(twoClips(), [
      { op: 'set_layer_gain', variantId: V(1), trackId: T('t_a_kick'), gainDb: -4 },
      { op: 'set_treatment', variantId: V(1), trackId: T('t_a_kick'), treatment: { id: 'crash', type: 'crash_wash', bar: 6 } },
    ]);
    const before = lowerLiteral(doc, CATALOG).blocks[0].treatments;
    const after = apply(doc, clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 9, gainDb: 2 }]).ops);
    expect(after.variants[V(1)].layers[T('t_a_kick')]!.gainDb).toBe(-4);
    expect(lowerLiteral(after, CATALOG).blocks[0].treatments).toEqual(before);
  });

  it('a pasted clip keeps its own level in a lane at another; a cut leaves the rest at theirs; a dragged start keeps its clip’s level', () => {
    const doc = apply(twoClips(), [
      { op: 'set_clip_gain', variantId: V(1), trackId: T('t_a_kick'), bar: 9, atBeats: 0, gainDb: -9 },
      { op: 'set_layer_play', variantId: V(1), trackId: T('t_a_kick'), play: { mask: '1111000011111111' } },
    ]);
    const levels = (d: ArrangementDoc) => lowerLiteral(d, CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_a_kick').map((l) => [l.enter_bar, l.gain_db ?? 0]);
    expect(levels(doc)).toEqual([
      [1, 0],
      [9, -9],
    ]);
    const clip = copyRegion(doc, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 9, toBar: 10 }] })!;
    const pasted = apply(doc, pasteRegionOps(doc, CATALOG, clip, 3, { newId: () => 'x' }).ops);
    expect(levels(pasted)).toEqual([
      [1, 0],
      [3, -9],
      [9, -9],
    ]);
    const cut = apply(doc, deleteRegionOps(doc, CATALOG, { spans: [{ trackId: T('t_a_kick'), fromBar: 11, toBar: 12 }] }).ops);
    expect(levels(cut)).toEqual([
      [1, 0],
      [9, -9],
      [13, -9],
    ]);
    const later = apply(doc, clipEdgeOps(doc, CATALOG, { trackId: T('t_a_kick'), bar: 9, edge: 'start', toBar: 7 }).ops);
    expect(levels(later)).toEqual([
      [1, 0],
      [7, -9],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Canonical form: set then clear changes nothing (sas-app's finding, S-381)
// ---------------------------------------------------------------------------

/** What a document plays, everything a renderer or a hash reads: lowering, exact-edge geometry, the arrangement hash payload. */
function plays(doc: ArrangementDoc, catalog: SceneCatalog) {
  const lowered = lowerLiteral(doc, catalog);
  return canonicalJson({
    lowered,
    geometry: planGeometry(lowered, catalog, { bpm: 113, sampleRate: 44100 }, { edges: 'exact' }),
    hash: exportArrangementPayload(lowered, 'h'),
  });
}

describe('set then clear: back where it was (canonical clip entries)', () => {
  it('sas-app’s case: −6 dB on the first of two clips, then cleared — the doc is as it was, with no cut at the split', () => {
    const doc = apply(docOf(['sc_a']), [{ op: 'set_layer_splits', variantId: V(1), trackId: T('t_a_kick'), splits: [3] }]);
    const set = apply(doc, clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 1, gainDb: -6 }]).ops);
    expect(set.variants[V(1)].layers[T('t_a_kick')]!.clips).toEqual([
      { bar: 1, atBeats: 0, gainDb: -6 },
      { bar: 3, atBeats: 0, gainDb: 0 },
    ]);
    const cleared = apply(set, clipFadeOps(set, CATALOG, [{ trackId: T('t_a_kick'), bar: 1, gainDb: null }]).ops);
    expect(canonicalJson(cleared)).toBe(canonicalJson(doc));
    expect(plays(cleared, CATALOG)).toBe(plays(doc, CATALOG));
  });

  it('an explicit 0 dB beside no gain is unity on both sides: one lane, no seam', () => {
    const doc = apply(docOf(['sc_a']), [
      { op: 'set_layer_splits', variantId: V(1), trackId: T('t_a_kick'), splits: [3] },
      { op: 'set_clip_gain', variantId: V(1), trackId: T('t_a_kick'), bar: 3, atBeats: 0, gainDb: 0 },
    ]);
    const lanes = lowerLiteral(doc, CATALOG).blocks[0].lanes.filter((l) => l.stem_ref === 't_a_kick');
    expect(lanes).toHaveLength(1);
    expect(plays(doc, CATALOG)).toBe(plays(apply(docOf(['sc_a']), [{ op: 'set_layer_splits', variantId: V(1), trackId: T('t_a_kick'), splits: [3] }]), CATALOG));
  });

  it('the same for fades: an explicit 0 where no fade plays, a shape written as the lane’s own, an explicit equal-power — none survive an edit', () => {
    const doc = apply(docOf(['sc_a']), [
      { op: 'set_layer_splits', variantId: V(1), trackId: T('t_a_kick'), splits: [3] },
      { op: 'set_layer_fade', variantId: V(1), trackId: T('t_a_bass'), fadeInBeats: 2, fadeInCurve: 'linear' },
    ]);
    // A fade in on the kick's second clip, then cleared: the doc as it was.
    const faded = apply(doc, clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_kick'), bar: 3, fadeIn: { beats: 2, curve: 'sCurve' } }]).ops);
    const cleared = apply(faded, clipFadeOps(faded, CATALOG, [{ trackId: T('t_a_kick'), bar: 3, fadeIn: { beats: null, curve: null } }]).ops);
    expect(canonicalJson(cleared)).toBe(canonicalJson(doc));
    // Raw entries saying what the lane would anyway: an edit on that lane drops them, and nothing plays differently.
    const noisy = apply(doc, [
      { op: 'set_clip_fade', variantId: V(1), trackId: T('t_a_kick'), bar: 3, atBeats: 0, fadeInBeats: 0, fadeOutBeats: 0 },
      { op: 'set_clip_fade', variantId: V(1), trackId: T('t_a_kick'), bar: 1, atBeats: 0, fadeInCurve: 'equalPower' },
    ]);
    expect(plays(noisy, CATALOG)).toBe(plays(doc, CATALOG));
    // An edit that changes nothing audible writes nothing; a real one leaves only what it means.
    expect(clipFadeOps(noisy, CATALOG, [{ trackId: T('t_a_kick'), bar: 2, fadeOut: { beats: 0 } }]).ops).toEqual([]);
    const touched = apply(noisy, clipFadeOps(noisy, CATALOG, [{ trackId: T('t_a_kick'), bar: 2, fadeOut: { beats: 1 } }]).ops);
    expect(touched.variants[V(1)].layers[T('t_a_kick')]!.clips).toEqual([{ bar: 3, atBeats: 0, fadeOutBeats: 1 }]);
    // The bass's lane shape (linear) written again on its clip is the lane's own: canonical, the clip names none.
    const bass = apply(doc, clipFadeOps(doc, CATALOG, [{ trackId: T('t_a_bass'), bar: 1, fadeIn: { beats: 3, curve: 'linear' } }]).ops);
    expect(bass.variants[V(1)].layers[T('t_a_bass')]!.clips).toEqual([{ bar: 1, atBeats: 0, fadeInBeats: 3, fadeInCurve: 'linear' }]);
  });

  it('120 random documents: setting any clip fade, shape or gain and putting it back leaves what plays (lowering, geometry, hash) exactly as it was; on a lane with nothing set, the doc too', () => {
    let pure = 0;
    for (let seed = 1; seed <= 120; seed++) {
      const catalog = seed % 4 === 0 ? CATALOG_68 : CATALOG;
      const { doc, r, total } = randomDoc(seed + 5000, catalog);
      const slots = timelineSlots(doc, catalog);
      const cellOf = (bar: number): number => {
        let cell = 0;
        for (const slot of slots) {
          const n = beatsPerBar(slot.scene?.meter ?? '4/4');
          if (bar < slot.startBar + slot.lengthBars) return cell + (bar - slot.startBar) * n;
          cell += slot.lengthBars * n;
        }
        return cell;
      };
      for (let i = 0; i < 4; i++) {
        const trackId = catalog.tracks[Math.floor(r() * catalog.tracks.length)].id;
        const bar = 1 + Math.floor(r() * total);
        const cells = layerCells(doc, catalog, trackId);
        const at = cellOf(bar);
        if (!cells[at]?.on) continue;
        // The clip's own start and end cells, and what it plays there now.
        let start = at;
        let end = at;
        const slot = slots.find((s) => bar >= s.startBar && bar < s.startBar + s.lengthBars)!;
        const first = cellOf(slot.startBar);
        const last = cellOf(slot.startBar + slot.lengthBars) - 1;
        const splitCells = new Set<number>();
        const lane = slot.variant.layers[trackId];
        const n = beatsPerBar(slot.scene?.meter ?? '4/4');
        for (const b of lane?.splits ?? []) splitCells.add(first + (b - 1) * n);
        while (start > first && cells[start - 1]?.on && !splitCells.has(start)) start--;
        while (end < last && cells[end + 1]?.on && !splitCells.has(end + 1)) end++;
        const was = { in: cells[start].fadeInBeats ?? 0, inCurve: cells[start].fadeInCurve, out: cells[end].fadeOutBeats ?? 0, outCurve: cells[end].fadeOutCurve, gain: cells[start].gainDb ?? 0 };
        const kind = Math.floor(r() * 3);
        const target = { trackId, bar };
        const change =
          kind === 0
            ? [{ ...target, fadeIn: { beats: was.in + 1.5, curve: 'sCurve' as const } }, { ...target, fadeIn: { beats: was.in || null, curve: (was.inCurve as never) ?? null } }]
            : kind === 1
              ? [{ ...target, fadeOut: { beats: was.out + 2 } }, { ...target, fadeOut: { beats: was.out || null } }]
              : [{ ...target, gainDb: was.gain - 4.5 }, { ...target, gainDb: was.gain || null }];
        const set = applyOps(doc, clipFadeOps(doc, catalog, [change[0]]).ops, { catalog });
        expect(set.dropped).toEqual([]);
        const back = applyOps(set.doc, clipFadeOps(set.doc!, catalog, [change[1]]).ops, { catalog });
        expect(back.dropped).toEqual([]);
        expect(plays(back.doc!, catalog)).toBe(plays(doc, catalog));
        // A lane with nothing of its own (no fades, gain or clip entries anywhere on the track): the doc itself comes back.
        const bare = Object.values(doc.variants).every((v) => {
          const l = v.layers[trackId];
          return !l?.fadeInBeats && !l?.fadeOutBeats && !l?.gainDb && !l?.clips && !l?.fadeInCurve && !l?.fadeOutCurve;
        });
        if (bare) {
          pure++;
          expect(canonicalJson(back.doc)).toBe(canonicalJson(doc));
        }
      }
    }
    expect(pure).toBeGreaterThan(5);
  }, 60_000); // random documents: generous under a loaded machine
});
