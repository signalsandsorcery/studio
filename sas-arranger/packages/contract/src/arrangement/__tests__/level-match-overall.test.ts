/**
 * "Match scene levels" on overall loudness (S-321, Steve's D-129: "make each
 * scene have equal perceived loudness" — the default): every usable scene
 * matches its whole-scene integrated loudness EXACTLY at the loudest common
 * level, T = min over them of LUFS + min(headroom, the boost limit); only the
 * cut limit leaves one inexact. A scene gain moves the whole scene, so the
 * mix inside it stays as set. Kick data plays no part. Guests go through the
 * joint solve on loudness shares; the verify pass corrects once; a re-run
 * writes nothing. (Kick mode is unchanged: kick-match*.test.ts pin it.)
 */
import { describe, expect, it } from 'vitest';

import { applyOps } from '../apply';
import {
  KICK_MATCH_DEFAULTS,
  kickMatchCorrection,
  kickMatchOps,
  kickMatchSummary,
  solveKickMatch,
  type KickMatchResult,
  type KickProfileReport,
  type KickProfileScene,
} from '../kickMatch';
import { seedDoc } from '../seed';
import { asArrangementId, type ArrangementDoc, type SceneId } from '../types';
import { CATALOG } from './scenarios';

/** A scene's profile: overall loudness L and peak P (dB); its kick is irrelevant here. */
const scene = (id: string, L: number, P: number, over: Partial<KickProfileScene> = {}): KickProfileScene => ({
  version: 'kp-1',
  scene_id: id,
  inputs_hash: `h:${id}`,
  no_kick: false,
  kel: { median: L - 2 },
  confidence: { value: 0.9 },
  peaks: { true_peak_dbtp: P },
  loudness: { integrated_lufs: L },
  ...over,
});
const report = (...scenes: KickProfileScene[]): KickProfileReport => ({ version: 'kp-1', scenes });
const byId = (r: KickMatchResult) => Object.fromEntries(r.scenes.map((s) => [s.sceneId, s]));
const gains = (r: KickMatchResult) => Object.fromEntries(r.scenes.map((s) => [s.sceneId, s.gainDb]));

describe('overall loudness is the default', () => {
  it('KICK_MATCH_DEFAULTS.matchOn is overall; a solve without a mode matches overall loudness', () => {
    expect(KICK_MATCH_DEFAULTS.matchOn).toBe('overall');
    const r = solveKickMatch(report(scene('a', -14, -8), scene('b', -12, -8)));
    expect([r.matchOn, r.status, r.kickTargetLufs]).toEqual(['overall', 'matched', null]);
  });
});

describe('every scene exactly at the loudest common loudness', () => {
  it('T = min(L + min(headroom, boost)); each scene lands on it; basis overall, no reason', () => {
    // Ceiling: the loudest peak today, −1 dBTP at least → −1. Each scene's reach: a −14 + min(7, +6) = −8, b −12 + 2 = −10,
    // c −16 + 5 = −11, d −10 + 1 = −9 → T = −11 (c's headroom binds).
    const r = solveKickMatch(report(scene('a', -14, -8), scene('b', -12, -3), scene('c', -16, -6), scene('d', -10, -2)));
    expect([r.ceilingDbtp, r.overallTargetLufs]).toEqual([-1, -11]);
    expect(gains(r)).toEqual({ a: 3, b: 1, c: 5, d: -1 });
    for (const s of r.scenes) expect([s.sceneId, s.basis, s.reason, s.capped, s.measuredLufs! + s.gainDb!]).toEqual([s.sceneId, 'overall', undefined, undefined, -11]);
  });

  it('a tight scene pulls everyone down — still exact; the boost limit binds the quietest', () => {
    const tight = solveKickMatch(report(scene('a', -14, -8), scene('b', -12, -2.5)));
    expect([tight.overallTargetLufs, gains(tight)]).toEqual([-10.5, { a: 3.5, b: 1.5 }]);
    const quiet = solveKickMatch(report(scene('a', -20, -30), scene('b', -12, -10)), { maxBoostDb: 6 });
    expect([quiet.overallTargetLufs, gains(quiet)]).toEqual([-14, { a: 6, b: -2 }]);
  });

  it('the cut limit is the only inexact case: reported with its residual', () => {
    const r = solveKickMatch(report(scene('quiet', -30, -20), scene('loud', -6, -1)), { maxCutDb: 12, maxBoostDb: 6 });
    // T = −24 (quiet + 6); loud would need −18: stopped at −12, 6 dB over.
    expect(r.overallTargetLufs).toBe(-24);
    expect(byId(r).loud).toMatchObject({ gainDb: -12, capped: 'cut', residualDb: -6 });
    expect(byId(r).quiet).toMatchObject({ gainDb: 6 });
    expect(byId(r).quiet.capped).toBeUndefined();
  });

  it('excluded and unmeasured scenes are left alone; kick data plays no part', () => {
    const r = solveKickMatch(
      report(
        scene('a', -14, -8),
        scene('noKick', -13, -8, { no_kick: true, kel: null }),
        scene('unclear', -15, -8, { confidence: { value: 0.1, reasons: ['bass on kick onsets'] } }),
        scene('skip', -20, -8),
        scene('broken', -12, -8, { loudness: { integrated_lufs: Number.NaN } })
      ),
      { exclude: ['skip'] }
    );
    const s = byId(r);
    expect([s.skip.basis, s.skip.reason, s.skip.gainDb]).toEqual(['excluded', 'excluded', null]);
    expect([s.broken.basis, s.broken.reason, s.broken.gainDb]).toEqual(['excluded', 'unmeasured', null]);
    for (const id of ['a', 'noKick', 'unclear']) expect([id, s[id].basis, s[id].reason, s[id].measuredLufs! + s[id].gainDb!]).toEqual([id, 'overall', undefined, r.overallTargetLufs]);
  });

  it('nothing usable: nothing changes', () => {
    const r = solveKickMatch(report(scene('a', -14, -8)), { exclude: ['a'] });
    expect([r.status, r.overallTargetLufs]).toEqual(['empty', null]);
  });
});

describe('guests: the joint solve on loudness shares', () => {
  it('a scene playing another home\'s layers: every scene lands within 0.1 dB of T, no modelled peak over the ceiling', () => {
    // The chorus is 70 % its own sound, 30 % the verse's (a guest): the verse's gain moves it too.
    const r = solveKickMatch(
      report(
        scene('verse', -16, -9, { homes: [{ scene_id: 'verse', kick_share: 1, loudness_share: 1, true_peak_dbtp: -9 }] }),
        scene('chorus', -12, -5, {
          homes: [
            { scene_id: 'chorus', kick_share: 1, loudness_share: 0.7, true_peak_dbtp: -6 },
            { scene_id: 'verse', kick_share: 0, loudness_share: 0.3, true_peak_dbtp: -11 },
          ],
        }),
        scene('drop', -11, -4)
      )
    );
    expect([r.matchOn, r.coupled, r.status]).toEqual(['overall', true, 'matched']);
    for (const s of r.scenes) {
      expect([s.sceneId, s.basis]).toEqual([s.sceneId, 'overall']);
      expect(Math.abs(s.modelledLufs! - r.overallTargetLufs!)).toBeLessThanOrEqual(0.1);
    }
  });
});

describe('guests: a scene whose sound is mostly another\'s', () => {
  it("can't steer its own loudness: it follows (said why), and doesn't hold T down", () => {
    // The break is 95 % the verse's layers (by loudness), though its own kick is all its own.
    const r = solveKickMatch(
      report(
        scene('verse', -16, -9),
        scene('drop', -11, -4),
        scene('break', -14, -8, {
          homes: [
            { scene_id: 'break', kick_share: 1, loudness_share: 0.05, true_peak_dbtp: -20 },
            { scene_id: 'verse', kick_share: 0, loudness_share: 0.95, true_peak_dbtp: -8 },
          ],
        })
      )
    );
    const s = byId(r);
    expect(s.break.reasons).toEqual(["its sound is mostly another scene's (a guest)"]);
    expect([s.verse.measuredLufs! + s.verse.gainDb!, s.drop.measuredLufs! + s.drop.gainDb!]).toEqual([r.overallTargetLufs, r.overallTargetLufs]);
  });
});

describe('guests: the verify pass corrects jointly on loudness', () => {
  const GUESTS = report(
    scene('verse', -16, -9, { homes: [{ scene_id: 'verse', kick_share: 1, loudness_share: 1, true_peak_dbtp: -9 }] }),
    scene('chorus', -12, -5, {
      homes: [
        { scene_id: 'chorus', kick_share: 1, loudness_share: 0.7, true_peak_dbtp: -6 },
        { scene_id: 'verse', kick_share: 0, loudness_share: 0.3, true_peak_dbtp: -11 },
      ],
    }),
    scene('drop', -11, -4)
  );
  /** The analysis re-measured with the gains in: each scene at its modelled level (+ an error), peaks moved by its own gain. */
  const remeasured = (r: KickMatchResult, chorusOff: number) =>
    report(
      ...GUESTS.scenes.map((s) => ({
        ...s,
        loudness: { integrated_lufs: byId(r)[s.scene_id].modelledLufs! + (s.scene_id === 'chorus' ? chorusOff : 0) },
        peaks: { true_peak_dbtp: s.peaks.true_peak_dbtp + byId(r)[s.scene_id].gainDb! },
      }))
    );

  it('within the tolerance: nothing; the chorus 1 dB under (bus FX): one joint correction puts every scene back on T', () => {
    const r = solveKickMatch(GUESTS);
    expect(kickMatchCorrection(r, remeasured(r, 0))).toBeNull();
    const fixed = kickMatchCorrection(r, remeasured(r, -1))!;
    expect([fixed.pass, fixed.matchOn, fixed.kickTargetLufs]).toEqual([2, 'overall', null]);
    expect(byId(fixed).chorus.gainDb!).toBeGreaterThan(byId(r).chorus.gainDb!);
    for (const s of fixed.scenes) expect([s.sceneId, Math.abs(s.modelledLufs! - fixed.overallTargetLufs!) <= 0.1]).toEqual([s.sceneId, true]);
  });
});

describe('writing it, re-running it, verifying it', () => {
  const doc = (): ArrangementDoc => seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
  const R = report(scene('sc_a', -14, -8), scene('sc_b', -12, -6), scene('sc_c', -16, -9));

  it('the evidence says matchOn overall (basis overall, no reason, no confidence); a re-run writes nothing', () => {
    const r = solveKickMatch(R);
    const ops = kickMatchOps(doc(), r, '2026-10-10T12:00:00Z');
    expect(ops).toHaveLength(3);
    const first = ops[0] as Extract<(typeof ops)[number], { op: 'set_scene_gain' }>;
    expect(first.gain).toMatchObject({ source: 'kick-match', match: { matchOn: 'overall', basis: 'overall', confidence: null } });
    expect(first.gain!.match!.reason).toBeUndefined();
    const after = applyOps(doc(), ops, { catalog: CATALOG }).doc!;
    expect(kickMatchOps(after, solveKickMatch(R), '2026-10-10T13:00:00Z')).toEqual([]);
  });

  it('a kick match written over it is a change (different evidence), and back again', () => {
    const overall = applyOps(doc(), kickMatchOps(doc(), solveKickMatch(R), 't'), { catalog: CATALOG }).doc!;
    const kick = kickMatchOps(overall, solveKickMatch(R, { matchOn: 'kick' }), 't');
    expect(kick.length).toBeGreaterThan(0);
    expect((kick[0] as Extract<(typeof kick)[number], { op: 'set_scene_gain' }>).gain!.match!.matchOn).toBeUndefined(); // kick evidence as before S-321
  });

  it('the verify pass: a scene 1 dB under after its gain (bus FX) is corrected; within the tolerance, nothing', () => {
    const r = solveKickMatch(R);
    const T = r.overallTargetLufs!;
    const heard = (bOff: number) =>
      report(...R.scenes.map((s) => ({ ...s, loudness: { integrated_lufs: T + (s.scene_id === 'sc_b' ? bOff : 0) }, peaks: { true_peak_dbtp: s.peaks.true_peak_dbtp + byId(r)[s.scene_id].gainDb! } })));
    expect(kickMatchCorrection(r, heard(-0.3))).toBeNull();
    const fixed = kickMatchCorrection(r, heard(-1))!;
    expect([fixed.pass, fixed.matchOn, gains(fixed).sc_b, gains(fixed).sc_a]).toEqual([2, 'overall', byId(r).sc_b.gainDb! + 1, byId(r).sc_a.gainDb]);
  });

  it('the summary names the basis and the level', () => {
    const names: Record<string, string> = { sc_a: 'Verse', sc_b: 'Chorus', sc_c: 'Bridge' };
    const text = kickMatchSummary(solveKickMatch(R), (id: SceneId) => names[id]);
    expect(text.split('\n')[0]).toMatch(/^Matched overall loudness: 3 scenes at −1\d\.\d LUFS — Verse [+−]\d\.\d, Chorus [+−]?\d\.\d, Bridge [+−]\d\.\d dB\.$/);
    const cut = kickMatchSummary(solveKickMatch(report(scene('quiet', -30, -20), scene('loud', -6, -1))), (id) => id);
    expect(cut).toContain('loud: 6.0 dB louder than the others — the cut limit stopped it.');
  });
});
