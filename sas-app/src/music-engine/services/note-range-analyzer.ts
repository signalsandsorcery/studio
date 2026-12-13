/**
 * Note Range Analyzer
 *
 * Analyzes MIDI notes to determine if they fall in the "low" or "hi" range
 * for a given instrument role. Used for preset selection based on actual
 * generated content rather than LLM guessing.
 */

/**
 * Result of analyzing note range
 */
export interface NoteRangeResult {
  /** Whether notes are predominantly low or high */
  range: 'low' | 'hi';
  /** Total number of notes analyzed */
  noteCount: number;
  /** Number of notes below the cutoff */
  lowCount: number;
  /** Number of notes at or above the cutoff */
  highCount: number;
}

/**
 * Maps InstrumentType (canonical role token) to Surge XT preset category
 * directory name. Input keys are the canonical plural forms from
 * `instrument-classification.ts` (e.g. `bass`, `kicks`, `pads`).
 *
 * A small set of singular/legacy aliases (e.g. `pad`, `kick`, `synth`,
 * `piano`) is kept here as a defensive back-compat layer — migration 056
 * normalizes DB values, but a stray legacy value arriving from some other
 * code path still resolves sensibly.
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
  kicks: 'kicks', // non-split
  snares: 'snares', // non-split
  hats: 'hats', // non-split
  '808s': '808s', // non-split
  atmospheres: 'atmospheres',
  fx: 'fx',
  vocals: 'vocals',
  unclassified: 'synths', // fallback to synths

  // --- Defensive back-compat (legacy singulars / synonyms) ---------------
  // Kept so stray non-canonical inputs still resolve sensibly. Migration
  // 056 prevents these from showing up in `tracks.role` on disk.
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
};

/**
 * Canonical instrument role names for LLM prompts.
 * See `src/music-engine/constants/instrument-classification.ts` — the single
 * source of truth. Re-exported here for backwards compatibility with
 * previous consumers of `VALID_INSTRUMENT_ROLES`; prefer importing
 * `LLM_PROMPT_ROLES` directly from that file.
 */
export { LLM_PROMPT_ROLES } from '../constants/instrument-classification';

/**
 * MIDI note cutoffs for each instrument role.
 * Notes below the cutoff are "low", notes at or above are "hi".
 * Values based on typical instrument ranges.
 */
export const ROLE_CUTOFFS: Record<string, number> = {
  // Low-range instruments
  basses: 41, // F2
  drones: 48, // C3

  // Mid-range instruments
  atmospheres: 60, // C4
  brass: 60, // C4
  fx: 60, // C4
  guitars: 60, // C4
  keys: 60, // C4
  organs: 60, // C4
  percussion: 60, // C4
  plucks: 60, // C4
  rhythms: 60, // C4
  soundscapes: 60, // C4
  strings: 60, // C4
  synths: 60, // C4
  vocals: 60, // C4
  winds: 60, // C4
  pads: 66, // F#4

  // Mid-high instruments
  pianos: 60, // C4

  // High-range instruments
  bells: 72, // C5
  mallets: 72, // C5
};

/** Default cutoff for unknown roles (middle C) */
export const DEFAULT_CUTOFF = 60;

/** Roles that should not have -low/-hi suffix (single-purpose percussion) */
export const NON_SPLIT_ROLES = ['kicks', 'snares', 'hats', '808s'];

/**
 * Check if a role should have a -low/-hi suffix
 */
export function isRoleSplitByRange(role: string): boolean {
  const normalizedRole = role.toLowerCase().trim();
  return !NON_SPLIT_ROLES.includes(normalizedRole);
}

/**
 * Get the cutoff MIDI note number for a given role
 */
export function getCutoffForRole(role: string): number {
  const normalizedRole = role.toLowerCase().trim();
  return ROLE_CUTOFFS[normalizedRole] ?? DEFAULT_CUTOFF;
}

/**
 * Analyze an array of MIDI note numbers to determine if they're predominantly
 * in the low or high range for the given instrument role.
 *
 * @param midiNotes - Array of MIDI note numbers (0-127)
 * @param role - Instrument role (e.g., 'bass', 'lead', 'pad')
 * @returns Analysis result with range determination and counts
 */
export function analyzeNoteRange(midiNotes: number[], role: string): NoteRangeResult {
  const cutoff = getCutoffForRole(role);

  if (midiNotes.length === 0) {
    // Default to 'low' for empty arrays
    return {
      range: 'low',
      noteCount: 0,
      lowCount: 0,
      highCount: 0,
    };
  }

  let lowCount = 0;
  let highCount = 0;

  for (const note of midiNotes) {
    if (note < cutoff) {
      lowCount++;
    } else {
      highCount++;
    }
  }

  // Majority wins; ties go to 'low' (more conservative/grounded sound)
  const range: 'low' | 'hi' = highCount > lowCount ? 'hi' : 'low';

  return {
    range,
    noteCount: midiNotes.length,
    lowCount,
    highCount,
  };
}

/**
 * Convert an instrument type (singular) to a preset role name (plural).
 * Falls back to the input if no mapping exists.
 *
 * @param instrumentType - InstrumentType from classification (e.g., 'bass', 'lead')
 * @returns Role name for preset category (e.g., 'basses', 'leads')
 */
export function instrumentTypeToRole(instrumentType: string): string {
  const normalized = instrumentType.toLowerCase().trim();
  return INSTRUMENT_TO_ROLE[normalized] ?? normalized;
}

/**
 * Build the full preset category string for a given role and notes.
 *
 * For split roles (bass, lead, etc.), returns "role-low" or "role-hi".
 * For non-split roles (kicks, snares, hats), returns just the role.
 *
 * @param instrumentType - InstrumentType from classification (e.g., 'bass', 'lead')
 * @param midiNotes - Array of MIDI note numbers
 * @returns Category string for preset lookup (e.g., 'basses-low', 'leads-hi', 'kicks')
 */
export function buildPresetCategory(instrumentType: string, midiNotes: number[]): string {
  // Convert instrument type to role name
  const role = instrumentTypeToRole(instrumentType);

  if (!isRoleSplitByRange(role)) {
    return role;
  }

  const { range } = analyzeNoteRange(midiNotes, role);
  return `${role}-${range}`;
}
