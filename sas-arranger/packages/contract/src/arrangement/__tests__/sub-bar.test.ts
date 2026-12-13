/**
 * Sub-bar detail (S-373, contract 0.12.0): audio regions at beat resolution.
 * `play` stays the covering bar mask; `LayerLane.subBar` refines it. The
 * document, the op, the lowered wire (covering bars + insets) and geometry.
 */
import { describe, expect, it } from 'vitest';

import { jsRound } from '../../time';
import { applyOps } from '../apply';
import { planGeometry } from '../geometry';
import { laneSpanQn, lowerLiteral } from '../lower';
import { seedOps } from '../seed';
import { beatsOf, onIntervals, playFromBeats } from '../subBar';
import { asArrangementId, asSceneId, asTrackId, asVariantId, type ArrangementDoc, type Op, type SceneCatalog } from '../types';
import { audibleBeats, paintedBeats } from './helpers';
import { CATALOG, CATALOG_68, SCENARIOS } from './scenarios';

const T = asTrackId;
const v = (n: number) => asVariantId(`arr-sb:v${n}`);


function docOf(scenes: string[], edits: Op[], catalog: SceneCatalog = CATALOG): ArrangementDoc {
  const seeded = applyOps(null, seedOps(catalog, scenes.map(asSceneId), { arrangementId: asArrangementId('arr-sb'), projectId: 'p', name: 'sb' }), { catalog });
  const result = applyOps(seeded.doc, edits, { catalog });
  if (result.dropped.length > 0 || !result.doc) throw new Error(JSON.stringify(result.dropped));
  return result.doc;
}

const lanesOf = (doc: ArrangementDoc, stem: string, catalog: SceneCatalog = CATALOG) =>
  lowerLiteral(doc, catalog).blocks.map((b) => b.lanes.filter((l) => l.stem_ref === stem));

describe('the helpers: bar mask + sub-bar play ↔ quarter-note intervals', () => {
  it('a covering bar split into its beats; others whole; merged across bars', () => {
    expect(onIntervals([true, true, false, true], { '2': '1100', '4': '0110' }, 4)).toEqual([
      [0, 6],
      [13, 15],
    ]);
    expect(onIntervals([true, false], undefined, 3)).toEqual([[0, 3]]);
  });

  it('per-beat cells round-trip to the canonical form (uniform bars have no entry)', () => {
    const beats = [true, true, true, true, false, false, true, true, false, false, false, false];
    expect(playFromBeats(beats, 3, 4)).toEqual({ bars: [true, true, false], subPlay: { '2': '0011' } });
    expect(beatsOf([true, true, false], { '2': '0011' }, 4)).toEqual(beats);
    expect(playFromBeats([true, true, false, false], 2, 2)).toEqual({ bars: [true, false] });
  });
});

describe('the document and the op', () => {
  it('set_layer_sub_bar: validated, entries under bars the lane does not play dropped, exact undo', () => {
    const doc = docOf(['sc_b'], [{ op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '11110000' } }]);
    const result = applyOps(doc, [
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { play: { '4': '1100', '6': '0011' }, splits: [{ bar: 2, atBeats: 2 }] } },
    ]);
    expect(result.dropped).toEqual([]);
    // Bar 6 is off in the mask: its entry is dropped (and the applied op says so).
    expect(result.doc!.variants[v(1)].layers[T('t_b_lead')].subBar).toEqual({ play: { '4': '1100' }, splits: [{ bar: 2, atBeats: 2 }] });
    expect(result.applied[0]).toMatchObject({ subBar: { play: { '4': '1100' } } });
    expect(applyOps(result.doc, result.inverse).doc).toEqual(doc);
  });

  it('refuses a sub-bar play that does not change inside its bar, and a point on the downbeat', () => {
    const doc = docOf(['sc_b'], []);
    for (const subBar of [{ play: { '1': '1111' } }, { play: { '1': '0000' } }, { play: { '0': '01' } }, { splits: [{ bar: 1, atBeats: 0 }] }]) {
      const r = applyOps(doc, [{ op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar } as Op]);
      expect(r.dropped.map((d) => d.reason)).toEqual(['invalid']);
    }
  });

  it('turning a partial bar off drops its sub-bar play; the undo restores both', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '11110000' } },
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { play: { '4': '1100' } } },
    ]);
    const r = applyOps(doc, [{ op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '11100000' } }]);
    expect(r.doc!.variants[v(1)].layers[T('t_b_lead')].subBar).toBeUndefined();
    expect(applyOps(r.doc, r.inverse).doc).toEqual(doc);
  });

  it('a resize truncates sub-bar detail past the new end; the undo restores it', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '11110001' } },
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { play: { '4': '1100', '8': '0011' } } },
    ]);
    const r = applyOps(doc, [{ op: 'set_variant_length', variantId: v(1), lengthBars: 6 }]);
    expect(r.doc!.variants[v(1)].layers[T('t_b_lead')].subBar).toEqual({ play: { '4': '1100' } });
    expect(applyOps(r.doc, r.inverse).doc).toEqual(doc);
  });

  it('an older lane (no subBar) and an older op replay exactly as before', () => {
    const ops: Op[] = [
      { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '00111100' } },
      { op: 'set_layer_splits', variantId: v(1), trackId: T('t_b_lead'), splits: [5] },
      { op: 'set_layer_phase', variantId: v(1), trackId: T('t_b_lead'), phase: null, segments: [{ fromBar: 5, offsetBeats: 0 }] },
    ];
    const doc = docOf(['sc_b'], ops);
    expect(doc.variants[v(1)].layers[T('t_b_lead')]).toEqual({ play: { mask: '00111100' }, splits: [5], phaseSegments: [{ fromBar: 5, offsetBeats: 0 }] });
  });
});

describe('lowering: covering whole bars plus insets', () => {
  it('a region ending on beat 2 of bar 4: exit_bar 5, exit inset 2 qn', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '11110000' } },
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { play: { '4': '1100' } } },
    ]);
    const [lane] = lanesOf(doc, 't_b_lead')[0];
    expect(lane).toMatchObject({ enter_bar: 1, exit_bar: 5, exit_inset_beats: 2, source_offset_beats: 0 });
    expect(lane.enter_inset_beats).toBeUndefined();
    expect(laneSpanQn(lane, 4, 8)).toEqual([0, 14]);
  });

  it('a region starting on beat 3 of bar 2: enter_bar 2, enter inset 2, the phase still read at the downbeat', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '01111000' } },
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { play: { '2': '0011' } } },
    ]);
    const [lane] = lanesOf(doc, 't_b_lead')[0];
    expect(lane).toMatchObject({ enter_bar: 2, enter_inset_beats: 2, exit_bar: 6, source_offset_beats: 4 });
  });

  it('a mid-bar end on the instance boundary is no carry-on: the next instance starts its own lane', () => {
    const doc = docOf(['sc_b', 'sc_b'], [
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { play: { '8': '1110' } } },
    ]);
    const [a, b] = lanesOf(doc, 't_b_lead');
    expect(a).toEqual([expect.objectContaining({ enter_bar: 1, exit_inset_beats: 1 })]);
    expect(a[0].exit_bar).toBeUndefined();
    expect(b).toEqual([expect.objectContaining({ enter_bar: 1, source_offset_beats: 0 })]);
  });

  it('a phase change off the downbeat cuts the lane there', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { phaseSegments: [{ fromBar: 3, atBeats: 2, offsetBeats: 0 }] } },
    ]);
    const lanes = lanesOf(doc, 't_b_lead')[0];
    expect(lanes.map((l) => [l.enter_bar, l.enter_inset_beats ?? 0, l.exit_bar ?? null, l.exit_inset_beats ?? 0, l.source_offset_beats])).toEqual([
      [1, 0, 4, 2, 0],
      [3, 2, null, 0, 30], // phase 0 at beat 10 → 30 (mod 32) at bar 3's downbeat
    ]);
  });

  it('6/8: a beat is an eighth (½ qn) — a region of the first four eighths of bar 2', () => {
    const doc = docOf(['sc_d'], [
      { op: 'set_layer_play', variantId: asVariantId('arr-sb:v1'), trackId: T('t_d_fiddle'), play: { mask: '01' } },
      { op: 'set_layer_sub_bar', variantId: asVariantId('arr-sb:v1'), trackId: T('t_d_fiddle'), subBar: { play: { '2': '111100' } } },
    ], CATALOG_68);
    const [lane] = lanesOf(doc, 't_d_fiddle', CATALOG_68)[0];
    expect(lane).toMatchObject({ enter_bar: 2, exit_inset_beats: 1 });
    expect(laneSpanQn(lane, 3, 2)).toEqual([3, 5]);
  });
});

describe('geometry: frames at beat positions, exact edges inside a pass', () => {
  it('a run of 3½ bars plays [0, 14) qn and exits with a span render at loop beat 14', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '11110000' } },
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { play: { '4': '1100' } } },
    ]);
    const g = planGeometry(lowerLiteral(doc, CATALOG), CATALOG, { bpm: 120, sampleRate: 48000 }, { edges: 'exact' });
    const run = g.layers.find((l) => l.stemRef === 't_b_lead')!.runs[0];
    const fpb = 24000;
    expect([run.startBeat, run.lengthBeats, run.endFrame, run.exit, run.exitLoopBeat]).toEqual([0, 14, jsRound(14 * fpb), 'exitTail', 14]);
    expect(g.edgeRenders!.find((e) => e.stemRef === 't_b_lead')).toMatchObject({ kind: 'span', loopBeat: 0, toBeat: 14 });
  });

  it('a run entering on beat 3: starts at qn 6 reading loop beat 6, an entry render there', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '01111111' } },
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { play: { '2': '0011' } } },
    ]);
    const g = planGeometry(lowerLiteral(doc, CATALOG), CATALOG, { bpm: 120, sampleRate: 48000 }, { edges: 'exact' });
    const run = g.layers.find((l) => l.stemRef === 't_b_lead')!.runs[0];
    expect([run.startBeat, run.lengthBeats, run.sourceOffsetBeats, run.sourceOffsetFrames, run.entry, run.entryLoopBeat]).toEqual([6, 26, 6, 6 * 24000, 'entry', 6]);
    expect(run.exit).toBe('tail');
  });

  it('the compiler convention plays the same span at beat resolution', () => {
    const doc = docOf(['sc_b'], [
      { op: 'set_layer_play', variantId: v(1), trackId: T('t_b_lead'), play: { mask: '01111000' } },
      { op: 'set_layer_sub_bar', variantId: v(1), trackId: T('t_b_lead'), subBar: { play: { '2': '0011', '5': '1000' } } },
    ]);
    const g = planGeometry(lowerLiteral(doc, CATALOG), CATALOG, { bpm: 120, sampleRate: 48000 }, { frames: 'compiler' });
    const run = g.layers.find((l) => l.stemRef === 't_b_lead')!.runs[0];
    expect([run.startBeat, run.lengthBeats, run.startFrame, run.endFrame]).toEqual([6, 11, 6 * 24000, 17 * 24000]);
  });
});

describe('what you paint is what plays, by the beat (S-373)', () => {
  it.each(SCENARIOS.map((make) => [make().name, make] as const))('%s: every painted beat plays, nothing else does', (_, make) => {
    const scenario = make();
    expect(audibleBeats(lowerLiteral(scenario.doc, scenario.lowerCatalog), scenario.lowerCatalog)).toEqual(paintedBeats(scenario.doc, scenario.lowerCatalog));
  });
});
