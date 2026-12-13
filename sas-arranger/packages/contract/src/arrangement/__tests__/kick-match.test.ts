/**
 * The kick-match solver (S-270, D-107) on the kp-1 example (the design note's
 * worked example) and on random reports:
 * - every confident kick scene matches EXACTLY at the loudest common level
 *   (T = min KEL + min(headroom, +6)); a tight scene pulls everyone down;
 * - only the cut limit can leave one inexact (reported);
 * - no-kick and low-confidence scenes match the kick scenes' resulting
 *   bars-weighted overall loudness, within their headroom and the limits;
 * - excluded / unmeasured scenes are left alone; deterministic; idempotent
 *   writes ("already matched"); the verify pass corrects once.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { applyOps } from '../apply';
import {
  clearKickMatchOps,
  formatGainDb,
  kickMatchCorrection,
  kickMatchOps,
  kickMatchStale,
  kickMatchSummary,
  sceneBars,
  solveKickMatch as solveKickMatchAnyMode,
  type KickMatchOptions,
  type KickMatchResult,
  type KickProfileReport,
  type KickProfileScene,
} from '../kickMatch';

/** These tests pin the KICK mode (S-270): since S-321 the solver's default is overall loudness. */
const solveKickMatch = (r: KickProfileReport, o: KickMatchOptions = {}): KickMatchResult => solveKickMatchAnyMode(r, { matchOn: 'kick', ...o });
import { lowerLiteral } from '../lower';
import type { ArrangementDoc, SceneCatalog, SceneId } from '../types';
import { CATALOG, SCENARIOS } from './scenarios';

const EXAMPLE = JSON.parse(readFileSync(resolve(__dirname, '../../../fixtures/kick-profile/kp-1-example.json'), 'utf8')) as KickProfileReport;
const BARS = { verse: 32, chorus: 32, drop: 16, intro: 8, bridge: 8 };
const byId = (r: ReturnType<typeof solveKickMatch>) => Object.fromEntries(r.scenes.map((s) => [s.sceneId, s]));
const scene = (id: string, over: Partial<KickProfileScene> = {}): KickProfileScene => ({
  version: 'kp-1',
  scene_id: id,
  inputs_hash: `h:${id}`,
  no_kick: false,
  kel: { median: -12 },
  confidence: { value: 0.9 },
  peaks: { true_peak_dbtp: -6 },
  loudness: { integrated_lufs: -11 },
  ...over,
});
const report = (...scenes: KickProfileScene[]): KickProfileReport => ({ version: 'kp-1', scenes });

describe('solveKickMatch: the worked example (D-107)', () => {
  it('kicks exactly at the loudest common level; no-kick and unclear scenes on overall loudness', () => {
    const r = solveKickMatch(EXAMPLE, { bars: BARS });
    expect([r.status, r.kickTargetLufs, r.overallTargetLufs]).toEqual(['matched', -10, -9]);
    const s = byId(r);
    expect([s.verse.gainDb, s.chorus.gainDb, s.drop.gainDb]).toEqual([4, 1, 0]);
    expect([s.verse.basis, s.chorus.basis, s.drop.basis]).toEqual(['kick', 'kick', 'kick']);
    expect(s.intro).toMatchObject({ basis: 'overall', reason: 'no-kick', gainDb: 6, capped: 'boost', residualDb: 1 });
    expect(s.bridge).toMatchObject({ basis: 'overall', reason: 'low-confidence', gainDb: 6, reasons: ['bass on kick onsets'] });
    expect(s.bridge.capped).toBeUndefined();
    // Headroom counts the edges' peak: verse −6.0 (edges) not −6.2 (loop).
    expect(s.verse.headroomDb).toBeCloseTo(5, 9);
  });

  it('a tight scene pulls everyone down — still an exact match', () => {
    const tight: KickProfileReport = { ...EXAMPLE, scenes: EXAMPLE.scenes.map((x) => (x.scene_id === 'drop' ? { ...x, peaks: { true_peak_dbtp: -0.5 } } : x)) };
    // Against an absolute −1 dBTP, drop is 0.5 over: everyone comes down 0.5.
    const absolute = byId(solveKickMatch(tight, { bars: BARS, ceilingMode: 'absolute' }));
    expect([absolute.verse.gainDb, absolute.chorus.gainDb, absolute.drop.gainDb]).toEqual([3.5, 0.5, -0.5]);
    // Relative (the default): drop's −0.5 is the loudest peak today, so it IS the ceiling — drop stays, nothing passes it.
    const relative = solveKickMatch(tight, { bars: BARS });
    expect([relative.ceilingDbtp, ...['verse', 'chorus', 'drop'].map((id) => byId(relative)[id].gainDb)]).toEqual([-0.5, 4, 1, 0]);
  });

  it('the limits are adjustable: a lower boost limit lowers the common level (verse can rise only 2 dB now)', () => {
    const r = solveKickMatch(EXAMPLE, { bars: BARS, maxBoostDb: 2 });
    const s = byId(r);
    expect([r.kickTargetLufs, r.overallTargetLufs]).toEqual([-12, -11]);
    expect([s.verse.gainDb, s.chorus.gainDb, s.drop.gainDb]).toEqual([2, -1, -2]);
    expect([s.intro.gainDb, s.intro.capped, s.intro.residualDb]).toEqual([2, 'boost', 3]);
  });
});

describe('solveKickMatch: the edges of the rules', () => {
  it('the cut limit is the only inexact case: that scene stops at −12 dB, reported; the rest match exactly', () => {
    const r = solveKickMatch(report(scene('loud', { kel: { median: 4 }, peaks: { true_peak_dbtp: -1.5 } }), scene('tight', { kel: { median: -14 }, peaks: { true_peak_dbtp: -1.5 } })));
    const s = byId(r);
    expect(r.kickTargetLufs).toBe(-13.5);
    expect(s.tight.gainDb).toBe(0.5);
    expect(s.loud).toMatchObject({ gainDb: -12, capped: 'cut', residualDb: -5.5 });
  });

  it('no confident kick anywhere: nothing changes (no ops); no scenes: empty', () => {
    const r = solveKickMatch(report(scene('a', { confidence: { value: 0.3 } }), scene('b', { no_kick: true, kel: null })));
    expect(r.status).toBe('no-kick');
    expect(r.scenes.every((s) => s.gainDb === null)).toBe(true);
    expect(solveKickMatch(report()).status).toBe('empty');
  });

  it('one kick scene: as loud as its headroom and the boost allow; the others match its overall loudness', () => {
    const s = byId(
      solveKickMatch(report(scene('kick', { peaks: { true_peak_dbtp: -4 } }), scene('pad', { no_kick: true, kel: null, loudness: { integrated_lufs: -20 }, peaks: { true_peak_dbtp: -30 } })))
    );
    // kick: −1 − (−4) = +3 of headroom; pad: −8 − (−20) = +12 wanted → the boost limit.
    expect([s.kick.gainDb, s.pad.gainDb, s.pad.capped, s.pad.residualDb]).toEqual([3, 6, 'boost', 6]);
    // Without that much headroom, the headroom stops it.
    const tight = byId(solveKickMatch(report(scene('kick', { peaks: { true_peak_dbtp: -4 } }), scene('pad', { no_kick: true, kel: null, loudness: { integrated_lufs: -20 }, peaks: { true_peak_dbtp: -5 } }))));
    expect([tight.pad.gainDb, tight.pad.capped]).toEqual([4, 'headroom']);
  });

  it('excluded and unmeasured scenes are left alone (no gain, no op)', () => {
    const s = byId(solveKickMatch(report(scene('a'), scene('b'), scene('c', { peaks: { true_peak_dbtp: Number.NaN } })), { exclude: ['b'] }));
    expect([s.b.reason, s.b.gainDb, s.c.reason, s.c.gainDb]).toEqual(['excluded', null, 'unmeasured', null]);
  });

  it('a boost is never rounded past the headroom', () => {
    // a binds: T = −12 + 3.96 = −8.04, so a needs +3.96 — exactly its headroom.
    const s = byId(solveKickMatch(report(scene('a', { peaks: { true_peak_dbtp: -4.96 } }), scene('b', { kel: { median: -10 }, peaks: { true_peak_dbtp: -30 } }))));
    expect(s.a.gainDb).toBe(3.9); // never 4.0
  });

  it('deterministic: scene order doesn’t matter; a repeated scene, the last wins', () => {
    const a = solveKickMatch(EXAMPLE, { bars: BARS });
    const shuffled = solveKickMatch({ ...EXAMPLE, scenes: [...EXAMPLE.scenes].reverse() }, { bars: BARS });
    expect(shuffled).toEqual(a);
    const twice = solveKickMatch(report(scene('a', { kel: { median: -30 } }), scene('a'), scene('b')));
    expect(byId(twice).a.measuredLufs).toBe(-12);
  });

  it('without bars the overall target is the plain mean of the kick scenes', () => {
    expect(solveKickMatch(EXAMPLE).overallTargetLufs).toBeCloseTo(-9, 9);
    const uneven = report(scene('a', { loudness: { integrated_lufs: -10 } }), scene('b', { loudness: { integrated_lufs: -14 } }), scene('n', { no_kick: true, kel: null }));
    // Both kicks rise +5 (their headroom): −10 → −5 and −14 → −9.
    expect(solveKickMatch(uneven).overallTargetLufs).toBeCloseTo(-7, 9);
    expect(solveKickMatch(uneven, { bars: { a: 3, b: 1 } }).overallTargetLufs).toBeCloseTo(-6, 9);
  });
});

describe('the ceiling (S-270 validation: hot, unlimited pre-master sums)', () => {
  // Steve's arrangements: the summed scenes peak at +7…+12 dBTP pre-master and play without audible clipping.
  const hot = report(
    scene('a', { kel: { median: -14 }, peaks: { true_peak_dbtp: 12 }, loudness: { integrated_lufs: -8 } }),
    scene('b', { kel: { median: -11 }, peaks: { true_peak_dbtp: 9 }, loudness: { integrated_lufs: -9 } }),
    scene('c', { kel: { median: -12 }, peaks: { true_peak_dbtp: 7 }, loudness: { integrated_lufs: -10 } })
  );

  it('relative (the default): nothing may peak above the arrangement’s loudest peak today — an exact match', () => {
    const r = solveKickMatch(hot);
    const s = byId(r);
    expect([r.ceilingDbtp, r.kickTargetLufs]).toEqual([12, -14]);
    expect([s.a.gainDb, s.b.gainDb, s.c.gainDb]).toEqual([0, -3, -2]);
    expect(r.scenes.some((x) => x.capped)).toBe(false);
  });

  it('absolute −1 dBTP: every scene is already over, so all it can do is cut — and the cut limit stops it (the validation’s finding)', () => {
    const r = solveKickMatch(hot, { ceilingMode: 'absolute' });
    expect(r.ceilingDbtp).toBe(-1);
    expect(r.scenes.map((x) => [x.gainDb, x.capped])).toEqual([
      [-12, 'cut'],
      [-12, 'cut'],
      [-12, 'cut'],
    ]);
  });

  it('a quiet arrangement keeps −1 dBTP as its ceiling (the relative one never drops below it)', () => {
    expect(solveKickMatch(EXAMPLE).ceilingDbtp).toBe(-1); // its loudest peak is −1.5
  });

  it('the export’s limiting is estimated: the whole mix to −14 LUFS, then the −1 dBTP limiter', () => {
    // Equal kicks and loudness (no gains): the mix is −10 LUFS, so the master adds −4 dB; x peaks at +8 → +4, 5 dB over −1.
    const flat = report(scene('x', { peaks: { true_peak_dbtp: 8 }, loudness: { integrated_lufs: -10 } }), scene('y', { peaks: { true_peak_dbtp: -6 }, loudness: { integrated_lufs: -10 } }));
    expect(solveKickMatch(flat).exportLimiting).toEqual({ beforeDb: 5, afterDb: 5, sceneId: 'x' });
  });

  it('a uniformly louder render masters to the same export: the limiting follows the balance, not the level', () => {
    const louder: KickProfileReport = {
      ...hot,
      scenes: hot.scenes.map((x) => ({ ...x, kel: { median: x.kel!.median + 3 }, peaks: { true_peak_dbtp: x.peaks.true_peak_dbtp + 3 }, loudness: { integrated_lufs: x.loudness.integrated_lufs + 3 } })),
    };
    const a = solveKickMatch(hot);
    const b = solveKickMatch(louder);
    expect(b.scenes.map((x) => x.gainDb)).toEqual(a.scenes.map((x) => x.gainDb));
    expect(b.exportLimiting).toEqual(a.exportLimiting);
  });

  it('the summary warns when the match would make the export limit audibly (over 6 dB, and more than before)', () => {
    const r = { ...solveKickMatch(hot), exportLimiting: { beforeDb: 4.1, afterDb: 7.2, sceneId: 'a' as SceneId } };
    expect(kickMatchSummary(r, (id) => id.toUpperCase()).split('\n').at(-1)).toBe(
      "Export: the master's limiter will hold back up to 7.2 dB (A), up from 4.1 — expect audible limiting."
    );
  });

  it('the verify pass keeps the solve’s ceiling (the peaks before the gains), not the remeasured ones', () => {
    const r = solveKickMatch(hot);
    const linear: KickProfileReport = {
      ...hot,
      scenes: hot.scenes.map((x) => {
        const g = r.scenes.find((y) => y.sceneId === x.scene_id)!.gainDb!;
        return { ...x, kel: { median: x.kel!.median + g }, peaks: { true_peak_dbtp: x.peaks.true_peak_dbtp + g }, loudness: { integrated_lufs: x.loudness.integrated_lufs + g } };
      }),
    };
    expect(kickMatchCorrection(r, linear)).toBeNull();
    // A bus limiter's release lets b overshoot today's loudest peak by 0.6 dB: everyone comes down 0.6.
    const over = { ...linear, scenes: linear.scenes.map((x) => (x.scene_id === 'b' ? { ...x, peaks: { true_peak_dbtp: 12.6 } } : x)) };
    const c = kickMatchCorrection(r, over)!;
    expect(c.scenes.map((x) => x.gainDb)).toEqual([-0.6, -3.6, -2.6]);
  });
});

describe('solveKickMatch: random reports (a property sweep)', () => {
  it('no gain past its headroom or the limits; every kick scene not cut-limited lands on the target (±0.1 dB)', () => {
    let seed = 20261006;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let n = 0; n < 400; n++) {
      const scenes = Array.from({ length: 2 + Math.floor(rnd() * 7) }, (_, i) =>
        scene(`s${i}`, {
          no_kick: rnd() < 0.15,
          kel: { median: -24 + rnd() * 22 },
          confidence: { value: rnd() },
          peaks: { true_peak_dbtp: -14 + rnd() * 14.5 },
          loudness: { integrated_lufs: -26 + rnd() * 20 },
        })
      ).map((s) => (s.no_kick ? { ...s, kel: null } : s));
      const r = solveKickMatch(report(...scenes), { bars: Object.fromEntries(scenes.map((s) => [s.scene_id, 1 + Math.floor(rnd() * 32)])) });
      for (const s of r.scenes) {
        if (s.gainDb === null) continue;
        expect(s.gainDb).toBeLessThanOrEqual(6 + 1e-9);
        expect(s.gainDb).toBeGreaterThanOrEqual(-12 - 1e-9);
        if (s.capped !== 'cut') expect(s.gainDb).toBeLessThanOrEqual(s.headroomDb! + 1e-9);
        if (s.basis === 'kick' && !s.capped) expect(Math.abs(s.measuredLufs! + s.gainDb - r.kickTargetLufs!)).toBeLessThanOrEqual(0.1 + 1e-9);
      }
    }
  });
});

describe('writing it into the arrangement', () => {
  const catalog: SceneCatalog = { ...CATALOG, scenes: CATALOG.scenes };
  const doc = (): ArrangementDoc => SCENARIOS[0]().doc; // paint: sc_a, sc_b, sc_c
  const profile = report(
    scene('sc_a', { kel: { median: -14 }, peaks: { true_peak_dbtp: -6 } }),
    scene('sc_b', { kel: { median: -11 }, peaks: { true_peak_dbtp: -2 } }),
    scene('sc_c', { no_kick: true, kel: null, loudness: { integrated_lufs: -16 } }),
    scene('elsewhere')
  );

  it('one set_scene_gain per scene in this arrangement, with its evidence; lowering then plays them', () => {
    const d = doc();
    const r = solveKickMatch(profile, { bars: sceneBars(d) });
    const ops = kickMatchOps(d, r, '2026-10-06T12:00:00Z');
    expect(ops.map((o) => (o as { sceneId: string }).sceneId)).toEqual(['sc_a', 'sc_b', 'sc_c']);
    const applied = applyOps(d, ops, { catalog });
    expect(applied.dropped).toEqual([]);
    // sc_b binds (−11 + 1 of headroom): the kicks meet at −10, so sc_a rises 4.
    expect(applied.doc!.sceneGains!['sc_a' as SceneId]).toEqual({
      gainDb: 4,
      source: 'kick-match',
      match: { basis: 'kick', measuredLufs: -14, targetLufs: -10, confidence: 0.9, headroomDb: 5, ceilingDbtp: -1, inputs: 'h:sc_a', analysis: 'kp-1', at: '2026-10-06T12:00:00Z' },
    });
    const kick = lowerLiteral(applied.doc!, catalog).blocks.flatMap((b) => b.lanes).find((l) => l.stem_ref === 't_a_kick')!;
    expect(kick.gain_db).toBe(4);
    // Run again later, nothing changed: an empty batch ("already matched").
    expect(kickMatchOps(applied.doc!, solveKickMatch(profile, { bars: sceneBars(d) }), '2026-10-07T09:00:00Z')).toEqual([]);
    // Reset: the kick-matched gains go, a hand-set one stays.
    const withManual = applyOps(applied.doc, [{ op: 'set_scene_gain', sceneId: 'sc_c' as SceneId, gain: { gainDb: 1, source: 'manual' } }], { catalog }).doc!;
    expect(clearKickMatchOps(withManual)).toEqual([
      { op: 'set_scene_gain', sceneId: 'sc_a', gain: null },
      { op: 'set_scene_gain', sceneId: 'sc_b', gain: null },
    ]);
    // Stale when the analysis now measures something else.
    expect(kickMatchStale(applied.doc!.sceneGains!['sc_a' as SceneId], { inputs_hash: 'h:sc_a' })).toBe(false);
    expect(kickMatchStale(applied.doc!.sceneGains!['sc_a' as SceneId], { inputs_hash: 'h:sc_a:fader-moved' })).toBe(true);
  });

  it('no kick anywhere: no ops', () => {
    expect(kickMatchOps(doc(), solveKickMatch(report(scene('sc_a', { no_kick: true, kel: null }))), 't')).toEqual([]);
  });
});

describe('the verify pass', () => {
  /** The analysis WITH the gains in, as linear audio would measure it. */
  const heard = (r: ReturnType<typeof solveKickMatch>, base: KickProfileReport, tweak: (s: KickProfileScene) => KickProfileScene = (s) => s): KickProfileReport => ({
    ...base,
    scenes: base.scenes.map((s) => {
      const g = r.scenes.find((x) => x.sceneId === s.scene_id)?.gainDb ?? 0;
      return tweak({
        ...s,
        kel: s.kel ? { median: s.kel.median + g } : null,
        peaks: { true_peak_dbtp: s.peaks.true_peak_dbtp + g, ...(s.peaks.edges ? { edges: { true_peak_dbtp: s.peaks.edges.true_peak_dbtp + g } } : {}) },
        loudness: { integrated_lufs: s.loudness.integrated_lufs + g },
      });
    }),
  });

  it('linear audio lands where predicted: nothing to correct', () => {
    const r = solveKickMatch(EXAMPLE, { bars: BARS });
    expect(kickMatchCorrection(r, heard(r, EXAMPLE))).toBeNull();
  });

  it('a bus compressor holds a kick 1 dB under: only that scene moves', () => {
    const r = solveKickMatch(EXAMPLE, { bars: BARS });
    const c = kickMatchCorrection(r, heard(r, EXAMPLE, (s) => (s.scene_id === 'verse' ? { ...s, kel: { median: s.kel!.median - 1 } } : s)))!;
    const s = byId(c);
    expect([c.pass, s.verse.gainDb, s.chorus.gainDb, s.drop.gainDb]).toEqual([2, 5, 1, 0]);
  });

  it('a kick scene over the ceiling after its gain: everyone comes down by the overshoot (still matched)', () => {
    const r = solveKickMatch(EXAMPLE, { bars: BARS });
    const c = kickMatchCorrection(r, heard(r, EXAMPLE, (s) => (s.scene_id === 'chorus' ? { ...s, peaks: { true_peak_dbtp: -0.2 } } : s)))!;
    const s = byId(c);
    expect([s.verse.gainDb, s.chorus.gainDb, s.drop.gainDb]).toEqual([3.2, 0.2, -0.8]);
    expect(c.kickTargetLufs).toBeCloseTo(-10.8, 9);
  });

  it('a no-kick scene over the ceiling: only it comes down', () => {
    const r = solveKickMatch(EXAMPLE, { bars: BARS });
    const c = kickMatchCorrection(r, heard(r, EXAMPLE, (s) => (s.scene_id === 'intro' ? { ...s, peaks: { true_peak_dbtp: 0 } } : s)))!;
    const s = byId(c);
    expect([s.intro.gainDb, s.verse.gainDb, s.chorus.gainDb]).toEqual([5, 4, 1]);
  });
});

describe('words', () => {
  it('the summary: the matched kicks, then a line per flagged scene', () => {
    const names: Record<string, string> = { verse: 'Verse', chorus: 'Chorus', drop: 'Drop', intro: 'Intro', bridge: 'Bridge' };
    expect(kickMatchSummary(solveKickMatch(EXAMPLE, { bars: BARS }), (id) => names[id])).toBe(
      [
        'Kicks matched across 3 scenes — Chorus +1.0, Drop 0.0, Verse +4.0 dB.',
        'Bridge: kick unclear — matched on overall loudness (+6.0 dB).',
        'Intro: no kick — matched on overall loudness (+6.0 dB), 1.0 dB under (boost limit).',
      ].join('\n')
    );
    expect(kickMatchSummary(solveKickMatch(report()), String)).toBe('No scenes to measure.');
    expect([formatGainDb(2), formatGainDb(-1.04), formatGainDb(0)]).toEqual(['+2.0 dB', '−1.0 dB', '0.0 dB']);
  });
});
