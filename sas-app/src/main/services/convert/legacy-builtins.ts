/**
 * S-558: the legacy engine built-in effects as the core's D22 slot (ADR 0006 amendment 2026-11-03; sas_model::types
 * built-in effect, parameter and setting types at l2-package 4a262f7). The converter emits the core slot directly:
 *   {type: the built-in slot tag emitted below, id, enabled, builtin, params: [f32 in the legacy engine's index order], settings: {attr: value}}
 *
 * Each param and setting is read from the Edit PLUGIN attribute its CachedValue refers to (`IDs::<attr>`, the same
 * names the core records: the legacy Reverb.cpp:47-52, _Delay.cpp:26-28, _Chorus.cpp:18-21, _Phaser.cpp:18-20,
 * _Compressor.cpp:16-47, _Equaliser.cpp:89-105). Values are the legacy engine's own units (the compressor's threshold is a
 * gain, its ratio inverted), carried as the f32 the legacy engine holds (`Math.fround`). An absent attribute is the
 * CachedValue's default (what the legacy engine reads). A value outside the core's range, not a number, or a setting of the
 * wrong kind is NOT carried: the slot is reported by name, never clamped or guessed.
 *
 * The tables mirror the core's; legacy-builtins.test.ts compares them with the core source when the lab is here.
 */

export type BuiltinName = 'reverb' | 'delay' | 'chorus' | 'phaser' | 'compressor' | 'eq4';

interface ParamSpec {
  attr: string;
  min: number;
  max: number;
  default: number;
}

type SettingSpec =
  | { attr: string; kind: 'f32'; min: number; max: number; default: number }
  | { attr: string; kind: 'i32'; min: number; max: number; default: number }
  | { attr: string; kind: 'bool'; default: boolean };

interface BuiltinSpec {
  builtin: BuiltinName;
  /** C++'s xmlTypeName: the Edit PLUGIN `type`. */
  xmlType: string;
  params: readonly ParamSpec[];
  settings: readonly SettingSpec[];
}

const p = (attr: string, min: number, max: number, def: number): ParamSpec => ({ attr, min, max, default: def });
const f = (attr: string, min: number, max: number, def: number): SettingSpec => ({ attr, kind: 'f32', min, max, default: def });

export const BUILTINS: readonly BuiltinSpec[] = [
  {
    builtin: 'reverb',
    xmlType: 'reverb',
    params: [p('roomSize', 0, 1, 0.3), p('damp', 0, 1, 0.5), p('wet', 0, 1, 1 / 3), p('dry', 0, 1, 0.5), p('width', 0, 1, 1), p('mode', 0, 1, 0)],
    settings: [],
  },
  { builtin: 'delay', xmlType: 'delay', params: [p('feedback', -30, 0, -6), p('mix', 0, 1, 0.3)], settings: [{ attr: 'length', kind: 'i32', min: 1, max: 10_000, default: 150 }] },
  { builtin: 'chorus', xmlType: 'chorus', params: [], settings: [f('depthMs', 0, 100, 3), f('speedHz', 0, 20, 1), f('width', 0, 1, 0.5), f('mixProportion', 0, 1, 0.5)] },
  { builtin: 'phaser', xmlType: 'phaser', params: [], settings: [f('depth', 0, 16, 5), f('rate', 0, 20, 0.4), f('feedback', -0.99, 0.99, 0.7)] },
  {
    builtin: 'compressor',
    xmlType: 'compressor',
    params: [p('threshold', 0.01, 1, 0.5011872), p('ratio', 0, 0.95, 0.5), p('attack', 0.3, 200, 100), p('release', 10, 300, 100), p('outputDb', -10, 24, 0), p('inputDb', -24, 24, 0)],
    settings: [{ attr: 'sidechainTrigger', kind: 'bool', default: false }],
  },
  {
    builtin: 'eq4',
    xmlType: '4bandEq',
    params: [
      p('loFreq', 20, 20000, 80), p('loGain', -20, 20, 0), p('loQ', 0.1, 4, 0.5),
      p('midFreq1', 20, 20000, 3000), p('midGain1', -20, 20, 0), p('midQ1', 0.1, 4, 0.5),
      p('midFreq2', 20, 20000, 5000), p('midGain2', -20, 20, 0), p('midQ2', 0.1, 4, 0.5),
      p('hiFreq', 20, 20000, 17000), p('hiGain', -20, 20, 0), p('hiQ', 0.1, 4, 0.5),
    ],
    settings: [{ attr: 'phaseInvert', kind: 'bool', default: false }],
  },
];

export function builtinSpecOf(xmlType: string): BuiltinSpec | undefined {
  return BUILTINS.find((b) => b.xmlType === xmlType);
}

/** The core's f32 range check, on the f32 value (C++ holds floats; the core compares the f32). */
function inRange(x: number, min: number, max: number): boolean {
  return Number.isFinite(x) && x >= Math.fround(min) && x <= Math.fround(max);
}

export type BuiltinSlot =
  | { ok: true; slot: { type: 'tracktion'; id: string; enabled: boolean; builtin: BuiltinName; params: number[]; settings: Record<string, number | boolean> } }
  | { ok: false; why: string };

/** A decimal number (no 0x, no exponent, as the legacy engine writes a float), else NaN: never `Number`'s wider reading. */
function decimal(t: string): number {
  return /^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(t) ? Number(t) : NaN;
}

/**
 * An Edit built-in PLUGIN (attributes as exact strings, edit-json/1) as the core's D22 slot. `enabled`: the caller's
 * flag when it owns bypass (B1: a frozen track's comes from its freeze), else the Edit's own attribute.
 */
export function builtinSlot(attrs: Record<string, unknown>, id: string, enabled?: boolean): BuiltinSlot {
  const type = typeof attrs.type === 'string' ? attrs.type : '';
  const spec = builtinSpecOf(type);
  if (!spec) return { ok: false, why: `a built-in the new engine does not have (${type || 'no type'})` };
  const text = (k: string): string | undefined => (typeof attrs[k] === 'string' && (attrs[k] as string).trim() !== '' ? (attrs[k] as string).trim() : undefined);
  const params: number[] = [];
  for (const ps of spec.params) {
    const t = text(ps.attr);
    const x = Math.fround(t === undefined ? ps.default : decimal(t));
    if (!inRange(x, ps.min, ps.max)) return { ok: false, why: `${ps.attr} ${t ?? ''} is outside [${ps.min}, ${ps.max}]` };
    params.push(x);
  }
  const settings: Record<string, number | boolean> = {};
  for (const ss of spec.settings) {
    const t = text(ss.attr);
    if (ss.kind === 'bool') {
      if (t === undefined) settings[ss.attr] = ss.default;
      else if (t === '1' || t === 'true') settings[ss.attr] = true;
      else if (t === '0' || t === 'false') settings[ss.attr] = false;
      else return { ok: false, why: `${ss.attr} ${t} is not a boolean` };
      continue;
    }
    const n = t === undefined ? ss.default : decimal(t);
    if (ss.kind === 'i32') {
      if (!Number.isInteger(n) || n < ss.min || n > ss.max) return { ok: false, why: `${ss.attr} ${t ?? ''} is not an integer in [${ss.min}, ${ss.max}]` };
      settings[ss.attr] = n;
      continue;
    }
    const x = Math.fround(n);
    if (!inRange(x, ss.min, ss.max)) return { ok: false, why: `${ss.attr} ${t ?? ''} is outside [${ss.min}, ${ss.max}]` };
    settings[ss.attr] = x;
  }
  const on = enabled ?? (text('enabled') !== '0' && text('enabled') !== 'false');
  return { ok: true, slot: { type: 'tracktion', id, enabled: on, builtin: spec.builtin, params, settings } };
}

/** S&S's own Edit plugins that are not effects to rebuild here: the deck VCA, and the bus ducker / motion filter
 * (carried from the panelBus blob's knobs, or left to the panel's first push: reported there). */
export const SAS_NON_FX_TYPES: readonly string[] = ['vca', 'sasDucker', 'sasMotionFilter'];

/**
 * The engine's display name of a built-in (the legacy engine `getName()`: the legacy Reverb.h:24, _Delay.h:64, _Chorus.h:24,
 * _Phaser.h:24, _Compressor.h:30, _Equaliser.h:28, _SamplerPlugin.h:53, _PitchShift.h:27): a frozen chain's identity
 * key for a built-in (freeze-chain-snapshot.ts identityKey `int:<name>`), since Edit built-ins carry no name attribute.
 */
export const BUILTIN_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  reverb: 'Reverb',
  delay: 'Delay',
  chorus: 'Chorus',
  phaser: 'Phaser',
  compressor: 'Compressor',
  '4bandEq': '4-Band Equaliser',
  sampler: 'Sampler',
  pitchShifter: 'Pitch Shifter',
};
