/** A panel's ducking and Motion: what a song keeps of them, what each call may set, and what makes stored values safe. */
import type { PanelBusMotionState, PanelBusSidechainState } from '../types/plugin-sdk.types';

export type DuckSettings = Pick<PanelBusSidechainState, 'amount' | 'presetId' | 'source'> & { length: NonNullable<PanelBusSidechainState['length']> };
export type MotionSettings = Omit<PanelBusMotionState, 'engaged'>;

/** The allowed words of each choice. */
export const DUCK_CHOICES = {
  presetId: ['subtle', 'classic', 'hard'], source: ['kicks', 'four-floor', 'eighths'], length: ['preset', '1/8', '1/4', '1/2', 'bar'],
} as const;
export const MOTION_CHOICES = {
  target: ['filter', 'amp', 'pan'], mode: ['lfo', 'sweep'], filter: ['lp', 'hp', 'bp'],
  shape: ['sine', 'triangle', 'saw', 'square', 'random'], sweepCurve: ['lin', 'exp'],
} as const;
/** The least and most of each number. */
const MOTION_RANGES = {
  amount: [0, 1], rateQn: [1 / 16, 16], phase01: [0, 1], baseHz: [100, 20000], depthOct: [0, 8], resonance01: [0, 1],
  sweepFromHz: [20, 20000], sweepToHz: [20, 20000],
} as const;
export const MOTION_MAX_PATTERN_BARS = 16;

export const NO_DUCK: Readonly<DuckSettings> = { amount: 0, presetId: 'classic', source: 'kicks', length: 'preset' };
export const NO_MOTION: Readonly<MotionSettings> = {
  amount: 0, target: 'filter', mode: 'lfo', filter: 'lp', shape: 'sine', rateQn: 0.5, patternQn: [], phase01: 0,
  baseHz: 16000, depthOct: 4, resonance01: 0.35, sweepFromHz: 200, sweepToHz: 16000, sweepCurve: 'lin',
};

const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const clamp = (value: number, [low, high]: readonly [number, number]): number => Math.min(high, Math.max(low, value));
const allowed = (choices: readonly string[], value: unknown): boolean => typeof value === 'string' && choices.includes(value);
const record = (raw: unknown): Record<string, unknown> | null =>
  (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null);

/** The settings of a `setPanelBusSidechain` call, or the words that refuse it. */
export function duckFrom(amount: unknown, presetId: unknown, source: unknown = 'kicks', length: unknown = 'preset'): DuckSettings | string {
  if (!isNumber(amount)) return 'amount must be a number 0..1';
  for (const [name, choices, value] of [['sidechain preset', DUCK_CHOICES.presetId, presetId],
    ['sidechain source', DUCK_CHOICES.source, source], ['duck length', DUCK_CHOICES.length, length]] as const) {
    if (!allowed(choices, value)) return `Unknown ${name} '${String(value)}' (${choices.join(' | ')})`;
  }
  return { amount: clamp(amount, [0, 1]), presetId, source, length } as DuckSettings;
}

/** `now` with the fields `update` gives, or the words that refuse the whole update. */
export function motionWith(now: MotionSettings, update: unknown): MotionSettings | string {
  const given = record(update);
  if (!given) return 'update must be an object of motion fields';
  const next: Record<string, unknown> = { ...now };
  for (const [name, choices] of Object.entries(MOTION_CHOICES)) {
    if (given[name] === undefined) continue;
    if (!allowed(choices, given[name])) return `Unknown motion ${name} '${String(given[name])}' (${choices.join(' | ')})`;
    next[name] = given[name];
  }
  for (const [name, range] of Object.entries(MOTION_RANGES)) {
    const value = given[name];
    if (value === undefined) continue;
    if (!isNumber(value)) return `motion ${name} must be a number`;
    next[name] = clamp(value, range);
  }
  if (given.patternQn !== undefined) {
    if (!Array.isArray(given.patternQn)) return 'motion patternQn must be a list of numbers';
    if (given.patternQn.length > MOTION_MAX_PATTERN_BARS) return `Motion pattern too long (${given.patternQn.length} bars, max ${MOTION_MAX_PATTERN_BARS})`;
    next.patternQn = given.patternQn.filter((bar): bar is number => isNumber(bar) && bar > 0).map((bar) => clamp(bar, MOTION_RANGES.rateQn));
  }
  return next as MotionSettings;
}

/** Stored or incoming ducking, made safe. Absent when there is none or it cannot be read. */
export function toDuck(raw: unknown): DuckSettings | undefined {
  const o = record(raw);
  const duck = o && duckFrom(o.amount, o.presetId, o.source, o.length);
  return duck && typeof duck !== 'string' ? duck : undefined;
}

/** Stored or incoming Motion, made safe in the same way. */
export function toMotion(raw: unknown): MotionSettings | undefined {
  const motion = record(raw) && motionWith(NO_MOTION, raw);
  return motion && typeof motion !== 'string' ? motion : undefined;
}

