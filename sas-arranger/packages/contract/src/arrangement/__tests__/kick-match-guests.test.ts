/**
 * Guests in the kick match (S-270d): lowering keys a scene gain by the
 * track's HOME scene, so a guest layer moves with its home's gain. sas-app's
 * validation on fuckyak: "8 bars o"'s kick is 40.2% a C minor kick playing as
 * a guest, so C minor's gain moved it too and the old solve left it 1.05 LU
 * under. With `homes` the gains are solved jointly — one solve lands every
 * kick scene on T (within 0.1 dB), keeps every modelled peak under the
 * ceiling (an excluded host's too), and without guests nothing changes.
 *
 * The model is re-implemented here, independently of the solver.
 */
import { describe, expect, it } from 'vitest';

import {
  kickMatchCorrection,
  solveKickMatch as solveKickMatchAnyMode,
  type KickMatchOptions,
  type KickMatchResult,
  type KickProfileReport,
  type KickProfileScene,
} from '../kickMatch';

/** These tests pin the KICK mode (S-270): since S-321 the solver's default is overall loudness. */
const solveKickMatch = (r: KickProfileReport, o: KickMatchOptions = {}): KickMatchResult => solveKickMatchAnyMode(r, { matchOn: 'kick', ...o });

type HomeRow = { scene_id: string; kick_share: number; loudness_share: number; true_peak_dbtp: number | null };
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

// ---- the model, independently
const homesOf = (s: KickProfileScene): HomeRow[] => s.homes ?? [{ scene_id: s.scene_id, kick_share: 1, loudness_share: 1, true_peak_dbtp: Math.max(s.peaks.true_peak_dbtp, s.peaks.edges?.true_peak_dbtp ?? -Infinity) }];
const gainsOf = (r: KickMatchResult, fixed: Record<string, number> = {}): Record<string, number> => ({ ...fixed, ...Object.fromEntries(r.scenes.filter((x) => x.gainDb !== null).map((x) => [x.sceneId, x.gainDb!])) });
const share = (rows: HomeRow[], pick: (h: HomeRow) => number, g: Record<string, number>, db: 10 | 20) => {
  const sum = rows.reduce((n, h) => n + pick(h), 0);
  return db * Math.log10(rows.reduce((n, h) => n + (pick(h) / sum) * 10 ** ((g[h.scene_id] ?? 0) / db), 0));
};
const kelAfter = (s: KickProfileScene, g: Record<string, number>) => s.kel!.median + share(homesOf(s), (h) => h.kick_share, g, 10);
const loudAfter = (s: KickProfileScene, g: Record<string, number>) => s.loudness.integrated_lufs + share(homesOf(s), (h) => h.loudness_share, g, 10);
const peakAfter = (s: KickProfileScene, g: Record<string, number>) => {
  const rows = homesOf(s);
  const P = Math.max(s.peaks.true_peak_dbtp, s.peaks.edges?.true_peak_dbtp ?? -Infinity);
  if (rows.some((h) => h.true_peak_dbtp === null)) return P + Math.max(...rows.map((h) => g[h.scene_id] ?? 0));
  return P + share(rows, (h) => 10 ** (h.true_peak_dbtp! / 20), g, 20);
};

// ---- fuckyak, modelled: 8 bars o's kick is 40.2% C minor's (a guest in one of its variants)
const EIGHT = scene('eight', {
  kel: { median: -12 },
  confidence: { value: 0.8 },
  peaks: { true_peak_dbtp: -2 },
  loudness: { integrated_lufs: -11 },
  kick_layers: [
    { track_id: 'eight_kick', share: 0.598, home_scene_id: 'eight' },
    { track_id: 'cminor_kick', share: 0.402, home_scene_id: 'cminor' },
  ],
  homes: [
    { scene_id: 'cminor', kick_share: 0.402, loudness_share: 0.3, true_peak_dbtp: -6 },
    { scene_id: 'eight', kick_share: 0.598, loudness_share: 0.7, true_peak_dbtp: -3 },
  ],
});
const CMINOR = scene('cminor', { kel: { median: -8 }, peaks: { true_peak_dbtp: -2 }, loudness: { integrated_lufs: -9 } });
const HARDAF = scene('hardaf', { kel: { median: -10 }, peaks: { true_peak_dbtp: -4 }, loudness: { integrated_lufs: -10 } });
const FUCKYAK = report(EIGHT, CMINOR, HARDAF);
const byId = (r: KickMatchResult) => Object.fromEntries(r.scenes.map((s) => [s.sceneId, s]));

describe('guests: one joint solve', () => {
  it('every kick scene lands within 0.1 dB of T in ONE solve, and no modelled peak passes the ceiling', () => {
    const r = solveKickMatch(FUCKYAK);
    const g = gainsOf(r);
    expect([r.status, r.coupled, r.ceilingDbtp]).toEqual(['matched', true, -1]);
    for (const s of FUCKYAK.scenes) {
      expect(Math.abs(kelAfter(s, g) - r.kickTargetLufs!)).toBeLessThanOrEqual(0.1);
      expect(peakAfter(s, g)).toBeLessThanOrEqual(r.ceilingDbtp + 1e-9);
    }
    // 8 bars o's own peak (shared with C minor's guest) is what limits T here.
    expect(r.kickTargetLufs).toBeGreaterThan(-11);
    expect(r.kickTargetLufs).toBeLessThan(-10.5);
    expect(byId(r).eight).toMatchObject({ guestKickShare: 0.402 });
    expect(Math.abs(byId(r).eight.modelledLufs! - r.kickTargetLufs!)).toBeLessThanOrEqual(0.1);
  });

  it('the old solve (guests ignored) leaves 8 bars o more than 1 dB under — the validation’s miss', () => {
    const blind = solveKickMatch(report({ ...EIGHT, homes: undefined }, CMINOR, HARDAF));
    expect(blind.coupled).toBeUndefined();
    expect(blind.kickTargetLufs! - kelAfter(EIGHT, gainsOf(blind))).toBeGreaterThan(1);
  });

  it('deterministic: scene order doesn’t matter', () => {
    expect(solveKickMatch(report(HARDAF, CMINOR, EIGHT))).toEqual(solveKickMatch(FUCKYAK));
  });
});

describe('without guests: exactly as before', () => {
  const hot = report(
    scene('a', { kel: { median: -14 }, peaks: { true_peak_dbtp: 12 }, loudness: { integrated_lufs: -8 } }),
    scene('b', { kel: { median: -11 }, peaks: { true_peak_dbtp: 9 }, loudness: { integrated_lufs: -9 } }),
    scene('c', { no_kick: true, kel: null, peaks: { true_peak_dbtp: 7 }, loudness: { integrated_lufs: -16 } })
  );
  it('home ids on every kick layer, or `homes` naming only the scene itself, change nothing', () => {
    const plain = solveKickMatch(hot);
    const withHomes: KickProfileReport = {
      ...hot,
      scenes: hot.scenes.map((s) => ({
        ...s,
        kick_layers: s.no_kick ? [] : [{ track_id: `${s.scene_id}_kick`, share: 1, home_scene_id: s.scene_id }],
        homes: [{ scene_id: s.scene_id, kick_share: s.no_kick ? 0 : 1, loudness_share: 1, true_peak_dbtp: s.peaks.true_peak_dbtp }],
      })),
    };
    expect(solveKickMatch(withHomes)).toEqual(plain);
    expect(plain.coupled).toBeUndefined();
  });
});

describe('guests: limits and headroom couple too', () => {
  it('the boost limit binds on the guest-diluted scene: T comes down until it reaches T at +6 — still exact', () => {
    const roomy = report(
      { ...EIGHT, peaks: { true_peak_dbtp: -30 }, homes: EIGHT.homes!.map((h) => ({ ...h, true_peak_dbtp: -32 })) },
      { ...CMINOR, kel: { median: -9 }, peaks: { true_peak_dbtp: -30 } },
      { ...HARDAF, peaks: { true_peak_dbtp: -30 } }
    );
    const r = solveKickMatch(roomy);
    const g = gainsOf(r);
    expect(g.eight).toBeGreaterThanOrEqual(5.9);
    expect(g.eight).toBeLessThanOrEqual(6);
    for (const s of roomy.scenes) expect(Math.abs(kelAfter(s, g) - r.kickTargetLufs!)).toBeLessThanOrEqual(0.1);
  });

  it('an excluded host playing C minor’s layers: raising C minor would push its peak over, so T stays lower', () => {
    const intro = scene('intro', {
      no_kick: true,
      kel: null,
      peaks: { true_peak_dbtp: -1.5 },
      loudness: { integrated_lufs: -16 },
      homes: [
        { scene_id: 'cminor', kick_share: 0, loudness_share: 0.6, true_peak_dbtp: -2 },
        { scene_id: 'intro', kick_share: 0, loudness_share: 0.4, true_peak_dbtp: -9 },
      ],
    });
    const quietCm = { ...CMINOR, kel: { median: -12 }, peaks: { true_peak_dbtp: -10 } };
    const alone = solveKickMatch(report(quietCm, HARDAF));
    const hosted = solveKickMatch(report(quietCm, HARDAF, intro), { exclude: ['intro'] });
    const g = gainsOf(hosted);
    expect(peakAfter(intro, g)).toBeLessThanOrEqual(hosted.ceilingDbtp + 1e-9);
    expect(hosted.kickTargetLufs!).toBeLessThan(alone.kickTargetLufs! - 1);
    expect(byId(hosted).intro).toMatchObject({ basis: 'excluded', gainDb: null });
  });

  it('the cut limit is still the only inexact case', () => {
    const r = solveKickMatch(report(EIGHT, { ...CMINOR, kel: { median: 6 } }, HARDAF));
    const s = byId(r);
    expect(s.cminor).toMatchObject({ gainDb: -12, capped: 'cut' });
    const g = gainsOf(r);
    for (const s of [EIGHT, HARDAF]) expect(Math.abs(kelAfter(s, g) - r.kickTargetLufs!)).toBeLessThanOrEqual(0.1);
  });

  it('a scene whose kick is (almost) all another’s can’t steer it: it matches on overall loudness, and says why', () => {
    const borrowed = scene('borrowed', {
      homes: [
        { scene_id: 'borrowed', kick_share: 0.05, loudness_share: 0.5, true_peak_dbtp: -8 },
        { scene_id: 'cminor', kick_share: 0.95, loudness_share: 0.5, true_peak_dbtp: -8 },
      ],
    });
    const r = solveKickMatch(report(borrowed, CMINOR, HARDAF));
    expect(byId(r).borrowed).toMatchObject({ basis: 'overall', reason: 'low-confidence' });
    expect(byId(r).borrowed.reasons).toContain("its kick is mostly another scene's (a guest)");
  });

  it('a no-kick scene with guests matches its MODELLED overall loudness to the kick scenes’', () => {
    const pad = scene('pad', {
      no_kick: true,
      kel: null,
      peaks: { true_peak_dbtp: -12 },
      loudness: { integrated_lufs: -13 },
      homes: [
        { scene_id: 'hardaf', kick_share: 0, loudness_share: 0.3, true_peak_dbtp: -17 },
        { scene_id: 'pad', kick_share: 0, loudness_share: 0.7, true_peak_dbtp: -14 },
      ],
    });
    const r = solveKickMatch(report(EIGHT, CMINOR, HARDAF, pad));
    const g = gainsOf(r);
    expect(byId(r).pad).toMatchObject({ basis: 'overall', reason: 'no-kick' });
    expect(byId(r).pad.capped).toBeUndefined();
    expect(Math.abs(loudAfter(pad, g) - r.overallTargetLufs!)).toBeLessThanOrEqual(0.1);
  });
});

describe('the verify pass with guests', () => {
  /** What the analysis would measure with the gains in, per the model (shares at those gains); `tweak` adds the audio's own surprise. */
  const remeasure = (r: KickMatchResult, base: KickProfileReport, tweak: (s: KickProfileScene) => KickProfileScene = (s) => s): KickProfileReport => {
    const g = gainsOf(r);
    return {
      ...base,
      scenes: base.scenes.map((s) => {
        const rows = homesOf(s);
        const kSum = rows.reduce((n, h) => n + h.kick_share * 10 ** ((g[h.scene_id] ?? 0) / 10), 0);
        const lSum = rows.reduce((n, h) => n + h.loudness_share * 10 ** ((g[h.scene_id] ?? 0) / 10), 0);
        return tweak({
          ...s,
          kel: s.kel ? { median: kelAfter(s, g) } : null,
          peaks: { true_peak_dbtp: peakAfter(s, g) },
          loudness: { integrated_lufs: loudAfter(s, g) },
          ...(s.homes
            ? {
                homes: rows.map((h) => ({
                  scene_id: h.scene_id,
                  kick_share: kSum > 0 ? (h.kick_share * 10 ** ((g[h.scene_id] ?? 0) / 10)) / kSum : 0,
                  loudness_share: (h.loudness_share * 10 ** ((g[h.scene_id] ?? 0) / 10)) / lSum,
                  true_peak_dbtp: h.true_peak_dbtp === null ? null : h.true_peak_dbtp + (g[h.scene_id] ?? 0),
                })),
              }
            : {}),
        });
      }),
    };
  };

  it('audio that lands where the model said: nothing to correct', () => {
    const r = solveKickMatch(FUCKYAK);
    expect(kickMatchCorrection(r, remeasure(r, FUCKYAK))).toBeNull();
  });

  it('8 bars o lands 1 dB under (bus FX): one correction puts every kick scene back within 0.1 dB, jointly', () => {
    const r = solveKickMatch(FUCKYAK);
    const heard = remeasure(r, FUCKYAK, (s) => (s.scene_id === 'eight' ? { ...s, kel: { median: s.kel!.median - 1 } } : s));
    const c = kickMatchCorrection(r, heard)!;
    expect(c.pass).toBe(2);
    // From what was heard, the changes Δ must close the gap: model the heard report with Δ = new − old gains.
    const old = gainsOf(r);
    const now = gainsOf(c);
    const delta = Object.fromEntries(Object.keys(now).map((id) => [id, now[id] - (old[id] ?? 0)]));
    for (const s of heard.scenes) expect(Math.abs(kelAfter(s, delta) - c.kickTargetLufs!)).toBeLessThanOrEqual(0.1);
  });
});
