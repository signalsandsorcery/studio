/**
 * Pure, zero-Node-import contract prompt validation, parsing, and chord-grid
 * helpers shared between Electron (`contract-prompt-service.ts`) and Web Studio
 * (`browserContractPrompt.ts`).
 */

import { cutText } from '../../shared/cut-text';
import type {
  ContractStyle,
  KeyMode,
  MusicalKey,
  NoteTonic,
} from '../../shared/types/contract-prompt.types';

export const CONTRACT_VALID_TONICS: NoteTonic[] = [
  'C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B',
  'Db', 'Eb', 'Gb', 'Ab', 'Bb',
];

export const CONTRACT_VALID_MODES: KeyMode[] = ['major', 'minor'];

export const CONTRACT_VALID_STYLES: ContractStyle[] = [
  // Original styles
  'pop', 'jazz', 'blues', 'electronic', 'minimal',
  // Classical/Orchestral
  'classical', 'impressionist', 'modal',
  // Ethnic/World Music
  'flamenco', 'bossanova', 'reggae', 'afrobeat', 'arabic', 'celtic', 'balkan',
  // Electronic Sub-genres
  'dnb', 'dubstep', 'synthwave', 'lofi', 'psytrance', 'deephouse', 'industrial', 'proghouse',
  // Other Western Genres
  'funk', 'soul', 'gospel', 'country', 'folk', 'metal', 'punk', 'grunge', 'disco',
];

export const CONTRACT_MIN_BPM = 60;
export const CONTRACT_MAX_BPM = 180;
export const CONTRACT_DEFAULT_BPM = 120;

const GENRE_TO_STYLE_MAP: Record<string, ContractStyle> = {
  'techno': 'electronic',
  'house': 'electronic',
  'edm': 'electronic',
  'trance': 'electronic',
  'ambient': 'electronic',
  'idm': 'electronic',
  'electro': 'electronic',
  'drum and bass': 'dnb',
  'drum & bass': 'dnb',
  'jungle': 'dnb',
  'hip hop': 'funk',
  'hip-hop': 'funk',
  'hiphop': 'funk',
  'trap': 'funk',
  'r&b': 'soul',
  'rnb': 'soul',
  'neo soul': 'soul',
  'neo-soul': 'soul',
  'bossa nova': 'bossanova',
  'bossa': 'bossanova',
  'deep house': 'deephouse',
  'prog house': 'proghouse',
  'progressive house': 'proghouse',
  'lo-fi': 'lofi',
  'lo fi': 'lofi',
  'synthpop': 'synthwave',
  'retro': 'synthwave',
  'psy trance': 'psytrance',
  'psy-trance': 'psytrance',
  'rock': 'pop',
  'indie': 'pop',
  'alternative': 'pop',
};

/**
 * Validate and clamp BPM to the shared canonical range (60..180).
 */
export function validateBPM(bpm: unknown): number {
  if (typeof bpm !== 'number' || Number.isNaN(bpm) || !Number.isFinite(bpm)) {
    return CONTRACT_DEFAULT_BPM;
  }
  return Math.max(CONTRACT_MIN_BPM, Math.min(CONTRACT_MAX_BPM, Math.round(bpm)));
}

function isValidTonic(tonic: unknown): tonic is NoteTonic {
  return typeof tonic === 'string' && CONTRACT_VALID_TONICS.includes(tonic as NoteTonic);
}

function isValidMode(mode: unknown): mode is KeyMode {
  return typeof mode === 'string' && CONTRACT_VALID_MODES.includes(mode as KeyMode);
}

/**
 * Validate and return key, or null if invalid.
 */
export function validateKey(key: unknown): MusicalKey | null {
  if (key === null || key === undefined || typeof key !== 'object') {
    return null;
  }
  const keyObj = key as Record<string, unknown>;
  if (!isValidTonic(keyObj.tonic) || !isValidMode(keyObj.mode)) {
    return null;
  }
  return {
    tonic: keyObj.tonic,
    mode: keyObj.mode,
  };
}

/**
 * Validate style, defaulting to 'pop' if invalid.
 */
export function validateStyle(style: unknown): ContractStyle {
  if (typeof style === 'string' && CONTRACT_VALID_STYLES.includes(style as ContractStyle)) {
    return style as ContractStyle;
  }
  return 'pop';
}

/**
 * Validate and normalize genre.
 * Returns null for invalid, empty, or "null"/"none" string values.
 * Preserves original case, truncates to 125 characters max.
 */
export function validateGenre(genre: unknown): string | null {
  if (genre === null || genre === undefined || typeof genre !== 'string') {
    return null;
  }
  const trimmed = genre.trim();
  const lowerTrimmed = trimmed.toLowerCase();
  if (lowerTrimmed === '' || lowerTrimmed === 'null' || lowerTrimmed === 'none') {
    return null;
  }
  return cutText(trimmed, 125);
}

/**
 * Map an LLM-extracted genre string to a valid ContractStyle.
 * Returns null when no mapping is found, so callers can fall back.
 */
export function genreToStyle(genre: string | null | undefined): ContractStyle | null {
  if (!genre) return null;
  const lower = genre.toLowerCase().trim();
  if (lower === '') return null;
  if (CONTRACT_VALID_STYLES.includes(lower as ContractStyle)) {
    return lower as ContractStyle;
  }
  if (Object.prototype.hasOwnProperty.call(GENRE_TO_STYLE_MAP, lower)) {
    return GENRE_TO_STYLE_MAP[lower];
  }
  for (const [keyword, style] of Object.entries(GENRE_TO_STYLE_MAP)) {
    if (lower.includes(keyword)) {
      return style;
    }
  }
  return null;
}

/**
 * Extract the first balanced JSON object substring, respecting quoted strings
 * and backslash escapes so trailing prose braces (e.g. `{"bpm":120} {note}`)
 * never corrupt parsing.
 */
function extractFirstBalancedJsonObject(input: string): string | null {
  const start = input.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < input.length; i += 1) {
    const ch = input[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return input.slice(start, i + 1);
      }
    }
  }
  return null;
}

/**
 * Extract and parse the first JSON object from an LLM response string
 * (handles optional markdown code fences and surrounding prose).
 */
export function parseContractJsonObject(responseText: string): Record<string, unknown> | null {
  if (typeof responseText !== 'string') return null;
  const trimmed = responseText.trim();
  if (!trimmed) return null;
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const candidate = extractFirstBalancedJsonObject(unfenced);
  if (!candidate) return null;
  try {
    const parsed: unknown = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

import { clampSceneBars } from '../../shared/utils/bars-clamp';

const MAX_CONTRACT_BARS = 64;

/**
 * Expand a chord array cleanly to `bars * beatsPerBar` slots so every bar is
 * filled (zero empty '-' slots). Preserves exact length when already sized,
 * repeats each bar chord `beatsPerBar` times for 1-chord-per-bar responses,
 * and tiles shorter/longer arrays deterministically otherwise.
 */
export function expandChordsToBeats(
  rawChords: readonly string[],
  bars: number,
  beatsPerBar: number,
): string[] {
  const safeBars = clampSceneBars(bars);
  const safeBeats = Number.isFinite(beatsPerBar)
    ? Math.max(1, Math.min(16, Math.round(beatsPerBar)))
    : 4;
  const totalBeats = safeBars * safeBeats;
  if (rawChords.length === 0) return [];
  if (rawChords.length === totalBeats) return [...rawChords];
  if (rawChords.length === safeBars) {
    const expanded: string[] = [];
    for (const chord of rawChords) {
      for (let b = 0; b < safeBeats; b++) expanded.push(chord);
    }
    return expanded;
  }
  return Array.from({ length: totalBeats }, (_, i) => rawChords[i % rawChords.length]);
}

/**
 * Shared system prompt for JSON-only gateway contract extraction.
 */
export function buildContractSystemPrompt(): string {
  return (
    `Extract musical contract JSON with keys: bpm (integer ${CONTRACT_MIN_BPM}-${CONTRACT_MAX_BPM}), ` +
    'key ({tonic, mode}), style (string), genre (string|null), chords (string[] of length bars, ' +
    'one chord per bar, canonical root:quality format like A:min7, D:min7, E:7). Respond with JSON only.'
  );
}
