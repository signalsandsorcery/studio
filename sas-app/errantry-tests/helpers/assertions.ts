/**
 * Errantry assertion helpers — Phase 0.5 of the CLI/PI-Agent coverage plan.
 *
 * The Tier-2 specs (error-recovery, clarification-rendering, prereq-chain-shape)
 * need to lock down the *shape* of the response envelope, not just the
 * fact that an error happened. These helpers parse the JSON envelope that
 * the agent's CLI subprocess prints when it hits a structured failure, and
 * fail the test with a clear message when the envelope drifts.
 *
 * Both helpers operate on raw stdout/stderr captured by the Errantry
 * runner (the agent's bash invocations of `sas <action> --json`). Pass the
 * concatenated text — the helpers extract every JSON object and search for
 * the matching envelope.
 */

import type {
  Clarification,
  PrereqId,
  PrerequisiteStep,
  Remediation,
  RemediationCategory,
} from '../../src/shared/types/tool-result';

// ---------------------------------------------------------------------------
// Envelope extraction
// ---------------------------------------------------------------------------

interface SasJsonEnvelope {
  success?: boolean;
  action?: string;
  error?: string;
  remediation?: Remediation;
  clarification?: Clarification;
  changes?: Record<string, unknown>;
  data?: SasJsonEnvelope; // /api/v1/execute wraps the envelope under `data`
}

/**
 * Pull every parseable JSON object out of `text`. The agent's bash subprocess
 * prints one JSON line per `sas` call (in --json mode), interleaved with
 * arbitrary stdout text. We scan greedily for top-level `{ ... }` chunks and
 * try to parse each. Failed parses are silently dropped.
 */
function extractJsonEnvelopes(text: string): SasJsonEnvelope[] {
  const out: SasJsonEnvelope[] = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        const candidate = text.slice(start, i + 1);
        try {
          const parsed = JSON.parse(candidate);
          if (parsed && typeof parsed === 'object') {
            out.push(parsed as SasJsonEnvelope);
            // Also unwrap /api/v1/execute's `data` field so callers can
            // match against either layer.
            if (
              parsed &&
              typeof (parsed as SasJsonEnvelope).data === 'object' &&
              (parsed as SasJsonEnvelope).data !== null
            ) {
              out.push((parsed as SasJsonEnvelope).data as SasJsonEnvelope);
            }
          }
        } catch {
          // Not valid JSON — keep scanning.
        }
        start = -1;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// assertRemediationChain
// ---------------------------------------------------------------------------

export interface AssertRemediationChainOptions {
  /**
   * Exact ordered ids the chain must contain (head→leaf). Subsetting is
   * NOT allowed — the chain must match exactly. Use `expectedSubset` for
   * relaxed checks.
   */
  expected?: ReadonlyArray<PrereqId>;
  /**
   * Less strict: every id in this list must appear somewhere in the chain
   * (in order, but other ids may appear between them).
   */
  expectedSubset?: ReadonlyArray<PrereqId>;
  /**
   * Optional category check. When set, the matching envelope must carry
   * `remediation.category === category`.
   */
  category?: RemediationCategory;
}

/**
 * Assert that the agent's output contains a structured `remediation` with the
 * expected `prerequisiteChain`. Throws an `Error` whose message points to the
 * exact shape mismatch (used inside `expect(() => ...).not.toThrow()` or
 * directly in a Playwright test).
 *
 * Usage in a Tier-2 spec:
 * ```ts
 * assertRemediationChain(result.transcript, {
 *   expected: ['project_bound', 'scene_active', 'transition_exists'],
 *   category: 'transition_not_found',
 * });
 * ```
 */
export function assertRemediationChain(
  output: string,
  options: AssertRemediationChainOptions
): void {
  const envelopes = extractJsonEnvelopes(output);
  const remediations = envelopes
    .map((e) => e.remediation)
    .filter((r): r is Remediation => Boolean(r));

  if (remediations.length === 0) {
    throw new Error(
      'assertRemediationChain: no `remediation` envelope found in output.\n' +
        'Did the tool fail with mkRemediation()? Check stderr / --json output.'
    );
  }

  // Pick the first remediation that has any chain at all when we have
  // chain expectations, otherwise the first one.
  const wantChain = options.expected || options.expectedSubset;
  const chosen = wantChain
    ? remediations.find((r) => Array.isArray(r.prerequisiteChain) && r.prerequisiteChain.length > 0)
    : remediations[0];

  if (!chosen) {
    throw new Error(
      'assertRemediationChain: at least one remediation was emitted but none ' +
        'carried a `prerequisiteChain`. Was `attachChain()` called?'
    );
  }

  if (options.category && chosen.category !== options.category) {
    throw new Error(
      `assertRemediationChain: expected remediation.category='${options.category}', ` +
        `got '${chosen.category}'.`
    );
  }

  if (options.expected) {
    const actual = (chosen.prerequisiteChain ?? []).map((s) => s.id);
    if (!arraysEqual(actual, options.expected)) {
      throw new Error(
        `assertRemediationChain: chain id mismatch.\n` +
          `  expected: [${options.expected.join(', ')}]\n` +
          `  actual:   [${actual.join(', ')}]`
      );
    }
  }

  if (options.expectedSubset) {
    const actual = (chosen.prerequisiteChain ?? []).map((s) => s.id);
    if (!isOrderedSubset(actual, options.expectedSubset)) {
      throw new Error(
        `assertRemediationChain: expected ordered subset not found.\n` +
          `  expected subset: [${options.expectedSubset.join(', ')}]\n` +
          `  actual chain:    [${actual.join(', ')}]`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// assertClarificationOffered
// ---------------------------------------------------------------------------

export interface AssertClarificationOptions {
  /** Minimum number of options the clarification must offer. Default 2. */
  minOptions?: number;
  /** Maximum number of options. Default Infinity. */
  maxOptions?: number;
  /** Substring (case-insensitive) the question text must contain. */
  questionContains?: string;
  /** Each label must contain at least one of these substrings (any one is enough per label). */
  labelHints?: ReadonlyArray<string>;
}

/**
 * Assert that the agent's output contains a structured `clarification`
 * envelope with the right shape. Throws on mismatch.
 *
 * Usage:
 * ```ts
 * assertClarificationOffered(result.transcript, {
 *   minOptions: 2,
 *   questionContains: 'transition',
 * });
 * ```
 */
export function assertClarificationOffered(
  output: string,
  options: AssertClarificationOptions = {}
): Clarification {
  const envelopes = extractJsonEnvelopes(output);
  const clar = envelopes.map((e) => e.clarification).find((c): c is Clarification => Boolean(c));

  if (!clar) {
    throw new Error(
      'assertClarificationOffered: no `clarification` envelope found in output.\n' +
        'Did the tool return success:false with a clarification block?'
    );
  }

  const minOptions = options.minOptions ?? 2;
  const maxOptions = options.maxOptions ?? Number.POSITIVE_INFINITY;
  if (clar.options.length < minOptions || clar.options.length > maxOptions) {
    throw new Error(
      `assertClarificationOffered: expected ${minOptions}-${maxOptions} options, ` +
        `got ${clar.options.length}.`
    );
  }

  if (options.questionContains) {
    if (!clar.question.toLowerCase().includes(options.questionContains.toLowerCase())) {
      throw new Error(
        `assertClarificationOffered: expected question to contain ` +
          `'${options.questionContains}', got '${clar.question}'.`
      );
    }
  }

  if (options.labelHints && options.labelHints.length > 0) {
    const missing = clar.options.filter(
      (o) =>
        !options.labelHints!.some((hint) =>
          o.label.toLowerCase().includes(hint.toLowerCase())
        )
    );
    if (missing.length > 0) {
      throw new Error(
        `assertClarificationOffered: ${missing.length} option(s) match no label hint:\n` +
          `  hints:   [${options.labelHints.join(', ')}]\n` +
          `  labels:  [${missing.map((o) => o.label).join(', ')}]`
      );
    }
  }

  // Sanity: every option must carry both cli and mcp shapes.
  for (const o of clar.options) {
    if (typeof o.cli !== 'string' || o.cli.length === 0) {
      throw new Error(
        `assertClarificationOffered: option '${o.label}' missing cli command.`
      );
    }
    if (
      !o.mcp ||
      typeof o.mcp.tool !== 'string' ||
      typeof o.mcp.args !== 'object'
    ) {
      throw new Error(
        `assertClarificationOffered: option '${o.label}' missing mcp shape.`
      );
    }
  }

  return clar;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function arraysEqual<T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isOrderedSubset<T>(haystack: ReadonlyArray<T>, needles: ReadonlyArray<T>): boolean {
  let n = 0;
  for (const h of haystack) {
    if (n < needles.length && h === needles[n]) n++;
  }
  return n === needles.length;
}

// ---------------------------------------------------------------------------
// Convenience: friction-budget helper used by every spec template
// ---------------------------------------------------------------------------

/**
 * Standard friction budget per Tier. Specs can override on a case-by-case
 * basis but should default to these.
 *
 * Tier 1 (single-action): friction < 3 — agent should hit the right command
 *   on first or second try.
 * Tier 2 (error/recovery): friction < 4 — one error is the point.
 * Tier 3 (composite multi-step): friction < 6 — multiple subgoals expected.
 */
export const FRICTION_BUDGET = {
  tier1: 3,
  tier2: 4,
  tier3: 6,
} as const;
