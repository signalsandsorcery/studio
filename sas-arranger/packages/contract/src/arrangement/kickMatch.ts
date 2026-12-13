/**
 * "Match scene levels" (S-321, Steve's D-129 — the default: every scene's
 * whole-scene perceived loudness, `matchOn: 'overall'`) and "Normalize kick
 * levels" (S-270, D-106 / D-107 — `matchOn: 'kick'`): the solver, pure and shared
 * by the desktop, the web, the agent tool and the gateway. Its input is the
 * analysis's kick profile per scene (sas-audio-tool `kick-profile`, kp-1);
 * its output, one gain per scene — written as scene gains (`set_scene_gain`),
 * which lowering folds into every lane, so every renderer honours them.
 *
 * Steve's rules (D-107):
 * - Every confident kick scene matches EXACTLY, at the loudest common kick
 *   level all of them allow: T = min over them of KEL + min(headroom to the
 *   ceiling, the boost limit). One tight scene pulls everyone down.
 * - The only inexact case is the cut limit: a scene that would need more cut
 *   is cut by the limit and reported.
 * - Scenes without a kick, and low-confidence ones (flagged), match on
 *   OVERALL loudness: the kick scenes' resulting bars-weighted mean, within
 *   their own headroom and the limits.
 * - Limits +6 / −12 dB (adjustable), 0.1 dB steps, deterministic; one verify
 *   pass after applying (`kickMatchCorrection`).
 *
 * Overall loudness (S-321, the default): every usable scene matches its
 * integrated loudness EXACTLY at the loudest common level, T = min over them
 * of LUFS + min(headroom to the ceiling, the boost limit) — the same rule
 * the kick scenes follow, on the whole scene; only the cut limit leaves one
 * inexact. A scene gain moves the whole scene, so the mix inside it stays
 * exactly as the artist set it.
 *
 * Every level is measured WITHOUT scene gains (re-runs replace, never stack)
 * and pre-master; a whole-scene gain moves every measure by exactly itself.
 *
 * The ceiling (S-270 validation): the arrangement's pre-master sum is float
 * and unlimited — live it goes straight to the device (unity master, no
 * master plugins, a monitor-only chain), and on Steve's arrangements it
 * already peaks at +7…+12 dBTP without audible clipping. So "without
 * clipping" is RELATIVE: no scene may peak above the arrangement's loudest
 * current peak (−1 dBTP at least) — nothing new plays hotter than today.
 * The export masters the whole mix to −14 LUFS behind a −1 dBTP limiter, so
 * it never clips; its limiting depends on the kick-matched BALANCE (a common
 * shift is normalized away), so it is estimated and reported, not solved for.
 *
 * Guests (S-270d): lowering keys a scene gain by a track's HOME scene, so a
 * guest layer moves with its home's gain, not its host's. When a scene plays
 * layers from other homes, its profile carries `homes` (each home's share of
 * the kick and of the loudness, and its own peak), and every level is a
 * function of all the gains: KEL_s(g) = KEL_s + 10·log10(Σ_h kick_h·10^(g_h/10)),
 * L_s(g) likewise with the loudness shares, the peak anchored to the measured
 * one (Σ of the homes' peak amplitudes). The gains are then solved JOINTLY —
 * the loudest common kick level T every kick scene reaches exactly, found by
 * bisection, each T settled by a fixed-point iteration — so one solve lands
 * every kick scene on T. Without guests the closed form above is used as is.
 */
import { canonicalJson } from './canonical';
import { orderedInstances } from './order';
import type { ArrangementDoc, Op, SceneGain, SceneGainMatch, SceneId } from './types';

// ---------------------------------------------------------------------------
// The analysis's output (kp-1), as sas-audio-tool writes it
// ---------------------------------------------------------------------------

/** One scene's kick profile (sas-audio-tool `kick-profile`, kp-1): levels WITHOUT scene gains, pre-master. */
export interface KickProfileScene {
  version: string;
  scene_id: string;
  /** What was measured (stem content hashes, layer gains, the kp version): a different hash = "levels changed since". */
  inputs_hash: string;
  no_kick: boolean;
  /** Kick event loudness (LUFS units): the median is what's matched. Null without a kick. */
  kel: { median: number; power_mean?: number } | null;
  confidence: { value: number; reasons?: string[] };
  kick_layers?: Array<{ track_id: string; share: number; home_scene_id?: string; [extra: string]: unknown }>;
  dominant_track_id?: string | null;
  /** The summed scene's peaks (and at its entry / exit edges). */
  peaks: {
    true_peak_dbtp: number;
    sample_peak_dbfs?: number;
    edges?: { true_peak_dbtp: number; sample_peak_dbfs?: number };
  };
  loudness: { integrated_lufs: number; short_term_max_lufs?: number };
  /** Bus FX after a kick layer: a gain isn't exactly linear through them (the verify pass checks). */
  nonlinear_after_kick?: boolean;
  /**
   * Present only when the scene plays layers from more than one home scene (a
   * guest, S-270d): per home, its share of the scene's kick and of its
   * loudness energy (each Σ = 1; kick shares all 0 without a kick), and the
   * true peak of that home's layers alone (null when unmeasured).
   */
  homes?: Array<{ scene_id: string; kick_share: number; loudness_share: number; true_peak_dbtp: number | null }>;
  [extra: string]: unknown;
}

export interface KickProfileReport {
  version: string;
  scenes: KickProfileScene[];
}

// ---------------------------------------------------------------------------
// The solver
// ---------------------------------------------------------------------------

export interface KickMatchOptions {
  /**
   * What the scenes match on (S-321): 'overall' (the default) = each scene's
   * whole-scene integrated loudness; 'kick' = the kicks (S-270), with
   * no-kick / unclear scenes on overall loudness.
   */
  matchOn?: KickMatchOn;
  /**
   * 'relative' (default): no scene may peak above the arrangement's loudest
   * current pre-master peak, `ceilingDbtp` being the lowest that ceiling can
   * be. 'absolute': `ceilingDbtp` itself.
   */
  ceilingMode?: 'relative' | 'absolute';
  /** The ceiling (absolute mode) or its floor (relative mode), dBTP pre-master. */
  ceilingDbtp?: number;
  /** The export master (S-058) the limiting estimate models: its loudness target and limiter ceiling. */
  exportTargetLufs?: number;
  exportCeilingDbtp?: number;
  /** The most a scene may be raised (dB, ≥ 0). */
  maxBoostDb?: number;
  /** The most a scene may be lowered (dB, given as a positive number). */
  maxCutDb?: number;
  /** A kick below this confidence doesn't set the target; its scene matches on overall loudness. */
  minConfidence?: number;
  /** Scenes left exactly as they are. */
  exclude?: readonly string[];
  /** How many bars each scene plays in the arrangement (`sceneBars`): the weights of the overall target. */
  bars?: Readonly<Record<string, number>>;
  /**
   * The gains of scenes this solve doesn't set — excluded or unmeasured ones,
   * or homes outside the report — so their guests elsewhere are modelled at
   * their real level (S-270d). Default 0.
   */
  fixedGains?: Readonly<Record<string, number>>;
}

export type KickMatchOn = 'overall' | 'kick';

export const KICK_MATCH_DEFAULTS = {
  matchOn: 'overall' as KickMatchOn,
  ceilingMode: 'relative',
  ceilingDbtp: -1,
  maxBoostDb: 6,
  maxCutDb: 12,
  minConfidence: 0.6,
  exportTargetLufs: -14,
  exportCeilingDbtp: -1,
} as const;

/** The export master's limiter works this hard and it's audible (the master's own warning). */
export const EXPORT_LIMITING_WARN_DB = 6;

/** How a scene was handled. */
export type KickMatchBasis = 'kick' | 'overall' | 'excluded';

export interface KickMatchScene {
  sceneId: SceneId;
  basis: KickMatchBasis;
  /** Why `overall` (no kick / an unclear one), or why `excluded` (asked to / its numbers aren't usable). */
  reason?: 'no-kick' | 'low-confidence' | 'excluded' | 'unmeasured';
  /** The level matched on: KEL for `kick`, integrated LUFS for `overall`; null when excluded. */
  measuredLufs: number | null;
  /** The level it was matched to; null when excluded or nothing matched. */
  targetLufs: number | null;
  /** The new scene gain (0.1 dB steps); null = leave the scene's gain as it is. */
  gainDb: number | null;
  /** Headroom to the ceiling before the gain (dB; negative = already over). */
  headroomDb: number | null;
  confidence: number | null;
  /** A limit stopped it short of the target. */
  capped?: 'cut' | 'boost' | 'headroom';
  /** Target − (measured + gain), dB: + = under the target, − = over. Present when capped. */
  residualDb?: number;
  /** The analysis's words when the confidence is low. */
  reasons?: string[];
  inputs: string | null;
  bars: number;
  /** With guests (S-270d): the share of its kick that is other scenes' (their gains move it too). */
  guestKickShare?: number;
  /** With guests: its matched level as the model has it after every gain (KEL or LUFS). */
  modelledLufs?: number;
}

export interface KickMatchResult {
  /** What the scenes were matched on (S-321); absent on a result made before it = 'kick'. */
  matchOn?: KickMatchOn;
  /** 'matched' · 'no-kick' (kick mode: no confident kick scene, nothing changes) · 'empty' (nothing measured). */
  status: 'matched' | 'no-kick' | 'empty';
  /** The common kick level (KEL, LUFS units); null unless matched. */
  kickTargetLufs: number | null;
  /** The overall level the other scenes match; null unless matched. */
  overallTargetLufs: number | null;
  /** By scene id (deterministic). */
  scenes: KickMatchScene[];
  /** The analysis version the result came from. */
  analysis: string;
  /** The verify pass that produced it (1 = the first solve). */
  pass: number;
  /** The pre-master true-peak ceiling the headrooms are measured to (dBTP). */
  ceilingDbtp: number;
  /**
   * The export master's limiting, estimated before and after these gains
   * (dB of peak gain reduction, the worst scene), or null without levels.
   * Reported, never solved for: it follows the matched balance, not the target.
   */
  exportLimiting: { beforeDb: number; afterDb: number; sceneId: SceneId | null } | null;
  /** Solved jointly because a scene plays another's layers (S-270d); absent without guests. */
  coupled?: true;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const round1 = (db: number): number => Math.round(db * 10) / 10 + 0; // + 0: no −0
/** 0.1 dB steps, never above `max` (a rounded boost must not eat headroom). */
const roundAtMost = (db: number, max: number): number => {
  const r = round1(db);
  return r > max + 1e-9 ? Math.floor(max * 10 + 1e-9) / 10 + 0 : r;
};

/** The scene's peak: the loop's and its edges', whichever is higher. */
const peakOf = (s: KickProfileScene): number => Math.max(s.peaks.true_peak_dbtp, s.peaks.edges?.true_peak_dbtp ?? -Infinity);

/**
 * One gain per scene from a kick-profile report (D-107). Pure and
 * deterministic: the same report and options give the same result.
 */
export function solveKickMatch(report: KickProfileReport, opts: KickMatchOptions = {}): KickMatchResult {
  const floor = opts.ceilingDbtp ?? KICK_MATCH_DEFAULTS.ceilingDbtp;
  const boost = Math.max(0, opts.maxBoostDb ?? KICK_MATCH_DEFAULTS.maxBoostDb);
  const cut = Math.max(0, opts.maxCutDb ?? KICK_MATCH_DEFAULTS.maxCutDb);
  const minConfidence = opts.minConfidence ?? KICK_MATCH_DEFAULTS.minConfidence;
  const excluded = new Set(opts.exclude ?? []);
  const mode: KickMatchOn = opts.matchOn ?? KICK_MATCH_DEFAULTS.matchOn;
  // One profile per scene (the last wins), in scene-id order.
  const byScene = new Map<string, KickProfileScene>();
  for (const s of report.scenes) byScene.set(s.scene_id, s);
  const profiles = [...byScene.values()].sort((a, b) => (a.scene_id < b.scene_id ? -1 : a.scene_id > b.scene_id ? 1 : 0));
  // Overall loudness needs only a scene's loudness and peak; the kicks need a usable kick measure too.
  const usable = (s: KickProfileScene): boolean =>
    finite(s.peaks?.true_peak_dbtp) &&
    finite(s.loudness?.integrated_lufs) &&
    (mode === 'overall' || (finite(s.confidence?.value) && (s.no_kick || s.kel === null || finite(s.kel.median))));
  // The ceiling: relative to the loudest peak anything in the arrangement has today (−1 dBTP at least), or absolute.
  const measured = profiles.filter(usable);
  const ceiling =
    (opts.ceilingMode ?? KICK_MATCH_DEFAULTS.ceilingMode) === 'absolute' || measured.length === 0
      ? floor
      : Math.max(floor, ...measured.map(peakOf));
  const empty: KickMatchResult = {
    matchOn: mode,
    status: 'empty',
    kickTargetLufs: null,
    overallTargetLufs: null,
    scenes: [],
    analysis: report.version,
    pass: 1,
    ceilingDbtp: ceiling,
    exportLimiting: null,
  };
  if (profiles.length === 0) return empty;
  // Overall loudness: every usable scene is an anchor (S-321). The kicks: a confident kick.
  const isAnchor = (s: KickProfileScene): boolean =>
    mode === 'overall' || (!s.no_kick && s.kel !== null && finite(s.kel.median) && s.confidence.value >= minConfidence);
  const weight = (s: KickProfileScene): number => {
    const bars = opts.bars?.[s.scene_id];
    return finite(bars) && bars > 0 ? bars : 0;
  };
  const base = (s: KickProfileScene): KickMatchScene => ({
    sceneId: s.scene_id as SceneId,
    basis: 'excluded',
    measuredLufs: null,
    targetLufs: null,
    gainDb: null,
    headroomDb: usable(s) ? ceiling - peakOf(s) : null,
    confidence: finite(s.confidence?.value) ? s.confidence.value : null,
    inputs: s.inputs_hash ?? null,
    bars: weight(s),
  });

  const scenes = new Map<string, KickMatchScene>();
  const anchors: KickProfileScene[] = [];
  const others: KickProfileScene[] = [];
  for (const s of profiles) {
    if (excluded.has(s.scene_id)) scenes.set(s.scene_id, { ...base(s), reason: 'excluded' });
    else if (!usable(s)) scenes.set(s.scene_id, { ...base(s), reason: 'unmeasured' });
    else if (isAnchor(s)) anchors.push(s);
    else others.push(s);
  }

  // Overall loudness with nothing usable to match: nothing changes.
  if (mode === 'overall' && anchors.length === 0) return { ...empty, scenes: [...scenes.values()].sort(bySceneId) };

  // No confident kick anywhere: nothing to match — nothing changes.
  if (anchors.length === 0) {
    for (const s of [...anchors, ...others]) {
      const lowConfidence = !s.no_kick && s.kel !== null;
      scenes.set(s.scene_id, { ...base(s), basis: 'overall', reason: lowConfidence ? 'low-confidence' : 'no-kick', measuredLufs: s.loudness.integrated_lufs, ...(lowConfidence && s.confidence.reasons ? { reasons: s.confidence.reasons } : {}) });
    }
    const unchanged = exportLimitingOf(measured, () => 0, opts);
    return {
      ...empty,
      status: 'no-kick',
      scenes: [...scenes.values()].sort(bySceneId),
      exportLimiting: unchanged ? { beforeDb: unchanged.maxDb, afterDb: unchanged.maxDb, sceneId: unchanged.sceneId } : null,
    };
  }

  // Guests (S-270d): a scene plays another home's layers — every level depends on several gains; solve jointly.
  if (measured.some(hasGuests)) {
    return solveCoupled({ report, measured, anchors, others, preset: scenes, base, weight, ceiling, boost, cut, opts, empty, mode });
  }

  // Overall loudness (S-321): every scene exactly at the loudest common loudness its headroom and the boost limit allow.
  if (mode === 'overall') {
    const T = Math.min(...anchors.map((s) => s.loudness.integrated_lufs + Math.min(ceiling - peakOf(s), boost)));
    for (const s of anchors) {
      const L = s.loudness.integrated_lufs;
      const wanted = T - L;
      const entry: KickMatchScene = { ...base(s), basis: 'overall', measuredLufs: L, targetLufs: T };
      if (wanted < -cut) {
        // The only inexact case: the cut limit wins over the match, visibly.
        entry.gainDb = round1(-cut);
        entry.capped = 'cut';
        entry.residualDb = round1(T - (L + entry.gainDb));
      } else {
        entry.gainDb = roundAtMost(wanted, Math.min(ceiling - peakOf(s), boost));
      }
      scenes.set(s.scene_id, entry);
    }
    const gainOf = (id: string): number => scenes.get(id)?.gainDb ?? 0;
    const before = exportLimitingOf(measured, () => 0, opts);
    const after = exportLimitingOf(measured, gainOf, opts);
    return {
      matchOn: mode,
      status: 'matched',
      kickTargetLufs: null,
      overallTargetLufs: T,
      scenes: [...scenes.values()].sort(bySceneId),
      analysis: report.version,
      pass: 1,
      ceilingDbtp: ceiling,
      exportLimiting: before && after ? { beforeDb: before.maxDb, afterDb: after.maxDb, sceneId: after.sceneId } : null,
    };
  }

  // 1. The kick target: the loudest every confident kick scene can reach without passing the ceiling or the boost limit.
  const T = Math.min(...anchors.map((s) => s.kel!.median + Math.min(ceiling - peakOf(s), boost)));
  for (const s of anchors) {
    const kel = s.kel!.median;
    const headroom = ceiling - peakOf(s);
    const wanted = T - kel;
    const entry: KickMatchScene = { ...base(s), basis: 'kick', measuredLufs: kel, targetLufs: T };
    if (wanted < -cut) {
      // The only inexact case: the cut limit wins over the match, visibly.
      entry.gainDb = round1(-cut);
      entry.capped = 'cut';
      entry.residualDb = round1(T - (kel + entry.gainDb));
    } else {
      entry.gainDb = roundAtMost(wanted, Math.min(headroom, boost));
    }
    scenes.set(s.scene_id, entry);
  }

  // 2. The overall target: the kick scenes' resulting overall loudness, bars-weighted (plain mean without weights).
  const kickScenes = anchors.map((s) => ({ s, g: scenes.get(s.scene_id)!.gainDb! }));
  const totalBars = kickScenes.reduce((n, { s }) => n + weight(s), 0);
  const overall =
    totalBars > 0
      ? kickScenes.reduce((n, { s, g }) => n + weight(s) * (s.loudness.integrated_lufs + g), 0) / totalBars
      : kickScenes.reduce((n, { s, g }) => n + s.loudness.integrated_lufs + g, 0) / kickScenes.length;

  // 3. No kick / an unclear one: overall loudness, within its own headroom and the limits.
  for (const s of others) {
    const lowConfidence = !s.no_kick && s.kel !== null;
    const L = s.loudness.integrated_lufs;
    const headroom = ceiling - peakOf(s);
    const hi = Math.min(headroom, boost);
    const wanted = overall - L;
    const entry: KickMatchScene = {
      ...base(s),
      basis: 'overall',
      reason: lowConfidence ? 'low-confidence' : 'no-kick',
      measuredLufs: L,
      targetLufs: overall,
      ...(lowConfidence && s.confidence.reasons ? { reasons: s.confidence.reasons } : {}),
    };
    if (wanted < -cut) {
      entry.gainDb = round1(-cut);
      entry.capped = 'cut';
    } else if (wanted > hi) {
      entry.gainDb = roundAtMost(Math.max(hi, -cut), hi);
      entry.capped = headroom < boost ? 'headroom' : 'boost';
    } else {
      entry.gainDb = roundAtMost(wanted, hi);
    }
    if (entry.capped) entry.residualDb = round1(overall - (L + entry.gainDb!));
    scenes.set(s.scene_id, entry);
  }

  const sorted = [...scenes.values()].sort(bySceneId);
  const gainOf = (id: string): number => scenes.get(id)?.gainDb ?? 0;
  const before = exportLimitingOf(measured, () => 0, opts);
  const after = exportLimitingOf(measured, gainOf, opts);
  return {
    matchOn: mode,
    status: 'matched',
    kickTargetLufs: T,
    overallTargetLufs: overall,
    scenes: sorted,
    analysis: report.version,
    pass: 1,
    ceilingDbtp: ceiling,
    exportLimiting: before && after ? { beforeDb: before.maxDb, afterDb: after.maxDb, sceneId: after.sceneId } : null,
  };
}

// ---------------------------------------------------------------------------
// Guests: the joint solve (S-270d)
// ---------------------------------------------------------------------------

/** Does the scene play layers from another home scene (with a share)? */
const hasGuests = (s: KickProfileScene): boolean =>
  (s.homes ?? []).some((h) => h.scene_id !== s.scene_id && (h.kick_share > 0 || h.loudness_share > 0));

/** A scene's homes, normalized (Σ kick = 1 when it has a kick; Σ loudness = 1); itself alone without `homes`. */
interface Home {
  id: string;
  kick: number;
  loud: number;
  /** Its share of the peak amplitude (Σ = 1), or null when a home's own peak is unknown (then the max rule). */
  peak: number | null;
}
function homesOf(s: KickProfileScene): Home[] {
  const list = s.homes && s.homes.length > 0 ? s.homes : [{ scene_id: s.scene_id, kick_share: 1, loudness_share: 1, true_peak_dbtp: peakOf(s) }];
  const kickSum = list.reduce((n, h) => n + Math.max(0, h.kick_share), 0);
  const loudSum = list.reduce((n, h) => n + Math.max(0, h.loudness_share), 0);
  const peaksKnown = list.every((h) => finite(h.true_peak_dbtp));
  const ampSum = peaksKnown ? list.reduce((n, h) => n + 10 ** (h.true_peak_dbtp! / 20), 0) : 0;
  return list
    .map((h) => ({
      id: h.scene_id,
      kick: kickSum > 0 ? Math.max(0, h.kick_share) / kickSum : h.scene_id === s.scene_id ? 1 : 0,
      loud: loudSum > 0 ? Math.max(0, h.loudness_share) / loudSum : h.scene_id === s.scene_id ? 1 : 0,
      peak: peaksKnown && ampSum > 0 ? 10 ** (h.true_peak_dbtp! / 20) / ampSum : null,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

type Gains = Map<string, number>;
const gainIn = (g: Gains, id: string): number => g.get(id) ?? 0;
/** 10·log10 of the share-weighted energy of the homes' gains. */
const energyShift = (homes: Home[], pick: (h: Home) => number, g: Gains): number => {
  const e = homes.reduce((n, h) => n + pick(h) * 10 ** (gainIn(g, h.id) / 10), 0);
  return e > 0 ? 10 * Math.log10(e) : 0;
};
/** The derivative of that shift by one home's gain: its energy weight at these gains (0…1). */
const ownWeight = (homes: Home[], pick: (h: Home) => number, g: Gains, id: string): number => {
  const total = homes.reduce((n, h) => n + pick(h) * 10 ** (gainIn(g, h.id) / 10), 0);
  const own = homes.filter((h) => h.id === id).reduce((n, h) => n + pick(h) * 10 ** (gainIn(g, h.id) / 10), 0);
  return total > 0 ? own / total : 0;
};
/** A scene's peak after the gains: anchored to the measured one; the max rule when a home's own peak is unknown. */
const peakAfter = (s: KickProfileScene, homes: Home[], g: Gains): number => {
  if (homes.every((h) => h.peak !== null)) {
    const a = homes.reduce((n, h) => n + h.peak! * 10 ** (gainIn(g, h.id) / 20), 0);
    return peakOf(s) + (a > 0 ? 20 * Math.log10(a) : 0);
  }
  return peakOf(s) + Math.max(...homes.map((h) => gainIn(g, h.id)));
};

/** Below this share of its own kick, a scene can't steer its kick with its own gain: it matches on overall loudness. */
const MIN_OWN_KICK_SHARE = 0.1;

interface CoupledInput {
  report: KickProfileReport;
  measured: KickProfileScene[];
  anchors: KickProfileScene[];
  others: KickProfileScene[];
  /** Entries already decided (excluded / unmeasured). */
  preset: Map<string, KickMatchScene>;
  base: (s: KickProfileScene) => KickMatchScene;
  weight: (s: KickProfileScene) => number;
  ceiling: number;
  boost: number;
  cut: number;
  opts: KickMatchOptions;
  empty: KickMatchResult;
  mode: KickMatchOn;
}

/**
 * The joint engine: for a target T, settle every free gain (anchors on T,
 * the others on the anchors' resulting overall loudness), then the loudest
 * feasible T by bisection. `lo` / `hi` bound each free gain (the limits, or
 * for the verify pass the limits less the gains already applied).
 */
interface Engine {
  settle(T: number): Gains;
  feasible(T: number, g: Gains): boolean;
  overall(g: Gains): number;
}
function makeEngine(
  measured: KickProfileScene[],
  anchors: KickProfileScene[],
  others: KickProfileScene[],
  fixed: Gains,
  lo: (id: string) => number,
  hi: (id: string) => number,
  ceiling: number,
  weight: (s: KickProfileScene) => number,
  mode: KickMatchOn = 'kick'
): Engine {
  const homes = new Map(measured.map((s) => [s.scene_id, homesOf(s)]));
  const kel = (s: KickProfileScene, g: Gains) => s.kel!.median + energyShift(homes.get(s.scene_id)!, (h) => h.kick, g);
  // What the anchors match (S-321): their kick (kick shares) or their whole-scene loudness (loudness shares).
  const share = mode === 'kick' ? (h: Home) => h.kick : (h: Home) => h.loud;
  const loud = (s: KickProfileScene, g: Gains) => s.loudness.integrated_lufs + energyShift(homes.get(s.scene_id)!, (h) => h.loud, g);
  const peak = (s: KickProfileScene, g: Gains) => peakAfter(s, homes.get(s.scene_id)!, g);
  const clampTo = (id: string, v: number) => Math.max(lo(id), Math.min(v, hi(id)));
  const overall = (g: Gains): number => {
    const total = anchors.reduce((n, s) => n + weight(s), 0);
    return total > 0 ? anchors.reduce((n, s) => n + weight(s) * loud(s, g), 0) / total : anchors.reduce((n, s) => n + loud(s, g), 0) / anchors.length;
  };
  const level = (s: KickProfileScene, g: Gains) => (mode === 'kick' ? kel(s, g) : loud(s, g));
  const settle = (T: number): Gains => {
    const g: Gains = new Map(fixed);
    for (const s of [...anchors, ...others]) g.set(s.scene_id, 0);
    for (let iter = 0; iter < 400; iter++) {
      let moved = 0;
      for (const s of anchors) {
        const w = ownWeight(homes.get(s.scene_id)!, share, g, s.scene_id);
        if (w < 1e-9) continue;
        const next = clampTo(s.scene_id, gainIn(g, s.scene_id) + (T - level(s, g)) / w);
        moved = Math.max(moved, Math.abs(next - gainIn(g, s.scene_id)));
        g.set(s.scene_id, next);
      }
      // The others: the kick scenes' resulting overall loudness (kicks), or the same T (overall loudness).
      const target = mode === 'kick' ? overall(g) : T;
      for (const s of others) {
        const hs = homes.get(s.scene_id)!;
        const w = ownWeight(hs, (h) => h.loud, g, s.scene_id);
        let next = w < 1e-9 ? gainIn(g, s.scene_id) : clampTo(s.scene_id, gainIn(g, s.scene_id) + (target - loud(s, g)) / w);
        // Its own peak stays under the ceiling as far as its own gain can keep it there.
        const trial: Gains = new Map(g).set(s.scene_id, next);
        if (peak(s, trial) > ceiling) {
          let a = lo(s.scene_id);
          let b = next;
          for (let k = 0; k < 60; k++) {
            const m = (a + b) / 2;
            if (peak(s, new Map(g).set(s.scene_id, m)) > ceiling) b = m;
            else a = m;
          }
          next = a;
        }
        moved = Math.max(moved, Math.abs(next - gainIn(g, s.scene_id)));
        g.set(s.scene_id, next);
      }
      if (moved < 1e-9) break;
    }
    return g;
  };
  const feasible = (T: number, g: Gains): boolean =>
    anchors.every((s) => gainIn(g, s.scene_id) <= lo(s.scene_id) + 1e-9 || Math.abs(level(s, g) - T) <= 1e-6) &&
    measured.every((s) => peak(s, g) <= ceiling + 1e-6);
  return { settle, feasible, overall };
}

/** The loudest T in [lo, hi] the engine can settle feasibly (bisection; `lo` when nothing above it is). */
function loudestT(engine: Engine, lo: number, hi: number): { T: number; g: Gains } {
  const atHi = engine.settle(hi);
  if (engine.feasible(hi, atHi)) return { T: hi, g: atHi };
  let a = lo;
  let b = hi;
  for (let k = 0; k < 60; k++) {
    const m = (a + b) / 2;
    if (engine.feasible(m, engine.settle(m))) a = m;
    else b = m;
  }
  return { T: a, g: engine.settle(a) };
}

/** 0.1 dB steps, DOWN (a rounded gain never pushes a peak past the ceiling; every level lands within 0.1 dB under). */
const floor1 = (db: number): number => Math.floor(db * 10 + 1e-7) / 10 + 0;

function solveCoupled(input: CoupledInput): KickMatchResult {
  const { measured, preset, base, weight, ceiling, boost, cut, opts, empty, mode } = input;
  // A scene whose kick (or, matching overall loudness, whose sound) is (almost) all another's can't steer it with its
  // own gain: it follows the others instead.
  const ownShare = (s: KickProfileScene) => {
    const own = homesOf(s).find((h) => h.id === s.scene_id);
    return (mode === 'kick' ? own?.kick : own?.loud) ?? 0;
  };
  const steerable = (s: KickProfileScene) => ownShare(s) >= MIN_OWN_KICK_SHARE;
  const anchors = input.anchors.filter(steerable);
  const demoted = input.anchors.filter((s) => !steerable(s));
  const others = [...input.others, ...demoted].sort((a, b) => (a.scene_id < b.scene_id ? -1 : 1));
  if (anchors.length === 0) return { ...empty, status: mode === 'kick' ? 'no-kick' : 'empty', scenes: [...preset.values()].sort(bySceneId), coupled: true };
  const anchorLevel = (s: KickProfileScene): number => (mode === 'kick' ? s.kel!.median : s.loudness.integrated_lufs);

  const fixed: Gains = new Map();
  for (const s of measured) if (preset.has(s.scene_id)) fixed.set(s.scene_id, opts.fixedGains?.[s.scene_id] ?? 0);
  for (const s of measured) for (const h of homesOf(s)) if (!measured.some((m) => m.scene_id === h.id)) fixed.set(h.id, opts.fixedGains?.[h.id] ?? 0);
  for (const [id, db] of Object.entries(opts.fixedGains ?? {})) if (!anchors.concat(others).some((s) => s.scene_id === id)) fixed.set(id, db);

  const engine = makeEngine(measured, anchors, others, fixed, () => -cut, () => boost, ceiling, weight, mode);
  const hiT = Math.min(...anchors.map((s) => anchorLevel(s) + boost));
  const loT = Math.min(...anchors.map(anchorLevel)) - cut - 1;
  const { T, g: exact } = loudestT(engine, loT, hiT);
  const g: Gains = new Map(fixed);
  for (const s of [...anchors, ...others]) g.set(s.scene_id, floor1(gainIn(exact, s.scene_id)));

  const homes = new Map(measured.map((s) => [s.scene_id, homesOf(s)]));
  const kelAfter = (s: KickProfileScene) => s.kel!.median + energyShift(homes.get(s.scene_id)!, (h) => h.kick, g);
  const loudAfter = (s: KickProfileScene) => s.loudness.integrated_lufs + energyShift(homes.get(s.scene_id)!, (h) => h.loud, g);
  const guestShare = (s: KickProfileScene) => {
    const own = homes.get(s.scene_id)!.find((h) => h.id === s.scene_id)?.kick ?? 0;
    return Math.round((1 - own) * 1000) / 1000;
  };
  const scenes = new Map(preset);
  for (const s of anchors) {
    const entry: KickMatchScene = { ...base(s), basis: mode === 'kick' ? 'kick' : 'overall', measuredLufs: anchorLevel(s), targetLufs: T, gainDb: gainIn(g, s.scene_id) };
    const after = mode === 'kick' ? kelAfter(s) : loudAfter(s);
    entry.modelledLufs = Math.round(after * 100) / 100;
    if (mode === 'kick' && hasGuests(s)) entry.guestKickShare = guestShare(s);
    if (entry.gainDb! <= -cut + 1e-9 && after > T + 0.1) {
      entry.capped = 'cut';
      entry.residualDb = round1(T - after);
    }
    scenes.set(s.scene_id, entry);
  }
  const target = mode === 'kick' ? engine.overall(g) : T;
  for (const s of others) {
    const lowConfidence = mode === 'kick' && !s.no_kick && s.kel !== null;
    const demotedForGuests = demoted.includes(s);
    const entry: KickMatchScene = {
      ...base(s),
      basis: 'overall',
      ...(mode === 'kick' ? { reason: lowConfidence ? ('low-confidence' as const) : ('no-kick' as const) } : {}),
      measuredLufs: s.loudness.integrated_lufs,
      targetLufs: target,
      gainDb: gainIn(g, s.scene_id),
      ...(demotedForGuests
        ? { reasons: [...(s.confidence?.reasons ?? []), mode === 'kick' ? "its kick is mostly another scene's (a guest)" : "its sound is mostly another scene's (a guest)"] }
        : lowConfidence && s.confidence.reasons
          ? { reasons: s.confidence.reasons }
          : {}),
    };
    const after = loudAfter(s);
    entry.modelledLufs = Math.round(after * 100) / 100;
    if (mode === 'kick' && hasGuests(s)) entry.guestKickShare = guestShare(s);
    if (Math.abs(target - after) > 0.1) {
      entry.capped = entry.gainDb! <= -cut + 1e-9 ? 'cut' : entry.gainDb! >= boost - 1e-9 ? 'boost' : 'headroom';
      entry.residualDb = round1(target - after);
    }
    scenes.set(s.scene_id, entry);
  }

  const levelOf = (s: KickProfileScene) => ({ L: s.loudness.integrated_lufs + energyShift(homes.get(s.scene_id)!, (h) => h.loud, g), P: peakAfter(s, homes.get(s.scene_id)!, g) });
  const before = exportLimitingOf(measured, () => 0, opts);
  const after = exportLimitingAt(measured, levelOf, opts);
  return {
    matchOn: mode,
    status: 'matched',
    kickTargetLufs: mode === 'kick' ? T : null,
    overallTargetLufs: target,
    scenes: [...scenes.values()].sort(bySceneId),
    analysis: input.report.version,
    pass: 1,
    ceilingDbtp: ceiling,
    exportLimiting: before && after ? { beforeDb: before.maxDb, afterDb: after.maxDb, sceneId: after.sceneId } : null,
    coupled: true,
  };
}

/**
 * The export master's limiting, estimated (S-058: the whole mix gained to the
 * target loudness, then a true-peak limiter at its ceiling): the mix's
 * loudness is the bars-weighted energy mean of the scenes' (L + g); each
 * scene's peak then lands at P + g + (target − mix loudness), and anything
 * over the limiter's ceiling is gain reduction. The worst scene, rounded to
 * 0.1 dB. An estimate (integrated loudness gates; overlaps sum) — the master
 * reports the real figure.
 */
function exportLimitingOf(
  profiles: readonly KickProfileScene[],
  gainOf: (sceneId: string) => number,
  opts: KickMatchOptions
): { maxDb: number; sceneId: SceneId | null } | null {
  return exportLimitingAt(profiles, (s) => ({ L: s.loudness.integrated_lufs + gainOf(s.scene_id), P: peakOf(s) + gainOf(s.scene_id) }), opts);
}

/** The same estimate from each scene's loudness and peak after the gains (with guests: as modelled). */
function exportLimitingAt(
  profiles: readonly KickProfileScene[],
  levelOf: (s: KickProfileScene) => { L: number; P: number },
  opts: KickMatchOptions
): { maxDb: number; sceneId: SceneId | null } | null {
  if (profiles.length === 0) return null;
  const target = opts.exportTargetLufs ?? KICK_MATCH_DEFAULTS.exportTargetLufs;
  const limit = opts.exportCeilingDbtp ?? KICK_MATCH_DEFAULTS.exportCeilingDbtp;
  const weightOf = (s: KickProfileScene): number => {
    const bars = opts.bars?.[s.scene_id];
    return finite(bars) && bars > 0 ? bars : 1;
  };
  const total = profiles.reduce((n, s) => n + weightOf(s), 0);
  const energy = profiles.reduce((n, s) => n + weightOf(s) * 10 ** (levelOf(s).L / 10), 0) / total;
  const shift = target - 10 * Math.log10(energy);
  let maxDb = 0;
  let sceneId: SceneId | null = null;
  for (const s of profiles) {
    const reduction = levelOf(s).P + shift - limit;
    if (reduction > maxDb + 1e-9) {
      maxDb = reduction;
      sceneId = s.scene_id as SceneId;
    }
  }
  return { maxDb: round1(maxDb), sceneId };
}

const bySceneId = (a: KickMatchScene, b: KickMatchScene): number => (a.sceneId < b.sceneId ? -1 : a.sceneId > b.sceneId ? 1 : 0);

// ---------------------------------------------------------------------------
// The verify pass (§2.5)
// ---------------------------------------------------------------------------

/** How far a re-measured level may sit from its target before the verify pass corrects it (dB). */
export const KICK_MATCH_TOLERANCE_DB = 0.5;

/**
 * The verify pass: after the gains are applied, the analysis re-measures
 * WITH them in. Linear audio lands exactly; bus FX after a kick may not.
 * - A kick scene off its target by more than the tolerance: its gain moves
 *   by the error (within its limits).
 * - A kick scene over the ceiling: the kick target drops by the largest such
 *   overshoot for EVERY kick scene (the match stays exact).
 * - Any other scene: its own overshoot or level error corrects only itself.
 * Returns the corrected result (pass + 1), or null when nothing needs it.
 * Run it once; whatever remains after that is reported, not chased.
 */
export function kickMatchCorrection(
  result: KickMatchResult,
  remeasured: KickProfileReport,
  opts: KickMatchOptions = {}
): KickMatchResult | null {
  if (result.status !== 'matched') return null;
  // Guests (S-270d): correct jointly, with the same model the solve used.
  if (result.coupled || remeasured.scenes.some(hasGuests)) return correctCoupled(result, remeasured, opts);
  // The same ceiling the solve used (relative to the arrangement's peaks BEFORE the gains, not after).
  const ceiling = result.ceilingDbtp;
  const boost = Math.max(0, opts.maxBoostDb ?? KICK_MATCH_DEFAULTS.maxBoostDb);
  const cut = Math.max(0, opts.maxCutDb ?? KICK_MATCH_DEFAULTS.maxCutDb);
  const now = new Map(remeasured.scenes.map((s) => [s.scene_id, s]));
  const scenes = result.scenes.map((s) => ({ ...s }));
  const clampDb = (db: number): number => Math.max(-cut, Math.min(db, boost));
  /** Corrections round DOWN to 0.1 dB: a fix never eats headroom. */
  const floor1 = (db: number): number => Math.floor(db * 10 + 1e-9) / 10 + 0;
  let changed = false;

  // What was matched (S-321): the kick scenes on their kick, or every scene on its whole-scene loudness.
  const mode: KickMatchOn = result.matchOn ?? 'kick';
  const heardOf = (m: KickProfileScene): number | undefined => (mode === 'kick' ? m.kel?.median : m.loudness?.integrated_lufs);
  // 1. The matched scenes: each one's level error first (what it is now, with its gain in, vs the target).
  const kick = scenes.filter((s) => s.basis === (mode === 'kick' ? 'kick' : 'overall') && s.gainDb !== null && now.has(s.sceneId));
  const levelled = new Map<string, number>();
  for (const s of kick) {
    const heard = heardOf(now.get(s.sceneId)!);
    let gain = s.gainDb!;
    if (s.capped !== 'cut' && s.targetLufs !== null && finite(heard)) {
      const error = s.targetLufs - heard;
      if (Math.abs(error) > KICK_MATCH_TOLERANCE_DB) gain += error;
    }
    levelled.set(s.sceneId, gain);
  }
  // 2. The largest overshoot of the ceiling after that, among the scenes that can still come down: everyone drops by it.
  let drop = 0;
  for (const s of kick) {
    if (s.capped === 'cut') continue;
    const over = peakOf(now.get(s.sceneId)!) + (levelled.get(s.sceneId)! - s.gainDb!) - ceiling;
    if (over > drop) drop = over;
  }
  if (drop <= 0.05) drop = 0;
  for (const s of kick) {
    const gain = s.capped === 'cut' ? s.gainDb! : clampDb(levelled.get(s.sceneId)! - drop);
    const next = gain === s.gainDb ? gain : floor1(gain);
    if (s.targetLufs !== null) s.targetLufs -= drop;
    if (s.capped && s.measuredLufs !== null && s.targetLufs !== null) s.residualDb = round1(s.targetLufs - (s.measuredLufs + next));
    if (next !== s.gainDb) {
      s.gainDb = next;
      changed = true;
    }
  }

  // 3. The others (kicks only): their target moves with the kick scenes; each corrects only itself (level, then its own peak).
  for (const s of scenes) {
    if (mode !== 'kick' || s.basis !== 'overall' || s.gainDb === null || !now.has(s.sceneId)) continue;
    const m = now.get(s.sceneId)!;
    if (s.targetLufs !== null) s.targetLufs -= drop;
    let gain = s.gainDb - drop;
    if (s.targetLufs !== null && !s.capped && finite(m.loudness?.integrated_lufs)) {
      const error = s.targetLufs - (m.loudness.integrated_lufs - drop);
      if (Math.abs(error) > KICK_MATCH_TOLERANCE_DB) gain += error;
    }
    const over = peakOf(m) + (gain - s.gainDb) - ceiling;
    if (over > 0.05) gain -= over;
    const next = floor1(clampDb(gain));
    if (next !== s.gainDb) {
      s.gainDb = next;
      changed = true;
    }
  }
  if (!changed) return null;
  return {
    ...result,
    kickTargetLufs: result.kickTargetLufs !== null ? result.kickTargetLufs - drop : null,
    overallTargetLufs: result.overallTargetLufs !== null ? result.overallTargetLufs - drop : null,
    scenes,
    pass: result.pass + 1,
  };
}

/**
 * The verify pass with guests (S-270d): the re-measured report has the gains
 * in (its shares are at those gains), so the same joint engine solves for the
 * CHANGE in each gain that puts every kick scene back on the solve's target —
 * lowered only if a peak now passes the ceiling. Null when every level is
 * within the tolerance and no peak is over.
 */
function correctCoupled(result: KickMatchResult, remeasured: KickProfileReport, opts: KickMatchOptions): KickMatchResult | null {
  const boost = Math.max(0, opts.maxBoostDb ?? KICK_MATCH_DEFAULTS.maxBoostDb);
  const cut = Math.max(0, opts.maxCutDb ?? KICK_MATCH_DEFAULTS.maxCutDb);
  const ceiling = result.ceilingDbtp;
  const mode: KickMatchOn = result.matchOn ?? 'kick';
  const T0 = mode === 'kick' ? result.kickTargetLufs! : result.overallTargetLufs!;
  const byId = new Map(remeasured.scenes.map((s) => [s.scene_id, s]));
  const applied = new Map(result.scenes.filter((s) => s.gainDb !== null).map((s) => [s.sceneId as string, s.gainDb!]));
  const measured = [...byId.values()]
    .filter((s) => finite(s.peaks?.true_peak_dbtp) && finite(s.loudness?.integrated_lufs))
    .sort((a, b) => (a.scene_id < b.scene_id ? -1 : 1));
  // The matched scenes (S-321): kick scenes on their kick, or — overall loudness — every scene that steers its own sound.
  const ownLoud = (s: KickProfileScene) => homesOf(s).find((h) => h.id === s.scene_id)?.loud ?? 0;
  const isAnchorRow = (r: KickMatchScene): boolean => {
    const s = byId.get(r.sceneId);
    if (r.gainDb === null || !s) return false;
    return mode === 'kick' ? r.basis === 'kick' && !!s.kel && finite(s.kel.median) : r.basis === 'overall' && finite(s.loudness?.integrated_lufs) && ownLoud(s) >= MIN_OWN_KICK_SHARE;
  };
  const anchors = result.scenes.filter(isAnchorRow).map((r) => byId.get(r.sceneId)!);
  const others = result.scenes.filter((r) => r.basis === 'overall' && r.gainDb !== null && byId.has(r.sceneId) && !isAnchorRow(r)).map((r) => byId.get(r.sceneId)!);
  const levelNow = (s: KickProfileScene): number => (mode === 'kick' ? s.kel!.median : s.loudness.integrated_lufs);
  if (anchors.length === 0) return null;
  const free = new Set([...anchors, ...others].map((s) => s.scene_id));
  const fixed: Gains = new Map();
  for (const s of measured) for (const h of homesOf(s)) if (!free.has(h.id)) fixed.set(h.id, 0);
  const weight = (s: KickProfileScene) => {
    const bars = opts.bars?.[s.scene_id];
    return finite(bars) && bars > 0 ? bars : 0;
  };
  const engine = makeEngine(measured, anchors, others, fixed, (id) => -cut - (applied.get(id) ?? 0), (id) => boost - (applied.get(id) ?? 0), ceiling, weight, mode);

  // Is anything off? A kick scene (not cut-limited) by more than the tolerance, an overall scene likewise, or a peak over.
  const zero: Gains = new Map(fixed);
  for (const id of free) zero.set(id, 0);
  const homes = new Map(measured.map((s) => [s.scene_id, homesOf(s)]));
  const capped = new Set(result.scenes.filter((r) => r.capped).map((r) => r.sceneId as string));
  const kickOff = anchors.some((s) => !capped.has(s.scene_id) && Math.abs(T0 - levelNow(s)) > KICK_MATCH_TOLERANCE_DB);
  const overallTarget = mode === 'kick' ? engine.overall(zero) : T0;
  const overallOff = others.some((s) => !capped.has(s.scene_id) && Math.abs(overallTarget - s.loudness.integrated_lufs) > KICK_MATCH_TOLERANCE_DB);
  const peakOver = measured.some((s) => peakAfter(s, homes.get(s.scene_id)!, zero) > ceiling + 0.05);
  if (!kickOff && !overallOff && !peakOver) return null;

  const loT = Math.min(...anchors.map(levelNow)) - 2 * cut - 1;
  const { T, g: delta } = loudestT(engine, loT, T0);
  let changed = false;
  const scenes = result.scenes.map((r) => {
    if (!free.has(r.sceneId)) return r;
    const next = floor1((r.gainDb ?? 0) + gainIn(delta, r.sceneId));
    if (next !== r.gainDb) changed = true;
    const s = byId.get(r.sceneId)!;
    const deltaFloored: Gains = new Map(fixed);
    for (const id of free) deltaFloored.set(id, floor1((applied.get(id) ?? 0) + gainIn(delta, id)) - (applied.get(id) ?? 0));
    const level = r.basis === 'kick' ? s.kel!.median + energyShift(homes.get(r.sceneId)!, (h) => h.kick, deltaFloored) : s.loudness.integrated_lufs + energyShift(homes.get(r.sceneId)!, (h) => h.loud, deltaFloored);
    const target = mode === 'kick' ? (r.basis === 'kick' ? T : engine.overall(deltaFloored)) : T;
    return { ...r, gainDb: next, targetLufs: target, modelledLufs: Math.round(level * 100) / 100 };
  });
  if (!changed) return null;
  return mode === 'kick'
    ? { ...result, kickTargetLufs: T, overallTargetLufs: engine.overall(delta), scenes, pass: result.pass + 1 }
    : { ...result, kickTargetLufs: null, overallTargetLufs: T, scenes, pass: result.pass + 1 };
}

// ---------------------------------------------------------------------------
// From a result to the arrangement
// ---------------------------------------------------------------------------

/** How many bars each scene plays in the arrangement (the overall target's weights). */
export function sceneBars(doc: ArrangementDoc): Record<string, number> {
  const out: Record<string, number> = {};
  for (const inst of orderedInstances(doc)) {
    const variant = doc.variants[inst.variantId];
    if (variant) out[variant.sceneId] = (out[variant.sceneId] ?? 0) + variant.lengthBars;
  }
  return out;
}

/** A scene gain's evidence, without its time: equal evidence + gain = "already matched". */
const sameMatch = (a: SceneGain | undefined, b: SceneGain): boolean => {
  if (!a || a.source !== b.source || a.gainDb !== b.gainDb) return false;
  const strip = (g: SceneGain) => ({ ...(g.match ?? {}), at: '' });
  return canonicalJson(strip(a)) === canonicalJson(strip(b));
};

/**
 * The batch that writes a result into the arrangement: one `set_scene_gain`
 * per scene the solver gave a gain (excluded / unmeasured scenes and scenes
 * not in this arrangement are left alone). A scene whose kick-match gain and
 * evidence are already exactly these is skipped, so a re-run with nothing
 * changed is an empty batch ("already matched"). One undo step.
 */
export function kickMatchOps(doc: ArrangementDoc, result: KickMatchResult, at: string): Op[] {
  if (result.status !== 'matched') return [];
  const present = new Set(Object.values(doc.variants).map((v) => v.sceneId as string));
  const ops: Op[] = [];
  for (const s of result.scenes) {
    if (s.gainDb === null || s.basis === 'excluded' || !present.has(s.sceneId)) continue;
    const match: SceneGainMatch = {
      basis: s.basis,
      measuredLufs: round2(s.measuredLufs!),
      targetLufs: round2(s.targetLufs!),
      confidence: s.basis === 'kick' || s.reason === 'low-confidence' ? s.confidence : null,
      headroomDb: round2(s.headroomDb!),
      ceilingDbtp: round2(result.ceilingDbtp),
      inputs: s.inputs ?? '',
      analysis: result.analysis,
      at,
    };
    if (s.basis === 'overall' && (s.reason === 'no-kick' || s.reason === 'low-confidence')) match.reason = s.reason;
    // S-321: overall-loudness evidence says so; a kick match's evidence is unchanged (absent = the kicks).
    if (result.matchOn === 'overall') match.matchOn = 'overall';
    if (s.capped) match.capped = s.capped;
    if (s.residualDb !== undefined) match.residualDb = s.residualDb;
    const gain: SceneGain = { gainDb: s.gainDb, source: 'kick-match', match };
    if (sameMatch(doc.sceneGains?.[s.sceneId], gain)) continue;
    ops.push({ op: 'set_scene_gain', sceneId: s.sceneId, gain });
  }
  return ops;
}

const round2 = (n: number): number => Math.round(n * 100) / 100 + 0;

/** Every matched scene gain cleared (either basis; hand-set ones stay): "reset scene levels". */
export function clearKickMatchOps(doc: ArrangementDoc): Op[] {
  return Object.entries(doc.sceneGains ?? {})
    .filter(([, g]) => g.source === 'kick-match')
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([sceneId]) => ({ op: 'set_scene_gain', sceneId: sceneId as SceneId, gain: null }));
}

/** Is a scene's level match (either basis) stale: its inputs differ from what the analysis measures now? */
export function kickMatchStale(gain: SceneGain | undefined, profile: Pick<KickProfileScene, 'inputs_hash'> | undefined): boolean {
  return !!gain?.match && !!profile && gain.match.inputs !== profile.inputs_hash;
}

/** "+2.0 dB" / "−1.0 dB" / "0.0 dB". */
export function formatGainDb(db: number): string {
  const r = round1(db);
  return `${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r).toFixed(1)} dB`;
}

/**
 * The result in a sentence or two (the button's summary, the agent tool's
 * reply), naming what was matched: "Matched overall loudness: 3 scenes at
 * −12.0 LUFS — Verse +2.0, Chorus 0.0, Drop −1.0 dB." (S-321) or "Kicks
 * matched across 3 scenes — Verse +4.0, Chorus +1.0, Drop 0.0 dB.", plus one
 * short line per flagged scene.
 */
export function kickMatchSummary(result: KickMatchResult, nameOf: (sceneId: SceneId) => string): string {
  if (result.status === 'empty') return 'No scenes to measure.';
  if (result.status === 'no-kick') return 'No clear kick in any scene — nothing changed.';
  if (result.matchOn === 'overall') return overallSummary(result, nameOf);
  const kicks = result.scenes.filter((s) => s.basis === 'kick' && s.gainDb !== null);
  const head = `Kicks matched across ${kicks.length} scene${kicks.length === 1 ? '' : 's'} — ${kicks
    .map((s) => `${nameOf(s.sceneId)} ${formatGainDb(s.gainDb!).replace(' dB', '')}`)
    .join(', ')} dB.`;
  const notes: string[] = [];
  for (const s of result.scenes) {
    const name = nameOf(s.sceneId);
    if (s.basis === 'overall') {
      const why = s.reason === 'low-confidence' ? 'kick unclear' : 'no kick';
      notes.push(`${name}: ${why} — matched on overall loudness (${formatGainDb(s.gainDb!)})${s.capped ? `, ${Math.abs(s.residualDb ?? 0).toFixed(1)} dB ${(s.residualDb ?? 0) > 0 ? 'under' : 'over'} (${capWords(s.capped)})` : ''}.`);
    } else if (s.basis === 'kick' && s.capped) {
      notes.push(`${name}: ${Math.abs(s.residualDb ?? 0).toFixed(1)} dB louder than the others — the cut limit stopped it.`);
    } else if (s.reason === 'unmeasured') {
      notes.push(`${name}: couldn't be measured — left as it was.`);
    }
  }
  const limiting = result.exportLimiting;
  if (limiting && limiting.afterDb > EXPORT_LIMITING_WARN_DB && limiting.afterDb > limiting.beforeDb) {
    notes.push(
      `Export: the master's limiter will hold back up to ${limiting.afterDb.toFixed(1)} dB${limiting.sceneId ? ` (${nameOf(limiting.sceneId)})` : ''}, up from ${limiting.beforeDb.toFixed(1)} — expect audible limiting.`
    );
  }
  return [head, ...notes].join('\n');
}

/** "Matched overall loudness: 6 scenes at −14.2 LUFS — Verse +1.0, … dB." plus a line per flagged scene (S-321). */
function overallSummary(result: KickMatchResult, nameOf: (sceneId: SceneId) => string): string {
  const matched = result.scenes.filter((s) => s.basis === 'overall' && s.gainDb !== null);
  const level = result.overallTargetLufs !== null ? `${result.overallTargetLufs.toFixed(1).replace('-', '−')} LUFS` : 'one level';
  const head = `Matched overall loudness: ${matched.length} scene${matched.length === 1 ? '' : 's'} at ${level} — ${matched
    .map((s) => `${nameOf(s.sceneId)} ${formatGainDb(s.gainDb!).replace(' dB', '')}`)
    .join(', ')} dB.`;
  const notes: string[] = [];
  for (const s of result.scenes) {
    const name = nameOf(s.sceneId);
    if (s.basis === 'overall' && s.capped === 'cut') notes.push(`${name}: ${Math.abs(s.residualDb ?? 0).toFixed(1)} dB louder than the others — the cut limit stopped it.`);
    else if (s.basis === 'overall' && s.capped) notes.push(`${name}: ${Math.abs(s.residualDb ?? 0).toFixed(1)} dB ${(s.residualDb ?? 0) > 0 ? 'under' : 'over'} (${capWords(s.capped)}).`);
    else if (s.reason === 'unmeasured') notes.push(`${name}: couldn't be measured — left as it was.`);
  }
  const limiting = result.exportLimiting;
  if (limiting && limiting.afterDb > EXPORT_LIMITING_WARN_DB && limiting.afterDb > limiting.beforeDb) {
    notes.push(
      `Export: the master's limiter will hold back up to ${limiting.afterDb.toFixed(1)} dB${limiting.sceneId ? ` (${nameOf(limiting.sceneId)})` : ''}, up from ${limiting.beforeDb.toFixed(1)} — expect audible limiting.`
    );
  }
  return [head, ...notes].join('\n');
}

const capWords = (capped: 'cut' | 'boost' | 'headroom'): string =>
  capped === 'cut' ? 'cut limit' : capped === 'boost' ? 'boost limit' : 'no headroom';
