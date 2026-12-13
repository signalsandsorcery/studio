/**
 * S-393 (Chat-to-DAW M0, track B): `goal-1`, one goal the runner evaluates — `errantry-tests-pi/goals/*.goal.yaml`.
 *
 * A goal is the user's sentence (verbatim), the `outcome-1` spec it is judged by (S-389's types, M0 clause kinds
 * only), how the project is set up before the agent acts, the agent's budgets, and tags. Every tolerance in the
 * outcome is a `thresholds-v1:` ref (or an `approx`, whose tolerance lives in thresholds-v1) or an explicit range in
 * the goal itself; nothing here supplies a default number.
 *
 * `parseGoal` is the runtime validator; `GOAL_1_JSON_SCHEMA` (mirrored in `goals/goal-1.schema.json`) is the
 * normative shape. A test proves the two agree on every shipped goal and on the invalid fixtures.
 *
 * Design: sas-app-mgmt/docs/programs/chat-to-daw/README.md appendix B ("Harness = evolve Errantry"), M0.md S-393.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { M0_VERIFIABLE_CLAUSE_KINDS, OUTCOME_1_JSON_SCHEMA, type OutcomeSpec } from '../../src/shared/types/outcome.types';
import { parseOutcomeSpec } from '../../src/main/services/mir/outcome-spec';
import { CLAUSE_EVIDENCE } from '../../src/main/services/mir/outcome-verifier';
import { resolveThresholdRef, toleranceFor, type Thresholds } from '../../src/main/services/mir/thresholds';
import { parseKeyText } from '../../src/shared/utils/key-compare';
import { LLM_PROMPT_ROLES } from '../../src/music-engine/constants/instrument-classification';
import { loadYaml } from './yaml';

export const GOAL_SPEC_VERSION = 'goal-1' as const;
export const GOAL_FILE_SUFFIX = '.goal.yaml';

export type GoalProjectSetup = { kind: 'blank' } | { kind: 'fixture'; name: string };

/** An LLM-less call the harness makes before the agent acts (the design's "LLM-less seed"). */
export interface GoalSeedCall {
  tool: string;
  params: Record<string, unknown>;
}

export interface GoalBudgets {
  /** Agent turns (LLM round trips; the replay driver counts one per recorded turn). */
  turns: number;
  /** Wall clock for the ACT phase; the driver is stopped when it runs out. */
  wallClockSeconds: number;
  /** Spend ceiling for a real-token driver (absent = no ceiling stated by the goal). */
  costUsd?: number;
}

export interface GoalCollateralPolicy {
  /** Tools the agent must not run while working this goal (an intent of one is a collateral violation). */
  forbidTools: string[];
}

export interface GoalSpec {
  version: typeof GOAL_SPEC_VERSION;
  /** Kebab-case id; equals the file name without `.goal.yaml`. */
  id: string;
  title: string;
  /** The user's words, verbatim (passed to goal_create as `brief`; never interpreted by the runner). */
  sentence: string;
  tags: string[];
  setup: { project: GoalProjectSetup; seed: GoalSeedCall[] };
  budgets: GoalBudgets;
  thresholdsVersion: string;
  /** The outcome-1 spec; its `sentence` is the goal's sentence. */
  outcome: OutcomeSpec;
  collateral: GoalCollateralPolicy;
  /** The replay trace, relative to the goal file (absent = no replay for this goal). */
  trace: string | null;
}

export interface LoadedGoal {
  spec: GoalSpec;
  /** Absolute path of the goal file. */
  file: string;
  /** sha256 of the goal file's bytes (the report pins which goal was run). */
  sha256: string;
}

export type GoalParse = { ok: true; goal: GoalSpec } | { ok: false; errors: string[] };

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const GOAL_KEYS = new Set(['version', 'id', 'title', 'sentence', 'tags', 'setup', 'budgets', 'thresholdsVersion', 'outcome', 'collateral', 'trace']);
const SETUP_KEYS = new Set(['project', 'seed']);
const PROJECT_KEYS = new Set(['kind', 'name']);
const SEED_KEYS = new Set(['tool', 'params']);
const BUDGET_KEYS = new Set(['turns', 'wallClockSeconds', 'costUsd']);
const COLLATERAL_KEYS = new Set(['forbidTools']);
const ROLE_OPS = new Set(['contains', 'not_contains', 'eq', 'ne', 'in', 'not_in']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extraKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  return Object.keys(obj).filter((k) => !allowed.has(k));
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function parseSetup(raw: unknown, errors: string[]): GoalSpec['setup'] | null {
  if (!isRecord(raw)) {
    errors.push('setup: must be an object with project (and optional seed)');
    return null;
  }
  const before = errors.length;
  const extra = extraKeys(raw, SETUP_KEYS);
  if (extra.length > 0) errors.push(`setup: unknown key(s) ${extra.join(', ')}`);
  let project: GoalProjectSetup | null = null;
  if (!isRecord(raw.project)) {
    errors.push('setup.project: must be {kind: blank} or {kind: fixture, name}');
  } else {
    const p = raw.project;
    const pExtra = extraKeys(p, PROJECT_KEYS);
    if (pExtra.length > 0) errors.push(`setup.project: unknown key(s) ${pExtra.join(', ')}`);
    if (p.kind === 'blank') {
      if (p.name !== undefined) errors.push('setup.project: a blank project takes no name');
      project = { kind: 'blank' };
    } else if (p.kind === 'fixture') {
      if (typeof p.name !== 'string' || p.name.trim() === '') errors.push('setup.project.name: a fixture needs a name');
      else project = { kind: 'fixture', name: p.name };
    } else {
      errors.push('setup.project.kind: must be blank | fixture');
    }
  }
  const seed: GoalSeedCall[] = [];
  if (raw.seed !== undefined) {
    if (!Array.isArray(raw.seed)) {
      errors.push('setup.seed: must be a list of {tool, params}');
    } else {
      raw.seed.forEach((item: unknown, i: number) => {
        if (!isRecord(item)) {
          errors.push(`setup.seed[${i}]: must be {tool, params}`);
          return;
        }
        const sExtra = extraKeys(item, SEED_KEYS);
        if (sExtra.length > 0) errors.push(`setup.seed[${i}]: unknown key(s) ${sExtra.join(', ')}`);
        if (typeof item.tool !== 'string' || item.tool === '') errors.push(`setup.seed[${i}].tool: a tool name is required`);
        if (item.params !== undefined && !isRecord(item.params)) errors.push(`setup.seed[${i}].params: must be an object`);
        if (typeof item.tool === 'string' && item.tool !== '' && (item.params === undefined || isRecord(item.params))) {
          seed.push({ tool: item.tool, params: isRecord(item.params) ? item.params : {} });
        }
      });
    }
  }
  if (errors.length > before || project === null) return null;
  return { project, seed };
}

function parseBudgets(raw: unknown, errors: string[]): GoalBudgets | null {
  if (!isRecord(raw)) {
    errors.push('budgets: must be {turns, wallClockSeconds, costUsd?}');
    return null;
  }
  const before = errors.length;
  const extra = extraKeys(raw, BUDGET_KEYS);
  if (extra.length > 0) errors.push(`budgets: unknown key(s) ${extra.join(', ')}`);
  if (!isPositiveInteger(raw.turns)) errors.push('budgets.turns: must be a positive integer');
  if (!isPositiveNumber(raw.wallClockSeconds)) errors.push('budgets.wallClockSeconds: must be a positive number');
  if (raw.costUsd !== undefined && !isPositiveNumber(raw.costUsd)) errors.push('budgets.costUsd: must be a positive number');
  if (errors.length > before) return null;
  return {
    turns: raw.turns as number,
    wallClockSeconds: raw.wallClockSeconds as number,
    ...(typeof raw.costUsd === 'number' ? { costUsd: raw.costUsd } : {}),
  };
}

function parseCollateral(raw: unknown, errors: string[]): GoalCollateralPolicy | null {
  if (raw === undefined) return { forbidTools: [] };
  if (!isRecord(raw)) {
    errors.push('collateral: must be {forbidTools: [...]}');
    return null;
  }
  const extra = extraKeys(raw, COLLATERAL_KEYS);
  if (extra.length > 0) errors.push(`collateral: unknown key(s) ${extra.join(', ')}`);
  if (raw.forbidTools === undefined) return extra.length > 0 ? null : { forbidTools: [] };
  if (!Array.isArray(raw.forbidTools) || !raw.forbidTools.every((t: unknown) => typeof t === 'string' && t !== '')) {
    errors.push('collateral.forbidTools: must be a list of tool names');
    return null;
  }
  return extra.length > 0 ? null : { forbidTools: [...(raw.forbidTools as string[])] };
}

/**
 * The M0 rules beyond outcome-1's shape: only the clause kinds the M0 verifier decides, only the measurements a kind
 * accepts, every ref resolves in the thresholds file, every `approx` has a tolerance there, key values parse, role
 * values are canonical roles (LLM_PROMPT_ROLES — never a second list).
 */
function checkOutcomeForM0(spec: OutcomeSpec, thresholds: Thresholds, errors: string[]): void {
  const roles = new Set<string>(LLM_PROMPT_ROLES);
  spec.clauses.forEach((clause, ci) => {
    const at = `outcome.clauses[${ci}]`;
    if (!M0_VERIFIABLE_CLAUSE_KINDS.has(clause.kind)) {
      errors.push(`${at}: kind "${clause.kind}" is not decided by the M0 verifier (M0 kinds: ${[...M0_VERIFIABLE_CLAUSE_KINDS].join(', ')})`);
      return;
    }
    const allowed = CLAUSE_EVIDENCE[clause.kind];
    clause.evidence.forEach((ev, ei) => {
      const eat = `${at}.evidence[${ei}]`;
      if (!allowed?.has(ev.id)) {
        errors.push(`${eat}: ${clause.kind} does not accept ${ev.id} evidence (accepts ${[...(allowed ?? [])].join(', ')})`);
      }
      if (ev.ref !== undefined) {
        const resolved = resolveThresholdRef(thresholds, ev.ref);
        if (!resolved.ok) errors.push(`${eat}: ${resolved.reason}`);
      }
      if (ev.op === 'approx' && toleranceFor(thresholds, ev.id, ev.field) === null) {
        errors.push(`${eat}: approx needs tolerances.${ev.id}.${ev.field}.abs in ${thresholds.version} (write an explicit range with gte/lte instead)`);
      }
      if (ev.op === 'key_eq' && (typeof ev.value !== 'string' || parseKeyText(ev.value) === null)) {
        errors.push(`${eat}: key_eq needs a key like "C minor" (got ${JSON.stringify(ev.value)})`);
      }
      if (clause.kind === 'role_present' && ev.id === 'structural-1' && ev.field === 'roles' && ROLE_OPS.has(ev.op)) {
        const values = Array.isArray(ev.value) ? ev.value : [ev.value];
        for (const v of values) {
          if (typeof v !== 'string' || !roles.has(v)) errors.push(`${eat}: "${String(v)}" is not a canonical track role (LLM_PROMPT_ROLES)`);
        }
      }
    });
  });
}

/** Validate a parsed goal document. `expectedId` (the file's base name) must equal the goal's id when given. */
export function parseGoal(raw: unknown, opts: { thresholds: Thresholds; expectedId?: string }): GoalParse {
  if (!isRecord(raw)) return { ok: false, errors: ['a goal must be a YAML mapping'] };
  const errors: string[] = [];
  const extra = extraKeys(raw, GOAL_KEYS);
  if (extra.length > 0) errors.push(`unknown key(s) ${extra.join(', ')}`);
  if (raw.version !== GOAL_SPEC_VERSION) errors.push(`version must be "${GOAL_SPEC_VERSION}"`);
  if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) errors.push('id: must be kebab-case (a-z, 0-9, -)');
  else if (opts.expectedId !== undefined && raw.id !== opts.expectedId) {
    errors.push(`id "${raw.id}" must equal the file name ("${opts.expectedId}${GOAL_FILE_SUFFIX}")`);
  }
  if (typeof raw.title !== 'string' || raw.title.trim() === '') errors.push('title: a non-empty string is required');
  if (typeof raw.sentence !== 'string' || raw.sentence.trim() === '') errors.push("sentence: the user's words are required");
  if (!Array.isArray(raw.tags) || raw.tags.length === 0 || !raw.tags.every((t: unknown) => typeof t === 'string' && t !== '')) {
    errors.push('tags: a non-empty list of strings is required');
  }
  const setup = parseSetup(raw.setup, errors);
  const budgets = parseBudgets(raw.budgets, errors);
  const collateral = parseCollateral(raw.collateral, errors);
  if (raw.thresholdsVersion !== opts.thresholds.version) {
    errors.push(`thresholdsVersion: must be "${opts.thresholds.version}" (the thresholds file the outcome's refs name)`);
  }
  if (raw.trace !== undefined && (typeof raw.trace !== 'string' || raw.trace.trim() === '')) errors.push('trace: must be a relative path');

  let outcome: OutcomeSpec | null = null;
  const parsedOutcome = parseOutcomeSpec(raw.outcome);
  if (!parsedOutcome.ok) {
    errors.push(...parsedOutcome.errors.map((e: string) => `outcome: ${e}`));
  } else {
    outcome = parsedOutcome.spec;
    if (outcome.sentence !== undefined && outcome.sentence !== raw.sentence) {
      errors.push('outcome.sentence: must be the goal sentence verbatim (or omitted)');
    }
    checkOutcomeForM0(outcome, opts.thresholds, errors);
  }
  if (errors.length > 0 || !setup || !budgets || !collateral || !outcome) return { ok: false, errors };
  const sentence = raw.sentence as string;
  return {
    ok: true,
    goal: {
      version: GOAL_SPEC_VERSION,
      id: raw.id as string,
      title: raw.title as string,
      sentence,
      tags: [...(raw.tags as string[])],
      setup,
      budgets,
      thresholdsVersion: opts.thresholds.version,
      outcome: { ...outcome, sentence },
      collateral,
      trace: typeof raw.trace === 'string' ? raw.trace : null,
    },
  };
}

/** Read, parse and validate one `*.goal.yaml`. Throws with every error when it is invalid. */
export function loadGoalFile(file: string, thresholds: Thresholds): LoadedGoal {
  const absolute = path.resolve(file);
  const bytes = fs.readFileSync(absolute);
  const base = path.basename(absolute);
  if (!base.endsWith(GOAL_FILE_SUFFIX)) throw new Error(`${absolute}: a goal file is named <id>${GOAL_FILE_SUFFIX}`);
  const raw = loadYaml(bytes.toString('utf8'), absolute);
  const parsed = parseGoal(raw, { thresholds, expectedId: base.slice(0, -GOAL_FILE_SUFFIX.length) });
  if (!parsed.ok) throw new Error(`${absolute}: invalid goal:\n  - ${parsed.errors.join('\n  - ')}`);
  return { spec: parsed.goal, file: absolute, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

/** Every goal in a directory, sorted by id. */
export function loadGoalsDir(dir: string, thresholds: Thresholds): LoadedGoal[] {
  return fs
    .readdirSync(dir)
    .filter((name: string) => name.endsWith(GOAL_FILE_SUFFIX))
    .sort()
    .map((name: string) => loadGoalFile(path.join(dir, name), thresholds));
}

/** The absolute path of a goal's replay trace, or null. */
export function goalTracePath(goal: LoadedGoal): string | null {
  return goal.spec.trace === null ? null : path.resolve(path.dirname(goal.file), goal.spec.trace);
}

// ---------------------------------------------------------------------------
// JSON Schema (draft-07): the normative shape of a goal-1 file (mirrored in goals/goal-1.schema.json).
// The M0 rules that need the thresholds file or the role list (refs resolve, approx has a tolerance, roles are
// canonical) are checked by parseGoal only.
// ---------------------------------------------------------------------------

export const GOAL_1_JSON_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://signalsandsorcery.app/schemas/goal-1.json',
  title: 'goal-1',
  type: 'object',
  required: ['version', 'id', 'title', 'sentence', 'tags', 'setup', 'budgets', 'thresholdsVersion', 'outcome'],
  additionalProperties: false,
  properties: {
    version: { const: GOAL_SPEC_VERSION },
    id: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' },
    title: { type: 'string', minLength: 1 },
    sentence: { type: 'string', minLength: 1 },
    tags: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
    setup: {
      type: 'object',
      required: ['project'],
      additionalProperties: false,
      properties: {
        project: {
          oneOf: [
            { type: 'object', required: ['kind'], additionalProperties: false, properties: { kind: { const: 'blank' } } },
            {
              type: 'object',
              required: ['kind', 'name'],
              additionalProperties: false,
              properties: { kind: { const: 'fixture' }, name: { type: 'string', minLength: 1 } },
            },
          ],
        },
        seed: {
          type: 'array',
          items: {
            type: 'object',
            required: ['tool'],
            additionalProperties: false,
            properties: { tool: { type: 'string', minLength: 1 }, params: { type: 'object' } },
          },
        },
      },
    },
    budgets: {
      type: 'object',
      required: ['turns', 'wallClockSeconds'],
      additionalProperties: false,
      properties: {
        turns: { type: 'integer', minimum: 1 },
        wallClockSeconds: { type: 'number', exclusiveMinimum: 0 },
        costUsd: { type: 'number', exclusiveMinimum: 0 },
      },
    },
    thresholdsVersion: { type: 'string', minLength: 1 },
    outcome: {
      ...OUTCOME_1_JSON_SCHEMA,
      properties: {
        ...OUTCOME_1_JSON_SCHEMA.properties,
        clauses: {
          ...OUTCOME_1_JSON_SCHEMA.properties.clauses,
          items: {
            ...OUTCOME_1_JSON_SCHEMA.properties.clauses.items,
            properties: {
              ...OUTCOME_1_JSON_SCHEMA.properties.clauses.items.properties,
              kind: { enum: [...M0_VERIFIABLE_CLAUSE_KINDS] },
            },
          },
        },
      },
    },
    collateral: {
      type: 'object',
      additionalProperties: false,
      properties: { forbidTools: { type: 'array', items: { type: 'string', minLength: 1 } } },
    },
    trace: { type: 'string', minLength: 1 },
  },
} as const;
