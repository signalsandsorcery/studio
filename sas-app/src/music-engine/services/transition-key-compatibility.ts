/**
 * Transition key compatibility — thin wrapper over the existing
 * `circle-of-fifths.ts` (key relationships) + `computeCommonChords`
 * (shared harmony) that the transition strategy engine uses to gate
 * "blend the harmony" vs "mask the clash".
 *
 * Pure function — no DB, no engine. Parses the scene's free-ish `key` string
 * (`"C major"`, `"c# minor"`, `"Db minor"`) into the `{tonic, mode}` `Key`
 * shape the circle-of-fifths utilities expect. On any parse failure it returns
 * an INCOMPATIBLE result (relationship `'distant'`) — the safe default, since
 * the strategy then masks rather than blends two possibly-clashing keys.
 */

import { Key } from '../models/LoopProject';
import {
  areRelativeKeys,
  getCircleDistance,
  getKeyCompatibilityScore,
  normalizeKeyTonic,
} from './circle-of-fifths';
import { computeCommonChords } from './chord-bridge-builder';

import type { QuarterBarChordGrid } from '../../shared/types/transition-plan.types';

export type KeyRelationship = 'same' | 'relative' | 'parallel' | 'near' | 'distant';

export interface KeyCompatibility {
  /** Parsed scene-A key, or null if `keyA` was unparseable. */
  keyA: Key | null;
  /** Parsed scene-B key, or null if `keyB` was unparseable. */
  keyB: Key | null;
  /** Circle-of-fifths compatibility score (0..100). 0 when a key won't parse. */
  score: number;
  relationship: KeyRelationship;
  /**
   * Whether the harmony can be safely overlaid (blended). True for closely
   * related keys; false → the strategy masks the clash (drum anchor + filter
   * sweep) instead of blending.
   */
  compatible: boolean;
  /**
   * Chords that appear in BOTH scenes' grids (enharmonic-collapsed), if grids
   * were supplied. Used by the harmonic-overlay path (Phase 4) to overlap only
   * where a shared chord is active. Empty when no grids / no overlap.
   */
  sharedChords: string[];
}

/**
 * Score at/above which two keys are treated as "compatible" (safe to overlay).
 * 60 = circle distance ≤ 2 (covers same / relative / parallel / dominant /
 * subdominant / one-step-further). Distance ≥ 3 (score ≤ 40) → mask. Tunable
 * via Errantry friction once the strategy lands on both surfaces.
 */
export const COMPATIBLE_SCORE_THRESHOLD = 60;

const NOTE_RE = /^[A-G](#|b)?$/;

/**
 * Parse a scene key string into a `Key`. Accepts `"C major"`, `"c# minor"`,
 * `"Db minor"`, `"A"` (mode defaults to major). Returns null when the tonic
 * isn't a valid note name.
 */
export function parseSceneKey(keyStr: string | null | undefined): Key | null {
  if (!keyStr || typeof keyStr !== 'string') return null;
  const tokens = keyStr.trim().split(/\s+/);
  if (tokens.length === 0 || tokens[0].length === 0) return null;

  const rawTonic = tokens[0];
  // Capitalize the letter, preserve an accidental (# stays, flat → lowercase b).
  const tonic = rawTonic[0].toUpperCase() + rawTonic.slice(1).replace(/B/g, 'b');
  if (!NOTE_RE.test(tonic)) return null;

  const modeStr = tokens.slice(1).join(' ').toLowerCase();
  const mode: 'major' | 'minor' = modeStr.startsWith('min') ? 'minor' : 'major';
  return { tonic, mode };
}

/**
 * Compute the compatibility between two scene keys (+ optional chord grids for
 * shared-chord detection). Never throws.
 */
export function computeKeyCompatibility(
  keyAStr: string | null | undefined,
  keyBStr: string | null | undefined,
  aChords?: QuarterBarChordGrid,
  bChords?: QuarterBarChordGrid,
): KeyCompatibility {
  const keyA = parseSceneKey(keyAStr);
  const keyB = parseSceneKey(keyBStr);

  const sharedChords =
    aChords && bChords ? computeCommonChords(aChords, bChords) : [];

  if (!keyA || !keyB) {
    // Unparseable key → assume distant/incompatible (mask, don't blend).
    return { keyA, keyB, score: 0, relationship: 'distant', compatible: false, sharedChords };
  }

  const score = getKeyCompatibilityScore(keyA, keyB);
  const relationship = deriveRelationship(keyA, keyB);
  const compatible = score >= COMPATIBLE_SCORE_THRESHOLD;

  return { keyA, keyB, score, relationship, compatible, sharedChords };
}

function deriveRelationship(a: Key, b: Key): KeyRelationship {
  const sameTonic = normalizeKeyTonic(a.tonic) === normalizeKeyTonic(b.tonic);
  if (sameTonic && a.mode === b.mode) return 'same';
  if (areRelativeKeys(a, b)) return 'relative';
  if (sameTonic) return 'parallel';
  if (getCircleDistance(a, b) <= 1) return 'near';
  return 'distant';
}
