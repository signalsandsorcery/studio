/**
 * Contract Description Extractor
 *
 * Isolated, testable module for extracting musical parameters from natural language descriptions.
 * Uses a single consolidated LLM call with structured output for semantic coherence.
 * Extracts:
 * - Genre (e.g., "blues")
 * - Key (e.g., "G major")
 * - Progression (e.g., "I-V-vi-IV")
 * - BPM (e.g., 72)
 * - Reasoning (for debugging/audit)
 *
 * All parameters have fallback generators if LLM extraction fails.
 */

import { cutText } from '../../shared/cut-text';
import { z } from 'zod';
import { refusalOf } from '../../main/services/ai-refusal';
import { geminiChatCompletion } from '../../main/services/gateway-client';
import { GEMINI_MODELS } from '../../config/llm-models';
import type { MusicalKey, NoteTonic, KeyMode } from '../../shared/types/contract-prompt.types';
import { pitchClassOf } from '../../shared/utils/key-compare';
import { MAJOR_CHORD_QUALITIES, MINOR_CHORD_QUALITIES } from './chord-progression-generator';
import { ContractTimeout } from './contract-timeout';
import {
  countProgressionCells,
  formatCells,
  isHoldToken,
  normalizeCellSlots,
  parseProgressionCells,
} from './progression-grammar';
import {
  ALLOWED_TIME_SIGNATURES,
  DEFAULT_TIME_SIGNATURE,
  beatGrouping,
  finalCadenceSlotCount,
  isAllowedTimeSignature,
  tryParseTimeSignature,
} from '../../shared/utils/time-signature';

/**
 * Kill-switch for the sub-bar progression PROMPT (per-beat chord resolution).
 * Selects the prompt variant ONLY — the parser/validator accept both the
 * legacy hyphen grammar and the bar-grouped pipe grammar unconditionally, so
 * flipping this flag is always safe, including against already-stored sub-bar
 * data. Default ON; set SAS_PER_BEAT_CHORDS=0 to revert to the one-chord-per-
 * bar prompt without a deploy.
 */
export function perBeatChordPromptEnabled(): boolean {
  return process.env.SAS_PER_BEAT_CHORDS !== '0';
}
// Note: ResponseFormat is not used because Gemini returns empty content with response_format

/**
 * A summary of an existing scene's musical context, used to enrich the
 * contract-generation prompt so the LLM can choose a key + chord progression
 * that fits with the rest of the project (same key, relative/parallel/dominant
 * neighbour; never the identical chords). The list represents OTHER scenes;
 * the scene being generated is excluded by the caller.
 */
export interface SiblingSceneContext {
  name: string;
  key: string;
  mode: string;
  genre: string | null;
  /** Compact progression, e.g. "Am - F - C - G". Omitted when the scene has no chords yet. */
  chords?: string;
}

// ============================================================================
// Constants
// ============================================================================

/**
 * Valid musical keys that can be extracted
 */
export const VALID_KEYS: MusicalKey[] = [
  // Major keys
  { tonic: 'C', mode: 'major' },
  { tonic: 'G', mode: 'major' },
  { tonic: 'D', mode: 'major' },
  { tonic: 'A', mode: 'major' },
  { tonic: 'E', mode: 'major' },
  { tonic: 'B', mode: 'major' },
  { tonic: 'F#', mode: 'major' },
  { tonic: 'F', mode: 'major' },
  { tonic: 'Bb', mode: 'major' },
  { tonic: 'Eb', mode: 'major' },
  { tonic: 'Ab', mode: 'major' },
  { tonic: 'Db', mode: 'major' },
  // Minor keys
  { tonic: 'A', mode: 'minor' },
  { tonic: 'E', mode: 'minor' },
  { tonic: 'B', mode: 'minor' },
  { tonic: 'F#', mode: 'minor' },
  { tonic: 'C#', mode: 'minor' },
  { tonic: 'G#', mode: 'minor' },
  { tonic: 'D', mode: 'minor' },
  { tonic: 'G', mode: 'minor' },
  { tonic: 'C', mode: 'minor' },
  { tonic: 'F', mode: 'minor' },
  { tonic: 'Bb', mode: 'minor' },
  { tonic: 'Eb', mode: 'minor' },
];

/**
 * Valid chord progressions organized by style and mode.
 * LLM selects from these constrained options.
 * IMPORTANT: Must mirror PROGRESSIONS in chord-progression-generator.ts
 */
export const VALID_PROGRESSIONS: Record<string, Record<string, string[]>> = {
  // ============================================================================
  // ORIGINAL STYLES
  // ============================================================================
  pop: {
    major: ['I-V-vi-IV', 'I-vi-IV-V', 'I-IV-I-V', 'I-iii-IV-V', 'I-V-IV-V'],
    minor: ['i-VII-VI-VII', 'i-iv-VII-III', 'i-iv-i-v', 'i-VI-III-VII'],
  },
  jazz: {
    major: ['IIm7-V7-IMaj7-IMaj7', 'IMaj7-VIm7-IIm7-V7', 'IMaj7-I7-IVMaj7-IVm7', 'IIIm7-VI7-IIm7-V7'],
    minor: ['IIm7b5-V7-Im7-Im7', 'Im7-IVm7-VII7-IIIMaj7', 'Im7-IIm7b5-V7-Im7'],
  },
  blues: {
    major: ['I7-I7-I7-I7', 'IV7-IV7-I7-I7', 'V7-IV7-I7-V7'],
    minor: ['Im7-Im7-Im7-Im7', 'IVm7-IVm7-Im7-Im7', 'V7-IVm7-Im7-V7'],
  },
  electronic: {
    major: ['I-I-I-I', 'I-VI-I-VI', 'I-V-I-V', 'I-IV-VI-V'],
    minor: ['i-i-i-i', 'i-VI-i-VI', 'i-VII-i-VII', 'i-III-VII-VI'],
  },
  minimal: {
    major: ['I-I-I-I', 'I-bVII-I-bVII', 'I-IV-I-IV'],
    minor: ['i-i-i-i', 'i-iv-i-iv', 'i-VII-i-VII', 'i-VI-i-VI', 'i-VII-VI-VII', 'i-VI-VII-i'],
  },

  // ============================================================================
  // CLASSICAL/ORCHESTRAL
  // ============================================================================
  classical: {
    major: ['I-IV-V-I', 'I-vi-IV-V', 'I-V-vi-IV', 'I-ii-V-I'],
    minor: ['i-iv-V-i', 'i-iv-v-i', 'i-VI-III-VII'],
  },
  impressionist: {
    major: ['IMaj7-bVIIMaj7-IVMaj7-IMaj7', 'IMaj7-bIIIMaj7-bVIMaj7-IMaj7', 'I-bII-I-bVII'],
    minor: ['Im9-IVm9-bVIIMaj7-Im9', 'Im7-bIIMaj7-bVIIMaj7-Im7'],
  },
  modal: {
    major: ['I-bVII-IV-I', 'I-II-I-II', 'I-IV-bVII-IV'],
    minor: ['i-IV-i-IV', 'i-bII-i-bII', 'i-bVII-bVI-bII'],
  },

  // ============================================================================
  // ETHNIC/WORLD MUSIC
  // ============================================================================
  flamenco: {
    major: ['I-bVII-bVI-V', 'I-bII-I-bII'],
    minor: ['i-bVII-bVI-V', 'i-bII-bVII-i', 'V-bVI-bVII-i', 'i-bII-V-i'],
  },
  bossanova: {
    major: ['IMaj7-IIm7-IIIm7-VI7', 'IMaj7-bVIIMaj7-VIm7-V7'],
    minor: ['Im9-IVm9-Im9-V7', 'Im7-bVIIMaj7-bVIMaj7-V7'],
  },
  reggae: {
    major: ['I-IV-I-V', 'I-IV-I-IV', 'I-bVII-IV-I'],
    minor: ['i-iv-i-v', 'i-bVII-bVI-v', 'i-iv-bVII-bVI'],
  },
  afrobeat: {
    major: ['I7-IV7-I7-IV7', 'I7-IV7-V7-IV7', 'I-IV-I-IV'],
    minor: ['i7-iv7-i7-iv7', 'i7-IV7-i7-IV7'],
  },
  arabic: {
    major: ['I-bII-I-bII'],
    minor: ['i-bII-V-i', 'i-bIIMaj7-V7-i', 'i-bII-bVII-i', 'i-iv-bII-V'],
  },
  celtic: {
    major: ['I-V-vi-IV', 'I-bVII-IV-I', 'I-IV-V-IV'],
    minor: ['i-bVII-i-bVII', 'i-iv-bVII-i', 'i-bVII-bVI-bVII'],
  },
  balkan: {
    major: ['I-IV-V-I'],
    minor: ['i-bII-V-i', 'i-IV-V-i', 'i-bVII-bVI-V', 'i-bII-bVII-V'],
  },

  // ============================================================================
  // ELECTRONIC SUB-GENRES
  // ============================================================================
  dnb: {
    major: ['I-vi-IV-V'],
    minor: ['i-bVI-bVII-i', 'i-bVII-i-bVII', 'i-iv-bVI-bVII', 'i-bVI-i-bVI'],
  },
  dubstep: {
    major: ['I-bVII-I-bVII'],
    minor: ['i-i-i-i', 'i-bVI-bVII-i', 'i-bVII-bVI-bVII', 'i-iv-i-iv'],
  },
  synthwave: {
    major: ['I-V-vi-IV', 'I-vi-IV-V', 'I-bVII-IV-I'],
    minor: ['i-bVI-bIII-bVII', 'i-bVII-bVI-V', 'i-iv-bVII-bVI', 'i-bVI-bVII-i'],
  },
  lofi: {
    major: ['IMaj7-IVMaj7-IIm7-V7', 'IMaj7-VIm7-IIm7-V7', 'IMaj7-IIIm7-VIm7-IVMaj7'],
    minor: ['Im9-IVm7-bVIIMaj7-bVIMaj7', 'Im7-IVm7-Im7-IVm7'],
  },
  psytrance: {
    major: ['I-bVII-I-bVII'],
    minor: ['i-i-i-i', 'i-bVII-i-bVII', 'i-bII-i-bII', 'i-iv-bVII-iv'],
  },
  deephouse: {
    major: ['IMaj7-IVMaj7-IMaj7-IVMaj7', 'IMaj7-VIm7-IIm7-V7'],
    minor: ['Im7-IVm7-Im7-V7', 'Im9-IVm7-bVIIMaj7-Im9', 'i-iv-i-iv'],
  },
  industrial: {
    major: ['I-bII-I-bII'],
    minor: ['i-i-i-i', 'i-bII-i-bII', 'i-bVII-bVI-bII', 'i-v-bVI-bVII'],
  },
  proghouse: {
    major: ['I-V-vi-IV', 'I-bVII-IV-I'],
    minor: ['i-bVII-bVI-bVII', 'i-bVI-bVII-i', 'i-iv-bVII-bVI'],
  },

  // ============================================================================
  // OTHER WESTERN GENRES
  // ============================================================================
  funk: {
    major: ['I7-I7-I7-I7', 'I7-IV7-I7-IV7', 'I9-IV9-I9-V9', 'I7-bVII7-I7-bVII7'],
    minor: ['i7-iv7-i7-iv7', 'i9-IV7-i9-IV7'],
  },
  soul: {
    major: ['IMaj7-IVMaj7-IIm7-V7', 'IMaj7-VIm7-IIm7-V7', 'IMaj7-I7-IVMaj7-IVm7'],
    minor: ['Im7-IVm7-Im7-V7', 'Im9-IV7-Im9-V7'],
  },
  gospel: {
    major: ['I-IV-I-V', 'IMaj7-IIm7-IIIm7-IVMaj7', 'I-vi-IV-V', 'I7-IV7-I7-V7'],
    minor: ['i-iv-V-i', 'Im7-iv7-bVIIMaj7-V7'],
  },
  country: {
    major: ['I-IV-V-I', 'I-V-I-IV', 'I-IV-I-V', 'I-vi-IV-V'],
    minor: ['i-iv-V-i', 'i-bVII-IV-i'],
  },
  folk: {
    major: ['I-IV-I-V', 'I-V-vi-IV', 'I-bVII-IV-I', 'I-ii-IV-V'],
    minor: ['i-bVII-bVI-bVII', 'i-iv-bVII-i', 'i-bVI-bVII-i'],
  },
  metal: {
    major: ['I-V-vi-IV', 'I-bVII-bVI-bVII'],
    minor: ['i-bII-V-i', 'i-bVI-bVII-i', 'i-bVII-bVI-V', 'i-bII-bVII-i', 'i-IV-i-IV'],
  },
  punk: {
    major: ['I-IV-V-I', 'I-V-IV-I', 'I-bVII-IV-I', 'I-V-vi-IV'],
    minor: ['i-bVI-bVII-i', 'i-bVII-i-bVII'],
  },
  grunge: {
    major: ['I-bVII-IV-I', 'I-IV-bVII-IV'],
    minor: ['i-IV-i-IV', 'i-bVI-bVII-i', 'i-bVII-bVI-IV', 'i-v-bVII-IV'],
  },
  disco: {
    major: ['I-vi-ii-V', 'IMaj7-IVMaj7-IIm7-V7', 'I-vi-IV-V', 'I7-IV7-I7-IV7'],
    minor: ['Im7-iv7-bVIIMaj7-Im7', 'i-bVI-bVII-i'],
  },
};

/**
 * BPM constraints
 */
const MIN_BPM = 60;
const MAX_BPM = 180;

// ============================================================================
// Helper Functions for Schema Building
// ============================================================================

/**
 * Get all valid key strings for schema enum
 */
function getValidKeyStrings(): string[] {
  return VALID_KEYS.map(k => `${k.tonic} ${k.mode}`);
}

/**
 * Get all valid progression strings for schema enum
 */
function getAllProgressionStrings(): string[] {
  const progressions: string[] = [];
  for (const modes of Object.values(VALID_PROGRESSIONS)) {
    for (const progs of Object.values(modes)) {
      for (const prog of progs) {
        if (!progressions.includes(prog)) {
          progressions.push(prog);
        }
      }
    }
  }
  return progressions;
}

/**
 * Flatten all progressions into a single list for LLM prompt
 */
function getAllProgressionsList(): string[] {
  const progressions: string[] = [];
  for (const [style, modes] of Object.entries(VALID_PROGRESSIONS)) {
    for (const [mode, progs] of Object.entries(modes)) {
      for (const prog of progs) {
        progressions.push(`${prog} (${style} ${mode})`);
      }
    }
  }
  return progressions;
}

// ============================================================================
// Allowed Roman-numeral vocabulary
// ============================================================================
//
// The LLM composes a progression by choosing Roman numerals. Because Roman
// numerals are key-relative, restricting the LLM to a fixed vocabulary keeps
// every chord IN KEY without constraining the *shape* of the progression. The
// vocabulary is derived from the chord-quality tables that romanToChord
// resolves against (MAJOR/MINOR_CHORD_QUALITIES), so the prompt, the validator,
// and the resolver can never drift apart.

/** Qualities that read conventionally with a lowercase Roman numeral. */
const MINORISH_QUALITIES = new Set(['min', 'm7', 'm9', 'm7b5', 'dim']);

/**
 * Re-case a Roman token to conventional notation for prompt readability:
 * lowercase letters for minor/diminished qualities, uppercase for
 * major/dominant. Preserves any leading b/# and the quality suffix.
 * romanToChord accepts either case, so this only affects how the vocabulary
 * reads to the model (e.g. the major-key submediant shows as `vi`, not `VI`).
 */
function conventionalCaseRoman(token: string, quality: string): string {
  const m = token.match(/^([b#]?)([ivIV]+)(.*)$/);
  if (!m) return token;
  const [, prefix, letters, suffix] = m;
  const cased = MINORISH_QUALITIES.has(quality)
    ? letters.toLowerCase()
    : letters.toUpperCase();
  return `${prefix}${cased}${suffix}`;
}

/**
 * The allowed Roman-numeral vocabulary for a mode — conventionally cased and
 * de-duplicated (the tables list both casings of each diatonic degree). Used to
 * populate the system prompt.
 */
export function getAllowedRomanVocabulary(mode: KeyMode): string[] {
  const table = mode === 'minor' ? MINOR_CHORD_QUALITIES : MAJOR_CHORD_QUALITIES;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [token, quality] of Object.entries(table)) {
    const display = conventionalCaseRoman(token, quality);
    const key = display.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(display);
  }
  return out;
}

/**
 * Case-insensitive lookup sets for per-token validation. A token is "known"
 * (resolvable in-key) if it appears in the mode's quality table under any
 * casing. Built once from the same tables the vocabulary is derived from.
 */
const KNOWN_ROMANS_BY_MODE: Record<KeyMode, Set<string>> = {
  major: new Set(Object.keys(MAJOR_CHORD_QUALITIES).map((k) => k.toLowerCase())),
  minor: new Set(Object.keys(MINOR_CHORD_QUALITIES).map((k) => k.toLowerCase())),
};

// ============================================================================
// Zod Schema for Structured Output
// ============================================================================

/**
 * Build valid key strings as const tuple for Zod enum
 */
const VALID_KEY_STRINGS = getValidKeyStrings() as [string, ...string[]];

/**
 * Zod schema for LLM structured output.
 * Note: genre is a string (not nullable) because Gemini doesn't support nullable types.
 * Empty strings are treated as null in validation.
 *
 * `bars` is permissive (any int) so a hallucinated value doesn't reject the
 * whole extraction; validateBarsResult narrows to {2, 4, 8, 16} or null downstream.
 */
export const MusicalParametersSchema = z.object({
  reasoning: z.string().describe('Brief explanation of parameter choices based on the description'),
  genre: z.string().describe('Primary musical genre extracted from description, or empty string if unclear'),
  // A key in its other spelling (A# minor for Bb minor) is that key.
  key: z.preprocess((named) => { const key = typeof named === 'string' ? validateKeyResult(named) : null; return key ? `${key.tonic} ${key.mode}` : named; }, z.enum(VALID_KEY_STRINGS)).describe('Musical key in format "X major" or "X minor"'),
  // Free string (not an enum): the LLM now COMPOSES a per-bar progression
  // rather than picking a catalog template. validateProgressionResult does
  // per-token, in-key validation + length repair downstream.
  progression: z.string().min(1).describe('Hyphen-joined Roman-numeral progression, one chord per bar'),
  bpm: z.number().int().min(MIN_BPM).max(MAX_BPM).describe('Tempo in beats per minute'),
  bars: z.number().int().optional().describe('Bar count if explicitly mentioned (2, 4, 8, or 16); omit if unspecified'),
  // Requested ONLY when the prompt text names a meter (the
  // promptMentionsTimeSignature gate — the regex is the PERMISSION, this
  // field is the VALUE); validated against ALLOWED_TIME_SIGNATURES with one
  // retry then a '4/4' fallback. Permissive string so an off-list value
  // doesn't reject the whole extraction.
  time_signature: z.string().optional().describe(
    `Time signature "N/D" named by the description, chosen from: ${ALLOWED_TIME_SIGNATURES.join(', ')}. Omit when unspecified.`
  ),
});

export type MusicalParametersOutput = z.infer<typeof MusicalParametersSchema>;

// ============================================================================
// Types
// ============================================================================

/**
 * Result of extracting musical parameters from a description.
 * Includes both validated system values and raw LLM responses for debugging.
 */
export interface ExtractionResult {
  /** Validated key (always valid - uses random fallback if extraction fails) */
  key: MusicalKey;
  /** Validated progression as Roman numerals (e.g., ['I', 'V', 'vi', 'IV']) */
  progression: string[];
  /** Validated BPM (60-180, uses random fallback if extraction fails) */
  bpm: number;
  /** Extracted genre (null is acceptable if unclear) */
  genre: string | null;
  /**
   * Bar count when the prompt explicitly specified one; null when the LLM
   * was silent. Optional on the type so older fixtures and stubs still
   * compile — the runtime extractor always sets it.
   */
  bars?: 2 | 4 | 8 | 16 | null;
  /**
   * ALLOWED time signature the LLM extracted from the description, or null
   * when extraction wasn't requested / the model was silent / the value
   * failed validation after one retry (fallback '4/4' — reported as null so
   * the caller's meter wins; the raw value stays in `extracted`). Optional
   * so older fixtures and stubs still compile.
   */
  timeSignature?: string | null;

  /** Raw extracted values for debugging/audit trail */
  extracted: {
    key: string | null;
    progression: string | null;
    bpm: string | null;
    genre: string | null;
    /** Raw bars value from the LLM (any int) for audit; optional for fixtures. */
    bars?: number | null;
    /** Raw time_signature string from the LLM for audit; optional for fixtures. */
    time_signature?: string | null;
    reasoning: string | null;
    rawJson: string | null;
  };

  /** Tracks which fields used fallback values */
  fallbacks: {
    key: boolean;
    progression: boolean;
    bpm: boolean;
  };
}

// ============================================================================
// Validation Functions (Exported for Unit Testing)
// ============================================================================

/**
 * Validate a key result from LLM.
 * Expects format like "G major" or "A minor".
 */
export function validateKeyResult(result: string | null): MusicalKey | null {
  if (!result || typeof result !== 'string') {
    return null;
  }

  const trimmed = result.trim().toLowerCase();
  const match = trimmed.match(/^([a-g][#b]?)\s+(major|minor)$/i);

  if (!match) {
    return null;
  }

  // Normalize tonic: capitalize first letter, preserve # or b
  let tonic = match[1].charAt(0).toUpperCase();
  if (match[1].length > 1) {
    tonic += match[1].charAt(1).toLowerCase();
  }
  const mode = match[2].toLowerCase() as KeyMode;

  // Verify this is a valid key in our list
  const foundKey = VALID_KEYS.find((k) => pitchClassOf(k.tonic) === pitchClassOf(tonic) && k.mode === mode);

  if (!foundKey) {
    return null;
  }

  return { tonic: foundKey.tonic as NoteTonic, mode };
}

/**
 * Validate (and lightly repair) a composed progression from the LLM.
 *
 * Per-token, in-key validation: each token must be a structurally valid Roman
 * numeral AND exist in the mode's chord-quality table (so romanToChord can
 * resolve it in-key). Behaviour is forgiving so one bad chord never nukes an
 * otherwise good line:
 *  - Out-of-vocabulary / malformed token → replaced with the tonic (i/I).
 *  - Wrong length vs `expectedBars`       → trimmed, or padded by repeating
 *                                           from the start (deterministic,
 *                                           in-key).
 * Returns the (repaired) tokens, or null only when NOTHING the LLM returned was
 * usable — in which case the caller substitutes a random in-key progression.
 *
 * `mode`/`expectedBars` are optional so older single-arg callers still compile;
 * when omitted, validation defaults to major and leaves the length untouched.
 * `meter` (Migration 078) sizes subdivided cells to the scene meter's slot
 * count with the P6 repair table (even distribution / group anchoring);
 * default '4/4' keeps the historical 4-slot behavior byte-identical.
 */
export function validateProgressionResult(
  result: string | null,
  mode: KeyMode = 'major',
  expectedBars?: number,
  meter: string = DEFAULT_TIME_SIGNATURE
): string[] | null {
  if (!result || typeof result !== 'string') {
    return null;
  }
  const meterParsed = tryParseTimeSignature(meter) ?? tryParseTimeSignature(DEFAULT_TIME_SIGNATURE)!;
  const slotsPerBar = meterParsed.slotsPerBar;
  const grouping = meterParsed.grouping;

  // Dual-grammar parse (unconditional, independent of the prompt flag): the
  // bar-grouped pipe grammar AND the legacy hyphen list both yield bar-cells
  // of slot tokens (legacy = one single-token cell per bar).
  const cells = parseProgressionCells(result);
  if (cells.length === 0) {
    return null;
  }

  // Structural Roman-numeral shape (longest-match-first, mirrors romanToChord).
  const romanPattern = /^(#IV|#iv|bVII|bVI|bIII|bII|bvii|bvi|biii|bii|VII|VI|V|IV|III|II|I|vii|vi|v|iv|iii|ii|i)(Maj7|m7b5|m7|m9|7|9|dim|aug)?$/i;
  const known = KNOWN_ROMANS_BY_MODE[mode] ?? KNOWN_ROMANS_BY_MODE.major;
  const tonic = mode === 'minor' ? 'i' : 'I';
  const isValidRoman = (token: string): boolean =>
    romanPattern.test(token) && known.has(token.toLowerCase());

  // Per-cell repair. Correctness only — vocabulary + grid, never taste:
  //  - single-token cell, invalid token → TONIC (legacy behavior, unchanged)
  //  - multi-slot cell, invalid slot    → "." (hold previous — harmonically
  //    neutral; a mid-bar tonic injection could break the phrase's function)
  let validCount = 0;
  const repairedCells = cells.map((rawSlots) => {
    if (rawSlots.length === 1) {
      const token = rawSlots[0];
      if (isHoldToken(token)) return ['.'];
      if (isValidRoman(token)) {
        validCount += 1;
        return [token];
      }
      console.log(`[ContractExtractor] Out-of-vocab progression token "${token}" → ${tonic}`);
      return [tonic];
    }
    return normalizeCellSlots(rawSlots, slotsPerBar, grouping).map((slot) => {
      if (isHoldToken(slot)) return '.';
      if (isValidRoman(slot)) {
        validCount += 1;
        return slot;
      }
      console.log(`[ContractExtractor] Out-of-vocab progression slot "${slot}" → hold`);
      return '.';
    });
  });

  // If the model returned nothing usable, signal failure so the caller falls
  // back to a random in-key progression rather than an all-tonic drone.
  if (validCount === 0) {
    console.log('[ContractExtractor] No in-vocab progression tokens; using fallback');
    return null;
  }

  // Length repair against the target bar count, when known. Trim extras; pad
  // short results by repeating CELLS from the start (keeps it in-key,
  // deterministic). Holds resolve after this, left-to-right, so a tiled
  // cell's leading "." continues its new predecessor.
  let sizedCells = repairedCells;
  if (expectedBars && expectedBars > 0 && repairedCells.length !== expectedBars) {
    console.log(
      `[ContractExtractor] Progression length ${repairedCells.length} != target ${expectedBars}; repairing`
    );
    sizedCells = Array.from({ length: expectedBars }, (_, i) => repairedCells[i % repairedCells.length]);
  }

  // The very first slot must be a sounding chord — nothing precedes it to hold.
  if (sizedCells.length > 0 && isHoldToken(sizedCells[0][0])) {
    sizedCells = [ [tonic, ...sizedCells[0].slice(1)], ...sizedCells.slice(1) ];
  }

  // Render cells back to strings: single-token cells stay bare tokens (legacy
  // shape, byte-identical for legacy input); subdivided cells are
  // space-joined slot lists ("VI . . V7").
  return sizedCells.map((slots) => slots.join(' '));
}

/**
 * Count progression tokens that fall OUTSIDE the allowed in-key vocabulary
 * (diatonic degrees + the curated borrowed set bII/bVI/bVII/bIII). Mirrors the
 * per-token conformance check in validateProgressionResult. Used to decide
 * whether the LLM strayed too far from the key and the whole progression should
 * be re-prompted — R4: "chords mostly conform to the key, otherwise regenerate;
 * a few borrowed chords are OK". Borrowed chords are IN the vocabulary, so they
 * are NOT counted here — only truly out-of-key tokens are.
 */
export function countOutOfKeyTokens(result: string | null, mode: KeyMode = 'major'): number {
  if (!result || typeof result !== 'string') return 0;
  // Dual-grammar: count over SOUNDING slots (holds excluded) so the > 2
  // out-of-key retry threshold keeps its meaning regardless of subdivision
  // density. For legacy hyphen input this is identical to the old
  // token-by-token count.
  const slots = parseProgressionCells(result).flat().filter((s) => !isHoldToken(s));
  // Same shape + vocabulary check as validateProgressionResult.
  const romanPattern = /^(#IV|#iv|bVII|bVI|bIII|bII|bvii|bvi|biii|bii|VII|VI|V|IV|III|II|I|vii|vi|v|iv|iii|ii|i)(Maj7|m7b5|m7|m9|7|9|dim|aug)?$/i;
  const known = KNOWN_ROMANS_BY_MODE[mode] ?? KNOWN_ROMANS_BY_MODE.major;
  return slots.filter((slot) => !(romanPattern.test(slot) && known.has(slot.toLowerCase()))).length;
}

/**
 * Validate a BPM result from LLM.
 * Expects a numeric string. Clamps to 60-180 range.
 */
export function validateBPMResult(result: string | null): number | null {
  if (!result || typeof result !== 'string') {
    return null;
  }

  const trimmed = result.trim();
  const num = parseInt(trimmed, 10);

  if (isNaN(num)) {
    return null;
  }

  // Clamp to valid range
  return Math.max(MIN_BPM, Math.min(MAX_BPM, num));
}

/**
 * Validate a bars result from LLM.
 * Returns 2, 4, 8, or 16 if the LLM picked an allowed value; null otherwise.
 * Out-of-set values fall back to null so the caller's bar count wins.
 */
export function validateBarsResult(result: number | null | undefined): 2 | 4 | 8 | 16 | null {
  if (result === 2 || result === 4 || result === 8 || result === 16) {
    return result;
  }
  return null;
}

/**
 * Validate a genre result from LLM.
 * Returns null for empty, "null", "none", or invalid inputs.
 */
export function validateGenreResult(result: string | null): string | null {
  if (!result || typeof result !== 'string') {
    return null;
  }

  const trimmed = result.trim();
  const lowerTrimmed = trimmed.toLowerCase();

  if (lowerTrimmed === '' || lowerTrimmed === 'null' || lowerTrimmed === 'none') {
    return null;
  }

  // Truncate to 125 chars max
  return cutText(trimmed, 125);
}

// ============================================================================
// Random Fallback Generators (Exported for Unit Testing)
// ============================================================================

/**
 * Generate a random valid key when extraction fails.
 */
export function getRandomKey(): MusicalKey {
  return VALID_KEYS[Math.floor(Math.random() * VALID_KEYS.length)];
}

/**
 * Generate a random valid progression for the given mode.
 */
export function getRandomProgression(mode: KeyMode): string[] {
  // Pick a random style
  const styles = Object.keys(VALID_PROGRESSIONS);
  const style = styles[Math.floor(Math.random() * styles.length)];

  // Get progressions for this mode
  const progressions = VALID_PROGRESSIONS[style][mode] || VALID_PROGRESSIONS['pop'][mode];

  // Pick a random progression and split it
  const progression = progressions[Math.floor(Math.random() * progressions.length)];
  return progression.split('-');
}

/**
 * Generate a random BPM in a musically sensible range (80-130).
 */
export function getRandomBPM(): number {
  return Math.floor(Math.random() * 51) + 80; // 80-130
}

// ============================================================================
// JSON Schema Generation for Structured Output
// ============================================================================

/**
 * Convert Zod schema to JSON Schema for API request.
 * Note: Gemini's SDK has limitations:
 * - Doesn't support `type: ['string', 'null']` array format
 * - Doesn't support `additionalProperties: false`
 * We use `type: 'string'` and handle empty/null strings in validation.
 */
function zodToJsonSchema(): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      reasoning: {
        type: 'string',
        description: 'Brief explanation of parameter choices based on the description',
      },
      genre: {
        type: 'string',
        description: 'Primary musical genre extracted from description. Return empty string if unclear.',
      },
      key: {
        type: 'string',
        enum: getValidKeyStrings(),
        description: 'Musical key in format "X major" or "X minor"',
      },
      progression: {
        type: 'string',
        description: 'Hyphen-joined Roman numerals, exactly one chord per bar',
      },
      bpm: {
        type: 'integer',
        minimum: MIN_BPM,
        maximum: MAX_BPM,
        description: 'Tempo in beats per minute',
      },
      bars: {
        type: 'integer',
        enum: [2, 4, 8, 16],
        description: 'Bar count if the description explicitly specifies one (2, 4, 8, or 16). Omit when unspecified.',
      },
      time_signature: {
        type: 'string',
        enum: [...ALLOWED_TIME_SIGNATURES],
        description: 'Time signature "N/D" if the description names one. Omit when unspecified.',
      },
    },
    required: ['reasoning', 'genre', 'key', 'progression', 'bpm'],
    // Note: Gemini SDK doesn't support additionalProperties; `bars` and
    // `time_signature` are intentionally optional.
  };
}

// ============================================================================
// Consolidated LLM Extraction
// ============================================================================

/**
 * Build the system prompt with valid options embedded.
 *
 * When `siblingScenes` is non-empty, an extra "PROJECT CONTEXT" block is
 * appended so the LLM can choose a key that fits with the rest of the
 * project. We deliberately describe the siblings in prose rather than
 * encoding harmonic-relationship rules in TS — the model has its own
 * music-theory knowledge and the user's prompt always wins.
 */
export function buildSystemPrompt(
  targetBars: number,
  siblingScenes?: SiblingSceneContext[],
  meter: string = DEFAULT_TIME_SIGNATURE,
  askTimeSignature: boolean = false
): string {
  const validKeys = getValidKeyStrings();
  const majorVocab = getAllowedRomanVocabulary('major').join(', ');
  const minorVocab = getAllowedRomanVocabulary('minor').join(', ');
  const perBeat = perBeatChordPromptEnabled();

  // Meter-aware grammar teaching (Migration 078, P6). The 4/4 output is
  // byte-identical to the pinned legacy prompt: every generated example
  // degenerates to the historical literal at slotsPerBar = 4, and the extra
  // meter statement / time-signature section render only off the defaults.
  const meterParsed = tryParseTimeSignature(meter) ?? tryParseTimeSignature(DEFAULT_TIME_SIGNATURE)!;
  const slotsPerBar = meterParsed.slotsPerBar;
  const is44 = meterParsed.num === 4 && meterParsed.den === 4;
  /** Token on slot 1, token on the FINAL slot, holds between ("VI . . V7"). */
  const finalSlotCell = (a: string, b: string): string =>
    [a, ...Array<string>(slotsPerBar - 2).fill('.'), b].join(' ');
  /** Token on slot 1 + token mid-bar ("iv . V7 ."). */
  const halfBarCell = (a: string, b: string): string => {
    const out = Array<string>(slotsPerBar).fill('.');
    out[0] = a;
    out[Math.floor(slotsPerBar / 2)] = b;
    return out.join(' ');
  };
  const meterStatementLine = is44
    ? ''
    : `\n- The scene is in ${meter}: a bar has ${slotsPerBar} beat slots (grouped ${beatGrouping(meter).join('+')}).`;
  const timeSignatureSection = askTimeSignature
    ? `\n\nTIME SIGNATURE:
- Set "time_signature" choosing from: ${ALLOWED_TIME_SIGNATURES.join(', ')}.
- Default "4/4" unless the description implies a waltz/compound/odd meter — e.g. waltz→3/4, shuffle blues→12/8, jig→6/8.
- Still compose the progression cells exactly as instructed above.`
    : '';
  const timeSignatureFieldLine = askTimeSignature
    ? `\n  "time_signature": "N/D named by the description (see TIME SIGNATURE)",`
    : '';
  // Reference seeds must match the taught grammar — hyphen-joined examples
  // would prime the model back into the legacy format when the bar-grouped
  // grammar is active.
  const exampleSeeds = getAllProgressionStrings()
    .slice(0, 12)
    .map((seed) => (perBeat ? seed.replace(/-/g, ' | ') : seed))
    .join(', ');

  const hasSiblings = !!(siblingScenes && siblingScenes.length > 0);
  const projectContext = hasSiblings
    ? `\n\nPROJECT CONTEXT (other scenes already in this project):\n${
        siblingScenes
          .map((s) => `- "${s.name}" — ${s.key} ${s.mode}${s.genre ? ` (${s.genre})` : ''}${s.chords ? ` — ${s.chords}` : ''}`)
          .join('\n')
      }\n\nThese scenes are sections of ONE piece of music, so THIS new scene must sit in a key that is harmonically compatible with them. Prefer, in order: the SAME key; the relative major/minor (e.g. C major ↔ A minor); the parallel key (e.g. C major ↔ C minor); or a dominant/subdominant neighbour on the circle of fifths (e.g. C ↔ G, or C ↔ F). Only pick a more distant or contrasting key if the user's description explicitly asks for a dramatic bridge or drop.\nCHORDS: do NOT reuse a sibling's exact chord progression. Even in the same key, give this scene its own progression — different chords, substitutions, or order — so each section stays distinct.\nThe user's description always wins: if it names a key, use it. Otherwise choose the compatible key that best fits the requested mood.`
    : '';

  const progressionFieldLine = perBeat
    ? `"progression": "bar-by-bar progression: EXACTLY ${targetBars} bar-cells separated by | (see PROGRESSION FORMAT)",`
    : `"progression": "Roman-numeral progression, EXACTLY ${targetBars} chords joined by hyphens",`;

  const progressionLengthSection = perBeat
    ? `PROGRESSION FORMAT & LENGTH — CRITICAL:
- The scene is ${targetBars} bars long. Write EXACTLY ${targetBars} bar-cells separated by " | " — one cell per bar. Count the cells before responding: ${targetBars} cells, ${targetBars - 1} pipe separators.${meterStatementLine}
- Each bar-cell is EITHER one Roman numeral (that chord holds for the whole bar) OR exactly ${slotsPerBar} space-separated beat slots, where "." means "keep the previous chord sounding on this beat".
- Example cell shapes: "i" (whole bar) · "${finalSlotCell('VI', 'V7')}" (VI on beats 1-${slotsPerBar - 1}, V7 on beat ${slotsPerBar}) · "${halfBarCell('iv', 'V7')}" (half-bar each).
- Example 4-bar progression: "i | ${finalSlotCell('VI', 'V7')} | i | ${halfBarCell('iv', 'V7')}"
- The first slot of bar 1 must be a chord, never ".". Use "|" ONLY between bars.
- Do NOT output a short loop and rely on it repeating. Compose all ${targetBars} bars with real harmonic movement.`
    : `PROGRESSION LENGTH — CRITICAL:
- The scene is ${targetBars} bars long. Compose EXACTLY ${targetBars} chords: ONE CHORD PER BAR.
- Output a single hyphen-joined string of ${targetBars} chords (${targetBars} tokens).
- Do NOT output a short 4-chord loop and rely on it repeating. Compose all ${targetBars} bars with real harmonic movement.`;

  // 4/4 keeps the historical "beat 3 or 4" / "beat-4 push" wording; other
  // meters phrase the push against the FINAL SLOT (whatever the numerator).
  const popPushPhrase = is44
    ? 'a new chord on beat 3 or 4 of a phrase-ending bar'
    : 'a new chord on the final slot of a phrase-ending bar';
  const cadencePushPhrase = is44 ? 'a beat-4 push' : 'a final-slot push';
  const harmonicRhythmSection = perBeat
    ? `

HARMONIC RHYTHM (how often chords change):
- DEFAULT: one chord per bar — a single Roman numeral per cell. When in doubt, stay at one chord per bar.
- Subdividing a bar is PERMISSION, not a requirement. Use it only where the genre idiom or the user's words call for it, and keep subdivided bars a MINORITY of the progression.
- Genre guidance:
  * Static electronic (techno, house, minimal, dubstep, psytrance, industrial): hold ONE chord for 1-2 bars (repeat the same numeral in consecutive cells). Mid-bar changes are rare here — usually none at all.
  * Pop / rock / punk / folk / country: one chord per bar; at most an occasional push — ${popPushPhrase} (e.g. "${finalSlotCell('IV', 'V')}").
  * Funk / R&B / neo-soul / jazz / gospel / bossa / soul / disco / lofi: two chords per bar is idiomatic and welcome ("${halfBarCell('IIm7', 'V7')}"); use full ${slotsPerBar}-chords-in-a-bar cells sparingly — turnarounds and walk-ups only.
  * Drum & bass / ambient / cinematic / ballads: slow harmonic rhythm — hold chords for 1-2 bars.
- CADENCES: the tension in the final 1-2 bars may use ${cadencePushPhrase} (e.g. final cell "${finalSlotCell('iv', 'V7')}") so the dominant lands just before the loop restarts.
- THE USER'S WORDS ALWAYS WIN: if the description says anything about chord-change speed or placement — "a chord change every two beats", "hits on beat 4", "one chord the whole time", "busy jazz changes" — follow it exactly, even against the genre guidance above.`
    : '';

  const cadencePushSentence = perBeat
    ? ` A ${is44 ? 'beat-4' : 'final-slot'} push into the dominant in the final cell is a good way to do this.`
    : '';

  return `You are a music theory engine. Analyze the user's description and COMPOSE a chord progression.

RESPOND WITH VALID JSON in this exact format:
{
  "reasoning": "Brief explanation of your choices",
  "genre": "extracted genre or empty string if unclear",
  "key": "X major" or "X minor",
  ${progressionFieldLine}
  "bpm": integer between 60-180${timeSignatureFieldLine}
}

VALID KEYS (you MUST use one of these exactly):
${validKeys.join(', ')}

${progressionLengthSection}${timeSignatureSection}

ALLOWED CHORD VOCABULARY (use ONLY these Roman numerals — they are relative to the chosen key, so they stay IN KEY):
- If the key is MAJOR: ${majorVocab}
- If the key is MINOR: ${minorVocab}
Lowercase = minor/diminished degree; uppercase = major/dominant. Use suffixes (Maj7, m7, 7, 9, m9, m7b5) only as shown. Do NOT invent chords outside this list, do NOT use secondary dominants or slash chords, and do NOT modulate to another key.${harmonicRhythmSection}

HARMONIC MOVEMENT & TENSION (this is the point of the task):
1. ESTABLISH the tonic in bar 1 (I in major, i in minor) so the key is clear.
2. CREATE MOTION across ALL ${targetBars} bars — vary the chords using pre-dominants (ii, IV/iv), submediants (vi/VI) and tasteful borrowed colour from the list. Do not just repeat one 4-bar cell to fill the scene.
3. BUILD TENSION in the FINAL 1-2 bars before the loop restarts: land on the dominant (V or V7) or a pre-dominant → dominant move (iv → V, ii → V7) so the progression PULLS back to bar 1's tonic when the loop repeats. For a looping scene, do NOT end on the tonic — end poised to resolve.${cadencePushSentence}
4. Keep it idiomatic to the genre/mood. Longer scenes (8, 16 bars) should feel like a developing phrase, not a static vamp — unless the description explicitly asks for a drone/minimal/static feel.

ANALYSIS PROCESS:
1. IDENTIFY the mood, style, and any explicit BPM.
2. EXTRACT or INFER the genre.
3. SELECT a Key. ${hasSiblings
    ? 'The scenes in PROJECT CONTEXT (below) are sections of ONE song, so the key MUST be harmonically compatible with them — same / relative / parallel / dominant-or-subdominant. Do NOT pick a distant or random key for the sake of variety. Within the compatible options, lean to the minor side for dark/sad and the major side for bright/uplifting. Only depart from a compatible key if the description explicitly asks for a dramatic bridge/drop or names a different key.'
    : 'Match the mood/genre, and vary your choice — explore the full range of valid keys. Dark/sad → minor; bright/uplifting → major; any genre can use any key.'}
4. COMPOSE the ${targetBars}-chord progression per the rules above, using ONLY the allowed vocabulary for the chosen mode.
5. DETERMINE BPM:
   - If explicit BPM mentioned (e.g., "at 75bpm") → use that exact value.
   - "slow", "chill", "laid-back", "ballad" → 65-80
   - "medium", "moderate", "groove" → 90-110
   - "upbeat", "energetic", "dance" → 115-135
   - "fast", "intense", "banger" → 140-180
   - Vary within the sensible range — don't always pick the same number.

Reference progression shapes (for STYLE only — these are 4-bar seeds; do NOT copy them, and you MUST output ${targetBars} chords): ${exampleSeeds}

IMPORTANT: Ensure semantic coherence - the genre should influence both key selection and progression choice.
IMPORTANT: ${perBeat
    ? `The "progression" field MUST contain EXACTLY ${targetBars} bar-cells separated by " | " — count the cells before responding.`
    : `The "progression" field MUST contain EXACTLY ${targetBars} hyphen-separated chords — count them before responding.`}
IMPORTANT: ${hasSiblings
    ? 'Keep this scene musically fresh by varying the PROGRESSION and BPM — but keep the KEY compatible with the rest of the project (do NOT change keys just for variety).'
    : 'Every response MUST be unique. Do NOT return the same key, progression, and BPM combination repeatedly for similar prompts. Surprise the user with creative variety.'}${projectContext}`;
}

// Note: Gemini's response_format support is broken - it returns empty content
// We rely on the system prompt to request JSON output instead

/**
 * Extract musical parameters from a natural language description.
 *
 * Uses a single consolidated LLM call with structured output for:
 * - Semantic coherence (genre → key → progression)
 * - Reduced API calls (1 instead of 4)
 * - Simplified debugging (single response with reasoning)
 *
 * Uses random fallbacks for any extraction that fails validation.
 */
/**
 * Stronger follow-up message sent when the first answer was unacceptable —
 * either too few bars OR too many out-of-key chords. Pins the already-chosen key
 * so the re-composed progression stays in the same mode (we keep the first
 * call's key/bpm/genre and swap in only the improved progression).
 */
function buildProgressionRetryMessage(
  targetBars: number,
  key: MusicalKey,
  meter: string = DEFAULT_TIME_SIGNATURE
): string {
  const slotsPerBar = tryParseTimeSignature(meter)?.slotsPerBar ?? 4;
  if (perBeatChordPromptEnabled()) {
    return [
      `Your previous "progression" did not meet the requirements.`,
      `Re-output the SAME JSON object, but the "progression" field MUST contain EXACTLY ${targetBars} bar-cells separated by " | " — one cell per bar, in ${key.tonic} ${key.mode}.`,
      `A cell is ONE Roman numeral (whole bar) or exactly ${slotsPerBar} space-separated beat slots where "." holds the previous chord.`,
      `Stay IN KEY: use ONLY the allowed in-key Roman numerals. A few borrowed colour chords (bVII, bVI, bII) are fine, but MOST chords must be diatonic.`,
      `Do NOT return a short loop and rely on repetition. Compose all ${targetBars} bars with real harmonic movement. Count the cells before responding: ${targetBars} cells, ${targetBars - 1} pipes.`,
    ].join(' ');
  }
  return [
    `Your previous "progression" did not meet the requirements.`,
    `Re-output the SAME JSON object, but the "progression" field MUST contain EXACTLY ${targetBars} hyphen-separated Roman-numeral chords — ONE CHORD PER BAR, in ${key.tonic} ${key.mode}.`,
    `Stay IN KEY: use ONLY the allowed in-key Roman numerals. A few borrowed colour chords (bVII, bVI, bII) are fine, but MOST chords must be diatonic.`,
    `Do NOT return a short loop and rely on repetition. Compose all ${targetBars} bars with real harmonic movement. Count them before responding.`,
  ].join(' ');
}

export async function extractFromDescription(
  description: string,
  targetBars: number,
  siblingScenes?: SiblingSceneContext[],
  opts?: {
    /**
     * The caller's (scene's) meter — parameterizes the grammar teaching and
     * the slot-count repair. Default '4/4' (byte-identical legacy prompt).
     */
    meter?: string;
    /**
     * Ask the LLM for the structured `time_signature` field. The caller sets
     * this from the promptMentionsTimeSignature GATE (the regex is the
     * PERMISSION, the field is the VALUE — meters are never regex-parsed
     * from prose). Off by default so meter-silent prompts stay byte-identical.
     */
    extractTimeSignature?: boolean;
  }
): Promise<ExtractionResult> {
  const meter = tryParseTimeSignature(opts?.meter ?? '') ? (opts!.meter as string) : DEFAULT_TIME_SIGNATURE;
  const askTimeSignature = opts?.extractTimeSignature === true;
  console.log('[ContractExtractor] Input:', {
    description,
    targetBars,
    siblingCount: siblingScenes?.length ?? 0,
    ...(meter !== DEFAULT_TIME_SIGNATURE || askTimeSignature
      ? { meter, askTimeSignature }
      : {}),
  });

  // Initialize extracted values for audit trail
  let rawJson: string | null = null;
  let extractedReasoning: string | null = null;
  let extractedKey: string | null = null;
  let extractedProgression: string | null = null;
  let extractedBpm: string | null = null;
  let extractedGenre: string | null = null;
  let extractedBars: number | null = null;
  let extractedTimeSignature: string | null = null;

  // Track fallbacks
  const fallbacks = {
    key: false,
    progression: false,
    bpm: false,
  };

  // Initialize with fallback values
  let key: MusicalKey = getRandomKey();
  let progression: string[] = getRandomProgression(key.mode);
  let bpm: number = getRandomBPM();
  let genre: string | null = null;
  let bars: 2 | 4 | 8 | 16 | null = null;
  let timeSignature: string | null = null;
  // Number of chords the LLM actually returned (pre length-repair). Drives the
  // reject-&-reprompt decision below; 0 means no usable progression was parsed.
  let rawProgressionTokenCount = 0;

  try {
    console.log('[ContractExtractor] Calling Gemini with json_object format');

    const userMessage = `Extract musical parameters for: "${description}"`;

    const response = await geminiChatCompletion({
      model: GEMINI_MODELS.BEST,
      messages: [
        { role: 'system', content: buildSystemPrompt(targetBars, siblingScenes, meter, askTimeSignature) },
        { role: 'user', content: userMessage },
      ],
      temperature: 1.0,
      // Gemini 3 uses internal thinking which consumes tokens - need higher limit
      max_tokens: 8192,
      // Note: response_format causes Gemini to return empty content, so we don't use it
    }, { timeout_ms: 60_000 }); // 60s timeout — this is a simple JSON extraction, not MIDI generation

    console.log('[ContractExtractor] Full response:', JSON.stringify(response, null, 2));
    const content = response.choices[0]?.message?.content?.trim() ?? null;
    rawJson = content;
    console.log('[ContractExtractor] Extracted content:', content);

    if (content) {
      console.log('[ContractExtractor] Raw response:', { content });

      // Strip markdown code blocks if present (Gemini 3 wraps JSON in ```json ... ```)
      let jsonContent = content;
      const codeBlockMatch = content.match(/```(?:json)?\s*([\s\S]*?)```/);
      if (codeBlockMatch) {
        jsonContent = codeBlockMatch[1].trim();
        console.log('[ContractExtractor] Stripped markdown, extracted JSON:', jsonContent);
      }

      // Parse JSON response
      const parsed: unknown = JSON.parse(jsonContent);

      // Validate with Zod
      const validated = MusicalParametersSchema.safeParse(parsed);

      if (validated.success) {
        const data = validated.data;

        extractedReasoning = data.reasoning;
        extractedKey = data.key;
        extractedProgression = data.progression;
        extractedBpm = String(data.bpm);
        extractedGenre = data.genre;
        extractedBars = data.bars ?? null;
        extractedTimeSignature = data.time_signature ?? null;

        console.log('[ContractExtractor] Validated response:', {
          reasoning: data.reasoning,
          genre: data.genre,
          key: data.key,
          progression: data.progression,
          bpm: data.bpm,
          bars: data.bars ?? null,
          time_signature: data.time_signature ?? null,
        });

        // Validate and apply key
        const validatedKey = validateKeyResult(data.key);
        if (validatedKey) {
          key = validatedKey;
        } else {
          console.log('[ContractExtractor] Fallback used:', { field: 'key', reason: 'validation failed' });
          fallbacks.key = true;
        }

        // Record how many BARS the LLM actually composed (grammar cells; for a
        // legacy hyphen answer this equals the old token count), BEFORE
        // length-repair tiles/trims it — this is what tells us whether it
        // under-delivered. Subdividing a bar does NOT change this count.
        rawProgressionTokenCount = countProgressionCells(data.progression);

        // Validate and apply progression (per-token, in-key, sized to targetBars).
        // Runs after key validation so key.mode is correct for the vocabulary.
        const validatedProgression = validateProgressionResult(data.progression, key.mode, targetBars, meter);
        if (validatedProgression) {
          progression = validatedProgression;
        } else {
          console.log('[ContractExtractor] Fallback used:', { field: 'progression', reason: 'validation failed' });
          progression = getRandomProgression(key.mode);
          fallbacks.progression = true;
        }

        // Apply BPM (already validated by Zod to be 60-180)
        bpm = data.bpm;

        // Apply genre
        genre = validateGenreResult(data.genre);

        // Apply bars (null when LLM omitted or returned an out-of-set value)
        bars = validateBarsResult(data.bars);

        // Apply time_signature only when it was REQUESTED (the gate) and the
        // value is on the curated allowlist. Off-list values fall through
        // null here and get the one-shot retry below.
        if (askTimeSignature && data.time_signature && isAllowedTimeSignature(data.time_signature)) {
          timeSignature = data.time_signature;
        }

      } else {
        console.error('[ContractExtractor] Zod validation failed:', validated.error.issues);
        fallbacks.key = true;
        fallbacks.progression = true;
        fallbacks.bpm = true;
      }
    } else {
      console.log('[ContractExtractor] Empty response from LLM');
      fallbacks.key = true;
      fallbacks.progression = true;
      fallbacks.bpm = true;
    }

  } catch (error) {
    console.error('[ContractExtractor] Extraction failed:', error);

    // Re-throw timeout/abort errors so the caller can show a user-facing error
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ContractTimeout('Making the chords took too long. The AI service may be slow — please try again.');
    }

    // Somebody has to sign in, or the quota is used up: said to the user, not hidden behind made-up chords.
    if (refusalOf(error)) throw error;

    fallbacks.key = true;
    fallbacks.progression = true;
    fallbacks.bpm = true;
  }

  // Reject-&-reprompt: regenerate ONCE when the first progression is
  // unacceptable — either it under-delivered the bar count (a short loop
  // expecting to tile) OR too many chords fell out of key (R4). We trigger ONLY
  // on a structurally-valid first answer — never on errors/empties (already
  // fallbacks above; retrying would waste a call). Bar-count under-delivery only
  // matters for >= 8-bar scenes (short scenes are cheap to pad and may be
  // intentional vamps); out-of-key conformance matters at any length. Token
  // count is used (not distinct count) so a deliberately repetitive answer like
  // "i-i-i-i" is accepted, not re-prompted.
  const outOfKeyCount = !fallbacks.progression && extractedProgression
    ? countOutOfKeyTokens(extractedProgression, key.mode)
    : 0;
  // "A few borrowed chords" are fine (they're in-vocabulary, so not counted
  // above); > 2 TRULY out-of-key chords means the model left the key → regenerate
  // rather than tonic-repairing the mess into an all-tonic drone.
  const tooManyOutOfKey = outOfKeyCount > 2;
  const tooFewBars = targetBars >= 8 && rawProgressionTokenCount < targetBars;

  const shouldRetry =
    !fallbacks.progression &&
    rawProgressionTokenCount > 0 &&
    (tooFewBars || tooManyOutOfKey);

  if (shouldRetry) {
    const reason = tooFewBars
      ? `under-delivered bars (${rawProgressionTokenCount}/${targetBars})`
      : `too many out-of-key chords (${outOfKeyCount})`;
    try {
      console.log(`[ContractExtractor] Progression ${reason}; re-prompting once`);
      const retryResponse = await geminiChatCompletion(
        {
          model: GEMINI_MODELS.BEST,
          messages: [
            { role: 'system', content: buildSystemPrompt(targetBars, siblingScenes, meter, askTimeSignature) },
            { role: 'user', content: `Extract musical parameters for: "${description}"` },
            { role: 'assistant', content: extractedProgression ?? '' },
            { role: 'user', content: buildProgressionRetryMessage(targetBars, key, meter) },
          ],
          temperature: 1.0,
          max_tokens: 8192,
        },
        { timeout_ms: 60_000 }
      );

      const retryContent = retryResponse.choices[0]?.message?.content?.trim() ?? null;
      if (retryContent) {
        let retryJson = retryContent;
        const retryCodeBlock = retryContent.match(/```(?:json)?\s*([\s\S]*?)```/);
        if (retryCodeBlock) {
          retryJson = retryCodeBlock[1].trim();
        }
        const retryParsed: unknown = JSON.parse(retryJson);
        const retryValidated = MusicalParametersSchema.safeParse(retryParsed);
        if (retryValidated.success) {
          const retryData = retryValidated.data;
          const retryTokenCount = countProgressionCells(retryData.progression);
          const retryOutOfKey = countOutOfKeyTokens(retryData.progression, key.mode);
          // Adopt the retry only if it's genuinely BETTER. "Badness" = how far the
          // bar count is from target + the out-of-key chord count. Keep the first
          // call's key/bpm/genre (the retry was pinned to the same key) and swap
          // in only the improved progression, validated in-key.
          const firstBadness = Math.abs(rawProgressionTokenCount - targetBars) + outOfKeyCount;
          const retryBadness = Math.abs(retryTokenCount - targetBars) + retryOutOfKey;
          if (retryBadness < firstBadness) {
            const retryProgression = validateProgressionResult(retryData.progression, key.mode, targetBars, meter);
            if (retryProgression) {
              progression = retryProgression;
              extractedProgression = retryData.progression;
              console.log(
                `[ContractExtractor] Retry adopted (badness ${firstBadness}→${retryBadness}; ${retryTokenCount}/${targetBars} bars, ${retryOutOfKey} out-of-key)`
              );
            }
          } else {
            console.log(
              `[ContractExtractor] Retry not better (badness ${firstBadness}→${retryBadness}); keeping first answer`
            );
          }
        }
      }
    } catch (retryError) {
      // A failed re-prompt must NEVER break the primary path — keep the first
      // answer (length-repaired) and carry on.
      console.warn(
        '[ContractExtractor] Re-prompt failed; keeping first answer:',
        retryError instanceof Error ? retryError.message : retryError
      );
    }
  }

  // Time-signature reject-&-reprompt (mirrors the progression retry): fires
  // ONLY when the field was requested (the gate) AND the model returned a
  // value OUTSIDE the curated allowlist. One retry naming the valid values;
  // still invalid → fall back to '4/4' (reported as null so the CALLER's
  // meter stays authoritative — never force an arbitrary flip) + warning.
  if (askTimeSignature && extractedTimeSignature !== null && timeSignature === null) {
    try {
      console.log(
        `[ContractExtractor] time_signature '${extractedTimeSignature}' not allowed; re-prompting once`
      );
      const tsRetryMessage = [
        `Your previous "time_signature" value ("${extractedTimeSignature}") is not supported.`,
        `Re-output the SAME JSON object with "time_signature" chosen EXACTLY from: ${ALLOWED_TIME_SIGNATURES.join(', ')}.`,
        `Default "4/4" unless the description implies a waltz/compound/odd meter. Keep every other field unchanged.`,
      ].join(' ');
      const tsRetryResponse = await geminiChatCompletion(
        {
          model: GEMINI_MODELS.BEST,
          messages: [
            { role: 'system', content: buildSystemPrompt(targetBars, siblingScenes, meter, askTimeSignature) },
            { role: 'user', content: `Extract musical parameters for: "${description}"` },
            { role: 'assistant', content: extractedTimeSignature },
            { role: 'user', content: tsRetryMessage },
          ],
          temperature: 1.0,
          max_tokens: 8192,
        },
        { timeout_ms: 60_000 }
      );
      const tsRetryContent = tsRetryResponse.choices[0]?.message?.content?.trim() ?? null;
      if (tsRetryContent) {
        let tsRetryJson = tsRetryContent;
        const tsRetryCodeBlock = tsRetryContent.match(/```(?:json)?\s*([\s\S]*?)```/);
        if (tsRetryCodeBlock) {
          tsRetryJson = tsRetryCodeBlock[1].trim();
        }
        const tsRetryParsed: unknown = JSON.parse(tsRetryJson);
        const tsRetryValidated = MusicalParametersSchema.safeParse(tsRetryParsed);
        const retryTs = tsRetryValidated.success ? tsRetryValidated.data.time_signature ?? null : null;
        if (retryTs && isAllowedTimeSignature(retryTs)) {
          timeSignature = retryTs;
          extractedTimeSignature = retryTs;
          console.log(`[ContractExtractor] time_signature retry adopted: ${retryTs}`);
        }
      }
    } catch (tsRetryError) {
      console.warn(
        '[ContractExtractor] time_signature re-prompt failed; falling back:',
        tsRetryError instanceof Error ? tsRetryError.message : tsRetryError
      );
    }
    if (timeSignature === null) {
      console.warn(
        `[ContractExtractor] Unsupported time_signature '${extractedTimeSignature}' after retry; falling back to '4/4' (caller meter wins)`
      );
    }
  }

  const result: ExtractionResult = {
    key,
    progression,
    bpm,
    genre,
    bars,
    timeSignature,
    extracted: {
      key: extractedKey,
      progression: extractedProgression,
      bpm: extractedBpm,
      genre: extractedGenre,
      bars: extractedBars,
      time_signature: extractedTimeSignature,
      reasoning: extractedReasoning,
      rawJson,
    },
    fallbacks,
  };

  console.log('[ContractExtractor] Final result:', {
    key: `${result.key.tonic} ${result.key.mode}`,
    progression: result.progression.join('-'),
    bpm: result.bpm,
    genre: result.genre,
    bars: result.bars,
    timeSignature: result.timeSignature,
    fallbacks: result.fallbacks,
    reasoning: result.extracted.reasoning,
  });

  return result;
}

// ============================================================================
// Transition contract extraction (transition-as-scene, Migration 073)
// ============================================================================
//
// A transition/bridge scene modulates FROM one scene's key TO another's. Unlike
// a normal scene contract — which is composed in a single key using key-relative
// Roman numerals — a transition needs chromatic freedom (pivot chords, secondary
// dominants, chromatic mediants) to smoothly leave the source key and arrive in
// the target key. Roman numerals against a single tonic can't express that, so
// the LLM emits CONCRETE "root:quality" chords directly. We validate them
// structurally and force the final bar to the target tonic so the bridge always
// lands home.

/**
 * Allowed concrete chord qualities. This is the SAME vocabulary romanToChord
 * produces (the values of MAJOR/MINOR_CHORD_QUALITIES), so transition chords are
 * indistinguishable from scene chords everywhere downstream (ChordProgressionBar,
 * MIDI generation, etc.).
 */
export const TRANSITION_CHORD_QUALITIES: ReadonlySet<string> = new Set([
  'maj', 'min', '7', 'maj7', 'm7', 'm9', '9', 'dim', 'aug', 'm7b5',
]);

/**
 * Map common LLM quality spellings onto the allowed vocabulary. Anything not
 * resolvable here falls back to 'maj' (a safe, always-renderable triad).
 */
const CHORD_QUALITY_SYNONYMS: Record<string, string> = {
  '': 'maj', major: 'maj', maj: 'maj', m: 'min', minor: 'min', min: 'min',
  '-': 'min',
  dom7: '7', dominant7: '7', '7': '7',
  major7: 'maj7', maj7: 'maj7', m7: 'm7', minor7: 'm7', min7: 'm7', '-7': 'm7',
  minor9: 'm9', min9: 'm9', m9: 'm9',
  dom9: '9', dominant9: '9', '9': '9',
  // No maj9/sus/6/add in the vocabulary — fold to the nearest renderable chord.
  maj9: 'maj7', major9: 'maj7',
  sus: 'maj', sus2: 'maj', sus4: 'maj', add9: 'maj', '6': 'maj', m6: 'min',
  diminished: 'dim', dim: 'dim', o: 'dim',
  augmented: 'aug', aug: 'aug', '+': 'aug',
  halfdim: 'm7b5', halfdiminished: 'm7b5', m7b5: 'm7b5', 'ø': 'm7b5', 'ø7': 'm7b5',
};

const TRANSITION_NOTE_RE = /^[A-G](#|b)?$/;

/** Normalize a raw root token to a canonical note name, or null if not a note. */
function normalizeChordRoot(raw: string): string | null {
  if (!raw) return null;
  const t = raw.trim().replace(/♯/g, '#').replace(/♭/g, 'b');
  if (t.length === 0) return null;
  // Capitalize the letter, preserve accidental (# stays, any B → flat b).
  const root = t[0].toUpperCase() + t.slice(1).replace(/B/g, 'b');
  return TRANSITION_NOTE_RE.test(root) ? root : null;
}

/** Normalize a raw quality token onto the allowed vocabulary (default 'maj'). */
function normalizeChordQuality(raw: string): string {
  const t = (raw ?? '').trim();
  if (TRANSITION_CHORD_QUALITIES.has(t)) return t;
  return CHORD_QUALITY_SYNONYMS[t] ?? CHORD_QUALITY_SYNONYMS[t.toLowerCase()] ?? 'maj';
}

/**
 * Parse a concrete chord token into { root, quality }. Accepts the canonical
 * "C:maj7" form as well as colon-less forms ("Am", "Cmaj7", "F#m7"). Returns
 * null only when the ROOT isn't a valid note name — an unknown quality is
 * repaired to a renderable one rather than rejecting the chord.
 */
export function parseTransitionChordToken(raw: string): { root: string; quality: string } | null {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  let rootRaw: string;
  let qualRaw: string;
  if (s.includes(':')) {
    const idx = s.indexOf(':');
    rootRaw = s.slice(0, idx);
    qualRaw = s.slice(idx + 1);
  } else {
    const m = s.match(/^([A-Ga-g][#b♯♭]?)(.*)$/);
    if (!m) return null;
    rootRaw = m[1];
    qualRaw = m[2];
  }
  const root = normalizeChordRoot(rootRaw);
  if (!root) return null;
  return { root, quality: normalizeChordQuality(qualRaw) };
}

/**
 * Loose key shape for transition generation. Tonic is a plain note string (the
 * source/target scene keys aren't constrained to the NoteTonic enum), mode is
 * major/minor. Structurally assignable to circle-of-fifths' `Key`.
 */
export interface TransitionKey {
  tonic: string;
  mode: 'major' | 'minor';
}

/** Result of extracting a transition progression: one bar-cell per bar. */
export interface TransitionExtractionResult {
  /**
   * One BAR-CELL per bar (length === bars). A cell is either a single
   * concrete "root:quality" chord (holds the whole bar) or 4 space-separated
   * beat slots where "." holds the previous chord — e.g. "G:7 . D:7 .".
   */
  chordsPerBar: string[];
  /** Raw LLM chords (space-joined) for audit. */
  raw: string | null;
}

/**
 * Zod schema for the transition LLM response — a reasoning string plus an array
 * of concrete chord tokens.
 */
const TransitionProgressionSchema = z.object({
  reasoning: z.string(),
  chords: z.array(z.string().min(1)).min(1),
});

/**
 * System prompt for transition contract generation. States BOTH keys, asks for
 * concrete chords, and tunes how much chromaticism to invite based on how far
 * apart the keys are.
 */
export function buildTransitionSystemPrompt(
  fromKey: TransitionKey,
  toKey: TransitionKey,
  bars: number,
  relationship: string,
  meter: string = DEFAULT_TIME_SIGNATURE
): string {
  const fromStr = `${fromKey.tonic} ${fromKey.mode}`;
  const toStr = `${toKey.tonic} ${toKey.mode}`;
  const qualities = [...TRANSITION_CHORD_QUALITIES].join(', ');

  // Meter-aware slot teaching (Migration 078, P6): every generated fragment
  // degenerates to the pinned legacy literal at 4/4 (slotsPerBar 4, k 2).
  const meterParsed = tryParseTimeSignature(meter) ?? tryParseTimeSignature(DEFAULT_TIME_SIGNATURE)!;
  const slotsPerBar = meterParsed.slotsPerBar;
  const is44 = meterParsed.num === 4 && meterParsed.den === 4;
  const k = finalCadenceSlotCount(tryParseTimeSignature(meter) ? meter : DEFAULT_TIME_SIGNATURE);
  const mid = Math.floor(slotsPerBar / 2);
  const halfCell = ((): string => {
    const out = Array<string>(slotsPerBar).fill('.');
    out[0] = 'G:7';
    out[mid] = 'D:7';
    return out.join(' ');
  })();
  const halfCellLabel = `G:7 on beats 1-${mid}, D:7 on beats ${mid + 1}-${slotsPerBar}`;
  const pushPhrase = is44 ? 'onto beat 3 or 4' : 'onto the final slot';
  const enforcedRange =
    k >= slotsPerBar
      ? 'the whole final bar'
      : slotsPerBar - k + 1 === slotsPerBar
        ? `beat ${slotsPerBar}`
        : `beats ${slotsPerBar - k + 1}-${slotsPerBar}`;
  const meterNote = is44 ? '' : ` The transition is in ${meter} — a bar has ${slotsPerBar} beat slots.`;

  const close = relationship === 'same' || relationship === 'relative' || relationship === 'parallel';
  const looseness = close
    ? `The two keys are closely related (${relationship}). Stay mostly diatonic to ${toStr}; one or two pivot or borrowed chords are plenty to make the seam feel intentional.`
    : `The two keys are ${relationship === 'near' ? 'a step apart' : 'harmonically distant'} (${relationship}). Use pivot chords, secondary dominants (a "ROOT:7" whose root is a fifth above the chord it leads to), and chromatic mediants to modulate smoothly. A bridge between keys this far apart SHOULD wander chromatically before it lands.`;

  return `You are a music-theory engine composing a TRANSITION — a short harmonic BRIDGE that connects two sections of one piece of music.

The bridge begins in the OUTGOING key (${fromStr}) and must MODULATE so it lands firmly in the INCOMING key (${toStr}). ${toStr} is the destination: the next section is in ${toStr}, so the bridge has to arrive there convincingly.

RESPOND WITH VALID JSON in this exact format:
{
  "reasoning": "Brief explanation of how the bridge modulates from ${fromStr} to ${toStr}",
  "chords": ["ROOT:quality", "ROOT:quality", ... exactly ${bars} chords]
}

CHORD FORMAT:
- Each chord is "ROOT:quality". ROOT is any of the 12 notes (C, C#, Db, D, ... — sharps or flats are both fine). quality is ONE of: ${qualities}.
- Examples: "C:maj", "A:min", "G:7", "Eb:maj7", "F#:m7", "D:dim".
- Do NOT use any quality outside that list. No slash chords, no inversions.${perBeatChordPromptEnabled()
    ? `
- Each array element is ONE BAR — normally a single chord. To change chords mid-bar, write ${slotsPerBar} space-separated beat slots where "." holds the previous chord, e.g. "${halfCell}" (${halfCellLabel}). Save mid-bar changes for near the arrival: the second-to-last bar may push the dominant ${pushPhrase}. The FINAL bar must land on the ${toStr} tonic — at minimum ${enforcedRange} (they will be enforced); a single whole-bar tonic is the safe choice.${meterNote}`
    : ''}

LENGTH — CRITICAL: ${perBeatChordPromptEnabled()
    ? `compose EXACTLY ${bars} array elements, ONE ELEMENT PER BAR. Count them before responding.`
    : `compose EXACTLY ${bars} chords, ONE CHORD PER BAR. Count them before responding.`}

HOW TO BUILD THE BRIDGE:
1. START near ${fromStr}: bar 1 should sound like it belongs to the outgoing key (its tonic, or another ${fromStr} chord).
2. MODULATE through the middle bars. ${looseness}
3. LAND in ${toStr}: the FINAL bar must be the ${toStr} tonic so the bridge resolves home. Aim the second-to-last bar at it (e.g. the dominant "ROOT:7" a fifth above ${toKey.tonic}, or a pre-dominant) so the arrival feels earned.
4. This is NOT a looping vamp — it plays once and hands off to the ${toStr} section. Resolve; do not leave it hanging on tension.

Unlike a normal scene contract, you ARE encouraged to leave the home key in the middle — secondary dominants and chromatic pivots are the whole point of a good transition. Just make sure it lands in ${toStr}.`;
}

/**
 * Extract a transition chord progression via the LLM.
 *
 * Throws on auth ("please log in") and timeout errors so the caller can surface
 * them; throws a generic error on empty/unparseable responses so the caller can
 * substitute a deterministic fallback. On success returns exactly `bars`
 * concrete chords, with the final bar forced to the target tonic.
 */
export async function extractTransitionProgression(
  fromKey: TransitionKey,
  toKey: TransitionKey,
  bars: number,
  relationship: string,
  meter: string = DEFAULT_TIME_SIGNATURE
): Promise<TransitionExtractionResult> {
  const toTonic = `${toKey.tonic}:${toKey.mode === 'minor' ? 'min' : 'maj'}`;
  // Migration 078: the transition is authored in the TARGET scene's meter.
  // Default '4/4' keeps every legacy call byte-identical.
  const meterParsed = tryParseTimeSignature(meter) ?? tryParseTimeSignature(DEFAULT_TIME_SIGNATURE)!;
  const effectiveMeter = tryParseTimeSignature(meter) ? meter : DEFAULT_TIME_SIGNATURE;
  const slotsPerBar = meterParsed.slotsPerBar;
  const grouping = meterParsed.grouping;

  let response;
  try {
    response = await geminiChatCompletion(
      {
        model: GEMINI_MODELS.BEST,
        messages: [
          { role: 'system', content: buildTransitionSystemPrompt(fromKey, toKey, bars, relationship, effectiveMeter) },
          {
            role: 'user',
            content: `Compose the ${bars}-bar transition from ${fromKey.tonic} ${fromKey.mode} to ${toKey.tonic} ${toKey.mode}.`,
          },
        ],
        temperature: 1.0,
        max_tokens: 8192,
      },
      { timeout_ms: 60_000 }
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ContractTimeout('Making the chords of the transition took too long. The AI service may be slow — please try again.');
    }
    throw error; // a refusal keeps its code
  }

  const content = response.choices[0]?.message?.content?.trim() ?? null;
  if (!content) {
    throw new Error('Transition contract LLM returned empty content');
  }

  let jsonContent = content;
  const codeBlock = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (codeBlock) {
    jsonContent = codeBlock[1].trim();
  }

  const parsed: unknown = JSON.parse(jsonContent);
  const validated = TransitionProgressionSchema.safeParse(parsed);
  if (!validated.success) {
    throw new Error(`Transition contract failed schema validation: ${validated.error.message}`);
  }

  // Parse + repair each BAR element. An element is normally one chord, but the
  // bar-grouped grammar allows 4 space-separated beat slots ("." = hold the
  // previous chord). Slot repair is correctness-only: a hold stays a hold, a
  // valid token normalizes to "root:quality", an unparseable token becomes a
  // hold (harmonically neutral) — except the very first sounding slot, which
  // falls back to the target tonic so the bridge always has a starting chord.
  let sawSoundingChord = false;
  let perBar = validated.data.chords.map((element) => {
    const rawSlots = String(element)
      .trim()
      .split(/\s+/)
      .filter((s) => s.length > 0);
    const slots = normalizeCellSlots(rawSlots, slotsPerBar, grouping).map((slot) => {
      if (isHoldToken(slot)) {
        return sawSoundingChord ? '.' : toTonic;
      }
      const t = parseTransitionChordToken(slot);
      if (t) {
        sawSoundingChord = true;
        return `${t.root}:${t.quality}`;
      }
      // Invalid token: hold if something already sounded, else target tonic.
      if (sawSoundingChord) return '.';
      sawSoundingChord = true;
      return toTonic;
    });
    return slots.join(' ');
  });

  if (perBar.length === 0) {
    throw new Error('Transition contract produced no usable chords');
  }

  // Trim/pad to exactly `bars`.
  if (perBar.length > bars) {
    perBar = perBar.slice(0, bars);
  } else {
    while (perBar.length < bars) {
      perBar.push(perBar[perBar.length - 1] ?? toTonic);
    }
  }

  // ANCHOR: a transition MUST resolve into the target key — force the landing
  // regardless of the LLM's choice. A whole-bar final element becomes the
  // target tonic exactly as before; a subdivided final bar keeps its head
  // but has its last `finalCadenceSlotCount(meter)` slots overwritten,
  // preserving the one musical payoff sub-bar resolution buys a transition:
  // an in-bar authentic cadence ("G:7 . C:maj C:maj"). 4/4 → k = 2 (the
  // legacy "beats 3-4" rule, byte-identical); 6/8 → the final 3-slot pulse;
  // 3/4 → the whole bar. This is the deterministic guarantee that the
  // bridge always lands home.
  const cadenceSlots = Math.min(finalCadenceSlotCount(effectiveMeter), slotsPerBar);
  const finalSlots = perBar[bars - 1].split(/\s+/);
  perBar[bars - 1] = finalSlots.length === 1
    ? toTonic
    : [
        ...finalSlots.slice(0, Math.max(0, slotsPerBar - cadenceSlots)),
        ...Array<string>(cadenceSlots).fill(toTonic),
      ].join(' ');

  console.log(
    `[ContractExtractor] Transition progression (${fromKey.tonic} ${fromKey.mode} → ${toKey.tonic} ${toKey.mode}, ${relationship}):`,
    perBar.join(' ')
  );

  return { chordsPerBar: perBar, raw: validated.data.chords.join(' ') };
}
