/**
 * S-627 (stage A's half of S-628; sas-app-mgmt#29, mgmt's rule A2 and ruling Q4): a v1 track's volume lane in the
 * plan, and whether it is an Animate fade the core may keep re-deriving.
 *
 * The lane: the Edit's AUTOMATIONCURVE paramID="volume" of the track's LAST Volume & Pan (the legacy engine's
 * AudioTrack::getVolumePlugin, the one v1's setTrackVolumeAutomation writes), as [seconds, fader position] points.
 * Edit seconds are scene seconds: v1 sits every scene's clips at edit 0 (animate-compiler.ts, AnimatePushVolumeCurve),
 * and the core's lane is "seconds from its scene's start" (VA1). Stage B turns the positions into dB and densifies
 * them (S4).
 *
 * The mark (A2): the lane goes as `{"$derivedFaderCurve": [...]}` iff
 *   (i)  its scene's `animatePushState.pushed` lists {trackDbId: <the track>, slot: "volume-curve"}, AND
 *   (ii) the Edit's curve equals the fade Animate's compiler produces NOW for that track (compileAnimation, pure in the
 *        blob and the scene's bars, meter and the project's BPM), point for point, within the curve's resolution
 *        (the Edit stores each position as the legacy engine's float, written out as a double: FADE_POSITION_REL_TOL).
 * Otherwise it goes as `$faderCurve` (the user's): with the report line LANE_EDITED_AFTER_PUSH when (i) holds and (ii)
 * does not (edited, or the tempo, bars or meter moved since the push); with LANE_FADE_WITHOUT_PUSH_STATE when the blob holds an enabled fade on the track but no push record
 * names it (Q4: reported, not marked). Stage A never writes the core's reserved key (`app.sasLaneDerived`) itself:
 * stage B sets it from the placeholder (C10(a)) and refuses a plan that names it (C10(c)).
 *
 * Pure: no I/O (the caller hands it the Edit track and the two scene records it read from the snapshot).
 */

import { compileAnimation, slotForType, validateAnimationSpec, type AnimateBlob, type AnimateSceneShape } from '../animate-compiler';
import { parseMeterToBarQn } from '../../../shared/audio/kick-onsets';
import type { AnimationSpec } from '../../../shared/types/plugin-sdk.types';

/** One lane point as the plan carries it: [seconds from the scene start, the legacy engine fader position]. */
export type LanePoint = [number, number];

/** convert-plan/1's bound on a curve's source points (plan.rs MAX_CURVE_POINTS). */
export const MAX_CURVE_POINTS = 65_536;

/** The Edit's positions are the legacy engine floats written as doubles: equal within a few float steps. */
export const FADE_POSITION_REL_TOL = 1e-6;
/** The Edit's times are doubles; the compiler's are the same doubles: equal within a microsecond. */
export const FADE_TIME_TOL_S = 1e-6;

export const LANE_EDITED_AFTER_PUSH = "fade no longer matches Animate's (edited, or the scene's tempo, bars or meter changed since it was pushed): carried as the user's";
export const LANE_FADE_WITHOUT_PUSH_STATE = "Animate fades with no push record (the lane is carried as the user's)";
export const LANE_CURVED = 'volume automation with curved segments: carried as straight lines';
export const LANE_DISABLED = 'volume automation on a switched-off Volume & Pan (v1 does not play it either; left out)';
export const LANE_NOT_LAST = 'volume automation on a Volume & Pan that is not the track\'s last (not carried)';
export const LANE_UNREADABLE = 'volume automation that cannot be read (not carried)';
export const LANE_TOO_MANY = `volume automation over ${MAX_CURVE_POINTS.toLocaleString('en-US')} points (not carried)`;
export const PAN_AUTOMATION_NOT_CARRIED = 'pan automation (not carried, §2.6)';

/** What a lane is, for the plan and the report. */
export type LaneKind = 'derived' | 'edited-after-push' | 'fade-without-push-state' | 'user';

/** The two report kinds the plan builder's Report exposes (structural: no import cycle). */
export interface LaneReporter {
  not(what: string, n?: number, detail?: string): void;
  diff(what: string, n?: number, detail?: string): void;
}

interface CurveLike {
  attrs: Record<string, unknown>;
  points: Array<{ attrs: Record<string, unknown> }>;
}
interface PluginLike {
  attrs: Record<string, unknown>;
  curves?: CurveLike[];
}

function str(attrs: Record<string, unknown>, k: string): string {
  const v = attrs[k];
  return typeof v === 'string' ? v : '';
}

/**
 * The track's volume lane from its Edit plugins (null: none, empty, or not carried), reporting what is not carried:
 * pan curves, curves on an earlier Volume & Pan, a switched-off one, unreadable or oversized curves, curved segments.
 * Curves on a Volume & Pan naming any other parameter are counted as plugin parameter automation (D-436).
 */
export function readVolumeLane(plugins: readonly PluginLike[] | undefined, label: string, rep: LaneReporter): { points: LanePoint[]; curved: boolean } | null {
  const vps = (plugins ?? []).filter((p) => str(p.attrs, 'type') === 'volume');
  let lane: { points: LanePoint[]; curved: boolean } | null = null;
  vps.forEach((vp, i) => {
    const last = i === vps.length - 1;
    for (const c of vp.curves ?? []) {
      const param = str(c.attrs, 'paramID');
      if (c.points.length === 0) continue; // an empty curve is no lane (v1's clear leaves one)
      if (param === 'pan') {
        rep.not(PAN_AUTOMATION_NOT_CARRIED, 1, label);
        continue;
      }
      if (param !== 'volume') {
        rep.not('plugin parameter automation (deferred, D-436)', 1, `${label}: Volume & Pan ${param || '(no parameter)'} (1)`);
        continue;
      }
      if (!last) {
        rep.not(LANE_NOT_LAST, 1, label);
        continue;
      }
      if (str(vp.attrs, 'enabled') === '0') {
        rep.diff(LANE_DISABLED, 1, label);
        continue;
      }
      if (lane) {
        rep.not(LANE_UNREADABLE, 1, `${label}: more than one volume curve`);
        continue;
      }
      if (c.points.length > MAX_CURVE_POINTS) {
        rep.not(LANE_TOO_MANY, 1, `${label} (${c.points.length})`);
        continue;
      }
      const pts: LanePoint[] = [];
      let curved = false;
      let bad: string | null = null;
      for (const [k, p] of c.points.entries()) {
        const t = Number(str(p.attrs, 't'));
        const v = Number(str(p.attrs, 'v'));
        const cv = str(p.attrs, 'c');
        if (str(p.attrs, 't') === '' || str(p.attrs, 'v') === '' || !Number.isFinite(t) || !Number.isFinite(v) || v < 0) {
          bad = `point ${k}`;
          break;
        }
        if (pts.length > 0 && t < (pts[pts.length - 1] as LanePoint)[0]) {
          bad = `point ${k} goes back in time`;
          break;
        }
        if (cv !== '' && Number(cv) !== 0) curved = true;
        pts.push([t, v]);
      }
      if (bad) {
        rep.not(LANE_UNREADABLE, 1, `${label}: ${bad}`);
        continue;
      }
      if (curved) rep.diff(LANE_CURVED, 1, label);
      lane = { points: pts, curved };
    }
  });
  return lane;
}

/** v1's push record of a scene (`animatePushState`, plugin-host-mixins/animate.ts AnimatePushStateBlob), read leniently. */
export interface PushStateLike {
  pushed: Record<string, { slots: Array<{ trackDbId: string; slot: string }> }>;
}

/** The scene's Animate records as read from the snapshot (either may be absent or unreadable: null). */
export interface SceneAnimate {
  blob: AnimateBlob | null;
  pushState: PushStateLike | null;
}

export function parseAnimateBlob(v: unknown): AnimateBlob | null {
  if (!v || typeof v !== 'object') return null;
  const b = v as { version?: unknown; animations?: unknown };
  if (b.version !== 1 || !Array.isArray(b.animations)) return null;
  return { version: 1, animations: (b.animations as unknown[]).filter((a): a is AnimationSpec => !!a && typeof a === 'object') };
}

export function parsePushState(v: unknown): PushStateLike | null {
  if (!v || typeof v !== 'object') return null;
  const s = v as { version?: unknown; pushed?: unknown };
  if (s.version !== 1 || !s.pushed || typeof s.pushed !== 'object' || Array.isArray(s.pushed)) return null;
  const pushed: PushStateLike['pushed'] = {};
  for (const [id, e] of Object.entries(s.pushed as Record<string, unknown>)) {
    const slots = e && typeof e === 'object' && Array.isArray((e as { slots?: unknown }).slots) ? ((e as { slots: unknown[] }).slots) : [];
    pushed[id] = {
      slots: slots
        .filter((x): x is { trackDbId: string; slot: string } => !!x && typeof x === 'object' && typeof (x as { trackDbId?: unknown }).trackDbId === 'string' && typeof (x as { slot?: unknown }).slot === 'string'),
    };
  }
  return { pushed };
}

/** v1's scene shape at push time (animate.ts animateSceneShape: the scene row's bars and meter, the transport BPM). */
export function sceneShape(lengthBars: number | null, timeSignature: string | null, bpm: number): AnimateSceneShape {
  const barQn = parseMeterToBarQn(timeSignature);
  const bars = typeof lengthBars === 'number' && lengthBars > 0 ? lengthBars : 0;
  return { barQn, loopLengthQn: bars * barQn, bpm };
}

/** the legacy engine's decibelsToVolumeFaderPosition in float arithmetic, after setTrackVolumeAutomation's clamp to [-80, 6]. */
export function dbToFaderPositionF32(db: number): number {
  const f = Math.fround;
  const d = f(Math.min(6, Math.max(-80, db)));
  return d > -100 ? f(Math.exp(f(f(d - 6) * f(1 / 20)))) : 0;
}

const isFade = (a: AnimationSpec): boolean => a.type === 'fade-in' || a.type === 'fade-out';

/** The fade the compiler makes NOW for `trackDbId` from `spec` (positions as v1's engine stores them), or null. */
export function compiledFade(spec: AnimationSpec, trackDbId: string, shape: AnimateSceneShape): LanePoint[] | null {
  if (!spec || spec.enabled !== true || !isFade(spec) || slotForType(spec.type) !== 'volume-curve') return null;
  try {
    const effective: AnimationSpec = { ...spec, targets: [trackDbId] };
    validateAnimationSpec(effective);
    const push = compileAnimation(effective, shape).pushes.find((p) => p.kind === 'volume-curve' && p.trackDbId === trackDbId);
    if (!push || push.kind !== 'volume-curve' || push.points.length === 0) return null;
    return push.points.map((p): LanePoint => [p.time, dbToFaderPositionF32(p.db)]);
  } catch {
    return null; // a spec the compiler refuses makes no fade
  }
}

/** Whether the Edit's lane is `want` within the curve's resolution (same point count, straight segments). */
export function laneEquals(have: { points: readonly LanePoint[]; curved: boolean }, want: readonly LanePoint[]): boolean {
  if (have.curved || have.points.length !== want.length) return false;
  return have.points.every(([t, v], i) => {
    const [wt, wv] = want[i] as LanePoint;
    return Math.abs(t - wt) <= FADE_TIME_TOL_S && Math.abs(v - wv) <= FADE_POSITION_REL_TOL * Math.max(Math.abs(wv), 1e-3);
  });
}

/** A2 + Q4: what the track's lane is. `trackDbId` is the v1 track's DB id. */
export function classifyLane(lane: { points: readonly LanePoint[]; curved: boolean }, trackDbId: string, animate: SceneAnimate | undefined, shape: AnimateSceneShape): LaneKind {
  const id = trackDbId.toLowerCase();
  const pushedIds = Object.entries(animate?.pushState?.pushed ?? {})
    .filter(([, e]) => e.slots.some((s) => s.slot === 'volume-curve' && s.trackDbId.toLowerCase() === id))
    .map(([animationId]) => animationId);
  const specs = animate?.blob?.animations ?? [];
  if (pushedIds.length > 0) {
    for (const animationId of pushedIds) {
      const spec = specs.find((a) => a.id === animationId);
      const want = spec ? compiledFade(spec, trackDbId, shape) : null;
      if (want && laneEquals(lane, want)) return 'derived';
    }
    return 'edited-after-push';
  }
  const fadeOnTrack = specs.some((a) => a.enabled === true && isFade(a) && Array.isArray(a.targets) && a.targets.some((t) => typeof t === 'string' && t.toLowerCase() === id));
  return fadeOnTrack ? 'fade-without-push-state' : 'user';
}

/** The plan value of a lane: the placeholder stage B resolves (never the reserved key itself). */
export function lanePlaceholder(points: readonly LanePoint[], derived: boolean): Record<string, LanePoint[]> {
  return derived ? { $derivedFaderCurve: points.map((p) => [p[0], p[1]]) } : { $faderCurve: points.map((p) => [p[0], p[1]]) };
}
