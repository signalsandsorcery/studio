/**
 * Canonical-taxonomy validation middleware.
 *
 * Tools tag input properties with `canonical: '<id>'` (a TS-extension on
 * JSON Schema — standard JSON Schema validators ignore the field). The
 * ToolRegistry walks the tool's inputSchema before dispatch, finds tagged
 * properties, and rejects values that aren't in the canonical token set
 * for that id.
 *
 * Without this middleware, handlers either:
 *   - silently accept and persist non-canonical tokens (e.g. role='synth'
 *     instead of 'lead', role='pad' instead of 'pads'), causing scenes to
 *     end up with rows the rest of the system can't classify; OR
 *   - duplicate ad-hoc validation across many handlers, with skew between
 *     them. Centralising it here means one source of truth and one
 *     remediation shape.
 *
 * Adding a new canonical id:
 *   1. Add an entry to `TAXONOMY_VALIDATORS` keyed by the id.
 *   2. Annotate the relevant tool input properties with `canonical: '<id>'`.
 *   3. The `taxonomy-validator.test.ts` contract test will pick it up.
 */

import { LLM_PROMPT_ROLES_TUPLE } from '../../music-engine/constants/instrument-classification';
import type { OperationResult, ToolInputSchema } from '../../shared/types/tool-registry.types';

export interface TaxonomyValidator {
  /** Frozen tuple of canonical tokens. */
  tuple: ReadonlyArray<string>;
  /** Human label like "instrument type" — used in error messages. */
  label: string;
}

/**
 * Registry of canonical-taxonomy validators keyed by canonical id. Adding
 * a validator here makes `canonical: '<id>'` annotations on input
 * properties enforceable.
 */
export const TAXONOMY_VALIDATORS: Record<string, TaxonomyValidator> = {
  instrument_type: {
    tuple: LLM_PROMPT_ROLES_TUPLE,
    label: 'instrument type',
  },
};

/**
 * Walk the tool's input schema and validate every property tagged with
 * `canonical: '<id>'`. Returns the first violation as an `OperationResult`
 * the registry can return directly to the caller, or `null` if nothing is
 * out of bounds.
 *
 * Skips:
 *   - properties without a `canonical` tag,
 *   - tags that point at an unregistered validator (no-op rather than fail
 *     closed — keeps schema authors free to land tags before their
 *     validator is wired),
 *   - undefined/null values (optional params; required-ness is the input
 *     schema's job, not ours),
 *   - non-string values (a type mismatch is a separate input-schema error).
 */
export function validateCanonicalParams(
  schema: ToolInputSchema | undefined,
  params: Record<string, unknown>,
  toolName: string
): OperationResult | null {
  if (!schema?.properties) return null;
  for (const [paramName, raw] of Object.entries(schema.properties)) {
    if (typeof raw !== 'object' || raw === null) continue;
    const propAny = raw as { canonical?: unknown };
    const canonicalId =
      typeof propAny.canonical === 'string' ? propAny.canonical : null;
    if (!canonicalId) continue;
    const validator = TAXONOMY_VALIDATORS[canonicalId];
    if (!validator) continue;
    const value = params[paramName];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') continue;
    if (validator.tuple.includes(value)) continue;
    const closest = findClosest(value, validator.tuple);
    const fullList = validator.tuple.join(', ');
    const suggestion = closest
      ? `Did you mean '${closest}'? (closest match in ${validator.label} tuple)`
      : `Use one of: ${fullList}.`;
    return {
      success: false,
      action: toolName,
      message: `Invalid ${validator.label}: ${paramName}='${value}'`,
      error: 'invalid_taxonomy_token',
      suggestion,
      remediation: {
        category: 'unsupported_value',
        reason: `'${value}' is not a canonical ${validator.label}.`,
        fix: `Use one of: ${fullList}.`,
      },
    };
  }
  return null;
}

/**
 * Closest-match suggestion via Levenshtein distance.
 *
 * Returns the candidate with the smallest edit distance to `value`, or
 * `null` when the best match is no closer than half the length of `value`
 * (anything farther than that is noise — `'abc'` shouldn't suggest
 * `'pads'`). Ties go to the alphabetically-first candidate.
 *
 * For short tokens (≤4 chars) ties are common; the caller surfaces the
 * full canonical tuple in `fix` so the agent has every option even when
 * the suggestion is wrong.
 */
function findClosest(value: string, candidates: ReadonlyArray<string>): string | null {
  if (candidates.length === 0) return null;
  let best: string | null = null;
  let bestDist = Infinity;
  for (const c of candidates) {
    const d = levenshtein(value, c);
    if (d < bestDist || (d === bestDist && best !== null && c < best)) {
      best = c;
      bestDist = d;
    }
  }
  if (best === null) return null;
  // Reject suggestions that are wildly different. Threshold: half the
  // length of the input value, rounded up. So `'abc'` allows distance ≤ 2;
  // `'pad'` → `'pads'` (distance 1) passes.
  const threshold = Math.max(2, Math.ceil(value.length / 2));
  return bestDist <= threshold ? best : null;
}

/** Standard iterative Levenshtein distance. O(n*m) time, O(min(n,m)) space. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  // Ensure b is the shorter — keeps the rolling row small.
  if (b.length > a.length) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  const prev = new Array(b.length + 1);
  for (let i = 0; i <= b.length; i++) prev[i] = i;
  for (let i = 1; i <= a.length; i++) {
    let curr = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const next = Math.min(
        prev[j] + 1,           // deletion
        curr + 1,              // insertion
        prev[j - 1] + cost     // substitution
      );
      prev[j - 1] = curr;
      curr = next;
    }
    prev[b.length] = curr;
  }
  return prev[b.length];
}
