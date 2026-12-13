/**
 * S-010 (brain-0.20.0) stem helpers — pure, no I/O: a sample stem's role / family and the rhythm feature version
 * this desktop measures. Plan: sas-arranger/docs/plans/S-010-drum-loops.md § 7.5. (S-591C: the cloud push that
 * measured and sent the features is gone; MIR's structural measurement still reads the role family.)
 */
import type { SampleCategory } from '../../../shared/types/sample-library.types';
import { guessCategoryFromPath } from '../sample-category';

/**
 * The feature version THIS desktop measures and caches (`sas-audio-tool
 * rhythm`). A desktop fact, not a wire one: the contract lists the versions a
 * reader understands (`RHYTHM_FEATURE_VERSIONS`), and this must be one of them
 * (arrangement-contract-rhythm-parity.test.ts).
 */
export const RHYTHM_FEATURE_VERSION = 'rf-1';

export type StemFamily = 'neutral' | 'harmonic';

/** samples.category → bundle/0 family. Uncategorised ('other') is absent → null. */
const CATEGORY_FAMILY: Readonly<Record<Exclude<SampleCategory, 'other'>, StemFamily>> = {
  drums: 'neutral',
  perc: 'neutral',
  fx: 'neutral',
  bass: 'harmonic',
  synth: 'harmonic',
  keys: 'harmonic',
  guitar: 'harmonic',
  vocal: 'harmonic',
};

function isKnownCategory(value: string): value is Exclude<SampleCategory, 'other'> {
  return Object.prototype.hasOwnProperty.call(CATEGORY_FAMILY, value);
}

/** The sample columns a sample track's stem role is read from. */
export interface SampleCategoryRow {
  category: string | null;
  original_path: string | null;
  filename: string | null;
}

/**
 * A sample track's bundle/0 `role` / `family`: the raw `samples.category`
 * ('drums'|'perc'|'fx'|'bass'|'synth'|'keys'|'guitar'|'vocal') and its family
 * (drums/perc/fx → neutral, the rest → harmonic).
 *
 * A stored 'other' / NULL is re-guessed from the sample's original path (or
 * filename) with the current vocabulary — the category was guessed at import,
 * so a sample imported before the S-010 tokens landed would otherwise stay
 * uncategorised forever (re-importing md5-dedups to the old row). Still
 * nothing → `{ role: null, family: null }`, the pre-S-010 wire.
 */
export function sampleStemRoleFamily(
  sample: SampleCategoryRow | null | undefined
): { role: string | null; family: StemFamily | null } {
  if (!sample) return { role: null, family: null };
  let category: string | null = sample.category;
  if (!category || !isKnownCategory(category)) {
    const source = sample.original_path || sample.filename;
    category = source ? guessCategoryFromPath(source) : null;
  }
  if (!category || !isKnownCategory(category)) return { role: null, family: null };
  return { role: category, family: CATEGORY_FAMILY[category] };
}
