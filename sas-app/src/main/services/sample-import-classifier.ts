/**
 * Sample-import classifier — PURE functions, NO I/O.
 *
 * Given the folder/file names found while scanning a user's sample pack, decide
 * which canonical S&S drum role each folder maps to and synthesize the `.txt`
 * prompt sidecar the kit-resolver's semantic pick reads. Everything here is a
 * deterministic string transform so it is exhaustively unit-testable and can run
 * on either process; the import service (main) is the only caller today.
 *
 * Role-suggestion strategy (first hit wins):
 *   1. the user's learned `_alias-overrides.json` (exact normalized token)
 *   2. the seed `DRUM_FOLDER_ALIASES` table (exact normalized token)
 *   3. singular/plural fold (strip a trailing `s`, retry the seed table)
 *   4. substring scan (longest seed alias contained in the token)
 *   5. give up → null (wizard shows the folder unmapped, user picks or skips)
 */

import {
  DRUM_FOLDER_ALIASES,
  INSTRUMENT_FOLDER_ALIASES,
} from '../../shared/constants/user-sample-import';
import type { WavChunks } from './wav-chunk-reader';
import type { RootNoteSource } from '../../shared/types/user-samples.types';

/** Where a suggested role came from — surfaced in the wizard + manifest. */
export type RoleSuggestionSource = 'learned' | 'alias' | 'plural-fold' | 'substring' | 'none';

export interface RoleSuggestion {
  /** Canonical drum role (a `DRUM_FOLDER_TO_INSTRUMENT` key), or null if none. */
  role: string | null;
  source: RoleSuggestionSource;
}

/**
 * Fold an arbitrary folder/file label down to a single lowercase alphanumeric
 * token for alias lookup: `"Closed Hi-Hats"` → `"closedhihats"`,
 * `"808_Subs"` → `"808subs"`, `"Open_Hat"` → `"openhat"`. Digits are kept so
 * `"808"` survives. This mirrors how the seed alias keys are written
 * (separator-free, lowercase).
 */
export function normalizeFolderToken(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/gu, '');
}

/** Per-table cache of alias keys sorted longest-first (substring-scan order). */
const sortedKeyCache = new WeakMap<Readonly<Record<string, string>>, readonly string[]>();
function sortedKeys(table: Readonly<Record<string, string>>): readonly string[] {
  let keys = sortedKeyCache.get(table);
  if (!keys) {
    keys = Object.keys(table).sort((a, b) => b.length - a.length);
    sortedKeyCache.set(table, keys);
  }
  return keys;
}

/**
 * Suggest a canonical target for a folder name against an alias table.
 * `learnedOverrides` (the user's `_alias-overrides.json`, normalized-token →
 * target) always wins. Shared by the drum-role and instrument-category paths.
 */
function suggestFromAliases(
  folderName: string,
  table: Readonly<Record<string, string>>,
  learnedOverrides: Readonly<Record<string, string>>,
): RoleSuggestion {
  const token = normalizeFolderToken(folderName);
  if (!token) return { role: null, source: 'none' };

  // 1. Learned overrides (the user corrected this folder before).
  const learned = learnedOverrides[token];
  if (learned) return { role: learned, source: 'learned' };

  // 2. Exact seed alias.
  const exact = table[token];
  if (exact) return { role: exact, source: 'alias' };

  // 3. Singular/plural fold — strip a trailing 's' and retry the seed table.
  if (token.endsWith('s') && token.length > 1) {
    const folded = table[token.slice(0, -1)];
    if (folded) return { role: folded, source: 'plural-fold' };
  }

  // 4. Substring scan — longest alias key contained anywhere in the token.
  //    Length >= 3 only, so short keys (bd/sd/oh) don't match inside unrelated
  //    words (exact/fold already handled those).
  for (const key of sortedKeys(table)) {
    if (key.length >= 3 && token.includes(key)) {
      return { role: table[key], source: 'substring' };
    }
  }

  return { role: null, source: 'none' };
}

/**
 * Suggest a canonical drum role for a folder name. `learnedOverrides` is the
 * user's `_alias-overrides.json` (normalized-token → role) and always wins.
 */
export function suggestDrumRole(
  folderName: string,
  learnedOverrides: Readonly<Record<string, string>> = {},
): RoleSuggestion {
  return suggestFromAliases(folderName, DRUM_FOLDER_ALIASES, learnedOverrides);
}

/** Suggest a canonical instrument category for a folder name (see above). */
export function suggestInstrumentCategory(
  folderName: string,
  learnedOverrides: Readonly<Record<string, string>> = {},
): RoleSuggestion {
  return suggestFromAliases(folderName, INSTRUMENT_FOLDER_ALIASES, learnedOverrides);
}

/**
 * Base descriptive tokens per canonical role, so even a bare numeric filename
 * yields useful words for the semantic pick. Keys are canonical drum roles.
 */
const ROLE_PROMPT_HINTS: Readonly<Record<string, string>> = {
  kick: 'kick drum low punchy',
  'snare-standard': 'snare drum crack',
  'snare-rim': 'rimshot snare sidestick',
  clap: 'clap hand percussion',
  'hat-closed': 'closed hi-hat tight',
  'hat-open': 'open hi-hat sizzle',
  'cymbal-crash': 'crash cymbal bright',
  'cymbal-ride': 'ride cymbal sustain',
  'cymbal-splash': 'splash cymbal short',
  shaker: 'shaker percussion',
  tamborine: 'tambourine jingle percussion',
  'tom-hi': 'high tom drum',
  'tom-mid': 'mid tom drum',
  'tom-low': 'low floor tom drum',
  '808': '808 sub bass boom',
  hit: 'hit stab one shot',
  impact: 'impact boom cinematic',
  riser: 'riser uplifter build tension',
  downlifter: 'downlifter fall descend',
  'sub-drop': 'sub drop bass',
  sweep: 'sweep whoosh transition',
  texture: 'texture atmosphere noise',
  zap: 'zap laser electronic',
  'foley-perc': 'percussion foley organic',
};

/**
 * Words that add no semantic signal to a sidecar prompt (sample-pack filename
 * cruft). Dropped during filename cleaning.
 */
const FILENAME_STOP_TOKENS: ReadonlySet<string> = new Set([
  'wav', 'aif', 'aiff', 'flac', 'mp3', 'ogg', 'oneshot', 'one', 'shot', 'sample', 'samples',
  'loop', 'bpm', 'key', 'dry', 'wet', 'final', 'master', 'mix', 'edit', 'ver', 'version', 'v',
]);

/**
 * Turn a filename into clean descriptive tokens: strip the extension, split on
 * separators AND camelCase, drop standalone numbers and known cruft, lowercase.
 * `"Vintage_BoomBap_Kick_01.wav"` → `['vintage','boom','bap','kick']`.
 */
export function tokenizeFilename(filename: string): string[] {
  const base = filename.replace(/\.[^.]+$/u, ''); // strip extension
  const withSpaces = base
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2') // camelCase → spaced
    .replace(/[^a-zA-Z0-9]+/gu, ' '); // separators → space
  const tokens: string[] = [];
  for (const raw of withSpaces.split(/\s+/u)) {
    const t = raw.toLowerCase().trim();
    if (!t) continue;
    if (/^\d+$/u.test(t)) continue; // standalone numbers (01, 120, …)
    if (FILENAME_STOP_TOKENS.has(t)) continue;
    tokens.push(t);
  }
  return tokens;
}

/**
 * Synthesize the `.txt` prompt sidecar for one imported drum sample. Combines
 * the role's base hint words with cleaned folder + filename tokens, de-duped
 * and order-preserving, plus a trailing `one shot` (these are drum hits). The
 * kit-resolver's `scorePromptMatch` tokenizes this exactly like a stock-pack
 * sidecar, so user samples participate in semantic ("dusty vintage kick")
 * picking with no special-casing.
 */
export function buildDrumSidecarPrompt(
  role: string,
  sourceFolderName: string,
  filename: string,
): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (tok: string): void => {
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  };

  for (const t of (ROLE_PROMPT_HINTS[role] ?? role).split(/\s+/u)) push(t);
  // Folder words give genre/character context ("boom bap", "vinyl", "acoustic").
  for (const t of tokenizeFilename(sourceFolderName)) push(t);
  for (const t of tokenizeFilename(filename)) push(t);
  push('one');
  push('shot');

  return out.join(' ');
}

/**
 * Synthesize an instrument's `prompt` (the field the instrument-resolver's
 * semantic pick scores against). Category + folder + filename tokens, de-duped;
 * no "one shot" suffix (these are sustained pitched instruments, not hits).
 */
export function buildInstrumentPrompt(
  category: string,
  sourceFolderName: string,
  filename: string,
): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (tok: string): void => {
    if (tok && !seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
  };
  for (const t of category.split(/[^a-z0-9]+/iu)) push(t.toLowerCase());
  for (const t of tokenizeFilename(sourceFolderName)) push(t);
  for (const t of tokenizeFilename(filename)) push(t);
  return out.join(' ');
}

// ─── Pitched-import root-note helpers (Phase 2) ──────────────────────────────

/** Note-letter → base pitch class (C=0 … B=11). */
const LETTER_PITCH_CLASS: Readonly<Record<string, number>> = {
  c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11,
};

/** Octave that places `pitchClass` nearest MIDI 60 (ties → lower). C4 = 60. */
export function pitchClassToNearest60(pitchClass: number): number {
  const pc = ((pitchClass % 12) + 12) % 12;
  let best = pc; // octave -1
  for (let midi = pc; midi <= 127; midi += 12) {
    if (Math.abs(midi - 60) < Math.abs(best - 60)) best = midi;
  }
  return best;
}

/**
 * Parse a pitch-class name (`"C"`, `"F#"`, `"Ab"`, `"Bb"`, `"Gs"`) to a pitch
 * class 0-11, or null. Accepts `#`/`s` for sharp, `b` for flat.
 */
export function pitchClassFromName(name: string): number | null {
  const m = /^([a-g])([#bs]?)$/i.exec(name.trim());
  if (!m) return null;
  let pc = LETTER_PITCH_CLASS[m[1].toLowerCase()];
  const acc = m[2].toLowerCase();
  if (acc === '#' || acc === 's') pc += 1;
  else if (acc === 'b') pc -= 1;
  return ((pc % 12) + 12) % 12;
}

/**
 * Find an OCTAVE-QUALIFIED note token in a filename (`C3`, `F#2`, `Ab4`,
 * `C-1`) and return its MIDI note (C4 = 60), or null. Pitch-class-only tokens
 * (no octave) are deliberately NOT matched here — too many false positives
 * from stray single letters; that case is covered by the opt-in detect-key
 * pass and the per-file override in the wizard.
 */
export function parseRootNoteFromFilename(filename: string): number | null {
  const base = filename.replace(/\.[^.]+$/u, '');
  const re = /(?:^|[^a-z0-9])([a-g])([#bs]?)(-?\d{1,2})(?=[^a-z0-9]|$)/giu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(base)) !== null) {
    const pcName = match[1] + (match[2] === 's' ? '#' : match[2]);
    const pc = pitchClassFromName(pcName);
    if (pc === null) continue;
    const octave = parseInt(match[3], 10);
    const midi = (octave + 1) * 12 + pc;
    if (midi >= 0 && midi <= 127) return midi;
  }
  return null;
}

/**
 * Root note from embedded WAV chunks, in priority order: `smpl` (authoritative)
 * → `inst` → `acid` (only when it's NOT a pure one-shot, since a one-shot's
 * root is often nominal). Null when no chunk carries a usable root.
 */
export function resolveRootNoteFromChunks(
  chunks: WavChunks,
): { rootMidi: number; source: RootNoteSource } | null {
  if (chunks.smpl) return { rootMidi: chunks.smpl.midiUnityNote, source: 'smpl' };
  if (chunks.inst) return { rootMidi: chunks.inst.unshiftedNote, source: 'inst' };
  if (chunks.acid && !chunks.acid.oneShot && chunks.acid.rootNote > 0) {
    return { rootMidi: chunks.acid.rootNote, source: 'acid' };
  }
  return null;
}
