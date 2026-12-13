/**
 * S-370: a run that exact edges re-anchor (a phase jump) is framed from its
 * OWN phase. J15 frames carry a continuing run on sample for sample; exact
 * edges then exit the previous run and enter this one at its own loop beat,
 * so its frames must not keep the carried phase. They did: a pasted run
 * (phaseOffsetBeats 8) after a 6-bar chorus kept 24 beats of carried phase in
 * frames, and its span tail read from −8 beats — the engine refused the plan
 * ("sourceOffsetFrames: must be >= 0", SecondRain 2026-10-18).
 */
import { describe, expect, it } from 'vitest';

import { jsRound } from '../../time';
import { applyOps } from '../apply';
import { edgeRenderKey } from '../edges';
import { planGeometry } from '../geometry';
import { lowerLiteral } from '../lower';
import { seedOps } from '../seed';
import { asArrangementId, asSceneId, asTrackId, asVariantId, type ArrangementGeometry, type GeometryRun, type Op } from '../types';
import { CATALOG, SCENARIOS } from './scenarios';

const T = asTrackId;
const v = (n: number) => asVariantId(`arr-s370:v${n}`);

/** Two chorus instances by default (t_b_lead: an 8-bar loop, 32 beats), then `edits`. */
function geometry(edits: Op[], bpm = 120, edges: 'exact' | null = 'exact', scenes = ['sc_b', 'sc_b']): ArrangementGeometry {
  const seeded = applyOps(null, seedOps(CATALOG, scenes.map(asSceneId), { arrangementId: asArrangementId('arr-s370'), projectId: 'p', name: 's370' }), { catalog: CATALOG });
  const result = applyOps(seeded.doc, edits, { catalog: CATALOG });
  if (result.dropped.length > 0 || !result.doc) throw new Error(JSON.stringify(result.dropped));
  return planGeometry(lowerLiteral(result.doc, CATALOG), CATALOG, { bpm, sampleRate: 48000 }, edges ? { edges } : {});
}

const lead = (g: ArrangementGeometry): GeometryRun[] => g.layers.find((l) => l.stemRef === 't_b_lead')!.runs;
const mod = (x: number, n: number): number => ((x % n) + n) % n;

/** The chorus plays 6 bars (its lead exits at loop beat 24); chorus′'s lead is pasted from loop bar 3. */
const pasted = (mask: string): Op[] => [
  { op: 'set_variant_length', variantId: v(1), lengthBars: 6 },
  { op: 'set_layer_phase', variantId: v(2), trackId: T('t_b_lead'), phase: null, offsetBeats: 8 },
  { op: 'set_layer_play', variantId: v(2), trackId: T('t_b_lead'), play: { mask } },
];

describe('S-370: a phase jump frames the re-anchored run from its own phase', () => {
  it('the SecondRain shape: a span after a jump reads its tail from the window length, never below 0', () => {
    const g = geometry(pasted('11000000'));
    const fpb = (48000 * 60) / 120;
    const run = lead(g)[1];
    const key = edgeRenderKey('span', 8, 16);
    expect([run.continues, run.entry, run.entryLoopBeat, run.exit, run.exitLoopBeat, run.spanKey]).toEqual([undefined, 'entry', 8, 'exitTail', 16, key]);
    expect(run.sourceOffsetFrames).toBe(jsRound(8 * fpb)); // not 24 beats carried from the chorus
    const render = g.edgeRenders!.find((e) => e.stemRef === 't_b_lead' && e.key === key)!;
    const tail = run.segments![1];
    expect([tail.source, tail.sourceOffsetBeats, tail.sourceOffsetFrames]).toEqual(['span', 8, render.toFrame! - render.loopFrame!]);
    expect(tail.sourceOffsetFrames).toBe(jsRound(8 * fpb));
  });

  it("a jumped run over several passes: its seams and cold end fall where its own phase wraps", () => {
    // chorus′ is 8 bars, the lead plays all of it from loop beat 8: a seam at beat 24 of the run.
    const g = geometry(pasted('11111111'));
    const fpb = (48000 * 60) / 120;
    const run = lead(g)[1];
    expect([run.entry, run.entryLoopBeat, run.passes.length]).toEqual(['entry', 8, 2]);
    const seam = run.startFrame! + jsRound(24 * fpb);
    expect(run.passes[1].startFrame).toBe(seam);
    expect(run.coldEndFrame).toBe(seam);
    expect(run.segments!.map((s) => [s.source, s.startFrame, s.endFrame ?? null])).toEqual([
      ['entry', run.startFrame, seam],
      ['cold', seam, run.endFrame],
      ['entry', seam, null],
      ['exit', run.endFrame, null],
    ]);
  });

  it('J14 (the default edges) still splices: the run carries the previous phase on, sample for sample', () => {
    const g = geometry(pasted('11000000'), 120, null);
    const [prev, run] = lead(g);
    expect([prev.exit, run.continues, run.entry]).toEqual(['continue', true, 'cyclic']);
    expect(run.sourceOffsetFrames).toBe(mod(prev.sourceOffsetFrames! + prev.endFrame! - prev.startFrame!, run.loopFrames!));
  });

  it('a previous run ending on its seam that a jump breaks ends like any free end (87 bpm: no 1-frame carry pass)', () => {
    // verse, chorus, chorus′: the chorus plays its whole 8-bar loop from beat 16; at 87 bpm its
    // grid end is a frame past its loop's (J15 S-168).
    const edits: Op[] = [
      { op: 'set_layer_phase', variantId: v(3), trackId: T('t_b_lead'), phase: null, offsetBeats: 8 },
      { op: 'set_layer_play', variantId: v(3), trackId: T('t_b_lead'), play: { mask: '11000000' } },
    ];
    const scenes = ['sc_a', 'sc_b', 'sc_b'];
    const plain = lead(geometry(edits, 87, null, scenes))[0];
    expect([plain.exit, plain.passes.length]).toEqual(['continue', 2]); // J14 carries on: the 1-frame pass from source 0
    const prev = lead(geometry(edits, 87, 'exact', scenes))[0];
    expect([prev.exit, prev.passes.length, prev.tailKey]).toEqual(['tail', 1, edgeRenderKey('entry', 0)]);
    expect(prev.endFrame).toBe(prev.startFrame! + prev.loopFrames!);
  });

  it('every scenario: no segment reads before its render starts, and every un-carried run is framed from its own phase', () => {
    const geometries = [
      ...SCENARIOS.map((make) => {
        const s = make();
        return planGeometry(lowerLiteral(s.doc, s.lowerCatalog), s.lowerCatalog, { bpm: s.bpm, sampleRate: s.sampleRate }, { edges: 'exact' });
      }),
      geometry(pasted('11000000')),
      geometry(pasted('11111111')),
      geometry(pasted('00111000'), 89),
      geometry(pasted('11111111'), 87, 'exact', ['sc_b', 'sc_b']),
    ];
    for (const g of geometries) {
      const fpb = (g.sampleRate! * 60) / g.bpm;
      for (const layer of g.layers) {
        for (const run of layer.runs) {
          if (run.kind !== 'lane') continue;
          for (const s of run.segments ?? []) expect(s.sourceOffsetFrames ?? 0).toBeGreaterThanOrEqual(0);
          if (!run.continues) expect(run.sourceOffsetFrames).toBe(mod(jsRound(run.sourceOffsetBeats * fpb), run.loopFrames!));
        }
      }
    }
  });
});
