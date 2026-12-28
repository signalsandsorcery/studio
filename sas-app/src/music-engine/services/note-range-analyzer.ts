/**
 * Preset Category Role Resolver
 *
 * Maps canonical `InstrumentType` role tokens (and legacy synonyms) to one of
 * the 24 unsplit Signals & Sorcery preset categories (`basses`, `synths`,
 * `pads`, `keys`, `plucks`, `percussion`, `kicks`, `snares`, `hats`, `808s`, …).
 *
 * Historically this module split categories into `-low` / `-hi` register buckets
 * by analyzing MIDI note pitches; categories are now unified without register
 * suffixes across all engines.
 */

/**
 * Maps InstrumentType (canonical role token) to unsplit preset category name.
 * Input keys are the canonical tokens from `instrument-classification.ts`
 * (e.g. `bass`, `kicks`, `pads`).
 *
 * A small set of singular/legacy aliases (e.g. `pad`, `kick`, `synth`,
 * `piano`) is kept here as a defensive back-compat layer.
 */
export const INSTRUMENT_TO_ROLE: Record<string, string> = {
  // --- Canonical InstrumentType keys (source of truth) -------------------
  bass: 'basses',
  lead: 'synths',
  arp: 'synths',
  pads: 'pads',
  bells: 'bells',
  brass: 'brass',
  winds: 'winds',
  strings: 'strings',
  plucked: 'plucks',
  keys: 'keys',
  chords: 'keys',
  drums: 'percussion',
  perc: 'percussion',
  cymbals: 'percussion',
  kicks: 'kicks',
  snares: 'snares',
  hats: 'hats',
  '808s': '808s',
  atmospheres: 'atmospheres',
  fx: 'fx',
  vocals: 'vocals',
  unclassified: 'synths',

  // --- Defensive back-compat (legacy singulars / synonyms) ---------------
  pad: 'pads',
  bell: 'bells',
  wind: 'winds',
  string: 'strings',
  pluck: 'plucks',
  plucks: 'plucks',
  leads: 'synths',
  arps: 'synths',
  key: 'keys',
  piano: 'pianos',
  pianos: 'pianos',
  chord: 'keys',
  drum: 'percussion',
  percussion: 'percussion',
  cymbal: 'percussion',
  kick: 'kicks',
  snare: 'snares',
  hat: 'hats',
  '808': '808s',
  atmosphere: 'atmospheres',
  vocal: 'vocals',
  mallet: 'mallets',
  mallets: 'mallets',
  organ: 'organs',
  organs: 'organs',
  guitar: 'guitars',
  guitars: 'guitars',
  drone: 'drones',
  drones: 'drones',
  rhythm: 'rhythms',
  rhythms: 'rhythms',
  sequence: 'synths',
  sequences: 'synths',
  soundscape: 'soundscapes',
  soundscapes: 'soundscapes',
  synth: 'synths',
  synths: 'synths',
  basses: 'basses',
};

/**
 * Canonical instrument role names for LLM prompts.
 * See `src/music-engine/constants/instrument-classification.ts` — the single
 * source of truth. Re-exported here for backwards compatibility.
 */
export { LLM_PROMPT_ROLES } from '../constants/instrument-classification';

/**
 * Convert an instrument type or legacy category string to a canonical unsplit
 * preset category key (lowercase, e.g. `'bass'` -> `'basses'`, `'Basses-Low'` -> `'basses'`).
 */
export function instrumentTypeToRole(instrumentType: string): string {
  const normalized = instrumentType.toLowerCase().trim().replace(/-(hi|low)$/, '');
  return INSTRUMENT_TO_ROLE[normalized] ?? normalized;
}

/**
 * Resolve the unified (unsplit) preset category for a given instrument role or genre.
 * `_midiNotes` is accepted as an optional ignored parameter for caller compatibility.
 *
 * @param instrumentType - InstrumentType or category name (e.g., `'bass'`, `'lead'`, `'Basses'`)
 * @returns Unsplit preset category key (e.g., `'basses'`, `'synths'`, `'pads'`, `'kicks'`)
 */
export function buildPresetCategory(instrumentType: string, _midiNotes?: readonly number[]): string {
  return instrumentTypeToRole(instrumentType);
}
