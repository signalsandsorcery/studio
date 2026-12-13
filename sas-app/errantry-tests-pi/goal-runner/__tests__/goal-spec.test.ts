/**
 * @jest-environment node
 *
 * S-393: goal-1 parsing + schema. The five shipped goals parse, cover every M0 clause kind, carry no tolerance of
 * their own outside thresholds-v1 refs / the user's explicit numbers, and the JSON schema agrees with the parser.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Ajv from 'ajv';

import { M0_VERIFIABLE_CLAUSE_KINDS } from '../../../src/shared/types/outcome.types';
import { GOAL_1_JSON_SCHEMA, loadGoalFile, parseGoal } from '../goal-spec';
import { loadYaml } from '../yaml';
import { GOALS_DIR, minimalGoalDoc, shippedGoals, shippedTrace, thresholds } from './helpers';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function errorsOf(doc: unknown, expectedId?: string): string[] {
  const parsed = parseGoal(doc, { thresholds: thresholds(), ...(expectedId ? { expectedId } : {}) });
  return parsed.ok ? [] : parsed.errors;
}

describe('the shipped goals (errantry-tests-pi/goals)', () => {
  const goals = shippedGoals();

  it('are exactly five, each valid, with a replay trace that names it', () => {
    expect(goals.map((g) => g.spec.id)).toEqual([
      'breakbeat-16-c-minor',
      'house-4-bars-124-loud-clean',
      'quiet-pad-d-minor-no-drums',
      'stock-pack-drum-loop',
      'waltz-8-bars-3-4-90',
    ]);
    for (const goal of goals) {
      expect(goal.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(shippedTrace(goal).goal).toBe(goal.spec.id);
    }
  });

  it('include the headline goal, verbatim', () => {
    const headline = goals.filter((g) => g.spec.tags.includes('headline'));
    expect(headline).toHaveLength(1);
    expect(headline[0].spec.sentence).toBe('a 16 bar break beat in C minor');
    expect(headline[0].spec.outcome.sentence).toBe('a 16 bar break beat in C minor');
  });

  it('cover every M0 clause kind at least once, and nothing else', () => {
    const kinds = new Set(goals.flatMap((g) => g.spec.outcome.clauses.map((c) => c.kind)));
    expect([...kinds].sort()).toEqual([...M0_VERIFIABLE_CLAUSE_KINDS].sort());
    const modes = new Set(goals.flatMap((g) => g.spec.outcome.clauses.map((c) => c.mode)));
    expect([...modes].sort()).toEqual(['forbidden', 'preferred', 'required']);
  });

  it('take tolerances only from thresholds-v1 (approx / ref) or the sentence', () => {
    for (const goal of goals) {
      for (const clause of goal.spec.outcome.clauses) {
        for (const ev of clause.evidence) {
          if (ev.ref !== undefined) expect(ev.ref.startsWith('thresholds-v1:')).toBe(true);
          if (typeof ev.value === 'number' && ev.op !== 'eq') {
            // A bare number compared with lt/lte/gt/gte/approx is the user's own number: it appears in the sentence.
            expect(goal.spec.sentence).toContain(String(Math.abs(ev.value)));
          }
        }
      }
    }
  });

  it('validate against goal-1.schema.json, which mirrors GOAL_1_JSON_SCHEMA', () => {
    const file = JSON.parse(fs.readFileSync(path.join(GOALS_DIR, 'goal-1.schema.json'), 'utf8')) as unknown;
    expect(file).toEqual(JSON.parse(JSON.stringify(GOAL_1_JSON_SCHEMA)));
    const validate = new Ajv({ strict: false }).compile(file as object);
    for (const name of fs.readdirSync(GOALS_DIR).filter((n) => n.endsWith('.goal.yaml'))) {
      const doc = loadYaml(fs.readFileSync(path.join(GOALS_DIR, name), 'utf8'));
      expect({ name, ok: validate(doc), errors: validate.errors ?? null }).toEqual({ name, ok: true, errors: null });
    }
  });
});

describe('parseGoal', () => {
  it('accepts the minimal goal and fills the outcome sentence from the goal', () => {
    const parsed = parseGoal(minimalGoalDoc(), { thresholds: thresholds() });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.goal.outcome.sentence).toBe('a 4 bar loop');
      expect(parsed.goal.setup.seed).toEqual([]);
      expect(parsed.goal.collateral.forbidTools).toEqual([]);
      expect(parsed.goal.trace).toBeNull();
    }
  });

  const cases: Array<[string, (d: Record<string, unknown>) => void, RegExp]> = [
    ['an unknown top-level key', (d) => (d.vibe = 'x'), /unknown key\(s\) vibe/],
    ['a wrong version', (d) => (d.version = 'goal-2'), /version must be "goal-1"/],
    ['a non-kebab id', (d) => (d.id = 'Tiny Goal'), /kebab-case/],
    ['an empty sentence', (d) => (d.sentence = ''), /sentence/],
    ['no tags', (d) => (d.tags = []), /tags/],
    ['a fixture without a name', (d) => (d.setup = { project: { kind: 'fixture' } }), /a fixture needs a name/],
    ['an unknown project kind', (d) => (d.setup = { project: { kind: 'cloud' } }), /blank \| fixture/],
    ['a seed without a tool', (d) => (d.setup = { project: { kind: 'blank' }, seed: [{ params: {} }] }), /seed\[0\]\.tool/],
    ['zero turns', (d) => (d.budgets = { turns: 0, wallClockSeconds: 30 }), /budgets\.turns/],
    ['a negative cost', (d) => (d.budgets = { turns: 3, wallClockSeconds: 30, costUsd: -1 }), /budgets\.costUsd/],
    ['another thresholds version', (d) => (d.thresholdsVersion = 'thresholds-v2'), /thresholdsVersion/],
    ['a bad forbidTools', (d) => (d.collateral = { forbidTools: [1] }), /forbidTools/],
  ];
  it.each(cases)('rejects %s', (_name, mutate, pattern) => {
    const doc = clone(minimalGoalDoc());
    mutate(doc);
    expect(errorsOf(doc).join('\n')).toMatch(pattern);
  });

  function withClause(clause: Record<string, unknown>): Record<string, unknown> {
    const doc = clone(minimalGoalDoc());
    doc.outcome = { version: 'outcome-1', clauses: [clause] };
    return doc;
  }

  it('rejects a clause kind the M0 verifier cannot decide', () => {
    const doc = withClause({ kind: 'genre', mode: 'required', evidence: [{ id: 'structural-1', field: 'genre', op: 'eq', value: 'polka' }] });
    expect(errorsOf(doc).join('\n')).toMatch(/not decided by the M0 verifier/);
  });

  it('rejects evidence a kind does not accept', () => {
    const doc = withClause({ kind: 'bars', mode: 'required', evidence: [{ id: 'tempo-1', field: 'bpm', op: 'eq', value: 4 }] });
    expect(errorsOf(doc).join('\n')).toMatch(/bars does not accept tempo-1/);
  });

  it('rejects a ref that is not in thresholds-v1', () => {
    const doc = withClause({ kind: 'no_silence', mode: 'required', evidence: [{ id: 'silence-1', field: 'peakDb', op: 'gt', ref: 'thresholds-v1:silence.nope' }] });
    expect(errorsOf(doc).join('\n')).toMatch(/no such leaf/);
  });

  it('rejects approx where thresholds-v1 has no tolerance (a tolerance never comes from code)', () => {
    const doc = withClause({ kind: 'no_clipping', mode: 'required', evidence: [{ id: 'lufs-1', field: 'samplePeakDb', op: 'approx', value: -1 }] });
    expect(errorsOf(doc).join('\n')).toMatch(/approx needs tolerances\.lufs-1\.samplePeakDb\.abs/);
  });

  it('rejects an unreadable key and a non-canonical role', () => {
    const key = withClause({ kind: 'key', mode: 'required', evidence: [{ id: 'structural-1', field: 'key', op: 'key_eq', value: 'H blue' }] });
    expect(errorsOf(key).join('\n')).toMatch(/key_eq needs a key/);
    const role = withClause({ kind: 'role_present', mode: 'required', evidence: [{ id: 'structural-1', field: 'roles', op: 'contains', value: 'breakbeat' }] });
    expect(errorsOf(role).join('\n')).toMatch(/not a canonical track role/);
  });

  it('rejects an outcome whose sentence is not the goal sentence, and an invalid outcome', () => {
    const doc = clone(minimalGoalDoc());
    (doc.outcome as Record<string, unknown>).sentence = 'something else';
    expect(errorsOf(doc).join('\n')).toMatch(/verbatim/);
    const bad = clone(minimalGoalDoc());
    bad.outcome = { version: 'outcome-1', clauses: [] };
    expect(errorsOf(bad).join('\n')).toMatch(/outcome: clauses must be a non-empty array/);
  });

  it('requires the id to equal the file name', () => {
    expect(errorsOf(minimalGoalDoc(), 'other').join('\n')).toMatch(/must equal the file name/);
  });

  it('agrees with the JSON schema on the invalid shapes the schema can express', () => {
    const validate = new Ajv({ strict: false }).compile(GOAL_1_JSON_SCHEMA as unknown as object);
    for (const [, mutate] of cases.filter(([n]) => !/thresholds version/.test(n))) {
      const doc = clone(minimalGoalDoc());
      mutate(doc);
      expect(validate(doc)).toBe(false);
      expect(errorsOf(doc).length).toBeGreaterThan(0);
    }
    expect(validate(minimalGoalDoc())).toBe(true);
  });
});

describe('loadGoalFile', () => {
  it('reads YAML with JSON types only and reports every error with the file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's393-goal-'));
    const file = path.join(dir, 'tiny.goal.yaml');
    fs.writeFileSync(
      file,
      [
        'version: goal-1',
        'id: tiny',
        'title: Tiny',
        'sentence: a 4 bar loop',
        'tags: [test]',
        'setup: { project: { kind: blank } }',
        'budgets: { turns: 5, wallClockSeconds: 30 }',
        'thresholdsVersion: thresholds-v1',
        'outcome:',
        '  version: outcome-1',
        '  clauses:',
        '    - { kind: meter, mode: required, evidence: [{ id: structural-1, field: timeSignature, op: eq, value: 3/4 }] }',
        '',
      ].join('\n')
    );
    const goal = loadGoalFile(file, thresholds());
    expect(goal.spec.outcome.clauses[0].evidence[0].value).toBe('3/4');
    fs.writeFileSync(path.join(dir, 'broken.goal.yaml'), 'version: goal-1\nid: wrong\n');
    expect(() => loadGoalFile(path.join(dir, 'broken.goal.yaml'), thresholds())).toThrow(/broken\.goal\.yaml: invalid goal/);
    expect(() => loadGoalFile(path.join(dir, 'x.yaml'), thresholds())).toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
