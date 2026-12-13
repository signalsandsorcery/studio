/**
 * S-677 follow-up (D-523, D-521): a v1 panel bus's Ducker (`sasDucker`) and Motion filter (`sasMotionFilter`) as the
 * core's literal slots (sas-model `SlotKind::Ducker` / `SlotKind::Motion`), from the Edit copy's PLUGIN attributes,
 * i.e. what v1 plays (D-452: v1-heard truth).
 *
 * The v1 state (sas-audio-engine DuckerPlugin.cpp / MotionFilterPlugin.cpp, CachedValues on the PLUGIN element):
 *   - Ducker: `amount` (0..1, default 0), `duckPreset` (default "classic"), `duckOnsetsQn` (CSV of "qn" or "qn:vel"),
 *     `duckLengthQn` (0 = the preset's span), `duckLoopQn` (the scene's loop: derived, not stored);
 *   - Motion: `amount`, `motionTarget`, `motionMode`, `motionFilter`, `motionShape`, `motionRateQn`,
 *     `motionPatternQn` (CSV), `motionPhase01`, `motionBaseHz`, `motionDepthOct`, `motionResonance`,
 *     `motionSweepFromHz`, `motionSweepToHz`, `motionSweepCurve`, `motionBarQn` / `motionLoopQn` (derived),
 *     `motionAnchorsQn` (an arrangement's cycle restarts: not stored, reported).
 *
 * The conversions mirror the core's own (sas-engine-core crates/core/src/builtins.rs `ducker_of` / `motion_of`, and
 * `facade::qn_to_ticks`, `canon::round_param`), so a converted slot equals the one the core would build from the same
 * push: a guard test runs shared vectors through both. Pure.
 */

/** The core's ticks per quarter note (sas-model TICKS_PER_QUARTER). */
export const TICKS_PER_QN = 48_000;
/** The core's list bound (sas-model caps::LIST = NOTES_PER_CLIP). */
export const LIST_MAX = 65_536;
const U32_MAX = 4_294_967_295;

/** canon::round_param: 6 decimals where a parameter enters the model; non-finite and huge values as they are. */
export function roundParam(x: number): number {
  if (!Number.isFinite(x) || Math.abs(x) >= 1e9) return x;
  const r = Math.round(x * 1e6) / 1e6;
  return r === 0 ? 0 : r;
}

/** facade::qn_to_ticks: round(qn × 48000); 0 for a non-finite or non-positive qn; saturated at u32::MAX. */
export function qnToTicks(qn: number): number {
  if (!Number.isFinite(qn) || qn <= 0) return 0;
  const t = Math.round(qn * TICKS_PER_QN);
  return t >= U32_MAX ? U32_MAX : t;
}

function unit(x: number): number {
  return roundParam(Math.min(1, Math.max(0, x)));
}

/** The legacy getDoubleValue: the leading decimal number of the (trimmed) text, else 0. */
export function leadingDouble(s: string): number {
  const m = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(s.trim());
  return m ? Number(m[0]) : 0;
}

function attr(attrs: Record<string, unknown>, k: string): string | undefined {
  const v = attrs[k];
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
}

function num(attrs: Record<string, unknown>, k: string, dflt: number): number {
  const v = attr(attrs, k);
  return v === undefined || v.trim() === '' ? dflt : leadingDouble(v);
}

function str(attrs: Record<string, unknown>, k: string, dflt: string): string {
  const v = attr(attrs, k);
  return v === undefined ? dflt : v;
}

function oneOf<T extends string>(v: string, allowed: readonly T[], dflt: T): T {
  return (allowed as readonly string[]).includes(v) ? (v as T) : dflt;
}

/** DuckerPlugin::reparseOnsets: "qn" (velocity 1) or "qn:vel" tokens, empty ones skipped, a negative position dropped. */
export function parseDuckOnsets(csv: string): Array<{ qn: number; vel: number }> {
  const out: Array<{ qn: number; vel: number }> = [];
  for (const token of csv.split(',')) {
    const t = token.trim();
    if (t === '') continue;
    const colon = t.indexOf(':');
    const qn = leadingDouble(colon < 0 ? t : t.slice(0, colon));
    if (qn < 0) continue;
    const vel = colon < 0 ? 1 : Math.min(1, Math.max(0, leadingDouble(t.slice(colon + 1))));
    out.push({ qn, vel });
  }
  return out;
}

export const DUCK_PRESETS = ['subtle', 'classic', 'hard'] as const;

export interface DuckerSlot {
  type: 'ducker';
  id: string;
  enabled: boolean;
  amount: number;
  preset: (typeof DUCK_PRESETS)[number];
  onsetsTicks: number[];
  onsetVelocities: number[];
  duckLengthTicks: number;
}

/**
 * builtins.rs `ducker_of` over the parsed pairs: ticks, sorted by position then velocity, each velocity clamped to
 * [0, 1], velocities that are all 1.0 the empty list; amount clamped; an unknown preset is classic. `dropped`: onsets
 * past the core's list bound (the first LIST_MAX are kept).
 */
export function duckerFromPairs(input: { amount: number; preset: string; pairs: ReadonlyArray<{ qn: number; vel: number }>; duckLengthQn: number }): Omit<DuckerSlot, 'type' | 'id' | 'enabled'> & { dropped: number } {
  const pairs = input.pairs
    .filter((p) => p.qn >= 0)
    .map((p) => ({ t: qnToTicks(p.qn), v: unit(p.vel) }))
    .sort((a, b) => a.t - b.t || a.v - b.v);
  const dropped = Math.max(0, pairs.length - LIST_MAX);
  const kept = pairs.slice(0, LIST_MAX);
  return {
    amount: unit(input.amount),
    preset: oneOf(input.preset, DUCK_PRESETS, 'classic'),
    onsetsTicks: kept.map((p) => p.t),
    onsetVelocities: kept.every((p) => p.v === 1) ? [] : kept.map((p) => p.v),
    duckLengthTicks: qnToTicks(input.duckLengthQn),
    dropped,
  };
}

/**
 * builtins.rs `ducker_of` from C++'s push params (`plugin.setSidechain`): `onsetVels[i]` pairs with `onsetsQn[i]` (a
 * missing one is 1.0, extra ones dropped). The shared-vector guard drives this form.
 */
export function duckerFromPush(p: { amount?: number; presetId?: string; onsetsQn?: readonly number[]; onsetVels?: readonly number[]; duckLengthQn?: number }): Omit<DuckerSlot, 'type' | 'id' | 'enabled'> {
  const onsets = p.onsetsQn ?? [];
  const d = duckerFromPairs({
    amount: p.amount ?? 0,
    preset: p.presetId ?? 'classic',
    pairs: onsets.map((qn, i) => ({ qn, vel: p.onsetVels?.[i] ?? 1 })),
    duckLengthQn: p.duckLengthQn ?? 0,
  });
  return { amount: d.amount, preset: d.preset, onsetsTicks: d.onsetsTicks, onsetVelocities: d.onsetVelocities, duckLengthTicks: d.duckLengthTicks };
}

/** The Edit's sasDucker as the core's Ducker slot. */
export function duckerSlot(attrs: Record<string, unknown>, id: string, enabled: boolean): { slot: DuckerSlot; dropped: number } {
  const d = duckerFromPairs({
    amount: num(attrs, 'amount', 0),
    preset: str(attrs, 'duckPreset', 'classic'),
    pairs: parseDuckOnsets(str(attrs, 'duckOnsetsQn', '')),
    duckLengthQn: num(attrs, 'duckLengthQn', 0),
  });
  const { dropped, ...rest } = d;
  return { slot: { type: 'ducker', id, enabled, ...rest }, dropped };
}

export const MOTION_TARGETS = ['filter', 'amp', 'pan'] as const;
export const MOTION_MODES = ['lfo', 'sweep'] as const;
export const MOTION_FILTERS = ['lp', 'hp', 'bp'] as const;
export const MOTION_SHAPES = ['sine', 'triangle', 'saw', 'square', 'random'] as const;
export const SWEEP_CURVES = ['lin', 'exp'] as const;

export interface MotionSlot {
  type: 'motion';
  id: string;
  enabled: boolean;
  amount: number;
  target: (typeof MOTION_TARGETS)[number];
  mode: (typeof MOTION_MODES)[number];
  filter: (typeof MOTION_FILTERS)[number];
  shape: (typeof MOTION_SHAPES)[number];
  rateTicks: number;
  patternTicks: number[];
  phase: number;
  baseHz: number;
  depthOct: number;
  resonance: number;
  sweepFromHz: number;
  sweepToHz: number;
  sweepCurve: (typeof SWEEP_CURVES)[number];
}

/** builtins.rs `hz`: D1's (0, 1e6]; at or below 0 the DSP's 20 Hz floor. */
function hz(x: number): number {
  return roundParam(x <= 0 ? 20 : Math.min(x, 1e6));
}

/** One tick or more (builtins.rs `period_ticks`). */
function periodTicks(qn: number): number {
  return Math.max(1, qnToTicks(qn));
}

/** builtins.rs `motion_of`, in C++'s push names (rateQn, patternQn, phase01, …). */
export function motionFromConfig(c: {
  amount: number; target: string; mode: string; filter: string; shape: string; rateQn: number; patternQn: readonly number[];
  phase01: number; baseHz: number; depthOct: number; resonance01: number; sweepFromHz: number; sweepToHz: number; sweepCurve: string;
}): Omit<MotionSlot, 'type' | 'id' | 'enabled'> {
  const phase = c.phase01 >= 0 && c.phase01 <= 1 ? c.phase01 : c.phase01 - Math.floor(c.phase01);
  return {
    amount: unit(c.amount),
    target: oneOf(c.target, MOTION_TARGETS, 'filter'),
    mode: oneOf(c.mode, MOTION_MODES, 'lfo'),
    filter: oneOf(c.filter, MOTION_FILTERS, 'lp'),
    shape: oneOf(c.shape, MOTION_SHAPES, 'sine'),
    rateTicks: periodTicks(c.rateQn),
    patternTicks: c.patternQn.filter((x) => x > 0).map(periodTicks).slice(0, LIST_MAX),
    phase: Math.min(roundParam(phase), 1),
    baseHz: hz(c.baseHz),
    depthOct: roundParam(Math.min(64, Math.max(0, c.depthOct))),
    resonance: unit(c.resonance01),
    sweepFromHz: hz(c.sweepFromHz),
    sweepToHz: hz(c.sweepToHz),
    sweepCurve: oneOf(c.sweepCurve, SWEEP_CURVES, 'lin'),
  };
}

/** A CSV of quarter notes (MotionFilterPlugin `patternCsv` / `anchorsCsv`): every non-empty token's number. */
function csvNumbers(csv: string): number[] {
  return csv
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '')
    .map(leadingDouble);
}

/** The Edit's sasMotionFilter as the core's Motion slot; `anchors`: the cycle restarts the slot does not hold. */
export function motionSlot(attrs: Record<string, unknown>, id: string, enabled: boolean): { slot: MotionSlot; anchors: number } {
  const m = motionFromConfig({
    amount: num(attrs, 'amount', 0),
    target: str(attrs, 'motionTarget', 'filter'),
    mode: str(attrs, 'motionMode', 'lfo'),
    filter: str(attrs, 'motionFilter', 'lp'),
    shape: str(attrs, 'motionShape', 'sine'),
    rateQn: num(attrs, 'motionRateQn', 1),
    patternQn: csvNumbers(str(attrs, 'motionPatternQn', '')),
    phase01: num(attrs, 'motionPhase01', 0),
    baseHz: num(attrs, 'motionBaseHz', 18000),
    depthOct: num(attrs, 'motionDepthOct', 4),
    resonance01: num(attrs, 'motionResonance', 0.35),
    sweepFromHz: num(attrs, 'motionSweepFromHz', 200),
    sweepToHz: num(attrs, 'motionSweepToHz', 16000),
    sweepCurve: str(attrs, 'motionSweepCurve', 'lin'),
  });
  return { slot: { type: 'motion', id, enabled, ...m }, anchors: csvNumbers(str(attrs, 'motionAnchorsQn', '')).length };
}
