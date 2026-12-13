/**
 * User-placed treatments (plan Phase 6, S-063): what each type is, which
 * params it takes, which bars it covers, and the RENDER JOB that reproduces
 * the cloud compiler's treatment reads exactly — so the desktop pre-renders a
 * treatment once with its bundled sas-audio-tool and places it as clips,
 * while the cloud renders the same lowered contract unchanged.
 *
 * The render job is a port of sas-gateway compiler.py `_emit_treatments` /
 * `_emit_asset_treatment`: the same tool steps (trim-range, concat,
 * filter-sweep, tape-stop, reverb) with the same arguments, and the same mix
 * placements (offsets, lengths, relative gains, envelopes) relative to the
 * treatment's anchor. Pinned by fixtures/geometry/treatments.compiler.json.
 *
 * Source phase: like the compiler, a treatment reads its layer's stem at the
 * BLOCK-ANCHORED phase — block bar n reads loop bar ((n − 1) mod bars) + 1 —
 * which is what a home layer plays in its own scene's instance. A guest
 * carried across a boundary on a different phase reads that bar too.
 */
import { jsRound } from '../time';
import type { ContractTreatment } from '../types';
import { canonicalJson } from './canonical';
import type { SceneId, TrackId, Treatment, TreatmentClip, TreatmentJob, TreatmentStep, TreatmentType } from './types';

/** Bump when a job's steps change meaning (it is part of every cache key). */
export const TREATMENT_JOB_VERSION = 1;
/** At most this many treatments on one lane of a variant (the gateway's MAX_TREATMENTS). */
export const MAX_LANE_TREATMENTS = 64;
/** The job-local name of the source stem in `TreatmentStep` inputs. */
export const TREATMENT_STEM = 'stem';

const DECLICK_SECONDS = 0.005;

// ---------------------------------------------------------------------------
// The type table
// ---------------------------------------------------------------------------

export type TreatmentParamSpec =
  | { kind: 'int'; min: number; max: number; default?: number; label: string }
  | { kind: 'number'; min: number; max: number; minExclusive?: boolean; default?: number; label: string; step?: number }
  | { kind: 'enum'; values: readonly string[]; default: string; label: string };

export interface TreatmentSpec {
  type: TreatmentType;
  /** 'replace': carves the lane's plain audio over its range; 'add': sums on top. */
  mode: 'replace' | 'add';
  /** 'layer': the lane's own stem, in phase; 'asset': a mix-assets one-shot stem. */
  source: 'layer' | 'asset';
  /** Where it sits in its bar: 'start' (most), 'end' (a riser resolves at the bar's end). */
  anchor: 'start' | 'end';
  label: string;
  /** A 1–3 character glyph for dense drawing. */
  short: string;
  /** Absent params take the compiler's default (some depend on the meter: see `treatmentParamDefault`). */
  params: Readonly<Record<string, TreatmentParamSpec>>;
}

const hz = (label: string, def: number): TreatmentParamSpec => ({ kind: 'number', min: 20, max: 20000, default: def, label, step: 10 });
const beats = (label: string, max: number, def?: number): TreatmentParamSpec => ({
  kind: 'number',
  min: 0,
  max,
  minExclusive: true,
  default: def,
  label,
  step: 0.25,
});
const unit = (label: string, def: number): TreatmentParamSpec => ({ kind: 'number', min: 0, max: 1, default: def, label, step: 0.05 });
const assetGain: TreatmentParamSpec = { kind: 'number', min: -24, max: 24, default: 0, label: 'Gain (dB)', step: 0.5 };
const wash = (decay: number): Record<string, TreatmentParamSpec> => ({
  hit_beats: beats('Hit length (beats)', 16, 1),
  taps: { kind: 'int', min: 0, max: 16, default: 4, label: 'Echo taps' },
  spacing_beats: beats('Tap spacing (beats)', 16, 0.75),
  decay: unit('Echo decay', decay),
  room_size: unit('Room size', 0.85),
  damping: unit('Damping', 0.35),
  wet: unit('Wet', 0.6),
});
const sweep = (start: number, end: number): Record<string, TreatmentParamSpec> => ({
  bars: { kind: 'int', min: 1, max: 64, default: 1, label: 'Bars' },
  start_hz: hz('Start (Hz)', start),
  end_hz: hz('End (Hz)', end),
  curve: { kind: 'enum', values: ['exp', 'linear'], default: 'exp', label: 'Curve' },
});

/** Every user-placeable type, in palette order. */
export const TREATMENT_SPECS: Readonly<Record<TreatmentType, TreatmentSpec>> = {
  fill_roll8: { type: 'fill_roll8', mode: 'replace', source: 'layer', anchor: 'start', label: 'Roll ⅛', short: 'R8', params: {} },
  fill_roll16: { type: 'fill_roll16', mode: 'replace', source: 'layer', anchor: 'start', label: 'Roll 1/16', short: 'R16', params: {} },
  fill_accel: { type: 'fill_accel', mode: 'replace', source: 'layer', anchor: 'start', label: 'Accelerating roll', short: 'RA', params: {} },
  stutter: {
    type: 'stutter',
    mode: 'replace',
    source: 'layer',
    anchor: 'start',
    label: 'Stutter',
    short: 'St',
    params: { repeats: { kind: 'int', min: 2, max: 16, default: 8, label: 'Repeats' } },
  },
  reverse_bar: { type: 'reverse_bar', mode: 'replace', source: 'layer', anchor: 'start', label: 'Reverse', short: 'Rv', params: {} },
  gap: { type: 'gap', mode: 'replace', source: 'layer', anchor: 'start', label: 'Gap', short: 'Gp', params: { beats: beats('Silent tail (beats)', 16) } },
  hp_sweep: { type: 'hp_sweep', mode: 'replace', source: 'layer', anchor: 'start', label: 'High-pass sweep', short: 'HP', params: sweep(20, 1200) },
  lp_sweep: { type: 'lp_sweep', mode: 'replace', source: 'layer', anchor: 'start', label: 'Low-pass sweep', short: 'LP', params: sweep(16000, 500) },
  tape_stop: { type: 'tape_stop', mode: 'replace', source: 'layer', anchor: 'start', label: 'Tape stop', short: 'TS', params: { beats: beats('Stop (beats)', 16) } },
  loop: {
    type: 'loop',
    mode: 'replace',
    source: 'layer',
    anchor: 'start',
    label: 'Bar loop',
    short: 'Lp',
    params: {
      bars: { kind: 'int', min: 1, max: 4096, label: 'Bars' },
      window_bars: { kind: 'int', min: 1, max: 64, default: 1, label: 'Window (bars)' },
      src_bar: { kind: 'int', min: 1, max: 4096, label: 'Source bar' },
    },
  },
  crash_wash: { type: 'crash_wash', mode: 'add', source: 'layer', anchor: 'start', label: 'Crash wash', short: 'CW', params: wash(0.55) },
  impact_hit: { type: 'impact_hit', mode: 'add', source: 'layer', anchor: 'start', label: 'Impact', short: 'Im', params: wash(0.6) },
  asset_hit: {
    type: 'asset_hit',
    mode: 'add',
    source: 'asset',
    anchor: 'start',
    label: 'Asset hit',
    short: 'H',
    params: { hit_beats: beats('Length (beats)', 256, 8), gain_db: assetGain },
  },
  asset_shot: {
    type: 'asset_shot',
    mode: 'add',
    source: 'asset',
    anchor: 'start',
    label: 'Asset shot',
    short: 'Sh',
    params: { hit_beats: beats('Length (beats)', 256, 8), gain_db: assetGain },
  },
  asset_riser: {
    type: 'asset_riser',
    mode: 'add',
    source: 'asset',
    anchor: 'end',
    label: 'Asset riser',
    short: 'Ri',
    params: { beats: beats('Length (beats)', 256, 8), gain_db: assetGain },
  },
};

export const TREATMENT_TYPES = Object.keys(TREATMENT_SPECS) as TreatmentType[];

export function isTreatmentType(value: unknown): value is TreatmentType {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TREATMENT_SPECS, value);
}

/** The asset treatment a mix-assets stem places (by its manifest `asset_kind`). */
export function assetTreatmentType(kind: 'hit' | 'riser' | 'shot'): TreatmentType {
  return kind === 'riser' ? 'asset_riser' : kind === 'shot' ? 'asset_shot' : 'asset_hit';
}

/** A param's effective value when absent (null: the compiler derives it from other params). */
export function treatmentParamDefault(type: TreatmentType, key: string, qpb: number): number | string | null {
  if (type === 'gap' && key === 'beats') return qpb / 2;
  if (type === 'tape_stop' && key === 'beats') return Math.min(2, qpb);
  return TREATMENT_SPECS[type].params[key]?.default ?? null;
}

/**
 * Validate a treatment's params against its type: known keys only, numbers
 * finite and in range, ints whole, enums from their list. Returns the params
 * key-sorted, or undefined when there are none. Throws a RangeError with a
 * human reason otherwise.
 */
export function normTreatmentParams(type: TreatmentType, value: unknown): Record<string, number | string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new RangeError('treatment params must be an object');
  const specs = TREATMENT_SPECS[type].params;
  const entries: Array<[string, number | string]> = [];
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    const spec = specs[key];
    if (!spec) throw new RangeError(`${type} has no param ${key}`);
    if (spec.kind === 'enum') {
      if (typeof v !== 'string' || !spec.values.includes(v)) throw new RangeError(`${type}.${key} must be one of ${spec.values.join(', ')}`);
    } else {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new RangeError(`${type}.${key} must be a finite number`);
      if (spec.kind === 'int' && !Number.isInteger(v)) throw new RangeError(`${type}.${key} must be a whole number`);
      const low = spec.kind === 'number' && spec.minExclusive ? v <= spec.min : v < spec.min;
      if (low || v > spec.max) {
        throw new RangeError(`${type}.${key} must be in ${spec.kind === 'number' && spec.minExclusive ? '(' : '['}${spec.min}, ${spec.max}]`);
      }
    }
    entries.push([key, v as number | string]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

const intParam = (params: Record<string, number | string> | undefined, key: string, fallback: number): number => {
  const v = params?.[key];
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : fallback;
};

/**
 * The bars a treatment covers (1-based, inclusive), NOT clamped to its
 * variant: a sweep or a bar loop its range, a riser the bar it resolves at,
 * everything else its bar. Replacing treatments on one lane may not overlap.
 */
export function treatmentBars(t: Pick<Treatment, 'type' | 'bar' | 'params'>): { startBar: number; endBar: number } {
  const bar = Math.trunc(t.bar);
  if (t.type === 'hp_sweep' || t.type === 'lp_sweep') {
    return { startBar: bar, endBar: bar + Math.max(1, intParam(t.params, 'bars', 1)) - 1 };
  }
  if (t.type === 'loop') {
    const count = Math.max(1, intParam(t.params, 'bars', intParam(t.params, 'window_bars', 1)));
    return { startBar: bar, endBar: bar + count - 1 };
  }
  return { startBar: bar, endBar: bar };
}

/** The first pair of replacing treatments on a lane whose bars overlap, or null. */
export function overlappingTreatments(list: readonly Treatment[]): [Treatment, Treatment] | null {
  const replacing = list
    .filter((t) => isTreatmentType(t.type) && TREATMENT_SPECS[t.type].mode === 'replace')
    .map((t) => ({ t, ...treatmentBars(t) }))
    .sort((a, b) => a.startBar - b.startBar);
  for (let i = 1; i < replacing.length; i++) {
    if (replacing[i].startBar <= replacing[i - 1].endBar) return [replacing[i - 1].t, replacing[i].t];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lowering: a placed treatment → the contract's ContractTreatment
// ---------------------------------------------------------------------------

/**
 * The contract form of a placed treatment in a block of `lengthBars`, or null
 * when it starts past the block's end. A sweep's range is clamped to the
 * block (the compiler wouldn't); everything else is passed through for the
 * compiler to clamp as it always has.
 */
export function lowerTreatment(t: Treatment, stemRef: string, lengthBars: number, gainDb?: number): ContractTreatment | null {
  if (t.bar < 1 || t.bar > lengthBars) return null;
  let params = t.params ? { ...t.params } : undefined;
  if ((t.type === 'hp_sweep' || t.type === 'lp_sweep') && params?.bars !== undefined) {
    params = { ...params, bars: Math.min(intParam(params, 'bars', 1), lengthBars - t.bar + 1) };
  }
  const out: ContractTreatment = { stem_ref: stemRef, bar: t.bar, type: t.type };
  if (params && Object.keys(params).length > 0) out.params = params;
  if (gainDb) out.gain_db = gainDb;
  return out;
}

// ---------------------------------------------------------------------------
// Render jobs (compiler.py _emit_treatments / _emit_asset_treatment)
// ---------------------------------------------------------------------------

/** Python's round(x, 6), as the compiler writes step arguments and gains. */
function round6(x: number): number {
  const v = Number(x.toFixed(6));
  return v === 0 ? 0 : v;
}

const linGain = (db: number): number => round6(10 ** (db / 20));

/** Where a job lands: the block and the plan's frame rules. */
export interface TreatmentJobContext {
  blockId: string;
  blockIndex: number;
  blockKind: 'section' | 'blend';
  /** Absolute quarter notes of the block's downbeat. */
  blockStartBeat: number;
  lengthBars: number;
  /** Quarter notes per bar of the block's meter (the compiler reads treatments in it). */
  qpb: number;
  /** The source stem's loop length in bars (`StemRef.bars` / the home scene's loopBars). */
  stemBars: number;
  bpm: number;
  trackId?: TrackId;
  sceneId?: SceneId;
  /**
   * With a sample rate: frames per quarter note, and the absolute frame of a
   * block-local beat and of the block's end under the plan's convention.
   */
  frames?: {
    fpq: number;
    sampleRate: number;
    frameAt(localQn: number): number;
    blockEndFrame: number;
  };
}

interface Draft {
  anchorQn: number;
  steps: TreatmentStep[];
  clips: Array<{
    source: string;
    offsetQn: number;
    lengthQn: number;
    /** Relative to the lane (crescendo, decay^k, the asset's own gain). */
    gain: number;
    /** The compiler rounds this clip's gain product to 6 places. */
    round?: boolean;
    /** Frames: the compiler's own rounding of the relative offset / length. */
    offsetFrames: (fpq: number) => number;
    lengthFrames: (fpq: number) => number;
    envelope?: (frames: number, ramp: number) => Array<{ frame: number; gain: number }>;
  }>;
  bars: number;
}

const declick = (frames: number, ramp: number): Array<{ frame: number; gain: number }> => [
  { frame: 0, gain: 0 },
  { frame: ramp, gain: 1 },
  { frame: frames - ramp, gain: 1 },
  { frame: frames, gain: 0 },
];

function trim(input: string, output: string, bpm: number, startQn: number, durQn: number, reverse = false): TreatmentStep {
  const step: TreatmentStep = { op: 'trim-range', input, output, bpm, start_beat: round6(startQn), duration_beats: round6(durQn) };
  if (reverse) step.reverse = true;
  return step;
}

const num = (params: Record<string, number | string>, key: string, fallback: number): number => {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback;
};

function assetDraft(t: ContractTreatment, ctx: TreatmentJobContext, blockEndQn: number): Draft | null {
  const params = t.params ?? {};
  const bar = Math.trunc(t.bar);
  const stemQn = ctx.stemBars * ctx.qpb;
  const gain = linGain(num(params, 'gain_db', 0));
  if (t.type === 'asset_riser') {
    // End-anchored: its END lands at the end of its bar; the trim takes the
    // stem's TAIL (where the riser lives). Head de-click only.
    const endQn = Math.min(bar * ctx.qpb, blockEndQn);
    const kQn = Math.min(num(params, 'beats', 8), endQn, stemQn);
    if (!(kQn > 0)) return null;
    return {
      anchorQn: endQn - kQn,
      bars: Math.max(1, Math.ceil(kQn / ctx.qpb - 1e-9)),
      steps: [trim(TREATMENT_STEM, 'out', ctx.bpm, stemQn - kQn, kQn)],
      clips: [
        {
          source: 'out',
          offsetQn: 0,
          lengthQn: kQn,
          gain,
          round: true,
          offsetFrames: () => 0,
          lengthFrames: (fpq) => jsRound(kQn * fpq),
          envelope: (frames, ramp) => [
            { frame: 0, gain: 0 },
            { frame: ramp, gain: 1 },
            { frame: frames, gain: 1 },
          ],
        },
      ],
    };
  }
  // asset_hit / asset_shot: start-anchored at the bar's downbeat; tail de-click only.
  const startQn = (bar - 1) * ctx.qpb;
  const kQn = Math.min(num(params, 'hit_beats', 8), blockEndQn - startQn, stemQn);
  if (!(kQn > 0)) return null;
  return {
    anchorQn: startQn,
    bars: Math.max(1, Math.ceil(kQn / ctx.qpb - 1e-9)),
    steps: [trim(TREATMENT_STEM, 'out', ctx.bpm, 0, kQn)],
    clips: [
      {
        source: 'out',
        offsetQn: 0,
        lengthQn: kQn,
        gain,
        round: true,
        offsetFrames: () => 0,
        lengthFrames: (fpq) => jsRound(kQn * fpq),
        envelope: (frames, ramp) => [
          { frame: 0, gain: 1 },
          { frame: Math.max(0, frames - ramp), gain: 1 },
          { frame: frames, gain: 0 },
        ],
      },
    ],
  };
}

function layerDraft(t: ContractTreatment, ctx: TreatmentJobContext): Draft | null {
  const params = t.params ?? {};
  const { qpb, bpm, stemBars } = ctx;
  const bar = Math.trunc(t.bar);
  const barQn = (bar - 1) * qpb;
  const srcQn = ((bar - 1) % stemBars) * qpb;
  switch (t.type) {
    case 'fill_roll8':
    case 'fill_roll16':
    case 'fill_accel':
    case 'stutter': {
      // slots: (slot length, source offset within the bar) in playback order.
      let slots: Array<[number, number]>;
      if (t.type === 'fill_roll8') slots = Array.from({ length: 8 }, (_, k) => [qpb / 8, Math.floor(k / 2) * (qpb / 4)]);
      else if (t.type === 'fill_roll16') slots = Array.from({ length: 16 }, (_, k) => [qpb / 16, Math.floor(k / 4) * (qpb / 4)]);
      else if (t.type === 'fill_accel') {
        slots = [
          ...Array.from({ length: 4 }, (_, k): [number, number] => [qpb / 8, Math.floor(k / 2) * (qpb / 4)]),
          ...Array.from({ length: 8 }, (_, k): [number, number] => [qpb / 16, (2 + Math.floor(k / 4)) * (qpb / 4)]),
        ];
      } else {
        const repeats = Math.max(2, Math.min(16, Math.trunc(num(params, 'repeats', 8))));
        slots = Array.from({ length: repeats }, (): [number, number] => [qpb / repeats, 0]);
      }
      // One trim per DISTINCT (source offset, duration): rolls reuse each beat's slice.
      const names = new Map<string, string>();
      const steps: TreatmentStep[] = [];
      for (const [slotQn, srcOff] of slots) {
        const key = `${round6(srcOff)}|${round6(slotQn)}`;
        if (names.has(key)) continue;
        const name = `src${names.size}`;
        names.set(key, name);
        steps.push(trim(TREATMENT_STEM, name, bpm, srcQn + srcOff, slotQn));
      }
      let cursor = 0;
      const clips: Draft['clips'] = slots.map(([slotQn, srcOff], k) => {
        const at = cursor;
        cursor += slotQn;
        return {
          source: names.get(`${round6(srcOff)}|${round6(slotQn)}`)!,
          offsetQn: at,
          lengthQn: slotQn,
          gain: 0.65 + (0.35 * (k + 1)) / slots.length,
          offsetFrames: (fpq) => jsRound(at * fpq),
          lengthFrames: (fpq) => jsRound(slotQn * fpq),
          envelope: declick,
        };
      });
      return { anchorQn: barQn, bars: 1, steps, clips };
    }
    case 'reverse_bar':
      return {
        anchorQn: barQn,
        bars: 1,
        steps: [trim(TREATMENT_STEM, 'out', bpm, srcQn, qpb, true)],
        clips: [
          { source: 'out', offsetQn: 0, lengthQn: qpb, gain: 1, offsetFrames: () => 0, lengthFrames: (fpq) => jsRound(qpb * fpq), envelope: declick },
        ],
      };
    case 'gap': {
      const headQn = Math.max(0, qpb - num(params, 'beats', qpb / 2));
      if (!(headQn > 0)) return { anchorQn: barQn, bars: 1, steps: [], clips: [] }; // the whole bar silent
      return {
        anchorQn: barQn,
        bars: 1,
        steps: [trim(TREATMENT_STEM, 'out', bpm, srcQn, headQn)],
        clips: [{ source: 'out', offsetQn: 0, lengthQn: headQn, gain: 1, offsetFrames: () => 0, lengthFrames: (fpq) => jsRound(headQn * fpq) }],
      };
    }
    case 'hp_sweep':
    case 'lp_sweep': {
      const rangeBars = Math.max(1, Math.trunc(num(params, 'bars', 1)));
      const rangeEnd = bar + rangeBars - 1;
      // In-phase source pieces per loop pass the range crosses (named by pass).
      const steps: TreatmentStep[] = [];
      const pieces: string[] = [];
      const pieceQn: number[] = [];
      for (let p = Math.floor((bar - 1) / stemBars); p <= Math.floor((rangeEnd - 1) / stemBars); p++) {
        const passStart = p * stemBars + 1;
        const segStart = Math.max(passStart, bar);
        const segBars = Math.min((p + 1) * stemBars, rangeEnd) - segStart + 1;
        const name = `p${p}`;
        steps.push(trim(TREATMENT_STEM, name, bpm, (segStart - passStart) * qpb, segBars * qpb));
        pieces.push(name);
        pieceQn.push(segBars * qpb);
      }
      let src = pieces[0];
      if (pieces.length > 1) {
        src = 'src';
        steps.push({ op: 'concat', inputs: pieces, output: src });
      }
      const high = t.type === 'hp_sweep';
      steps.push({
        op: 'filter-sweep',
        input: src,
        output: 'out',
        type: high ? 'highpass' : 'lowpass',
        start_hz: num(params, 'start_hz', high ? 20 : 16000),
        end_hz: num(params, 'end_hz', high ? 1200 : 500),
        curve: typeof params.curve === 'string' ? params.curve : 'exp',
      });
      const totalQn = pieceQn.reduce((a, b) => a + b, 0);
      return {
        anchorQn: barQn,
        bars: rangeBars,
        steps,
        clips: [
          {
            source: 'out',
            offsetQn: 0,
            lengthQn: totalQn,
            gain: 1,
            offsetFrames: () => 0,
            lengthFrames: (fpq) => pieceQn.reduce((sum, q) => sum + jsRound(q * fpq), 0),
          },
        ],
      };
    }
    case 'tape_stop': {
      const stopBeats = num(params, 'beats', Math.min(2, qpb));
      return {
        anchorQn: barQn,
        bars: 1,
        steps: [
          trim(TREATMENT_STEM, 'src', bpm, srcQn, qpb),
          { op: 'tape-stop', input: 'src', output: 'out', span_seconds: round6((stopBeats * 60) / bpm), curve: 'exp' },
        ],
        clips: [{ source: 'out', offsetQn: 0, lengthQn: qpb, gain: 1, offsetFrames: () => 0, lengthFrames: (fpq) => jsRound(qpb * fpq) }],
      };
    }
    case 'crash_wash':
    case 'impact_hit': {
      // The layer's own in-phase downbeat hit, drenched in reverb, then echoed
      // as decaying taps (compiler: every tap reads the same washed file).
      const hitBeats = num(params, 'hit_beats', 1);
      const taps = Math.trunc(num(params, 'taps', 4));
      const spacing = num(params, 'spacing_beats', 0.75);
      const decay = num(params, 'decay', t.type === 'crash_wash' ? 0.55 : 0.6);
      const clips: Draft['clips'] = [];
      for (let k = 0; k <= taps; k++) {
        clips.push({
          source: 'out',
          offsetQn: k * spacing,
          lengthQn: hitBeats,
          gain: decay ** k,
          round: true,
          offsetFrames: (fpq) => jsRound(k * spacing * fpq),
          lengthFrames: (fpq) => jsRound(hitBeats * fpq),
        });
      }
      return {
        anchorQn: barQn,
        bars: 1,
        steps: [
          trim(TREATMENT_STEM, 'hit', bpm, srcQn, hitBeats),
          {
            op: 'reverb',
            input: 'hit',
            output: 'out',
            room_size: num(params, 'room_size', 0.85),
            damping: num(params, 'damping', 0.35),
            wet_level: num(params, 'wet', 0.6),
          },
        ],
        clips,
      };
    }
    default:
      return null;
  }
}

/** The cache key of a job's renders (canonical JSON of the job version + its steps). */
export function treatmentJobKey(steps: readonly TreatmentStep[]): string {
  return canonicalJson({ v: TREATMENT_JOB_VERSION, steps });
}

/**
 * The render job of one contract treatment in a block, or null when it makes
 * no audio of its own (a bar loop: `loop` runs; an unknown type; a clamped
 * asset with nothing left). Clips are cut at the block's end, as the
 * compiler's block mix cuts them.
 */
export function buildTreatmentJob(t: ContractTreatment, ctx: TreatmentJobContext): TreatmentJob | null {
  if (!isTreatmentType(t.type) || t.type === 'loop' || !(ctx.stemBars > 0)) return null;
  const spec = TREATMENT_SPECS[t.type];
  const blockEndQn = ctx.lengthBars * ctx.qpb;
  // A treatment plays at its lane's level (mgmt, S-063a): the lane gain is in every clip gain.
  const lane = linGain(Number(t.gain_db ?? 0));
  let draft: Draft | null;
  if (spec.source === 'asset') draft = assetDraft(t, ctx, blockEndQn);
  else if (ctx.blockKind === 'section') draft = layerDraft(t, ctx);
  else draft = null; // the compiler lowers only asset treatments on blends
  if (!draft) return null;

  const room = blockEndQn - draft.anchorQn;
  const clipsQn = draft.clips
    .filter((c) => c.offsetQn < room - 1e-9)
    .map((c) => ({ ...c, lengthQn: Math.min(c.lengthQn, room - c.offsetQn) }));
  const lengthBeats = clipsQn.reduce((end, c) => Math.max(end, c.offsetQn + c.lengthQn), 0);
  const bar = Math.trunc(t.bar);
  const job: TreatmentJob = {
    blockId: ctx.blockId,
    blockIndex: ctx.blockIndex,
    stemRef: t.stem_ref,
    type: t.type,
    bar,
    bars: spec.mode === 'replace' ? Math.max(1, Math.min(draft.bars, ctx.lengthBars - bar + 1)) : 1,
    params: { ...(t.params ?? {}) },
    mode: spec.mode,
    startBeat: ctx.blockStartBeat + draft.anchorQn,
    lengthBeats,
    steps: draft.steps,
    clips: [],
    key: treatmentJobKey(draft.steps),
  };
  if (ctx.trackId !== undefined) job.trackId = ctx.trackId;
  if (ctx.sceneId !== undefined) job.sceneId = ctx.sceneId;

  const f = ctx.frames;
  const startFrame = f ? f.frameAt(draft.anchorQn) : undefined;
  const ramp = f ? jsRound(DECLICK_SECONDS * f.sampleRate) : 0;
  let endFrame = startFrame ?? 0;
  for (const c of clipsQn) {
    // The compiler's own gain arithmetic with the stem gain left to the fader:
    // rolls multiply unrounded, echoes and assets round to 6 places.
    const gain = c.round ? round6(lane * c.gain) : lane * c.gain;
    const clip: TreatmentClip = { source: c.source, offsetBeats: c.offsetQn, lengthBeats: c.lengthQn, gain };
    if (f && startFrame !== undefined) {
      const offset = c.offsetFrames(f.fpq);
      const full = c.lengthFrames(f.fpq);
      const length = Math.max(0, Math.min(full, f.blockEndFrame - (startFrame + offset)));
      if (length <= 0) continue;
      clip.offsetFrames = offset;
      clip.lengthFrames = length;
      if (c.envelope) {
        clip.envelope = c.envelope(full, ramp);
        const [head, second] = clip.envelope;
        const tail = clip.envelope[clip.envelope.length - 1];
        const beforeTail = clip.envelope[clip.envelope.length - 2];
        if (head.gain === 0 && second) clip.fadeInFrames = second.frame - head.frame;
        if (tail.gain === 0 && beforeTail) clip.fadeOutFrames = tail.frame - beforeTail.frame;
      }
      endFrame = Math.max(endFrame, startFrame + offset + length);
    }
    job.clips.push(clip);
  }
  if (f && startFrame !== undefined) {
    job.startFrame = startFrame;
    job.lengthFrames = endFrame - startFrame;
  }
  return job;
}

// ---------------------------------------------------------------------------
// Running a job: argv for the bundled sas-audio-tool (= the worker's render.py)
// ---------------------------------------------------------------------------

/**
 * The sas-audio-tool arguments for one step (without the binary), exactly as
 * the gateway worker invokes it; `path(name)` resolves a job-local name
 * (`'stem'` → the stem file, anything else → that output's file in the job's
 * cache directory).
 */
export function treatmentArgv(step: TreatmentStep, path: (name: string) => string): string[] {
  const n = (v: number): string => String(v);
  switch (step.op) {
    case 'trim-range':
      return [
        'trim-range',
        '--input',
        path(step.input),
        '--output',
        path(step.output),
        '--bpm',
        n(step.bpm),
        '--start-beat',
        n(step.start_beat),
        '--duration-beats',
        n(step.duration_beats),
        ...(step.reverse ? ['--reverse'] : []),
      ];
    case 'concat':
      return ['concat', ...step.inputs.flatMap((input) => ['--input', path(input)]), '--output', path(step.output)];
    case 'filter-sweep':
      return [
        'filter-sweep',
        '--input',
        path(step.input),
        '--output',
        path(step.output),
        '--type',
        step.type,
        '--start-hz',
        n(step.start_hz),
        '--end-hz',
        n(step.end_hz),
        '--curve',
        step.curve === 'linear' ? 'linear' : 'exp',
      ];
    case 'tape-stop':
      return [
        'tape-stop',
        '--input',
        path(step.input),
        '--output',
        path(step.output),
        '--direction',
        'stop',
        '--span-seconds',
        n(step.span_seconds),
        '--curve',
        'exp',
      ];
    case 'reverb':
      return [
        'reverb',
        '--input',
        path(step.input),
        '--output',
        path(step.output),
        '--room-size',
        n(step.room_size),
        '--damping',
        n(step.damping),
        '--wet-level',
        n(step.wet_level),
      ];
  }
}
