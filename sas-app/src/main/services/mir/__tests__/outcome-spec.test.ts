/**
 * S-389 — outcome-1 parsing at the tool boundary, and agreement with the normative JSON Schema
 * (OUTCOME_1_JSON_SCHEMA, validated here with ajv, a dev dependency).
 */
import { describe, it, expect } from '@jest/globals';
import Ajv from 'ajv';

import { OUTCOME_1_JSON_SCHEMA } from '../../../../shared/types/outcome.types';
import { parseOutcomeSpec } from '../outcome-spec';

const VALID: unknown[] = [
  {
    version: 'outcome-1',
    sentence: 'a 16-bar breakbeat in C minor that does not clip',
    clauses: [
      { kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 16 }] },
      {
        id: 'key',
        kind: 'key',
        mode: 'required',
        evidence: [
          { id: 'key-1', field: 'key', op: 'key_eq', value: 'C minor' },
          { id: 'structural-1', field: 'key', op: 'key_eq', value: { tonic: 'C', mode: 'minor' } },
        ],
        satisfy: 'any',
        min_confidence: 0.5,
      },
      {
        kind: 'no_clipping',
        mode: 'required',
        scope: { scene: 'Chorus' },
        evidence: [{ id: 'lufs-1', field: 'preTrimPeakDb', op: 'lte', ref: 'thresholds-v1:clipping.max_pre_trim_peak_db' }],
      },
      {
        kind: 'genre',
        mode: 'preferred',
        evidence: [
          { id: 'structural-1', field: 'genre', op: 'eq', value: 'breakbeat' },
          { id: 'structural-1', field: 'roles', op: 'contains', value: 'drums' },
        ],
        satisfy: 'k_of_n',
        k: 1,
        structural_only_ok: true,
      },
      { kind: 'role_present', mode: 'forbidden', scope: { scene: 'Intro', track: 'Bass' }, evidence: [{ id: 'structural-1', field: 'roles', op: 'exists' }] },
    ],
  },
];

const INVALID: Array<[string, unknown]> = [
  ['wrong version', { version: 'outcome-2', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] }],
  ['no clauses', { version: 'outcome-1', clauses: [] }],
  ['unknown top-level key', { version: 'outcome-1', goal: 'x', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] }],
  ['unknown kind', { version: 'outcome-1', clauses: [{ kind: 'vibe', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] }],
  ['unknown mode', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'must', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] }],
  ['empty evidence', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', evidence: [] }] }],
  ['unknown measurement id', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'bars-9', field: 'bars', op: 'eq', value: 4 }] }] }],
  ['unknown op', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'about', value: 4 }] }] }],
  ['empty field', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: '', op: 'eq', value: 4 }] }] }],
  ['bad ref', { version: 'outcome-1', clauses: [{ kind: 'loudness', mode: 'required', evidence: [{ id: 'lufs-1', field: 'integratedLufs', op: 'lte', ref: 'my-file:x' }] }] }],
  ['bad satisfy', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', satisfy: 'most', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] }],
  ['k below 1', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', satisfy: 'k_of_n', k: 0, evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] }],
  ['confidence above 1', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', min_confidence: 2, evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] }],
  ['unknown scope key', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', scope: { deck: 'a' }, evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] }],
  ['unknown clause key', { version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', weight: 2, evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }] }],
];

describe('parseOutcomeSpec', () => {
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(OUTCOME_1_JSON_SCHEMA as unknown as object);

  it.each(VALID.map((v, i) => [i, v]))('valid spec %i parses and the JSON Schema accepts it', (_i, spec) => {
    const parsed = parseOutcomeSpec(spec);
    expect(parsed.ok).toBe(true);
    expect(validate(spec)).toBe(true);
    if (parsed.ok) expect(parsed.spec).toEqual(spec);
  });

  it.each(INVALID)('%s: refused by the parser AND the JSON Schema', (_name, spec) => {
    const parsed = parseOutcomeSpec(spec);
    expect(parsed.ok).toBe(false);
    expect(validate(spec)).toBe(false);
  });

  it('parser-only rules (beyond what JSON Schema can say) name the clause', () => {
    const both = parseOutcomeSpec({
      version: 'outcome-1',
      clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4, ref: 'thresholds-v1:x' }] }],
    });
    expect(both).toMatchObject({ ok: false, errors: [expect.stringContaining('clauses[0].evidence[0]: give exactly one of value or ref')] });
    const neither = parseOutcomeSpec({ version: 'outcome-1', clauses: [{ kind: 'bars', mode: 'required', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq' }] }] });
    expect(neither.ok).toBe(false);
    const existsWithValue = parseOutcomeSpec({
      version: 'outcome-1',
      clauses: [{ kind: 'role_present', mode: 'required', evidence: [{ id: 'structural-1', field: 'roles', op: 'exists', value: 1 }] }],
    });
    expect(existsWithValue).toMatchObject({ ok: false, errors: [expect.stringContaining('takes neither')] });
    const kTooBig = parseOutcomeSpec({
      version: 'outcome-1',
      clauses: [{ kind: 'bars', mode: 'required', satisfy: 'k_of_n', k: 3, evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }],
    });
    expect(kTooBig).toMatchObject({ ok: false, errors: [expect.stringContaining('exceeds')] });
    const kMissing = parseOutcomeSpec({
      version: 'outcome-1',
      clauses: [{ kind: 'bars', mode: 'required', satisfy: 'k_of_n', evidence: [{ id: 'structural-1', field: 'bars', op: 'eq', value: 4 }] }],
    });
    expect(kMissing).toMatchObject({ ok: false, errors: [expect.stringContaining('needs k')] });
  });

  it('accepts the JSON text the CLI sends; refuses non-JSON and non-objects', () => {
    expect(parseOutcomeSpec(JSON.stringify(VALID[0])).ok).toBe(true);
    expect(parseOutcomeSpec('{nope')).toMatchObject({ ok: false, errors: [expect.stringContaining('not valid JSON')] });
    expect(parseOutcomeSpec([1, 2])).toMatchObject({ ok: false });
    expect(parseOutcomeSpec(null)).toMatchObject({ ok: false });
  });
});
