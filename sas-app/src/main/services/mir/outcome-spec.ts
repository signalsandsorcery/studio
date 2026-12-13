/**
 * S-389: parse and validate an `outcome-1` spec (shared/types/outcome.types.ts) at the tool boundary.
 *
 * The runtime twin of OUTCOME_1_JSON_SCHEMA (ajv is a dev dependency only; a test proves the two agree
 * on valid and invalid specs). Errors are agent-readable sentences that name the clause / evidence index.
 */

import { isMeasurementId } from '../../../shared/types/measurement.types';
import {
  OUTCOME_CLAUSE_KINDS,
  OUTCOME_CLAUSE_MODES,
  OUTCOME_EVIDENCE_OPS,
  OUTCOME_SPEC_VERSION,
  type OutcomeClause,
  type OutcomeEvidence,
  type OutcomeScope,
  type OutcomeSpec,
} from '../../../shared/types/outcome.types';

export type OutcomeSpecParse = { ok: true; spec: OutcomeSpec } | { ok: false; errors: string[] };

const REF_PATTERN = /^thresholds-v1:[A-Za-z0-9_.-]+$/u;
const SPEC_KEYS = new Set(['version', 'sentence', 'clauses']);
const CLAUSE_KEYS = new Set(['id', 'kind', 'mode', 'scope', 'evidence', 'satisfy', 'k', 'min_confidence', 'structural_only_ok']);
const EVIDENCE_KEYS = new Set(['id', 'field', 'op', 'value', 'ref']);
const SCOPE_KEYS = new Set(['scene', 'track']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unknownKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(obj).filter((k) => !allowed.has(k));
}

function parseEvidence(raw: unknown, at: string, errors: string[]): OutcomeEvidence | null {
  if (!isRecord(raw)) {
    errors.push(`${at}: an evidence item must be an object`);
    return null;
  }
  const before = errors.length;
  const extra = unknownKeys(raw, EVIDENCE_KEYS);
  if (extra.length > 0) errors.push(`${at}: unknown key(s) ${extra.join(', ')}`);
  if (!isMeasurementId(raw.id)) errors.push(`${at}: id must be a measurement id (got ${JSON.stringify(raw.id)})`);
  if (typeof raw.field !== 'string' || raw.field === '') errors.push(`${at}: field must be a non-empty string`);
  if (typeof raw.op !== 'string' || !(OUTCOME_EVIDENCE_OPS as readonly string[]).includes(raw.op)) {
    errors.push(`${at}: op must be one of ${OUTCOME_EVIDENCE_OPS.join(' | ')}`);
  }
  const hasValue = Object.prototype.hasOwnProperty.call(raw, 'value');
  const hasRef = Object.prototype.hasOwnProperty.call(raw, 'ref');
  if (hasRef && (typeof raw.ref !== 'string' || !REF_PATTERN.test(raw.ref))) {
    errors.push(`${at}: ref must look like "thresholds-v1:<dotted path>"`);
  }
  if (raw.op === 'exists') {
    if (hasValue || hasRef) errors.push(`${at}: op "exists" takes neither value nor ref`);
  } else if (hasValue === hasRef) {
    errors.push(`${at}: give exactly one of value or ref`);
  }
  if (errors.length > before) return null;
  return {
    id: raw.id as OutcomeEvidence['id'],
    field: raw.field as string,
    op: raw.op as OutcomeEvidence['op'],
    ...(hasValue ? { value: raw.value as OutcomeEvidence['value'] } : {}),
    ...(hasRef ? { ref: raw.ref as string } : {}),
  };
}

function parseClause(raw: unknown, index: number, errors: string[]): OutcomeClause | null {
  const at = `clauses[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${at}: a clause must be an object`);
    return null;
  }
  const before = errors.length;
  const extra = unknownKeys(raw, CLAUSE_KEYS);
  if (extra.length > 0) errors.push(`${at}: unknown key(s) ${extra.join(', ')}`);
  if (raw.id !== undefined && typeof raw.id !== 'string') errors.push(`${at}: id must be a string`);
  if (typeof raw.kind !== 'string' || !(OUTCOME_CLAUSE_KINDS as readonly string[]).includes(raw.kind)) {
    errors.push(`${at}: kind must be one of ${OUTCOME_CLAUSE_KINDS.join(' | ')}`);
  }
  if (typeof raw.mode !== 'string' || !(OUTCOME_CLAUSE_MODES as readonly string[]).includes(raw.mode)) {
    errors.push(`${at}: mode must be one of ${OUTCOME_CLAUSE_MODES.join(' | ')}`);
  }
  let scope: OutcomeScope | undefined;
  if (raw.scope !== undefined) {
    if (!isRecord(raw.scope)) {
      errors.push(`${at}.scope: must be an object`);
    } else {
      const scopeExtra = unknownKeys(raw.scope, SCOPE_KEYS);
      if (scopeExtra.length > 0) errors.push(`${at}.scope: unknown key(s) ${scopeExtra.join(', ')}`);
      if (raw.scope.scene !== undefined && typeof raw.scope.scene !== 'string') errors.push(`${at}.scope.scene: must be a string`);
      if (raw.scope.track !== undefined && typeof raw.scope.track !== 'string') errors.push(`${at}.scope.track: must be a string`);
      scope = {
        ...(typeof raw.scope.scene === 'string' ? { scene: raw.scope.scene } : {}),
        ...(typeof raw.scope.track === 'string' ? { track: raw.scope.track } : {}),
      };
    }
  }
  const evidence: OutcomeEvidence[] = [];
  if (!Array.isArray(raw.evidence) || raw.evidence.length === 0) {
    errors.push(`${at}: evidence must be a non-empty array`);
  } else {
    raw.evidence.forEach((item: unknown, i: number) => {
      const parsed = parseEvidence(item, `${at}.evidence[${i}]`, errors);
      if (parsed) evidence.push(parsed);
    });
  }
  if (raw.satisfy !== undefined && raw.satisfy !== 'all' && raw.satisfy !== 'any' && raw.satisfy !== 'k_of_n') {
    errors.push(`${at}: satisfy must be all | any | k_of_n`);
  }
  if (raw.k !== undefined && (typeof raw.k !== 'number' || !Number.isInteger(raw.k) || raw.k < 1)) {
    errors.push(`${at}: k must be a positive integer`);
  }
  if (raw.satisfy === 'k_of_n') {
    if (raw.k === undefined) errors.push(`${at}: satisfy k_of_n needs k`);
    else if (typeof raw.k === 'number' && Array.isArray(raw.evidence) && raw.k > raw.evidence.length) {
      errors.push(`${at}: k (${raw.k}) exceeds the number of evidence items (${raw.evidence.length})`);
    }
  }
  if (
    raw.min_confidence !== undefined &&
    (typeof raw.min_confidence !== 'number' || raw.min_confidence < 0 || raw.min_confidence > 1)
  ) {
    errors.push(`${at}: min_confidence must be a number in [0, 1]`);
  }
  if (raw.structural_only_ok !== undefined && typeof raw.structural_only_ok !== 'boolean') {
    errors.push(`${at}: structural_only_ok must be a boolean`);
  }
  if (errors.length > before) return null;
  return {
    ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
    kind: raw.kind as OutcomeClause['kind'],
    mode: raw.mode as OutcomeClause['mode'],
    ...(scope ? { scope } : {}),
    evidence,
    ...(raw.satisfy !== undefined ? { satisfy: raw.satisfy as OutcomeClause['satisfy'] } : {}),
    ...(typeof raw.k === 'number' ? { k: raw.k } : {}),
    ...(typeof raw.min_confidence === 'number' ? { min_confidence: raw.min_confidence } : {}),
    ...(typeof raw.structural_only_ok === 'boolean' ? { structural_only_ok: raw.structural_only_ok } : {}),
  };
}

/** Parse an outcome-1 spec (an object, or its JSON text as the CLI passes it). */
export function parseOutcomeSpec(input: unknown): OutcomeSpecParse {
  let raw: unknown = input;
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      return { ok: false, errors: [`the outcome is not valid JSON: ${err instanceof Error ? err.message : String(err)}`] };
    }
  }
  if (!isRecord(raw)) return { ok: false, errors: ['the outcome must be a JSON object'] };
  const errors: string[] = [];
  const extra = unknownKeys(raw, SPEC_KEYS);
  if (extra.length > 0) errors.push(`unknown key(s) ${extra.join(', ')}`);
  if (raw.version !== OUTCOME_SPEC_VERSION) errors.push(`version must be "${OUTCOME_SPEC_VERSION}"`);
  if (raw.sentence !== undefined && typeof raw.sentence !== 'string') errors.push('sentence must be a string');
  const clauses: OutcomeClause[] = [];
  if (!Array.isArray(raw.clauses) || raw.clauses.length === 0) {
    errors.push('clauses must be a non-empty array');
  } else {
    raw.clauses.forEach((clause: unknown, i: number) => {
      const parsed = parseClause(clause, i, errors);
      if (parsed) clauses.push(parsed);
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    spec: {
      version: OUTCOME_SPEC_VERSION,
      ...(typeof raw.sentence === 'string' ? { sentence: raw.sentence } : {}),
      clauses,
    },
  };
}
