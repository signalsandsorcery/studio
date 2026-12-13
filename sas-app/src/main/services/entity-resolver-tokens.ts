/**
 * Selector tokenizer for the entity-resolver (Phase 8).
 *
 * Pure-function module. Splits a free-text selector into structured hints:
 *
 *   "the loud synth lead" →
 *     {
 *       cleanedName: 'synth lead',
 *       role: 'lead',
 *       state: 'loudest',
 *       pluginHint: undefined,
 *     }
 *
 *   "reverb-y bass"       →
 *     { cleanedName: 'bass', role: 'bass', pluginHint: 'reverb', ... }
 *
 *   "Synth Lead 2"        →
 *     { cleanedName: 'synth lead 2', role: 'lead', ... }
 *
 * The cleaned name is what scoring uses for fuzzy/word-boundary matches —
 * the role/plugin/state tokens are stripped so they don't pollute the
 * name-similarity score (otherwise "the loud synth lead" would partial-
 * match a track called "Loud" by accident).
 *
 * No I/O. The only external dep is the canonical role list from
 * `instrument-classification.ts` so role tokens stay in lockstep with
 * the rest of the codebase.
 */

import {
  LLM_PROMPT_ROLES,
  type InstrumentType,
} from '../../music-engine/constants/instrument-classification';
import type { SampleCategory } from '../../shared/types/sample-library.types';

// ---------------------------------------------------------------------------
// Vocabularies
// ---------------------------------------------------------------------------

/**
 * Plugin-family tokens. Maps casual user phrasings to canonical plugin id
 * fragments that `getPluginList(trackId).find(p => p.name.includes(x))`
 * can match against. Lowercase.
 */
const PLUGIN_TOKENS: ReadonlyMap<string, string> = new Map<string, string>([
  ['reverb', 'reverb'],
  ['reverby', 'reverb'],
  ['reverb-y', 'reverb'],
  ['delay', 'delay'],
  ['echo', 'delay'],
  ['compressor', 'compressor'],
  ['comp', 'compressor'],
  ['compression', 'compressor'],
  ['eq', 'equaliser'],
  ['equaliser', 'equaliser'],
  ['equalizer', 'equaliser'],
  ['filter', 'equaliser'],
  ['chorus', 'chorus'],
  ['phaser', 'phaser'],
  ['flanger', 'phaser'],
  ['sampler', 'sampler'],
  ['surge', 'surge'],
  ['surgext', 'surge'],
  ['saturation', 'saturation'],
  ['distortion', 'distortion'],
]);

/** State tokens — map to a canonical state hint understood by the resolver. */
type StateHint =
  | 'loudest'
  | 'quietest'
  | 'muted'
  | 'soloed'
  | 'recent'
  | 'bypassed'
  | 'enabled';

const STATE_TOKENS: ReadonlyMap<string, StateHint> = new Map<string, StateHint>([
  ['loud', 'loudest'],
  ['loudest', 'loudest'],
  ['louder', 'loudest'],
  ['quiet', 'quietest'],
  ['quietest', 'quietest'],
  ['quieter', 'quietest'],
  ['silent', 'muted'],
  ['muted', 'muted'],
  ['mute', 'muted'],
  ['soloed', 'soloed'],
  ['solo', 'soloed'],
  ['recent', 'recent'],
  ['recently', 'recent'],
  ['latest', 'recent'],
  ['last', 'recent'],
  // FX-instance states (Phase 1 of the universal handle system).
  ['bypassed', 'bypassed'],
  ['bypass', 'bypassed'],
  ['off', 'bypassed'],
  ['disabled', 'bypassed'],
  ['enabled', 'enabled'],
  ['active', 'enabled'],
]);

/**
 * Position tokens — map ordinal words to a 1-based index. `'last'` and
 * `'final'` collapse to `-1` and the resolver treats that as "the highest
 * position". Drives selectors like "the second reverb on bass".
 *
 * NOTE: `'last'` also lives in STATE_TOKENS as `'recent'`. The position
 * map wins when both are present (we check positions first when the
 * remaining context is FX-like). This is OK because tracks don't carry
 * a position axis — `state: 'recent'` is only meaningful for tracks.
 */
const INSTANCE_TOKENS: ReadonlyMap<string, number> = new Map<string, number>([
  ['first', 1],
  ['1st', 1],
  ['second', 2],
  ['2nd', 2],
  ['third', 3],
  ['3rd', 3],
  ['fourth', 4],
  ['4th', 4],
  ['last', -1],
  ['final', -1],
]);

/**
 * Sample-category tokens. Maps casual user phrasings to canonical
 * `SampleCategory` strings. Used by the sample resolver to score a
 * candidate's `category` column against the user's selector.
 *
 * Many drum-family words ("kick", "snare") also overlap with track-role
 * tokens. The sample resolver consumes `category` independently of
 * `role`, so the overlap is intentional — a query for "lo-fi kick" sets
 * BOTH `role: 'kicks'` (for any track-context fallback) AND
 * `category: 'drums'` (for the sample library scan).
 */
const CATEGORY_TOKENS: ReadonlyMap<string, SampleCategory> = new Map<
  string,
  SampleCategory
>([
  ['drum', 'drums'],
  ['drums', 'drums'],
  ['kick', 'drums'],
  ['snare', 'drums'],
  ['hat', 'drums'],
  ['cymbal', 'drums'],
  ['percussion', 'perc'],
  ['perc', 'perc'],
  ['bass', 'bass'],
  ['808', 'bass'],
  ['synth', 'synth'],
  ['lead', 'synth'],
  ['pad', 'synth'],
  ['arp', 'synth'],
  ['vocal', 'vocal'],
  ['vox', 'vocal'],
  ['voice', 'vocal'],
  ['fx', 'fx'],
  ['sfx', 'fx'],
  ['riser', 'fx'],
  ['impact', 'fx'],
  ['keys', 'keys'],
  ['piano', 'keys'],
  ['guitar', 'guitar'],
  ['gtr', 'guitar'],
]);

/** Stop-words filtered out before tokenization. Lowercase. */
const STOP_WORDS: ReadonlySet<string> = new Set<string>([
  'the',
  'a',
  'an',
  'my',
  'our',
  'that',
  'this',
  'on',
  'in',
  'with',
  'to',
  'for',
  'one',
  'track',
]);

/** Lowercased role token set for O(1) lookup. */
const ROLE_TOKEN_SET: ReadonlySet<string> = new Set<string>(
  LLM_PROMPT_ROLES.map((r) => r.toLowerCase()),
);

// Singular forms map back to plural canonical roles. The role taxonomy is
// plural ("kicks", "hats", "808s"); user phrasings often singular ("kick").
const ROLE_SINGULAR_TO_PLURAL: ReadonlyMap<string, InstrumentType> = new Map<
  string,
  InstrumentType
>([
  ['bass', 'bass'],
  ['kick', 'kicks'],
  ['snare', 'snares'],
  ['hat', 'hats'],
  ['hihat', 'hats'],
  ['hi-hat', 'hats'],
  ['808', '808s'],
  ['cymbal', 'cymbals'],
  ['drum', 'drums'],
  ['atmosphere', 'atmospheres'],
  ['vocal', 'vocals'],
]);

// ---------------------------------------------------------------------------
// Tokenization
// ---------------------------------------------------------------------------

export interface SelectorTokens {
  /** Cleaned selector with role/plugin/state words stripped. Suitable for fuzzy name match. */
  cleanedName: string;
  /** Detected role hint, if any. Always returned in canonical (plural) form. */
  role?: InstrumentType;
  /** Detected plugin family hint (lowercase fragment). */
  pluginHint?: string;
  /** Detected state hint. */
  state?: StateHint;
  /**
   * Detected position hint (1-based; -1 = "last"). Drives FX-instance
   * selectors like "the second reverb on bass". Tracks/scenes do not
   * consume this field — only the FX-instance resolver does.
   */
  position?: number;
  /**
   * Detected sample-category hint (canonical `SampleCategory` value).
   * Consumed by the sample resolver to score `samples.category`.
   */
  category?: SampleCategory;
  /** Whether the original looks like a UUID (skip token cleaning, treat as opaque id). */
  looksLikeId: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Split a free-text selector into structured hints. Always returns a
 * `cleanedName`; absent role/plugin/state hints are simply undefined.
 *
 * The function is idempotent and order-independent — `tokenize("loud bass")`
 * and `tokenize("bass loud")` produce the same result.
 */
export function tokenize(rawSelector: string): SelectorTokens {
  const trimmed = rawSelector.trim();
  if (!trimmed) {
    return { cleanedName: '', looksLikeId: false };
  }

  // Engine ids are opaque — short-circuit so we don't try to extract
  // role hints from a UUID.
  if (UUID_RE.test(trimmed)) {
    return { cleanedName: trimmed, looksLikeId: true };
  }

  // Lowercase for matching. Drop single-letter alpha fragments (the
  // "y" in "reverb-y" is meaningless; the "2" in "Synth Lead 2" is
  // load-bearing, so we keep numeric / mixed tokens of any length).
  const words = trimmed
    .toLowerCase()
    .split(/[\s\-_]+/u)
    .filter((w) => w.length > 0 && !/^[a-z]$/.test(w));

  let role: InstrumentType | undefined;
  let pluginHint: string | undefined;
  let state: StateHint | undefined;
  let position: number | undefined;
  let category: SampleCategory | undefined;
  const remaining: string[] = [];

  for (const word of words) {
    if (STOP_WORDS.has(word)) continue;

    // Every check sets its field independently. A word can populate
    // multiple fields (e.g. "kick" sets role='kicks' AND category='drums';
    // "last" sets state='recent' AND position=-1). Whether the word is
    // consumed (kept out of `cleanedName`) is decided AT THE END based
    // on which checks fired.
    let roleHit = false;
    let stronglyConsumed = false;

    if (!role) {
      if (ROLE_TOKEN_SET.has(word)) {
        role = word as InstrumentType;
        roleHit = true;
        stronglyConsumed = true;
      } else {
        const singular = ROLE_SINGULAR_TO_PLURAL.get(word);
        if (singular) {
          role = singular;
          roleHit = true;
          stronglyConsumed = true;
        }
      }
    }

    if (!pluginHint) {
      const plugin = PLUGIN_TOKENS.get(word);
      if (plugin) {
        pluginHint = plugin;
        stronglyConsumed = true;
      }
    }

    if (!state) {
      const stateHint = STATE_TOKENS.get(word);
      if (stateHint) {
        state = stateHint;
        stronglyConsumed = true;
      }
    }

    if (!position) {
      const pos = INSTANCE_TOKENS.get(word);
      if (pos !== undefined) {
        position = pos;
        stronglyConsumed = true;
      }
    }

    if (!category) {
      const cat = CATEGORY_TOKENS.get(word);
      if (cat) {
        category = cat;
        // Category is a SOFT consume — only kept out of cleanedName when
        // the word ALSO populated role (the unambiguous case like 'kick').
        // For overlapping words like 'piano' / 'synth' (which aren't roles
        // but ARE categories), we keep them in cleanedName so the filename
        // substring + track-name scoring still has them as signal.
        if (roleHit) stronglyConsumed = true;
      }
    }

    if (!stronglyConsumed) remaining.push(word);
  }

  return {
    cleanedName: remaining.join(' '),
    role,
    pluginHint,
    state,
    position,
    category,
    looksLikeId: false,
  };
}

/**
 * Tokenize a selector for FREE-TEXT labels (arrangement instances: "Chorus 2",
 * "Bass drop", "the second verse"). Unlike {@link tokenize}, role / plugin /
 * state words are KEPT — in a label "bass" or "chorus" is the name, not a hint.
 * Only stop words and position words are removed (the position is returned).
 */
export function tokenizeLabel(rawSelector: string): { name: string; position?: number; looksLikeId: boolean } {
  const trimmed = rawSelector.trim();
  if (!trimmed) return { name: '', looksLikeId: false };
  if (UUID_RE.test(trimmed)) return { name: trimmed, looksLikeId: true };
  let position: number | undefined;
  const kept: string[] = [];
  for (const word of trimmed.toLowerCase().split(/[\s\-_]+/u)) {
    if (!word || STOP_WORDS.has(word)) continue;
    const pos = INSTANCE_TOKENS.get(word);
    if (pos !== undefined && position === undefined) {
      position = pos;
      continue;
    }
    kept.push(word);
  }
  return { name: kept.join(' '), ...(position !== undefined ? { position } : {}), looksLikeId: false };
}

// ---------------------------------------------------------------------------
// Public helpers used by the FX-instance / sample resolvers
// ---------------------------------------------------------------------------

/**
 * Look up the canonical plugin-family token for a plugin's display name
 * (e.g. "TAL-Reverb-4" → "reverb", "TAL-Chorus-LX" → "chorus"). Returns
 * undefined when no family fragment matches. Used by `findFxBySelector`
 * to populate the `family` field of each `FxInstanceCandidate`.
 *
 * Matching is case-insensitive substring on the canonical fragment
 * values (the RHS of `PLUGIN_TOKENS`), so unrecognised plugins simply
 * fall out as undefined — the resolver will still match them by name.
 */
export function getPluginFamily(pluginName: string): string | undefined {
  if (!pluginName) return undefined;
  const lower = pluginName.toLowerCase();
  // Distinct values only — multiple keys map to the same family.
  const seen = new Set<string>();
  for (const family of PLUGIN_TOKENS.values()) {
    if (seen.has(family)) continue;
    seen.add(family);
    if (lower.includes(family)) return family;
  }
  return undefined;
}

/** Re-export for callers that need the canonical type. */
export type { StateHint };
