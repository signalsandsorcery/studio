/**
 * Sample category guessing from a file path — pure, no I/O.
 *
 * Used at ingest (`SampleIngestionService` stores the guess in
 * `samples.category`) and at arranger push, where an uncategorised sample
 * ('other' / NULL, e.g. imported before the S-010 vocabulary existed) is
 * re-guessed so its stem can carry a role/family.
 *
 * Two layers, in order:
 *
 *   1. LEGACY_CATEGORY_PATTERNS — the original ingest regexes, byte-for-byte
 *      and in their original order, each tested against the basename and then
 *      the whole lower-cased path. Anything these categorise is unchanged.
 *   2. The S-010 token vocabulary (2026-09-26), consulted ONLY when every
 *      legacy pattern missed. It matches whole WORDS of the basename
 *      (camelCase, digits and punctuation split words), never substrings and
 *      never the directory path: "top" must not fire on "desktop", "kit" on
 *      "kitchen", "ride" on "override", "snap" on "snapshot". Drum-kit words
 *      are tried before hand-percussion words, mirroring the legacy order
 *      (drums before perc).
 *
 * The vocabulary came from Steve's 135 Splice/Ableton drum loops, 25 of which
 * the legacy patterns left uncategorised (drm, prc, top, ride, hh, cyms,
 * brushes, kit, snap, breakbeat, sticks, groove, conga, tabla, calypso, songo,
 * guaguanco). A category only routes the stem to a family; the arranger brain
 * decides what the loop is FOR from its waveform.
 */
import * as path from 'path';

import type { SampleCategory } from '../../shared/types/sample-library.types';

/** The original ingest patterns (pre-S-010), unchanged. Order matters: first match wins. */
const LEGACY_CATEGORY_PATTERNS: ReadonlyArray<{ pattern: RegExp; category: SampleCategory }> = [
  { pattern: /drum|kick|snare|hat|hihat|hi-hat|clap|perc/i, category: 'drums' },
  { pattern: /bass|sub|808/i, category: 'bass' },
  { pattern: /synth|lead|pad|arp/i, category: 'synth' },
  { pattern: /vocal|voice|vox/i, category: 'vocal' },
  { pattern: /fx|effect|riser|sweep|impact/i, category: 'fx' },
  { pattern: /perc|shaker|tamb/i, category: 'perc' },
  { pattern: /key|piano|organ|rhodes/i, category: 'keys' },
  { pattern: /guitar|gtr/i, category: 'guitar' },
];

/** Drum-kit words (whole basename words) → 'drums'. */
export const DRUM_KIT_TOKENS: ReadonlySet<string> = new Set([
  'drm', 'drms',
  'kit', 'kits',
  'top', 'tops',
  'ride', 'rides',
  'hh', 'hhs',
  'cym', 'cyms', 'cymbal', 'cymbals',
  'brush', 'brushes',
  'breakbeat', 'breakbeats',
  'snap', 'snaps',
  'stick', 'sticks', 'crossstick',
  'groove', 'grooves',
]);

/** Hand-percussion instruments and percussion-led rhythms (whole basename words) → 'perc'. */
export const HAND_PERC_TOKENS: ReadonlySet<string> = new Set([
  'prc', 'prcs',
  'conga', 'congas', 'bongo', 'bongos', 'tabla', 'tablas', 'djembe', 'djembes',
  'cajon', 'cajons', 'udu', 'timbale', 'timbales', 'clave', 'claves',
  'cowbell', 'cowbells', 'guiro', 'agogo', 'shekere', 'cabasa',
  'calypso', 'songo', 'guaguanco', 'samba', 'rumba',
]);

/**
 * The lower-case words of a file's basename (extension dropped). camelCase
 * and acronym boundaries split ("OpenKitSplayedSticks" → open kit splayed
 * sticks, "CJNCGroove8" → cjnc groove), as do digits and punctuation
 * ("drm90" → drm, "prc90" → prc).
 */
export function basenameWords(filePath: string): string[] {
  const base = path.basename(filePath, path.extname(filePath));
  return base
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z]+/)
    .filter((word: string): boolean => word.length > 0)
    .map((word: string): string => word.toLowerCase());
}

/** Guess a sample's category from its path; null when nothing matches. */
export function guessCategoryFromPath(filePath: string): SampleCategory | null {
  const lowerPath = filePath.toLowerCase();
  const filename = path.basename(lowerPath);

  for (const { pattern, category } of LEGACY_CATEGORY_PATTERNS) {
    if (pattern.test(filename) || pattern.test(lowerPath)) {
      return category;
    }
  }

  const words = basenameWords(filePath);
  if (words.some((word: string): boolean => DRUM_KIT_TOKENS.has(word))) return 'drums';
  if (words.some((word: string): boolean => HAND_PERC_TOKENS.has(word))) return 'perc';
  return null;
}
