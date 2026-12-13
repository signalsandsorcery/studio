/**
 * Transition v1 — shared constants
 *
 * Single source of truth for hardcoded transition pipeline values. Anything
 * with a fixed v1 contract that's referenced from more than one file should
 * live here so changes ripple through the validator, generator, fill
 * synthesis, types, and UI in lock-step.
 */

/**
 * Allowed event chop lengths in beats (v1).
 *
 * The transition generator only emits events with one of these durations,
 * the validator rejects any other value, and the LLM prompt advertises
 * exactly this set. Ordered ascending — see `ALLOWED_CHOP_LENGTHS_BEATS_DESC`
 * for the prefer-longer-first iteration order used by the catalog builder
 * and fill synthesizer.
 */
export const ALLOWED_CHOP_LENGTHS_BEATS = [1, 2, 4] as const;

/**
 * Same set as `ALLOWED_CHOP_LENGTHS_BEATS`, descending. Used by greedy
 * placement loops that try the longest viable chop first to minimize
 * event count.
 */
export const ALLOWED_CHOP_LENGTHS_BEATS_DESC = [4, 2, 1] as const;

/**
 * The exact tuple shape required by `TransitionPlanRules.allowed_chop_lengths_beats`.
 * Validators assert plan.ab.rules.allowed_chop_lengths_beats deep-equals this.
 */
export type AllowedChopLengthsTuple = typeof ALLOWED_CHOP_LENGTHS_BEATS;

/** Allowed event chop length (beats) — derived literal union. */
export type ChopDurationBeats = (typeof ALLOWED_CHOP_LENGTHS_BEATS)[number];

/** O(1) membership check for chop length validation. */
export const ALLOWED_CHOP_LENGTHS_BEATS_SET: ReadonlySet<number> = new Set(
  ALLOWED_CHOP_LENGTHS_BEATS,
);

/**
 * Render `ALLOWED_CHOP_LENGTHS_BEATS` as English prose for validator
 * error messages: `[1,2,4]` → `"1, 2, or 4"`. Kept here so error text
 * stays consistent with the constant if the v1 set ever changes.
 */
function formatProse(values: readonly number[]): string {
  if (values.length === 0) return '';
  if (values.length === 1) return String(values[0]);
  if (values.length === 2) return `${values[0]} or ${values[1]}`;
  return `${values.slice(0, -1).join(', ')}, or ${values[values.length - 1]}`;
}
export const ALLOWED_CHOP_LENGTHS_BEATS_PROSE: string = formatProse(ALLOWED_CHOP_LENGTHS_BEATS);
