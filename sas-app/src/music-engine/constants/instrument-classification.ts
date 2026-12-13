/**
 * Centralized Instrument Classification System — THE single source of truth for
 * track role tokens in the codebase.
 *
 * Every consumer that needs the list of valid roles — LLM prompts, classifiers,
 * UI pickers, preset selection, MIDI schemas — imports the derived constants
 * from this file. Do NOT hardcode another role list anywhere. Do NOT create
 * new `Role` / `ValidRoles` / `_ROLES` constants outside this file.
 *
 * External plugins access the list via the `host.getValidRoles()` accessor on
 * PluginHost (see src/main/services/plugin-host-impl.ts), which returns
 * LLM_PROMPT_ROLES at runtime.
 *
 * Exports in this file:
 *   - InstrumentType               — discriminated union of valid role tokens (plural)
 *   - INSTRUMENT_LABELS            — human-readable labels (UI copy)
 *   - INSTRUMENT_ICONS             — emoji per role
 *   - LLM_PROMPT_ROLES             — list to give LLMs (excludes `unclassified`)
 *   - NEUTRAL_INSTRUMENT_TYPES     — percussive/fx — safe against any chord
 *   - NEUTRAL_ROLES                — same as NEUTRAL_INSTRUMENT_TYPES as a plain string set
 *   - HARMONIC_INSTRUMENT_TYPES    — roles that carry pitch material
 *   - ARRANGEMENT_ROLES            — subset used in arrangement-planning prompts
 *   - PRESET_CATEGORY_TO_INSTRUMENT — Surge XT preset category → InstrumentType
 *
 * When adding a new role:
 *   1. Add the literal to the InstrumentType union
 *   2. Add entries in INSTRUMENT_LABELS, INSTRUMENT_ICONS, INSTRUMENT_DESCRIPTIONS
 *   3. If percussive/neutral → NEUTRAL_INSTRUMENT_TYPES. If harmonic → HARMONIC_INSTRUMENT_TYPES.
 *   4. Add preset-category mapping in PRESET_CATEGORY_TO_INSTRUMENT if relevant
 *   Derived constants (LLM_PROMPT_ROLES, ARRANGEMENT_ROLES) pick it up automatically.
 */

import { getModelsForProvider } from '../../config/llm-models';
import type { LLMProvider } from '../../renderer/services/llm/types';

/**
 * The app is single-provider (Gemini). OpenAI/GPT support was removed — Gemini
 * is the best fit for MIDI generation and we don't want two LLM providers.
 */
async function getCurrentProvider(): Promise<LLMProvider> {
  return 'gemini';
}

// Debug flag to control verbose logging
const DEBUG_INSTRUMENT_CLASSIFICATION = false;

// ============================================================================
// Instrument Type Definitions
// ============================================================================

/**
 * Comprehensive instrument classification types
 */
export type InstrumentType =
  // Melodic instruments
  | 'bass'          // Bass guitars, synth bass, sub bass
  | 'keys'          // Pianos, electric pianos, organs
  | 'lead'          // Lead synths, lead guitars
  | 'pads'          // Ambient pads, string pads, synth pads
  | 'strings'       // Orchestral strings, string sections
  | 'brass'         // Trumpets, horns, trombones
  | 'winds'         // Flutes, clarinets, saxophones
  | 'bells'         // Bells, chimes, metallic tones
  | 'plucked'       // Guitars, harps, plucked strings
  | 'arp'           // Arpeggiated patterns and sequences
  | 'chords'        // Chord stabs, comping

  // Rhythmic instruments
  | 'drums'         // Full drum kit patterns
  | 'kicks'         // Kick drum patterns
  | 'snares'        // Snare drum patterns
  | 'hats'          // Hi-hat patterns
  | '808s'          // 808 bass drum, TR-808 sub bass
  | 'perc'          // Percussion, shakers, congas, bongos
  | 'cymbals'       // Crash, ride, splash cymbals

  // Atmospheric
  | 'atmospheres'   // Ambient, cinematic soundscapes
  | 'fx'            // Sound effects, transitions, risers

  // Special
  | 'vocals'        // Vocal samples, choirs
  | 'unclassified'; // Default for unknown types

/**
 * Legacy MusicRole type for backward compatibility
 * Maps to subset of InstrumentType
 * @deprecated Use InstrumentType instead. MusicRole is a lossy subset that collapses
 * specific types (e.g. 'kicks' → 'drums') losing information needed for preset selection.
 */
export type MusicRole = 'bass' | 'drums' | 'lead' | 'pads' | 'keys' | 'arp' | 'chords' | 'perc';

/**
 * Convert MusicRole to InstrumentType (1:1 mapping)
 */
export function musicRoleToInstrumentType(role: MusicRole): InstrumentType {
  return role as InstrumentType;
}

/**
 * Convert InstrumentType to MusicRole (lossy - defaults to 'lead' for unmapped types)
 * @deprecated This function is lossy — it collapses specific types like 'kicks', 'snares', 'hats'
 * into 'drums', losing information needed for preset category selection during shuffle.
 * Store the InstrumentType directly on track.role instead.
 */
export function instrumentTypeToMusicRole(type: InstrumentType): MusicRole {
  const mapping: Record<InstrumentType, MusicRole> = {
    'bass': 'bass',
    'keys': 'keys',
    'lead': 'lead',
    'pads': 'pads',
    'strings': 'pads',
    'brass': 'lead',
    'winds': 'lead',
    'bells': 'keys',
    'plucked': 'lead',
    'arp': 'arp',
    'chords': 'chords',
    'drums': 'drums',
    'kicks': 'drums',
    'snares': 'drums',
    'hats': 'drums',
    '808s': 'drums',
    'perc': 'perc',
    'cymbals': 'perc',
    'atmospheres': 'pads',
    'fx': 'pads',
    'vocals': 'lead',
    'unclassified': 'lead',
  };
  return mapping[type] || 'lead';
}

// ============================================================================
// Icon Mappings
// ============================================================================

/**
 * Emoji icons for each instrument type
 * Used in UI to visually represent track type
 */
export const INSTRUMENT_ICONS: Record<InstrumentType, string> = {
  'bass': '🎸',
  'keys': '🎹',
  'lead': '🎵',
  'pads': '🌊',
  'strings': '🎻',
  'brass': '🎺',
  'winds': '🎷',
  'bells': '🔔',
  'plucked': '🪕',
  'arp': '⚡',
  'chords': '🎼',
  'drums': '🥁',
  'kicks': '🦵',
  'snares': '👊',
  'hats': '🎩',
  '808s': '💣',
  'perc': '🪘',
  'cymbals': '💥',
  'atmospheres': '☁️',
  'fx': '✨',
  'vocals': '🎤',
  'unclassified': '❓',
};

/**
 * Human-readable labels for each instrument type
 */
export const INSTRUMENT_LABELS: Record<InstrumentType, string> = {
  'bass': 'Bass',
  'keys': 'Keys',
  'lead': 'Lead',
  'pads': 'Pads',
  'strings': 'Strings',
  'brass': 'Brass',
  'winds': 'Winds',
  'bells': 'Bells',
  'plucked': 'Plucked',
  'arp': 'Arp',
  'chords': 'Chords',
  'drums': 'Drums',
  'kicks': 'Kicks',
  'snares': 'Snares',
  'hats': 'Hi-Hats',
  '808s': '808s',
  'perc': 'Percussion',
  'cymbals': 'Cymbals',
  'atmospheres': 'Atmospheres',
  'fx': 'FX',
  'vocals': 'Vocals',
  'unclassified': 'Unclassified',
};

// ============================================================================
// Arrangement Roles (for LLM planning prompts)
// ============================================================================

/**
 * Roles excluded from arrangement planning.
 * - 'drums': LLM should use specific categories (kicks, snares, hats, perc, 808s)
 * - 'cymbals': rarely used standalone; covered by hats/perc
 * - 'unclassified': not a valid arrangement role
 * - 'arp': arpeggios are a playing style, not an instrument family — use lead/keys
 * - 'chords': chord stabs / comping are a playing style for keys/pads/strings;
 *   no Surge XT preset directory backs `chords`, so the planner should pick a
 *   real harmonic role and describe the chordal style in the description
 */
const EXCLUDED_ARRANGEMENT_ROLES: readonly string[] = ['drums', 'cymbals', 'unclassified', 'arp', 'chords'];

/**
 * Valid roles for arrangement planning, derived from INSTRUMENT_LABELS
 * minus excluded types. New InstrumentType values automatically appear
 * unless explicitly excluded above.
 */
export const ARRANGEMENT_ROLES: readonly string[] = (Object.keys(INSTRUMENT_LABELS) as InstrumentType[])
  .filter((key: string): boolean => !EXCLUDED_ARRANGEMENT_ROLES.includes(key));

// ============================================================================
// Derived Role Sets (single source of truth for downstream consumers)
// ============================================================================

/**
 * Roles offered to LLMs in generation / classification prompts. Derived from
 * INSTRUMENT_LABELS so adding a new InstrumentType automatically propagates.
 * Excludes `unclassified` (sentinel, not a valid choice).
 *
 * Use this everywhere an LLM is asked to pick a role — prompt building,
 * validation of LLM responses, Zod enums.
 */
export const LLM_PROMPT_ROLES: readonly InstrumentType[] =
  (Object.keys(INSTRUMENT_LABELS) as InstrumentType[])
    .filter((k): k is InstrumentType => k !== 'unclassified');

/**
 * Same membership as LLM_PROMPT_ROLES but written as a literal tuple so it
 * can be consumed by `z.enum(...)` (which requires `[string, ...string[]]`
 * with literal string inference). A unit test in
 * `__tests__/instrument-classification.test.ts` asserts the two are in sync.
 *
 * Keep the order here alphabetical-within-category to match InstrumentType's
 * declaration order — makes diffs easy when a role is added.
 */
export const LLM_PROMPT_ROLES_TUPLE = [
  'bass',
  'keys',
  'lead',
  'pads',
  'strings',
  'brass',
  'winds',
  'bells',
  'plucked',
  'arp',
  'chords',
  'drums',
  'kicks',
  'snares',
  'hats',
  '808s',
  'perc',
  'cymbals',
  'atmospheres',
  'fx',
  'vocals',
] as const;

/**
 * InstrumentTypes that are harmonically NEUTRAL — safe against any chord.
 * Used by the v1 transition generator's layer classifier and anywhere we need
 * to know which roles carry no pitch material.
 *
 * Add a new percussive/fx InstrumentType here if it belongs. Intentionally
 * conservative — anything that could plausibly be melodic stays OUT so the
 * classifier prefers a `harmonic_unknown` fall-through over a mis-classification.
 */
export const NEUTRAL_INSTRUMENT_TYPES: ReadonlySet<InstrumentType> = new Set<InstrumentType>([
  'drums',
  'kicks',
  'snares',
  'hats',
  '808s',
  'perc',
  'cymbals',
  'fx',
]);

/**
 * Same membership as NEUTRAL_INSTRUMENT_TYPES but typed as a plain string Set
 * for hot-loop lookups where the value being tested is `string | null`.
 */
export const NEUTRAL_ROLES: ReadonlySet<string> = new Set<string>(NEUTRAL_INSTRUMENT_TYPES);

/**
 * Drum / percussion roles — a subset of NEUTRAL_INSTRUMENT_TYPES that
 * excludes `fx`. Used by the v1 transition generator to identify layers
 * (MIDI synth OR sample) that must always maintain constant power
 * across a transition: if both source scenes have a kick / snare / hat /
 * etc., they're crossfaded through the transition rather than either
 * being dropped or left to the LLM's discretion.
 *
 * Why exclude `fx`: FX layers (risers, impacts, textures) are one-shot
 * and benefit from LLM-directed placement. Drums are the rhythmic
 * backbone and should never drop out mid-transition.
 */
export const DRUM_ROLES: ReadonlySet<string> = new Set<string>([
  'drums',
  'kicks',
  'snares',
  'hats',
  '808s',
  'perc',
  'cymbals',
]);

/**
 * InstrumentTypes that carry harmonic pitch material (i.e. must conform to the
 * active chord). Complement of NEUTRAL_INSTRUMENT_TYPES minus `unclassified`
 * — but maintained explicitly so classifiers do not accidentally include a
 * role that is ambiguous/experimental.
 */
export const HARMONIC_INSTRUMENT_TYPES: ReadonlySet<InstrumentType> = new Set<InstrumentType>([
  'bass',
  'keys',
  'chords',
  'pads',
  'strings',
  'lead',
  'arp',
  'plucked',
  'brass',
  'bells',
  'winds',
  'vocals',
  'atmospheres',
]);

/**
 * Low-end roles for the transition bassline-swap technique. Two basslines at
 * full volume clash (frequency masking + perceived loudness), so the
 * transition generator never lets both sound at once — it swaps A's bass out
 * as B's comes in. `808s` is included because it carries the sub even though
 * it lives in DRUM_ROLES (an 808 layer is drum-scaffolded; the bass-swap path
 * only fires for a lane NOT already handled as a drum lane).
 */
export const BASS_ROLES: ReadonlySet<string> = new Set<string>(['bass', '808s']);

/** Kick-family roles — the rhythmic anchor a transition can crossfade on. */
export const KICK_ROLES: ReadonlySet<string> = new Set<string>(['kicks', 'drums', '808s']);

/**
 * Whole-token, case/whitespace-insensitive membership test against a role set
 * (mirrors the classifier's `isNeutralRole` policy so `"808 bass"` matches via
 * both tokens). Used by the transition strategy engine to bucket lanes.
 */
function roleInSet(role: string | null | undefined, set: ReadonlySet<string>): boolean {
  if (!role) return false;
  const normalized = role.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  if (set.has(normalized)) return true;
  for (const token of normalized.split(/\s+/)) {
    if (set.has(token)) return true;
  }
  return false;
}

/** True iff the role is a bass-family role (`bass` / `808s`). */
export function isBassRole(role: string | null | undefined): boolean {
  return roleInSet(role, BASS_ROLES);
}

/** True iff the role is a kick-family role (`kicks` / `drums` / `808s`). */
export function isKickRole(role: string | null | undefined): boolean {
  return roleInSet(role, KICK_ROLES);
}

// ============================================================================
// Provenance → Family (transition layer classification)
// ============================================================================

/**
 * Coarse, finite family a generator plugin's tracks belong to, keyed by
 * `tracks.plugin_id`. This is the PROVENANCE signal the transition layer
 * resolver trusts first (see services/layer-family-resolver.ts): it identifies
 * which panel/plugin authored a track, independent of the granular `tracks.role`.
 *
 *  - 'drum'     → always percussion/neutral, AUTHORITATIVE. The drum generator
 *                 only ever emits drum hits (MIDI flattened to pitch 60), so an
 *                 unmapped future folder like "claps" is neutral here with no
 *                 mapping-table entry needed.
 *  - 'harmonic' → expected to carry pitch material; the resolver then trusts the
 *                 declared `role` (drums-in-synth-panel is caught by role='kicks').
 *  - 'sample'   → sample-backed, neutral (sample_tracks; no MIDI to inspect).
 */
export type ProvenanceFamily = 'drum' | 'harmonic' | 'sample';

/**
 * `tracks.plugin_id` → expected family. Finite: one row per built-in generator
 * plugin. Post-rebrand IDs (migration 066) are canonical; legacy IDs are absent
 * because 066 rewrites `tracks.plugin_id` in place, so a live DB never carries
 * them. A NULL/unknown plugin_id yields no entry → the resolver falls through to
 * the role tier (identical to legacy behavior).
 *
 * `@signalsandsorcery/stems` (audio_tracks, generatorType 'audio') is omitted —
 * audio tracks don't flow through the transition synth/sample layer maps.
 */
export const PLUGIN_ID_TO_PROVENANCE: Readonly<Record<string, ProvenanceFamily>> = {
  '@signalsandsorcery/drum-generator': 'drum',
  '@signalsandsorcery/synth-generator': 'harmonic',
  '@signalsandsorcery/instrument-generator': 'harmonic',
  '@signalsandsorcery/bass-generator': 'harmonic',
  // Ensemble voices are always pitched lines — even the '808s'-role sub
  // anchor is melodic content, so provenance keeps it out of the drum bucket.
  '@signalsandsorcery/ensemble-generator': 'harmonic',
  // Arp voices are chord-tone streams by construction.
  '@signalsandsorcery/arp-generator': 'harmonic',
  // Pad voices are sustained chord voicings — pitched by definition.
  '@signalsandsorcery/pad-generator': 'harmonic',
  '@signalsandsorcery/loops': 'sample',
};

// ============================================================================
// Preset Category Mappings
// ============================================================================

/**
 * Map Surge XT preset categories to instrument types
 * Used to help classify based on selected preset
 *
 * IMPORTANT: These are the actual directory names from the SAS_Preset_Map
 * Categories now use compound {instrument}-{range} format (e.g., 'Basses-hi', 'Leads-low')
 */
export const PRESET_CATEGORY_TO_INSTRUMENT: Record<string, InstrumentType> = {
  // Compound categories with hi/low ranges (44 total)
  'Atmospheres-hi': 'atmospheres',
  'Atmospheres-low': 'atmospheres',
  'Basses-hi': 'bass',
  'Basses-low': 'bass',
  'Bells-hi': 'bells',
  'Bells-low': 'bells',
  'Brass-hi': 'brass',
  'Brass-low': 'brass',
  'Drones-hi': 'pads',
  'Drones-low': 'pads',
  'FX-hi': 'fx',
  'FX-low': 'fx',
  'Guitars-hi': 'plucked',
  'Guitars-low': 'plucked',
  'Keys-hi': 'keys',
  'Keys-low': 'keys',
  'Mallets-hi': 'bells',
  'Mallets-low': 'bells',
  'Organs-hi': 'keys',
  'Organs-low': 'keys',
  'Pads-hi': 'pads',
  'Pads-low': 'pads',
  'Pianos-hi': 'keys',
  'Pianos-low': 'keys',
  'Percussion-hi': 'perc',
  'Percussion-low': 'perc',
  'Plucks-hi': 'plucked',
  'Plucks-low': 'plucked',
  'Rhythms-hi': 'perc',
  'Rhythms-low': 'perc',
  'Soundscapes-hi': 'atmospheres',
  'Soundscapes-low': 'atmospheres',
  'Strings-hi': 'strings',
  'Strings-low': 'strings',
  'Synths-hi': 'lead',
  'Synths-low': 'lead',
  'Vocals-hi': 'vocals',
  'Vocals-low': 'vocals',
  'Winds-hi': 'winds',
  'Winds-low': 'winds',

  // Non-split percussion categories (4)
  '808s': '808s',
  'Kicks': 'kicks',
  'Snares': 'snares',
  'Hats': 'hats',

  // Legacy mappings for backwards compatibility (without range suffix)
  'Basses': 'bass',
  'Bells': 'bells',
  'Brass': 'brass',
  'Chords': 'chords',
  'Guitars': 'plucked',
  'Keys': 'keys',
  'Mallets': 'bells',
  'Organs': 'keys',
  'Piano': 'keys',
  'Pianos': 'keys',
  'Plucked': 'plucked',
  'Plucks': 'plucked',
  'Strings': 'strings',
  'Synths': 'lead',
  'Vocals': 'vocals',
  'Winds': 'winds',
  'Cymbals': 'cymbals',
  'Drums': 'drums',
  'Percussion': 'perc',
  'Rhythms': 'perc',
  'Atmospheres': 'atmospheres',
  'Drones': 'pads',
  'FX': 'fx',
  'Pads': 'pads',
  'Soundscapes': 'atmospheres',
};

/**
 * Folder-name → canonical InstrumentType for the **drum generator plugin**.
 *
 * The drum plugin discovers its roles as flat sample-folder names
 * (`resources/drum-samples/<folder>/`) and writes them VERBATIM to
 * `tracks.role` — it keys `kitResolver.pick(role)` on the folder name, so the
 * raw value MUST stay in the DB column (we do NOT canonicalize at write time).
 * The transition generator instead matches against the canonical plural tokens
 * in `NEUTRAL_ROLES` / `DRUM_ROLES`; without this map a `kick` track never
 * matches `kicks` and silently drops out of transitions. Consumers normalize
 * at READ time via `normalizePluginRole`.
 *
 * Keys are the exact on-disk folder names (lowercase). Every value MUST be a
 * NEUTRAL InstrumentType (see `NEUTRAL_INSTRUMENT_TYPES`) so the layer is
 * crossfaded through a transition, never chord-gated. A drift-detection test
 * in `__tests__/instrument-classification.test.ts` scans
 * `resources/drum-samples/*` and fails if a bundled folder is missing here.
 */
export const DRUM_FOLDER_TO_INSTRUMENT: Record<string, InstrumentType> = {
  kick: 'kicks',
  'snare-standard': 'snares',
  'snare-rim': 'snares',
  'hat-closed': 'hats',
  'hat-open': 'hats',
  'cymbal-crash': 'cymbals',
  'cymbal-ride': 'cymbals',
  'cymbal-splash': 'cymbals',
  shaker: 'perc',
  tamborine: 'perc',
  'tom-hi': 'perc',
  'tom-mid': 'perc',
  'tom-low': 'perc',
  hit: 'perc',

  // v3 drum-pack roles (2026-05). Each MUST resolve to a NEUTRAL role so the
  // layer is crossfaded through a transition, never chord-gated.
  '808': '808s',
  clap: 'snares',
  'foley-perc': 'perc',
  // Transition / one-shot FX elements:
  impact: 'fx',
  riser: 'fx',
  downlifter: 'fx',
  'sub-drop': 'fx',
  sweep: 'fx',
  texture: 'fx',
  zap: 'fx',
};

/**
 * Drum roles whose single-sound sampler must HONOR note-off instead of
 * ringing to the sample's end (`openEnded=false` on `sampler.setSingleSound`).
 *
 * Hat interplay: the drum plugin computes each open hat's MIDI duration to
 * end at the next hat hit, and honoring note-off is what makes that choke
 * audible. Every other drum role keeps ring-to-end one-shot playback — a
 * 1/16th kick note must still play the kick's full body. A future half-open
 * role (`hat-half`) joins this set with no other rule change.
 */
export const NOTE_OFF_CHOKED_DRUM_ROLES: ReadonlySet<string> = new Set(['hat-open']);

/**
 * True when a raw `tracks.role` value (drum-folder name, stored verbatim)
 * names a note-off-choked drum role. Separator/case-insensitive like
 * `normalizePluginRole` so `hat_open` / `Hat Open` variants still match.
 */
export function drumRoleHonorsNoteOff(role: string | null | undefined): boolean {
  if (typeof role !== 'string') return false;
  const normalized = role.trim().toLowerCase().replace(/[\s_]+/gu, '-');
  return NOTE_OFF_CHOKED_DRUM_ROLES.has(normalized);
}

/**
 * Category-folder → canonical InstrumentType for the **instrument generator
 * plugin**. Same rationale as `DRUM_FOLDER_TO_INSTRUMENT`: the plugin writes
 * the category folder name (e.g. `pianos`, `basses`) to `tracks.role`, and the
 * transition generator needs a canonical HARMONIC role so the layer is
 * chord-conformed rather than treated as neutral. Values MUST be harmonic
 * InstrumentTypes (see `HARMONIC_INSTRUMENT_TYPES`). Unmapped categories fall
 * through to the fuzzy matcher and then to a structural MIDI signal (see
 * `normalizePluginRole`), so this table is for precise roles/icons rather than
 * correctness-of-kind.
 */
export const INSTRUMENT_CATEGORY_TO_INSTRUMENT: Record<string, InstrumentType> = {
  basses: 'bass',
  plucks: 'plucked',
  pianos: 'keys',
  organs: 'keys',
  keys: 'keys',
  synths: 'lead',
  leads: 'lead',
  pads: 'pads',
  strings: 'strings',
  bells: 'bells',
  brass: 'brass',
  winds: 'winds',
  vocals: 'vocals',
  atmospheres: 'atmospheres',
  drones: 'pads',
  soundscapes: 'atmospheres',

  // v3 instrument-pack categories (2026-05). Each MUST resolve to a HARMONIC
  // role (the instrument generator emits pitched MIDI for every category). They
  // inherit that role's UI icon while the raw category name stays the label.
  // Plucked-string family:
  guitars: 'plucked',
  banjos: 'plucked',
  mandolin: 'plucked',
  sitar: 'plucked',
  harp: 'plucked',
  'pluck-synth': 'plucked',
  // Bass flavors:
  '808-bass': 'bass',
  'reese-bass': 'bass',
  // Lead flavors:
  'lead-fm': 'lead',
  'lead-acid': 'lead',
  'lead-supersaw': 'lead',
  // Keyboard / free-reed:
  accordion: 'keys',
  // Tuned percussion → bells (the canonical "mallet/metallic tone" role):
  mallets: 'bells',
  timpani: 'bells',
  percussion: 'bells',
  // Vocal ensemble:
  choir: 'vocals',
};

/**
 * Get instrument type from preset category with fuzzy matching
 * Handles both compound categories (e.g., "Basses-hi") and simple categories (e.g., "Kicks")
 *
 * @param category - Preset category name (e.g., "Basses-hi", "Kicks", "synths")
 * @returns InstrumentType
 */
export function getInstrumentTypeFromPresetCategory(category: string): InstrumentType {
  if (!category) return 'unclassified';

  // Try exact match first (case-sensitive)
  if (PRESET_CATEGORY_TO_INSTRUMENT[category]) {
    return PRESET_CATEGORY_TO_INSTRUMENT[category];
  }

  // Try case-insensitive match
  const lowerCategory = category.toLowerCase();
  const exactMatch = Object.keys(PRESET_CATEGORY_TO_INSTRUMENT).find(
    (key) => key.toLowerCase() === lowerCategory
  );
  if (exactMatch) {
    return PRESET_CATEGORY_TO_INSTRUMENT[exactMatch];
  }

  // Handle compound categories by stripping the -hi/-low suffix
  const baseCategory = lowerCategory.replace(/-(hi|low)$/, '');
  if (baseCategory !== lowerCategory) {
    // It was a compound category, try to match the base
    const baseMatch = Object.keys(PRESET_CATEGORY_TO_INSTRUMENT).find(
      (key) => key.toLowerCase() === baseCategory || key.toLowerCase() === baseCategory + 's'
    );
    if (baseMatch) {
      return PRESET_CATEGORY_TO_INSTRUMENT[baseMatch];
    }
  }

  // Try fuzzy matching for common variations
  const fuzzyMatches: Record<string, InstrumentType> = {
    // Singular/plural variations
    '808': '808s',
    bass: 'bass',
    basses: 'bass',
    kick: 'kicks',
    snare: 'snares',
    hat: 'hats',
    pad: 'pads',
    string: 'strings',
    wind: 'winds',
    bell: 'bells',

    // Common abbreviations
    perc: 'perc',
    fx: 'fx',
    vox: 'vocals',
    voc: 'vocals',

    // Alternate spellings
    synth: 'lead',
    poly: 'chords',
    lead: 'lead',
    arp: 'arp',
    arps: 'arp',
    sequence: 'arp',
    seq: 'arp',
    guitar: 'plucked',
    pluck: 'plucked',
    mallet: 'bells',
    organ: 'keys',
    key: 'keys',
    piano: 'keys',
    vocal: 'vocals',
    voice: 'vocals',
    atmosphere: 'atmospheres',
    soundscape: 'atmospheres',
    drone: 'pads',
    rhythm: 'perc',
    drum: 'drums',
  };

  // Try fuzzy match on base category (without -hi/-low)
  const fuzzyMatch = fuzzyMatches[baseCategory] ?? fuzzyMatches[lowerCategory];
  if (fuzzyMatch) {
    return fuzzyMatch;
  }

  // Try partial matching (if category contains a keyword)
  for (const [keyword, instrumentType] of Object.entries(fuzzyMatches)) {
    if (baseCategory.includes(keyword) || lowerCategory.includes(keyword)) {
      return instrumentType;
    }
  }

  console.warn(
    `[InstrumentClassification] Unknown preset category: "${category}" - defaulting to unclassified`
  );
  return 'unclassified';
}

/**
 * Normalize a raw plugin-written `tracks.role` value (a sample/category folder
 * name like `kick`, `cymbal-crash`, `pianos`) to a canonical `InstrumentType`.
 *
 * This is the READ-time bridge between the generator plugins — which store
 * granular folder names in `tracks.role` because they key sample lookup on
 * them — and every consumer that expects a canonical role: chiefly the
 * transition generator's layer classifier / drum scaffolder, and UI icons.
 *
 * Resolution order (first hit wins):
 *   1. already a canonical InstrumentType (e.g. the synth-generator writes these)
 *   2. explicit drum-folder map — load-bearing: covers cymbal-crash, tom-hi,
 *      shaker, etc. that the fuzzy matcher below misses
 *   3. explicit instrument-category map
 *   4. existing fuzzy preset-category matcher (plurals, abbreviations)
 *   5. `'unclassified'` — the caller decides the safe fallback. The transition
 *      adapter uses the track's MIDI shape: a single flattened pitch class ⇒
 *      neutral (drum), varied pitch classes ⇒ harmonic (instrument).
 *
 * Pure function — safe to call from main or renderer.
 */
export function normalizePluginRole(raw: string | null | undefined): InstrumentType {
  if (!raw) return 'unclassified';
  const lower = raw.toLowerCase().trim();
  if (!lower) return 'unclassified';
  if (isValidInstrumentType(lower)) return lower;
  if (DRUM_FOLDER_TO_INSTRUMENT[lower]) return DRUM_FOLDER_TO_INSTRUMENT[lower];
  if (INSTRUMENT_CATEGORY_TO_INSTRUMENT[lower]) return INSTRUMENT_CATEGORY_TO_INSTRUMENT[lower];
  // Separator-insensitive retry so "hat_closed" / "hat closed" → "hat-closed".
  const hyphenated = lower.replace(/[\s_]+/g, '-');
  if (DRUM_FOLDER_TO_INSTRUMENT[hyphenated]) return DRUM_FOLDER_TO_INSTRUMENT[hyphenated];
  if (INSTRUMENT_CATEGORY_TO_INSTRUMENT[hyphenated]) return INSTRUMENT_CATEGORY_TO_INSTRUMENT[hyphenated];
  return getInstrumentTypeFromPresetCategory(lower);
}

// ============================================================================
// LLM Classification
// ============================================================================

/**
 * Classify instrument type from a generation prompt using LLM via gateway proxy
 *
 * @param prompt - User's generation prompt (e.g., "funky bass line with slap")
 * @param presetCategory - Optional preset category hint from preset selection
 * @returns Classified instrument type
 * @throws Error if LLM classification fails
 */
export async function classifyInstrumentFromPrompt(
  prompt: string,
  presetCategory?: string
): Promise<InstrumentType> {
  console.log('[InstrumentClassification] 🎯 classifyInstrumentFromPrompt CALLED', { prompt, presetCategory });

  // If we have a preset category, use it as a strong hint
  if (presetCategory && PRESET_CATEGORY_TO_INSTRUMENT[presetCategory]) {
    console.log('[InstrumentClassification] Using preset category mapping:', presetCategory, '->', PRESET_CATEGORY_TO_INSTRUMENT[presetCategory]);
    return PRESET_CATEGORY_TO_INSTRUMENT[presetCategory];
  }

  console.log('[InstrumentClassification] No preset category, using LLM classification');

  // Use LLM via gateway proxy to classify the prompt
  // This function is called from renderer process
  if (typeof window === 'undefined' || !window.electronAPI) {
    console.error('[InstrumentClassification] ERROR: Not in renderer context');
    throw new Error('Cannot classify instrument: not in renderer context');
  }

  const instrumentTypes = Object.keys(INSTRUMENT_LABELS).filter(t => t !== 'unclassified');
  const instrumentDescriptions = instrumentTypes.map(type =>
    `- ${type}: ${getInstrumentDescription(type as InstrumentType)}`
  ).join('\n');

  // Imported dynamically because this file is also bundled into the main process
  // (via src/main/services/bulk-add-service.ts → ARRANGEMENT_ROLES). gateway-client
  // uses window.electronAPI and is renderer-only — a static import would pull
  // renderer code into the main bundle and crash at module load. The runtime guard
  // above (window/electronAPI check) ensures classifyInstrument() is only called
  // from the renderer, where this dynamic resolve succeeds.
  const gatewayClient = await import('../../renderer/services/api/gateway-client');

  // Get current provider and model
  const provider = await getCurrentProvider();
  const models = getModelsForProvider(provider);
  console.log(`[InstrumentClassification] Using provider: ${provider}, model: ${models.LIGHTWEIGHT}`);

  // Start timing for LLM Call #2 (Classification)
  const startTime = Date.now();

  const request = {
    model: models.LIGHTWEIGHT,  // Use lightweight model for simple classification
    messages: [
      {
        role: 'system' as const,
        content: `You are an expert music producer. Classify the instrument type from a music generation prompt.

Available instrument types:
${instrumentDescriptions}

Respond with ONLY the instrument type name (e.g., "bass", "drums", "keys"). No explanation.`
      },
      {
        role: 'user' as const,
        content: `Classify this music prompt: "${prompt}"`
      }
    ],
    temperature: 0.3,
    max_tokens: 20,
  };

  // Single-provider: always Gemini.
  const result = await gatewayClient.geminiChatCompletion(request);

  const endTime = Date.now();
  const duration = endTime - startTime;

  console.log('[InstrumentClassification] LLM Call #2 (Classification) took:', duration + 'ms');
  console.log('[InstrumentClassification] classification result:', { success: result.success, error: result.error });

  if (!result.success || !result.data) {
    console.error('[InstrumentClassification] ❌ Classification failed:', result.error);
    throw new Error(`Instrument classification failed: ${result.error || 'Unknown error'}`);
  }

  const classification = result.data.choices[0]?.message?.content?.trim().toLowerCase();
  console.log('[InstrumentClassification] LLM response:', classification);

  // Validate that the classification is a valid instrument type
  if (classification && instrumentTypes.includes(classification)) {
    console.log('[InstrumentClassification] ✅ Valid classification:', classification);
    return classification as InstrumentType;
  }

  // Invalid response from LLM
  console.error('[InstrumentClassification] ❌ Invalid LLM response:', classification);
  throw new Error(`Invalid LLM classification response: "${classification}"`);
}

/**
 * Get human-readable description of an instrument type
 * Used in LLM prompts and UI tooltips
 */
function getInstrumentDescription(type: InstrumentType): string {
  const descriptions: Record<InstrumentType, string> = {
    'bass': 'Bass guitars, synth bass, sub bass, low frequencies',
    'keys': 'Pianos, electric pianos, organs, keyboard instruments',
    'lead': 'Lead synths, lead guitars, melodic solos',
    'pads': 'Ambient pads, string pads, synth pads, sustained sounds',
    'strings': 'Orchestral strings, violin, cello, string sections',
    'brass': 'Trumpets, horns, trombones, brass sections',
    'winds': 'Flutes, clarinets, saxophones, woodwinds',
    'bells': 'Bells, chimes, metallic tones, mallet instruments',
    'plucked': 'Guitars, harps, plucked strings, acoustic instruments',
    'arp': 'Arpeggiated patterns, sequences, repeating melodic patterns',
    'chords': 'Chord stabs, comping, rhythmic chords',
    'drums': 'Full drum kit patterns, complete drum grooves',
    'kicks': 'Kick drum patterns, bass drum rhythms',
    'snares': 'Snare drum patterns, backbeats',
    'hats': 'Hi-hat patterns, closed hats, open hats',
    '808s': 'TR-808 bass drum, 808 sub bass, boomy low-end',
    'perc': 'Percussion, shakers, congas, bongos, auxiliary percussion',
    'cymbals': 'Crash, ride, splash cymbals',
    'atmospheres': 'Ambient, cinematic soundscapes, atmospheric textures',
    'fx': 'Sound effects, transitions, risers, sweeps',
    'vocals': 'Vocal samples, choirs, voice',
    'unclassified': 'Unknown or unclassified instrument type',
  };
  return descriptions[type] || descriptions['unclassified'];
}

/**
 * Get display info for an instrument type OR preset category
 * Convenience function for UI components
 *
 * @param value - Can be an InstrumentType (e.g., 'bass') or Preset Category (e.g., 'Basses')
 */
export function getInstrumentDisplayInfo(value: string | null | undefined): {
  icon: string;
  label: string;
  description: string;
} {
  DEBUG_INSTRUMENT_CLASSIFICATION && console.log('[getInstrumentDisplayInfo] 🎨🎨🎨 CALLED WITH:', {
    value,
    type: typeof value,
    isNull: value === null,
    isUndefined: value === undefined,
    isEmpty: value === '',
  });

  if (!value) {
    DEBUG_INSTRUMENT_CLASSIFICATION && console.log('[getInstrumentDisplayInfo] ❌ NO VALUE - returning unclassified');
    return {
      icon: INSTRUMENT_ICONS['unclassified'],
      label: INSTRUMENT_LABELS['unclassified'],
      description: getInstrumentDescription('unclassified'),
    };
  }

  // Check if it's a valid InstrumentType directly
  if (isValidInstrumentType(value)) {
    const instrumentType = value as InstrumentType;
    DEBUG_INSTRUMENT_CLASSIFICATION && console.log('[getInstrumentDisplayInfo] ✅ VALID INSTRUMENT TYPE:', instrumentType);
    return {
      icon: INSTRUMENT_ICONS[instrumentType],
      label: INSTRUMENT_LABELS[instrumentType],
      description: getInstrumentDescription(instrumentType),
    };
  }

  // Try to map from preset category / plugin folder name to instrument type.
  // normalizePluginRole is a superset of getInstrumentTypeFromPresetCategory —
  // it also resolves drum-plugin folder names (cymbal-crash, tom-hi, …) so
  // their track rows show the right icon instead of the unclassified "❓".
  DEBUG_INSTRUMENT_CLASSIFICATION && console.log('[getInstrumentDisplayInfo] 🔄 Mapping from preset category:', value);
  const instrumentType = normalizePluginRole(value);
  DEBUG_INSTRUMENT_CLASSIFICATION && console.log('[getInstrumentDisplayInfo] ➡️ Mapped to instrument type:', instrumentType);
  const result = {
    icon: INSTRUMENT_ICONS[instrumentType],
    label: value, // Use the preset category name as the label
    description: getInstrumentDescription(instrumentType),
  };
  DEBUG_INSTRUMENT_CLASSIFICATION && console.log('[getInstrumentDisplayInfo] 📦 RETURNING:', result);
  return result;
}

// ============================================================================
// Validation
// ============================================================================

/**
 * Check if a string is a valid InstrumentType
 */
export function isValidInstrumentType(value: string): value is InstrumentType {
  return Object.keys(INSTRUMENT_ICONS).includes(value);
}

/**
 * Safely cast a string to InstrumentType with fallback
 */
export function toInstrumentType(value: string | null | undefined): InstrumentType {
  if (!value) return 'unclassified';
  return isValidInstrumentType(value) ? value : 'unclassified';
}
