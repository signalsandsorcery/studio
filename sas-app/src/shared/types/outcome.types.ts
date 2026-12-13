/**
 * S-389 (Chat-to-DAW M0, track B): `outcome-1`, the typed spec an agent writes from the user's
 * sentence and MUST verify (`sas_verify_outcome`) before it says "done".
 *
 * An outcome is a list of clauses. Each clause names WHAT is checked (`kind`), HOW it counts
 * (`mode`: required | forbidden | preferred) and the measured EVIDENCE that decides it: each evidence
 * item reads one field of one measurement (`structural-1`, `tempo-1`, …) and compares it with a
 * literal `value` or a `ref` into the versioned thresholds file (`thresholds-v1:<dotted path>`).
 * `satisfy` combines a clause's evidence (all | any | k_of_n).
 *
 * The verdict is achieved | partial | failed. Evidence that cannot be decided (a measurement the build
 * cannot produce, a low-confidence reading, a missing field) is `unknown`: an unknown clause NEVER
 * fails an outcome, it caps the verdict at `partial`.
 *
 * Design: sas-app-mgmt/docs/programs/chat-to-daw/README.md appendix B ("Outcome spec").
 */

import { MEASUREMENT_IDS, type MeasurementId, type MeasurementStatus, type MeasurementValue } from './measurement.types';

export const OUTCOME_SPEC_VERSION = 'outcome-1' as const;

export const OUTCOME_CLAUSE_KINDS = [
  'bars',
  'meter',
  'tempo',
  'key',
  'chords',
  'role_present',
  'instrument_present',
  'instrument_absent',
  'genre',
  'groove',
  'loudness',
  'no_clipping',
  'no_silence',
  'mix',
  'provenance',
  'taste',
] as const;
export type OutcomeClauseKind = (typeof OUTCOME_CLAUSE_KINDS)[number];

/** The clause kinds the M0 verifier decides; every other kind is `unsupported` → unknown. */
export const M0_VERIFIABLE_CLAUSE_KINDS: ReadonlySet<OutcomeClauseKind> = new Set<OutcomeClauseKind>([
  'bars',
  'meter',
  'tempo',
  'key',
  'loudness',
  'no_clipping',
  'no_silence',
  'role_present',
  'provenance',
]);

export const OUTCOME_CLAUSE_MODES = ['required', 'forbidden', 'preferred'] as const;
export type OutcomeClauseMode = (typeof OUTCOME_CLAUSE_MODES)[number];

/**
 * Comparison operators. `approx` takes its tolerance from the thresholds file
 * (`tolerances.<measurement id>.<field>`), never from the spec. `key_eq` compares keys
 * enharmonically ("Db minor" = "C# min"). `contains` / `not_contains` test an array field (or a
 * substring of a string field); `matches` is a case-insensitive regular expression over a string, or
 * over any element of an array field.
 */
export const OUTCOME_EVIDENCE_OPS = [
  'eq',
  'ne',
  'lt',
  'lte',
  'gt',
  'gte',
  'approx',
  'in',
  'not_in',
  'contains',
  'not_contains',
  'matches',
  'key_eq',
  'exists',
] as const;
export type OutcomeEvidenceOp = (typeof OUTCOME_EVIDENCE_OPS)[number];

/** A literal comparison value. */
export type OutcomeEvidenceValue = MeasurementValue;

export interface OutcomeEvidence {
  /** The measurement id this evidence reads (`tempo-1`, `structural-1`, …). */
  id: MeasurementId;
  /**
   * Dotted path into the measurement's `values` (`bpm`, `key`, `roles`); `[]` projects an array
   * (`tracks[].pluginId` = every track's pluginId).
   */
  field: string;
  op: OutcomeEvidenceOp;
  /** Literal comparison value (exactly one of value / ref, except `exists`, which takes neither). */
  value?: OutcomeEvidenceValue;
  /** `thresholds-v1:<dotted path>` — the comparison value comes from the thresholds file. */
  ref?: string;
}

export type OutcomeSatisfy = 'all' | 'any' | 'k_of_n';

export interface OutcomeScope {
  /** A scene selector (name or id); omitted = the scope the verify call was given. */
  scene?: string;
  /** A track selector inside the scene; omitted = the whole scene. */
  track?: string;
}

export interface OutcomeClause {
  /** Optional stable label so a verdict can be read back clause by clause. */
  id?: string;
  kind: OutcomeClauseKind;
  mode: OutcomeClauseMode;
  scope?: OutcomeScope;
  evidence: OutcomeEvidence[];
  /** Default `all`. */
  satisfy?: OutcomeSatisfy;
  /** With `satisfy: 'k_of_n'`: how many evidence items must pass. */
  k?: number;
  /** Evidence from a measurement whose confidence is below this is unknown. */
  min_confidence?: number;
  /**
   * Default false: a clause of a kind that HAS acoustic evidence (tempo, key) cannot be satisfied by
   * structural evidence alone (the DB says what was intended, not what sounds) — it reads unknown.
   * Failing structural evidence still fails.
   */
  structural_only_ok?: boolean;
}

export interface OutcomeSpec {
  version: typeof OUTCOME_SPEC_VERSION;
  /** The user's sentence the outcome was written from (kept verbatim; never interpreted). */
  sentence?: string;
  clauses: OutcomeClause[];
}

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------

export type OutcomeVerdict = 'achieved' | 'partial' | 'failed';

export type EvidenceStatus = 'pass' | 'fail' | 'unknown';
export type ClauseStatus = 'satisfied' | 'unsatisfied' | 'unknown';

export interface EvidenceResult {
  /** The evidence item as written. */
  evidence: OutcomeEvidence;
  status: EvidenceStatus;
  measurementId: MeasurementId;
  /** The measurement's own status (absent when no measurement was supplied). */
  measurementStatus: MeasurementStatus | 'missing';
  /** The value read at `field` (null when unreadable). */
  measured: MeasurementValue;
  /** The comparison value (the literal, or the resolved thresholds value). */
  expected: MeasurementValue;
  /** The tolerance applied by `approx` (and the multiples a tempo detector may lock onto). */
  tolerance?: { abs: number; multiples?: number[] };
  /** The thresholds path the expected value or tolerance came from. */
  thresholdRef?: string;
  confidence: number | null;
  reason?: string;
}

export interface ClauseResult {
  clause: OutcomeClause;
  /** Clause label: its `id`, else `<index>:<kind>`. */
  label: string;
  status: ClauseStatus;
  evidence: EvidenceResult[];
  reason?: string;
}

export interface OutcomeVerification {
  version: typeof OUTCOME_SPEC_VERSION;
  verdict: OutcomeVerdict;
  /** The thresholds file version the verdict was judged against. */
  thresholdsVersion: string;
  clauses: ClauseResult[];
  /** Counts over required/forbidden clauses (preferred clauses never move the verdict). */
  summary: {
    satisfied: number;
    unsatisfied: number;
    unknown: number;
    preferredMet: number;
    preferredUnmet: number;
  };
  /** Why the verdict is what it is, in one line. */
  reason: string;
}

// ---------------------------------------------------------------------------
// JSON Schema (draft-07) — the normative shape of an outcome-1 spec. Also the
// `outcome` input schema of `sas_verify_outcome`.
// ---------------------------------------------------------------------------

export const OUTCOME_1_JSON_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://signalsandsorcery.app/schemas/outcome-1.json',
  title: 'outcome-1',
  type: 'object',
  required: ['version', 'clauses'],
  additionalProperties: false,
  properties: {
    version: { const: OUTCOME_SPEC_VERSION },
    sentence: { type: 'string' },
    clauses: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['kind', 'mode', 'evidence'],
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          kind: { enum: [...OUTCOME_CLAUSE_KINDS] },
          mode: { enum: [...OUTCOME_CLAUSE_MODES] },
          scope: {
            type: 'object',
            additionalProperties: false,
            properties: { scene: { type: 'string' }, track: { type: 'string' } },
          },
          evidence: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['id', 'field', 'op'],
              additionalProperties: false,
              properties: {
                id: { enum: [...MEASUREMENT_IDS] },
                field: { type: 'string', minLength: 1 },
                op: { enum: [...OUTCOME_EVIDENCE_OPS] },
                value: {},
                ref: { type: 'string', pattern: '^thresholds-v1:[A-Za-z0-9_.-]+$' },
              },
            },
          },
          satisfy: { enum: ['all', 'any', 'k_of_n'] },
          k: { type: 'integer', minimum: 1 },
          min_confidence: { type: 'number', minimum: 0, maximum: 1 },
          structural_only_ok: { type: 'boolean' },
        },
      },
    },
  },
} as const;
