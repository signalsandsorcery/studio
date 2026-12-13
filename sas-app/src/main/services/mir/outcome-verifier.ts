/**
 * S-389: the outcome verifier — a PURE function: outcome-1 spec + measurements + thresholds →
 * verdict with per-clause, per-evidence results (measured value, expected value / threshold,
 * measurement id and status, why).
 *
 * Rules (README appendix B):
 *   - Evidence that cannot be decided is `unknown` — a missing or non-`ok` measurement, a reading
 *     below the clause's (or the thresholds file's) minimum confidence, a missing field, an `approx`
 *     with no tolerance in the thresholds file, an unresolvable ref.
 *   - `unknown` NEVER fails: a clause that is unknown caps the verdict at `partial`.
 *   - M0 decides the kinds in M0_VERIFIABLE_CLAUSE_KINDS; every other kind is unsupported → unknown.
 *   - Each kind accepts evidence only from the measurements that can speak to it (CLAUSE_EVIDENCE).
 *   - A kind that has acoustic evidence (tempo, key) is not SATISFIED by structural evidence alone
 *     unless the clause says `structural_only_ok: true`; structural evidence can still make it fail.
 *   - `preferred` clauses are reported, never move the verdict.
 * Tolerances and thresholds come ONLY from the thresholds file (thresholds.ts); this module has no
 * numeric tolerance of its own (guarded by a test).
 */

import {
  ACOUSTIC_MEASUREMENT_IDS,
  STRUCTURAL_MEASUREMENT_IDS,
  type Measurement,
  type MeasurementId,
  type MeasurementValue,
} from '../../../shared/types/measurement.types';
import {
  M0_VERIFIABLE_CLAUSE_KINDS,
  OUTCOME_SPEC_VERSION,
  type ClauseResult,
  type ClauseStatus,
  type EvidenceResult,
  type EvidenceStatus,
  type OutcomeClause,
  type OutcomeClauseKind,
  type OutcomeEvidence,
  type OutcomeSpec,
  type OutcomeVerification,
} from '../../../shared/types/outcome.types';
import { compareKeys, parseKeyText } from '../../../shared/utils/key-compare';
import { canonicalJson } from './measurement-envelope';
import { minConfidenceFor, resolveThresholdRef, toleranceFor, type Thresholds } from './thresholds';

/** Which measurements may serve as evidence for each M0-verifiable clause kind. */
export const CLAUSE_EVIDENCE: Readonly<Partial<Record<OutcomeClauseKind, ReadonlySet<MeasurementId>>>> = {
  bars: new Set<MeasurementId>(['structural-1']),
  meter: new Set<MeasurementId>(['structural-1']),
  tempo: new Set<MeasurementId>(['tempo-1', 'structural-1']),
  key: new Set<MeasurementId>(['key-1', 'structural-1', 'midi-1']),
  loudness: new Set<MeasurementId>(['lufs-1']),
  no_clipping: new Set<MeasurementId>(['lufs-1']),
  no_silence: new Set<MeasurementId>(['silence-1', 'lufs-1']),
  role_present: new Set<MeasurementId>(['structural-1']),
  provenance: new Set<MeasurementId>(['structural-1']),
};

/** The scope a clause was measured at (the tool resolves `clause.scope` to DB ids). */
export interface ClauseScopeIds {
  sceneId: string;
  /** null = the whole scene. */
  trackId: string | null;
}

export interface VerifyOutcomeInput {
  spec: OutcomeSpec;
  measurements: readonly Measurement[];
  thresholds: Thresholds;
  /** Per clause (same index), the scope its evidence must come from; omitted = any subject. */
  scopes?: ReadonlyArray<ClauseScopeIds | null>;
}

// ---------------------------------------------------------------------------
// Field paths
// ---------------------------------------------------------------------------

interface FieldRead {
  found: boolean;
  value: MeasurementValue;
}

function isObject(value: MeasurementValue): value is { [key: string]: MeasurementValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read a dotted path from measurement values. A segment ending in `[]` projects an array: the rest
 * of the path is read from every element and the results are flattened into one array.
 */
export function readField(values: MeasurementValue, field: string): FieldRead {
  const segments = field.split('.');
  const walk = (node: MeasurementValue, index: number): FieldRead => {
    if (index === segments.length) return { found: true, value: node };
    const segment = segments[index];
    const projects = segment.endsWith('[]');
    const key = projects ? segment.slice(0, segment.length - '[]'.length) : segment;
    if (!isObject(node) || !Object.prototype.hasOwnProperty.call(node, key)) return { found: false, value: null };
    const child = node[key];
    if (!projects) return walk(child, index + 1);
    if (!Array.isArray(child)) return { found: false, value: null };
    const collected: MeasurementValue[] = [];
    for (const element of child) {
      const read = walk(element, index + 1);
      if (!read.found) continue;
      if (Array.isArray(read.value)) collected.push(...read.value);
      else collected.push(read.value);
    }
    return { found: true, value: collected };
  };
  return walk(values, 0);
}

// ---------------------------------------------------------------------------
// Comparisons
// ---------------------------------------------------------------------------

type Comparison = { status: EvidenceStatus; reason?: string; tolerance?: EvidenceResult['tolerance']; thresholdRef?: string };

function sameValue(a: MeasurementValue, b: MeasurementValue): boolean {
  if (typeof a === 'string' && typeof b === 'string') return a.toLowerCase() === b.toLowerCase();
  if (typeof a === 'number' && typeof b === 'number') return a === b;
  return canonicalJson(a) === canonicalJson(b);
}

function asKey(value: MeasurementValue): { tonic: string | null; mode: string | null } | null {
  if (typeof value === 'string') {
    const parsed = parseKeyText(value);
    return parsed ? { tonic: parsed.tonic, mode: parsed.mode } : null;
  }
  if (isObject(value)) {
    const tonic = typeof value.tonic === 'string' ? value.tonic : null;
    const mode = typeof value.mode === 'string' ? value.mode : null;
    return tonic ? { tonic, mode } : null;
  }
  return null;
}

function decided(pass: boolean): Comparison {
  return { status: pass ? 'pass' : 'fail' };
}

function unknown(reason: string): Comparison {
  return { status: 'unknown', reason };
}

function compare(
  evidence: OutcomeEvidence,
  measured: MeasurementValue,
  expected: MeasurementValue,
  thresholds: Thresholds
): Comparison {
  switch (evidence.op) {
    case 'exists':
      return decided(measured !== null && !(Array.isArray(measured) && measured.length === 0));
    case 'eq':
      return decided(sameValue(measured, expected));
    case 'ne':
      return decided(!sameValue(measured, expected));
    case 'lt':
    case 'lte':
    case 'gt':
    case 'gte': {
      if (typeof measured !== 'number' || typeof expected !== 'number') return unknown(`${evidence.op} needs two numbers`);
      if (evidence.op === 'lt') return decided(measured < expected);
      if (evidence.op === 'lte') return decided(measured <= expected);
      if (evidence.op === 'gt') return decided(measured > expected);
      return decided(measured >= expected);
    }
    case 'approx': {
      if (typeof measured !== 'number' || typeof expected !== 'number') return unknown('approx needs two numbers');
      const tolerance = toleranceFor(thresholds, evidence.id, evidence.field);
      if (!tolerance) return unknown(`no tolerance for ${evidence.id}.${evidence.field} in ${thresholds.version} (tolerances.${evidence.id}.${evidence.field}.abs)`);
      const multiples = tolerance.multiples ?? [1];
      const pass = multiples.some((m) => Math.abs(measured * m - expected) <= tolerance.abs);
      return {
        status: pass ? 'pass' : 'fail',
        tolerance: { abs: tolerance.abs, ...(tolerance.multiples ? { multiples: tolerance.multiples } : {}) },
        thresholdRef: `${thresholds.version}:${tolerance.path}`,
      };
    }
    case 'in':
    case 'not_in': {
      if (!Array.isArray(expected)) return unknown(`${evidence.op} needs an array value`);
      if (Array.isArray(measured)) return unknown(`${evidence.op} compares one value, the field is an array (use contains)`);
      const member = expected.some((e) => sameValue(measured, e));
      return decided(evidence.op === 'in' ? member : !member);
    }
    case 'contains':
    case 'not_contains': {
      let has: boolean;
      if (Array.isArray(measured)) has = measured.some((m) => sameValue(m, expected));
      else if (typeof measured === 'string' && typeof expected === 'string') has = measured.toLowerCase().includes(expected.toLowerCase());
      else return unknown(`${evidence.op} needs an array or string field`);
      return decided(evidence.op === 'contains' ? has : !has);
    }
    case 'matches': {
      if (typeof expected !== 'string') return unknown('matches needs a regular-expression string');
      let pattern: RegExp;
      try {
        pattern = new RegExp(expected, 'iu');
      } catch {
        return unknown(`"${expected}" is not a valid regular expression`);
      }
      if (typeof measured === 'string') return decided(pattern.test(measured));
      if (Array.isArray(measured)) return decided(measured.some((m) => typeof m === 'string' && pattern.test(m)));
      return unknown('matches needs a string or array field');
    }
    case 'key_eq': {
      const a = asKey(measured);
      const b = asKey(expected);
      if (!a || !b) return unknown('key_eq needs two readable keys');
      const same = compareKeys(a.tonic, a.mode, b.tonic, b.mode);
      return same === null ? unknown('a key could not be read') : decided(same);
    }
  }
}

// ---------------------------------------------------------------------------
// Evidence → clause → verdict
// ---------------------------------------------------------------------------

function pickMeasurement(measurements: readonly Measurement[], id: MeasurementId, scope: ClauseScopeIds | null): Measurement | null {
  const candidates = measurements.filter(
    (m) => m.id === id && (scope === null || (m.subject.sceneId === scope.sceneId && m.subject.trackId === scope.trackId))
  );
  if (candidates.length === 0) return null;
  const rank = (m: Measurement): number => (m.status === 'ok' ? 1 : 0);
  return [...candidates].sort((a, b) => rank(b) - rank(a) || b.measuredAt.localeCompare(a.measuredAt))[0];
}

function evaluateEvidence(
  clause: OutcomeClause,
  evidence: OutcomeEvidence,
  measurements: readonly Measurement[],
  scope: ClauseScopeIds | null,
  thresholds: Thresholds
): EvidenceResult {
  const base = { evidence, measurementId: evidence.id };
  const allowed = CLAUSE_EVIDENCE[clause.kind];
  if (!allowed || !allowed.has(evidence.id)) {
    return {
      ...base,
      status: 'unknown',
      measurementStatus: 'missing',
      measured: null,
      expected: evidence.value ?? null,
      confidence: null,
      reason: `${evidence.id} is not evidence for a ${clause.kind} clause`,
    };
  }
  const measurement = pickMeasurement(measurements, evidence.id, scope);
  if (!measurement) {
    return {
      ...base,
      status: 'unknown',
      measurementStatus: 'missing',
      measured: null,
      expected: evidence.value ?? null,
      confidence: null,
      reason: `no ${evidence.id} measurement for this scope`,
    };
  }
  const withMeasurement = { ...base, measurementStatus: measurement.status, confidence: measurement.confidence };

  let expected: MeasurementValue = evidence.value ?? null;
  let thresholdRef: string | undefined;
  if (evidence.ref !== undefined) {
    const resolved = resolveThresholdRef(thresholds, evidence.ref);
    if (!resolved.ok) {
      return { ...withMeasurement, status: 'unknown', measured: null, expected: null, reason: resolved.reason };
    }
    expected = resolved.value;
    thresholdRef = evidence.ref;
  }

  if (measurement.status !== 'ok' || measurement.values === null) {
    return {
      ...withMeasurement,
      status: 'unknown',
      measured: null,
      expected,
      ...(thresholdRef ? { thresholdRef } : {}),
      reason: `${evidence.id} is ${measurement.status}${measurement.reason ? `: ${measurement.reason}` : ''}`,
    };
  }

  const floor = clause.min_confidence ?? minConfidenceFor(thresholds, evidence.id)?.value ?? null;
  if (floor !== null && measurement.confidence !== null && measurement.confidence < floor) {
    return {
      ...withMeasurement,
      status: 'unknown',
      measured: null,
      expected,
      ...(thresholdRef ? { thresholdRef } : {}),
      reason: `${evidence.id} confidence ${measurement.confidence} is below ${floor}`,
    };
  }

  const read = readField(measurement.values, evidence.field);
  if (!read.found) {
    return {
      ...withMeasurement,
      status: 'unknown',
      measured: null,
      expected,
      ...(thresholdRef ? { thresholdRef } : {}),
      reason: `${evidence.id} has no field "${evidence.field}"`,
    };
  }
  if (read.value === null && evidence.op !== 'exists' && evidence.op !== 'eq' && evidence.op !== 'ne') {
    return {
      ...withMeasurement,
      status: 'unknown',
      measured: null,
      expected,
      ...(thresholdRef ? { thresholdRef } : {}),
      reason: `${evidence.id}.${evidence.field} has no value`,
    };
  }

  const comparison = compare(evidence, read.value, expected, thresholds);
  return {
    ...withMeasurement,
    status: comparison.status,
    measured: read.value,
    expected,
    ...(comparison.tolerance ? { tolerance: comparison.tolerance } : {}),
    ...(thresholdRef || comparison.thresholdRef ? { thresholdRef: thresholdRef ?? comparison.thresholdRef } : {}),
    ...(comparison.reason ? { reason: comparison.reason } : {}),
  };
}

/** Combine evidence statuses by the clause's `satisfy`. */
export function combineEvidence(statuses: readonly EvidenceStatus[], satisfy: OutcomeClause['satisfy'], k?: number): EvidenceStatus {
  const passes = statuses.filter((s) => s === 'pass').length;
  const fails = statuses.filter((s) => s === 'fail').length;
  const unknowns = statuses.length - passes - fails;
  if (satisfy === 'any') {
    if (passes > 0) return 'pass';
    return unknowns > 0 ? 'unknown' : 'fail';
  }
  if (satisfy === 'k_of_n') {
    const need = k ?? statuses.length;
    if (passes >= need) return 'pass';
    return passes + unknowns < need ? 'fail' : 'unknown';
  }
  if (fails > 0) return 'fail';
  return unknowns > 0 ? 'unknown' : 'pass';
}

function hasBothClasses(kind: OutcomeClauseKind): boolean {
  const allowed = CLAUSE_EVIDENCE[kind];
  if (!allowed) return false;
  const ids = [...allowed];
  return ids.some((id) => ACOUSTIC_MEASUREMENT_IDS.has(id)) && ids.some((id) => STRUCTURAL_MEASUREMENT_IDS.has(id));
}

function clauseLabel(clause: OutcomeClause, index: number): string {
  return clause.id ?? `${index}:${clause.kind}`;
}

function evaluateClause(
  clause: OutcomeClause,
  index: number,
  measurements: readonly Measurement[],
  scope: ClauseScopeIds | null,
  thresholds: Thresholds
): ClauseResult {
  const label = clauseLabel(clause, index);
  if (!M0_VERIFIABLE_CLAUSE_KINDS.has(clause.kind)) {
    const reason = `a ${clause.kind} clause is not verifiable yet (unsupported in M0)`;
    return {
      clause,
      label,
      status: 'unknown',
      reason,
      evidence: clause.evidence.map((evidence) => ({
        evidence,
        status: 'unknown',
        measurementId: evidence.id,
        measurementStatus: 'unsupported',
        measured: null,
        expected: evidence.value ?? null,
        confidence: null,
        reason,
      })),
    };
  }
  const results = clause.evidence.map((e) => evaluateEvidence(clause, e, measurements, scope, thresholds));
  const raw = combineEvidence(
    results.map((r) => r.status),
    clause.satisfy ?? 'all',
    clause.k
  );
  // `preferred` reads like `required`; only the verdict treats it differently.
  const forbidden = clause.mode === 'forbidden';
  let status: ClauseStatus = raw === 'unknown' ? 'unknown' : (raw === 'pass') !== forbidden ? 'satisfied' : 'unsatisfied';
  let reason: string | undefined;
  if (status === 'satisfied' && clause.structural_only_ok !== true && hasBothClasses(clause.kind)) {
    const acousticSupport = results.some(
      (r) => ACOUSTIC_MEASUREMENT_IDS.has(r.measurementId) && r.status === (forbidden ? 'fail' : 'pass')
    );
    if (!acousticSupport) {
      status = 'unknown';
      reason = 'satisfied by structural evidence only (what was intended, not what sounds); structural_only_ok is false';
    }
  }
  if (!reason && status === 'unknown') {
    reason = results.find((r) => r.status === 'unknown')?.reason ?? 'undecided';
  }
  return { clause, label, status, evidence: results, ...(reason ? { reason } : {}) };
}

/** Verify an outcome. Pure: no I/O, no clock. */
export function verifyOutcome(input: VerifyOutcomeInput): OutcomeVerification {
  const clauses = input.spec.clauses.map((clause, index) =>
    evaluateClause(clause, index, input.measurements, input.scopes?.[index] ?? null, input.thresholds)
  );
  const hard = clauses.filter((c) => c.clause.mode !== 'preferred');
  const preferred = clauses.filter((c) => c.clause.mode === 'preferred');
  const summary = {
    satisfied: hard.filter((c) => c.status === 'satisfied').length,
    unsatisfied: hard.filter((c) => c.status === 'unsatisfied').length,
    unknown: hard.filter((c) => c.status === 'unknown').length,
    preferredMet: preferred.filter((c) => c.status === 'satisfied').length,
    preferredUnmet: preferred.filter((c) => c.status === 'unsatisfied').length,
  };
  let verdict: OutcomeVerification['verdict'];
  let reason: string;
  if (summary.unsatisfied > 0) {
    verdict = 'failed';
    reason = `failed: ${hard.filter((c) => c.status === 'unsatisfied').map((c) => c.label).join(', ')}`;
  } else if (hard.length === 0) {
    verdict = 'partial';
    reason = 'no required or forbidden clause to verify (preferred clauses never achieve an outcome)';
  } else if (summary.unknown > 0) {
    verdict = 'partial';
    reason = `could not verify: ${hard.filter((c) => c.status === 'unknown').map((c) => c.label).join(', ')}`;
  } else {
    verdict = 'achieved';
    reason = `every required/forbidden clause verified (${summary.satisfied})`;
  }
  return { version: OUTCOME_SPEC_VERSION, verdict, thresholdsVersion: input.thresholds.version, clauses, summary, reason };
}
