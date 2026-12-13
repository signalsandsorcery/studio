/**
 * Animate compiler — pure mapping from persisted AnimationSpecs to declarative
 * engine pushes. No I/O, no engine access: the animate host mixin derives the
 * scene shape (barQn/loopLengthQn/bpm) and listen onsets, then calls
 * `compileAnimation` per spec and applies the returned pushes.
 *
 * Mechanism mapping (slice 1):
 *   - cyclic + sweep types  → track Motion Filter (per-sample, QN-domain —
 *     bit-identical live vs render via ScenePhaseSource)
 *   - pumper / duck         → track Ducker (onset CSV, same parity contract)
 *   - fade-in / fade-out    → volume automation curve (the transition-fade
 *     mechanism; seconds-domain, so re-pushed on bpm:changed)
 *
 * Slot model: each (target, slot) is exclusive because the engine mechanisms
 * are find-or-create singletons per track (one Motion Filter, one Ducker, one
 * absolute volume curve). Conflicts are REJECTED at set time, naming the
 * claiming animation — surfacing the engine's real constraint instead of
 * silently last-writer-wins.
 */

import { createHash } from 'crypto';
import type Database from 'better-sqlite3';
import { PluginError } from '../../shared/types/plugin-sdk.types';
import type {
  AnimationListenDerive,
  AnimationSpec,
  AnimationType,
} from '../../shared/types/plugin-sdk.types';
import type {
  PanelBusMotionConfig,
  PanelBusSidechainConfig,
} from '../../audio-engine/bridge-interface';

/** Scene-scoped plugin_data key holding the animate blob (user knobs only). */
export const ANIMATE_KEY = 'animate';
/** Sidecar key: which engine slots each animation last pushed (derived cache —
 *  safe to lose; a full refresh regenerates it). Exists so delete/retarget
 *  knows what to CLEAR without creating idle plugins on never-touched tracks. */
export const ANIMATE_PUSH_STATE_KEY = 'animatePushState';

export const ANIMATE_PLUGIN_ID = '@signalsandsorcery/animate';

/** The persisted blob — specs only, nothing derivable. */
export interface AnimateBlob {
  version: 1;
  animations: AnimationSpec[];
}

/** One engine mechanism a target track can host exactly one animation on. */
export type AnimateSlot = 'motion' | 'ducker' | 'volume-curve';

export interface AnimatePushTrackMotion {
  kind: 'track-motion';
  trackDbId: string;
  config: PanelBusMotionConfig;
}
export interface AnimatePushTrackDuck {
  kind: 'track-duck';
  trackDbId: string;
  config: PanelBusSidechainConfig;
}
export interface AnimatePushVolumeCurve {
  kind: 'volume-curve';
  trackDbId: string;
  /** Seconds from edit start (scene clips sit at edit 0) + dB. */
  points: Array<{ time: number; db: number }>;
}
export type AnimatePush = AnimatePushTrackMotion | AnimatePushTrackDuck | AnimatePushVolumeCurve;

/** Scene shape derived at push time — never persisted. */
export interface AnimateSceneShape {
  barQn: number;
  loopLengthQn: number;
  bpm: number;
}

export interface CompiledAnimation {
  animationId: string;
  pushes: AnimatePush[];
  /** Trigger count for reactive types (census/UI hint). */
  onsetCount?: number;
}

/** Types the host can compile TODAY. The SDK union is the superset wire
 *  vocabulary; everything else rejects with VALIDATION_ERROR ("later slice"). */
export const SUPPORTED_ANIMATION_TYPES: ReadonlySet<AnimationType> = new Set<AnimationType>([
  'pumper',
  'autopan',
  'tremolo',
  'trance-gate',
  'stutter',
  'drunk-walk',
  'breathe',
  'dj-filter',
  'riser',
  'fade-in',
  'fade-out',
  'duck',
]);

/** Reactive types (listen required). */
const REACTIVE_TYPES: ReadonlySet<AnimationType> = new Set<AnimationType>(['duck']);

const LISTEN_DERIVES: ReadonlySet<string> = new Set<AnimationListenDerive>([
  'midi-onsets',
  'ghost-four-floor',
  'ghost-eighths',
  'audio-onsets',
  'audio-envelope',
]);
/** Derives the host can serve TODAY (audio analysis lands in slice 3). */
const SUPPORTED_DERIVES: ReadonlySet<string> = new Set<AnimationListenDerive>([
  'midi-onsets',
  'ghost-four-floor',
  'ghost-eighths',
]);

const SHAPES = new Set(['sine', 'triangle', 'saw', 'square', 'random']);
const FILTERS = new Set(['lp', 'hp', 'bp']);
const DUCK_PRESETS = new Set(['subtle', 'classic', 'hard']);
const MAX_PATTERN_BARS = 16;
const MAX_TARGETS = 16;

/** Equal-power-ish fade floor, matching the transition-fade discipline. */
const FADE_FLOOR_DB = -60;
const FADE_POINTS = 17;

/** Which optional params each type accepts — anything else is rejected so a
 *  typo'd or misrouted knob fails loudly instead of silently doing nothing. */
const ALLOWED_PARAMS: Record<string, ReadonlySet<string>> = {
  pumper: new Set(['rateQn', 'presetId']),
  autopan: new Set(['rateQn', 'shape', 'phaseSpread']),
  tremolo: new Set(['rateQn', 'shape', 'phaseSpread']),
  'trance-gate': new Set(['rateQn', 'shape', 'patternQn']),
  stutter: new Set(['rateQn', 'shape', 'patternQn']),
  'drunk-walk': new Set(['rateQn', 'filter', 'depthOct', 'baseHz', 'resonance01']),
  breathe: new Set(['rateQn', 'phaseSpread']),
  'dj-filter': new Set(['filter', 'resonance01']),
  riser: new Set(['resonance01']),
  'fade-in': new Set(['lengthBars']),
  'fade-out': new Set(['lengthBars']),
  duck: new Set(['presetId']),
};

export function slotForType(type: AnimationType): AnimateSlot {
  switch (type) {
    case 'pumper':
    case 'duck':
      return 'ducker';
    case 'fade-in':
    case 'fade-out':
      return 'volume-curve';
    default:
      return 'motion';
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function fail(message: string): never {
  throw new PluginError('VALIDATION_ERROR', message);
}

/**
 * Structural validation of one spec — everything checkable without I/O.
 * Target existence, slot conflicts, and freeze gating are the mixin's job.
 * Numeric params are clamped in compile; enums and structure throw here.
 */
export function validateAnimationSpec(spec: AnimationSpec): void {
  if (!spec.id || typeof spec.id !== 'string') fail('Animation spec needs a stable string id');
  if (!SUPPORTED_ANIMATION_TYPES.has(spec.type)) {
    fail(
      `Animation type '${spec.type}' is not available yet — supported today: ` +
        [...SUPPORTED_ANIMATION_TYPES].join(', ')
    );
  }
  if (!Array.isArray(spec.targets) || spec.targets.length === 0) {
    fail(`Animation '${spec.type}' needs at least one target track`);
  }
  if (spec.targets.length > MAX_TARGETS) {
    fail(`Animation '${spec.type}' has too many targets (${spec.targets.length}, max ${MAX_TARGETS})`);
  }
  if (new Set(spec.targets).size !== spec.targets.length) {
    fail(`Animation '${spec.type}' lists a target track twice`);
  }
  const params = spec.params;
  if (!params || typeof params.amount !== 'number' || !Number.isFinite(params.amount)) {
    fail(`Animation '${spec.type}' needs a numeric params.amount (0..1)`);
  }
  const allowed = ALLOWED_PARAMS[spec.type] ?? new Set<string>();
  for (const key of Object.keys(params)) {
    if (key === 'amount') continue;
    const value = (params as unknown as Record<string, unknown>)[key];
    if (value === undefined) continue;
    if (!allowed.has(key)) {
      fail(`Animation '${spec.type}' does not use param '${key}' (accepts: amount${allowed.size ? ', ' + [...allowed].join(', ') : ''})`);
    }
  }
  if (params.shape !== undefined && !SHAPES.has(params.shape)) {
    fail(`Unknown shape '${params.shape}' (${[...SHAPES].join(' | ')})`);
  }
  if (params.filter !== undefined && !FILTERS.has(params.filter)) {
    fail(`Unknown filter '${params.filter}' (${[...FILTERS].join(' | ')})`);
  }
  if (params.presetId !== undefined && !DUCK_PRESETS.has(params.presetId)) {
    fail(`Unknown preset '${params.presetId}' (${[...DUCK_PRESETS].join(' | ')})`);
  }
  if (params.patternQn !== undefined && params.patternQn.length > MAX_PATTERN_BARS) {
    fail(`Pattern too long (${params.patternQn.length} bars, max ${MAX_PATTERN_BARS})`);
  }

  if (REACTIVE_TYPES.has(spec.type)) {
    if (!spec.listen || !Array.isArray(spec.listen.sources) || spec.listen.sources.length === 0) {
      fail(`Animation '${spec.type}' listens to source tracks — pick at least one`);
    }
    if (!LISTEN_DERIVES.has(spec.listen.derive)) {
      fail(`Unknown listen derivation '${String(spec.listen.derive)}'`);
    }
    if (!SUPPORTED_DERIVES.has(spec.listen.derive)) {
      fail(`Listen derivation '${spec.listen.derive}' is not available yet (audio analysis lands later) — use midi-onsets or a ghost grid`);
    }
    const overlap = spec.targets.filter((t) => spec.listen!.sources.includes(t));
    if (overlap.length > 0) {
      fail(
        `Animation '${spec.type}' would listen to a track it also animates (feedback) — remove the overlap`
      );
    }
  } else if (spec.listen !== undefined) {
    fail(`Animation '${spec.type}' does not take listen sources`);
  }
}

/**
 * Detect (target, slot) conflicts among ENABLED animations. Returns the id of
 * the claiming animation for the first conflict of `candidate`, or null.
 */
export function findSlotConflict(
  candidate: AnimationSpec,
  others: AnimationSpec[]
): { animationId: string; trackDbId: string; slot: AnimateSlot } | null {
  if (!candidate.enabled) return null;
  const slot = slotForType(candidate.type);
  for (const other of others) {
    if (other.id === candidate.id || !other.enabled) continue;
    if (slotForType(other.type) !== slot) continue;
    const shared = candidate.targets.find((t) => other.targets.includes(t));
    if (shared) return { animationId: other.id, trackDbId: shared, slot };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Compilation
// ---------------------------------------------------------------------------

/** Motion config skeleton with animate's fill-ins (matches MOTION_DEFAULTS
 *  semantics — the engine receives a complete config on every push). */
function motionBase(shape: AnimateSceneShape): PanelBusMotionConfig {
  return {
    amount: 0,
    target: 'filter',
    mode: 'lfo',
    filter: 'lp',
    shape: 'sine',
    rateQn: 1,
    patternQn: [],
    phase01: 0,
    baseHz: 16000,
    depthOct: 4,
    resonance01: 0.35,
    sweepFromHz: 200,
    sweepToHz: 16000,
    sweepCurve: 'lin',
    barQn: shape.barQn,
    loopLengthQn: shape.loopLengthQn,
  };
}

function cleanPattern(patternQn: number[] | undefined): number[] {
  if (!patternQn) return [];
  return patternQn
    .filter((p): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0)
    .map((p) => clamp(p, 1 / 16, 16));
}

/** Ghost grid: a trigger every stepQn across the loop (pumper's clock). */
export function ghostGrid(loopLengthQn: number, stepQn: number): number[] {
  if (!(loopLengthQn > 0) || !(stepQn > 0)) return [];
  const onsets: number[] = [];
  for (let qn = 0; qn < loopLengthQn - 1e-9; qn += stepQn) onsets.push(qn);
  return onsets;
}

/** Equal-power fade curve points (gain = sin/cos of progress), dB-floored. */
function fadePoints(
  startSec: number,
  lengthSec: number,
  direction: 'in' | 'out'
): Array<{ time: number; db: number }> {
  const points: Array<{ time: number; db: number }> = [];
  for (let i = 0; i < FADE_POINTS; i++) {
    const t = i / (FADE_POINTS - 1);
    const progress = direction === 'in' ? t : 1 - t;
    const gain = Math.sin((progress * Math.PI) / 2);
    const db = gain <= 0 ? FADE_FLOOR_DB : Math.max(FADE_FLOOR_DB, 20 * Math.log10(gain));
    points.push({ time: startSec + t * lengthSec, db });
  }
  return points;
}

/**
 * Compile one ENABLED spec to its engine pushes. `onsetsQn` is the derived
 * trigger set for reactive types (the mixin resolves listen sources first).
 * Numeric params clamp here; assumes validateAnimationSpec already passed.
 */
export function compileAnimation(
  spec: AnimationSpec,
  shape: AnimateSceneShape,
  onsetsQn?: number[]
): CompiledAnimation {
  const amount = clamp(spec.params.amount, 0, 1);
  const rateQn = spec.params.rateQn !== undefined ? clamp(spec.params.rateQn, 1 / 16, 16) : undefined;
  const pushes: AnimatePush[] = [];
  let onsetCount: number | undefined;

  const motionForTargets = (
    build: (base: PanelBusMotionConfig, targetIndex: number, targetCount: number) => PanelBusMotionConfig
  ): void => {
    spec.targets.forEach((trackDbId, i) => {
      pushes.push({
        kind: 'track-motion',
        trackDbId,
        config: build(motionBase(shape), i, spec.targets.length),
      });
    });
  };

  switch (spec.type) {
    case 'pumper': {
      const stepQn = clamp(rateQn ?? 1, 1 / 4, 16);
      const grid = ghostGrid(shape.loopLengthQn, stepQn);
      onsetCount = grid.length;
      for (const trackDbId of spec.targets) {
        pushes.push({
          kind: 'track-duck',
          trackDbId,
          config: {
            amount,
            presetId: (spec.params.presetId as 'subtle' | 'classic' | 'hard') ?? 'classic',
            onsetsQn: grid,
            loopLengthQn: shape.loopLengthQn,
          },
        });
      }
      break;
    }

    case 'duck': {
      const onsets = onsetsQn ?? [];
      onsetCount = onsets.length;
      for (const trackDbId of spec.targets) {
        pushes.push({
          kind: 'track-duck',
          trackDbId,
          config: {
            amount,
            presetId: (spec.params.presetId as 'subtle' | 'classic' | 'hard') ?? 'classic',
            onsetsQn: onsets,
            loopLengthQn: shape.loopLengthQn,
          },
        });
      }
      break;
    }

    case 'autopan':
      motionForTargets((base, i, n) => ({
        ...base,
        amount,
        target: 'pan',
        shape: spec.params.shape ?? 'sine',
        rateQn: rateQn ?? 4,
        phase01: spec.params.phaseSpread && n > 1 ? i / n : 0,
      }));
      break;

    case 'tremolo':
      motionForTargets((base, i, n) => ({
        ...base,
        amount,
        target: 'amp',
        shape: spec.params.shape ?? 'sine',
        rateQn: rateQn ?? 0.5,
        phase01: spec.params.phaseSpread && n > 1 ? i / n : 0,
      }));
      break;

    case 'trance-gate':
    case 'stutter':
      motionForTargets((base) => ({
        ...base,
        amount,
        target: 'amp',
        shape: spec.params.shape ?? 'square',
        rateQn: rateQn ?? (spec.type === 'stutter' ? 0.125 : 0.25),
        patternQn: cleanPattern(spec.params.patternQn),
      }));
      break;

    case 'drunk-walk':
      motionForTargets((base) => ({
        ...base,
        amount,
        target: 'filter',
        filter: spec.params.filter ?? 'lp',
        shape: 'random',
        rateQn: rateQn ?? 1,
        baseHz: spec.params.baseHz !== undefined ? clamp(spec.params.baseHz, 100, 20000) : 4000,
        depthOct: spec.params.depthOct !== undefined ? clamp(spec.params.depthOct, 0, 8) : 3,
        resonance01:
          spec.params.resonance01 !== undefined ? clamp(spec.params.resonance01, 0, 1) : 0.35,
      }));
      break;

    case 'breathe':
      motionForTargets((base, i, n) => ({
        ...base,
        amount,
        target: 'amp',
        shape: 'sine',
        rateQn: rateQn ?? 8,
        phase01: spec.params.phaseSpread !== false && n > 1 ? i / n : 0,
      }));
      break;

    case 'dj-filter': {
      // One trajectory across the whole scene loop (the slice-1 sweep).
      // hp climbs (strips lows into a drop); lp closes (underwater).
      const kind = spec.params.filter === 'lp' ? 'lp' : 'hp';
      motionForTargets((base) => ({
        ...base,
        amount,
        mode: 'sweep',
        filter: kind,
        sweepFromHz: kind === 'hp' ? 20 : 18000,
        sweepToHz: kind === 'hp' ? 3200 : 220,
        sweepCurve: 'exp',
        resonance01:
          spec.params.resonance01 !== undefined ? clamp(spec.params.resonance01, 0, 1) : 0.3,
      }));
      break;
    }

    case 'riser':
      motionForTargets((base) => ({
        ...base,
        amount,
        mode: 'sweep',
        filter: 'hp',
        sweepFromHz: 30,
        sweepToHz: 2400,
        sweepCurve: 'exp',
        resonance01:
          spec.params.resonance01 !== undefined ? clamp(spec.params.resonance01, 0, 1) : 0.45,
      }));
      break;

    case 'fade-in':
    case 'fade-out': {
      if (!(shape.loopLengthQn > 0) || !(shape.bpm > 0)) break; // scene shapeless — nothing to author yet
      const secondsPerQn = 60 / shape.bpm;
      const loopSec = shape.loopLengthQn * secondsPerQn;
      const lengthBars = clamp(spec.params.lengthBars ?? 4, 0.25, 64);
      const lengthSec = Math.min(loopSec, lengthBars * shape.barQn * secondsPerQn);
      for (const trackDbId of spec.targets) {
        pushes.push({
          kind: 'volume-curve',
          trackDbId,
          points:
            spec.type === 'fade-in'
              ? fadePoints(0, lengthSec, 'in')
              : fadePoints(loopSec - lengthSec, lengthSec, 'out'),
        });
      }
      break;
    }

    default:
      fail(`Animation type '${spec.type}' has no compiler yet`);
  }

  return { animationId: spec.id, pushes, onsetCount };
}

/**
 * Canonical digest of the ENABLED animate specs targeting one track, or null
 * when none — the shared input for the freeze hash and the layer-stems
 * content hash (track-scoped animate DSP renders INTO both, unlike bus FX).
 * Enabled-only and spec-only: the digest answers "would this track SOUND
 * different", and a disabled animation doesn't. Never throws — a malformed
 * blob reads as "no animations" (hash bookkeeping must not break renders).
 */
export function animateDigestForTrack(
  db: Database.Database,
  projectId: string,
  sceneId: string,
  trackDbId: string
): string | null {
  try {
    const row = db
      .prepare(
        `SELECT value FROM plugin_data
          WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
      )
      .get(ANIMATE_PLUGIN_ID, projectId, sceneId, ANIMATE_KEY) as { value: string } | undefined;
    if (!row) return null;
    const blob = JSON.parse(row.value) as {
      animations?: Array<{ enabled?: boolean; targets?: string[] }>;
    };
    const relevant = (blob.animations ?? []).filter(
      (a) => a?.enabled === true && Array.isArray(a.targets) && a.targets.includes(trackDbId)
    );
    if (relevant.length === 0) return null;
    return createHash('md5').update(JSON.stringify(relevant)).digest('hex');
  } catch {
    return null;
  }
}

/** The idle push for a previously-claimed slot — clears without removing
 *  chain furniture (motion/duck idle at amount 0; empty points clear curves). */
export function clearPushForSlot(trackDbId: string, slot: AnimateSlot): AnimatePush {
  switch (slot) {
    case 'motion':
      return {
        kind: 'track-motion',
        trackDbId,
        config: { ...motionBase({ barQn: 4, loopLengthQn: 0, bpm: 120 }), amount: 0 },
      };
    case 'ducker':
      return {
        kind: 'track-duck',
        trackDbId,
        config: { amount: 0, presetId: 'classic', onsetsQn: [], loopLengthQn: 0 },
      };
    case 'volume-curve':
      return { kind: 'volume-curve', trackDbId, points: [] };
  }
}
