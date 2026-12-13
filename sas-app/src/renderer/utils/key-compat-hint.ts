/**
 * Renderer-side key-compatibility hint for the Create Transition modal.
 *
 * Imports ONLY the light primitives from circle-of-fifths.ts (pure, no node /
 * electron / sqlite deps) — deliberately NOT transition-key-compatibility.ts,
 * which eagerly pulls the heavy chord-bridge-builder → layer-classifier chain.
 * This duplicates the tiny relationship-labelling logic; that's the accepted
 * trade for keeping the modal's bundle small.
 */

import {
  getKeyCompatibilityScore,
  areRelativeKeys,
  getCircleDistance,
  normalizeKeyTonic,
} from '../../music-engine/services/circle-of-fifths';
import type { Key } from '../../music-engine/models/LoopProject';

export interface KeyCompatHint {
  /** Circle-of-fifths compatibility score, 0..100. */
  score: number;
  /** Human label: "Same key", "Relative keys", etc. */
  label: string;
  /** UI tone for colour: good (≥80), ok (≥60), warn (<60). */
  tone: 'good' | 'ok' | 'warn';
}

/**
 * Compute a compatibility hint between a source and target key. Returns null
 * when either key is missing. `getKeyCompatibilityScore` is direction-sensitive
 * only at circle-distance 1, which still reads correctly source→target.
 */
export function keyCompatHint(from: Key | null | undefined, to: Key | null | undefined): KeyCompatHint | null {
  if (!from || !to) return null;

  const score = getKeyCompatibilityScore(from, to);
  const sameTonic = normalizeKeyTonic(from.tonic) === normalizeKeyTonic(to.tonic);

  let label: string;
  if (sameTonic && from.mode === to.mode) label = 'Same key';
  else if (areRelativeKeys(from, to)) label = 'Relative keys';
  else if (sameTonic) label = 'Parallel keys';
  else if (getCircleDistance(from, to) <= 1) label = 'Closely related';
  else label = 'Distant keys';

  const tone: KeyCompatHint['tone'] = score >= 80 ? 'good' : score >= 60 ? 'ok' : 'warn';
  return { score, label, tone };
}
