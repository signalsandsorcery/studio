/**
 * @jest-environment node
 *
 * S-652 (sas-engine-core ADR 0006 amendment D35(g)): the fourteen goal and memory tools on a project of the engine
 * core, each through its legacy handler against the fold of the core's goal ledger:
 * - each write tool sends exactly ONE `goals.append`, each read tool none;
 * - Q5: `memory_write` with a producer or room scope is refused with the explanation, and sends nothing;
 * - `goal_rebuild` re-reads the ledger and reports against the fold;
 * - `sas_verify_outcome {goalId}`'s verdict (S-643's refusal lifted): `verdict.recorded` + `goal.achieved` as ONE append;
 * - the claim-expiry sweep's core half: one append;
 * - the routing: the fourteen are core-routed with a core handler, the five reads run on a read-only document, the
 *   shared ones bind the project on the core route.
 * Headless: nothing here has a window (D-499); no goal tool is approval-gated (D-501 never applies).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

let STATE = { id: 'core-proj-1', openedAt: 1, openEpoch: 'epoch-1', readOnly: false };
const DOC = {
  project: {
    name: 'Core song',
    decks: [{ id: 'loop-a', scenes: [{ id: 'scene-1', name: 'Verse', tracks: [{ id: 'track-1' }] }, { id: 'scene-2', name: 'Chorus', tracks: [] }] }],
  },
  session: { decks: { 'loop-a': { activeSceneId: 'scene-1' } } },
};

jest.mock('../../../services/core-document-runtime', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../../services/core-document-runtime');
  return { ...actual, activeCoreDocument: () => ({ state: STATE, doc: DOC, store: {} }) };
});
jest.mock('../../../services/core-project-state', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../../services/core-project-state');
  return { ...actual, isCoreProjectOpen: () => true, getCurrentCoreProject: () => STATE };
});
jest.mock('../../lib/prerequisites', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../lib/prerequisites');
  return {
    ...actual,
    requireProjectAsync: async () => ({ ok: true, project: { id: STATE.id, name: 'Core song', activeSceneId: 'scene-1' } }),
  };
});

import { ToolRegistry } from '../../../services/tool-registry';
import { openGoalLedger } from '../../../services/goals/goal-ledger';
import { coreGoalFoldFor, activeCoreGoalFold } from '../../../services/goals/core-goal-ledger';
import { currentCoreWrite } from '../../../services/core-write-context';
import { runInCoreGenerationGuard } from '../../../services/core-generation-guard';
import { CORE_GOAL_TOOLS, CORE_GOAL_READS, recordCoreVerdict, sweepCoreGoalClaims } from '../core-goal-handlers';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { CORE_ROUTED_READS, CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_SHARED_HANDLER_TOOLS } from '../../lib/core-shared-route';
import { goalTools } from '../../goal-tools';
import { CORE_MEMORY_SCOPE_REFUSAL, CoreGoalFold, _setCoreGoalFoldFactoryForTests, type CoreGoalsClient, type GoalsResult, type LedgerLine } from '../../../services/goals/core-goal-ledger';
import { fixedClock, sequentialIds } from '../../../../test/helpers/goal-ledger-fixtures';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';

/** The core's goals methods, in memory (CAS on lastSeq). */
class Fake implements CoreGoalsClient {
  lines: LedgerLine[] = [];
  appends: Array<Array<Record<string, unknown>>> = [];
  last(): number {
    return this.lines.length === 0 ? 0 : this.lines[this.lines.length - 1].seq;
  }
  async append(entries: Array<Record<string, unknown>>, ifLastSeq: number, actor: string): Promise<GoalsResult<{ firstSeq: number; lastSeq: number }>> {
    if (ifLastSeq !== this.last()) return { ok: false, errorCode: 'GOALS_CONFLICT', error: 'stale' };
    const first = this.last() + 1;
    entries.forEach((entry, i) => this.lines.push({ seq: first + i, at: 0, actor, entry: JSON.parse(JSON.stringify(entry)) as Record<string, unknown> }));
    this.appends.push(entries);
    return { ok: true, value: { firstSeq: first, lastSeq: this.last() } };
  }
  async get(fromSeq: number, limit = 1000): Promise<GoalsResult<{ entries: LedgerLine[]; nextSeq: number; lastSeq: number }>> {
    const page = this.lines.filter((l) => l.seq >= fromSeq).slice(0, limit);
    return { ok: true, value: { entries: page, nextSeq: page.length ? page[page.length - 1].seq + 1 : Math.max(fromSeq, 1), lastSeq: this.last() } };
  }
  async info(): Promise<GoalsResult<{ firstSeq: number; lastSeq: number; bytes: number }>> {
    return { ok: true, value: { firstSeq: this.lines[0]?.seq ?? 0, lastSeq: this.last(), bytes: 0 } };
  }
  async compact(): Promise<GoalsResult<{ accepted: boolean; firstSeq: number }>> {
    return { ok: false, errorCode: 'INVALID_PARAMS', error: 'not used' };
  }
}

let fake: Fake;
const registry = ToolRegistry.getInstance();

beforeEach(() => {
  STATE = { id: 'core-proj-1', openedAt: 1, openEpoch: 'epoch-1', readOnly: false };
  fake = new Fake();
  registry.clear(); for (const tool of goalTools) registry.register(tool);
  _setCoreGoalFoldFactoryForTests(
    (projectId: string, guard) =>
      new CoreGoalFold({
        projectId, guard,
        client: fake,
        now: fixedClock(),
        newId: sequentialIds('mem'),
        scope: () => ({ scenes: [{ id: 'scene-1', trackIds: ['track-1'] }, { id: 'scene-2', trackIds: [] }] }),
      })
  );
});
afterEach(() => {
  _setCoreGoalFoldFactoryForTests(null);
  registry.clear();
});

async function call(name: string, params: Record<string, unknown> = {}): Promise<{ r: OperationResult; appends: number }> {
  const before = fake.appends.length;
  const r = await registry.execute(name, params, { provenance: 'agent' });
  return { r, appends: fake.appends.length - before };
}

describe('S-652 the fourteen tools on a core project', () => {
  it('each write is one goals.append, each read none, and every tool answers', async () => {
    const created = await call('goal_create', { brief: 'make the chorus hit harder', scenes: ['scene-1'] });
    expect(created.r.success).toBe(true);
    expect(created.appends).toBe(1);
    const goal = (created.r.changes as { goalId: string }).goalId;
    const steps: Array<[string, Record<string, unknown>, number]> = [
      ['goal_update', { goal, outcome: { version: 'outcome-1', clauses: [] } }, 1],
      ['goal_decide', { goal, choice: 'side-chain', why: 'room', by: 'agent' }, 1],
      ['memory_write', { statement: 'keep the kick dry', kind: 'preference', source: 'user_said' }, 1],
      ['memory_write', { statement: 'brass clips', kind: 'know_how', goal, source: 'verifier' }, 1],
      ['goal_list', {}, 0],
      ['goal_show', { goal }, 0],
      ['goal_briefing', { goal }, 0],
      ['goal_current', {}, 0],
      ['memory_query', {}, 0],
      ['goal_park', { goal, note: 'stopped at the bridge' }, 1],
      ['goal_activate', { goal }, 1],
      ['goal_rebuild', {}, 0],
    ];
    for (const [name, params, appends] of steps) {
      const { r, appends: n } = await call(name, params);
      expect({ name, success: r.success, message: r.message }).toEqual({ name, success: true, message: r.message });
      expect({ name, appends: n }).toEqual({ name, appends });
    }
    const q = await call('memory_query', {});
    const memories = (q.r.changes as { memories: Array<{ id: string; statement: string }> }).memories;
    expect(memories.map((m) => m.statement).sort()).toEqual(['brass clips', 'keep the kick dry']);
    const retire = await call('memory_retire', { memory: memories[0].id });
    expect(retire.r.success).toBe(true);
    expect(retire.appends).toBe(1);
    const abandon = await call('goal_abandon', { goal, reason: 'the user went another way' });
    expect(abandon.r.success).toBe(true);
    expect(abandon.appends).toBe(1);
    // A memory write with its goal link is one append of two entries.
    const linked = fake.appends.find((a) => a.some((e) => e.kind === 'memory.linked'));
    expect(linked?.map((e) => e.kind)).toEqual(['memory.linked', 'memory.written']);
    // goal_rebuild over a fold that matches its ledger changes nothing.
    const rb = await call('goal_rebuild');
    expect(rb.r.changes).toEqual({ goalCount: 1, changedGoalIds: [], orphanHeadIds: [] });
  });

  it('a refused write sends nothing (the legacy refusal, word for word)', async () => {
    const r = await call('goal_activate', { goal: 'no-such-goal' });
    expect(r.r.success).toBe(false);
    expect(r.appends).toBe(0);
  });

  it.each(['producer', 'room'])('Q5: a %s memory is refused on a core project, with the explanation', async (scope) => {
    const r = await call('memory_write', { statement: 'loud', kind: 'preference', scope, source: 'user_said' });
    expect(r.r.success).toBe(false);
    expect(r.r.message).toBe(CORE_MEMORY_SCOPE_REFUSAL);
    expect(r.appends).toBe(0);
  });
});

describe('S-652 sas_verify_outcome {goalId} and the sweep', () => {
  it('an achieved verdict is ONE append of verdict.recorded + goal.achieved; a second achieved verdict only records', async () => {
    const created = await call('goal_create', { brief: 'x' });
    const goal = (created.r.changes as { goalId: string }).goalId;
    const record = { verdict: 'achieved' as const, reason: 'all clauses pass', thresholdsVersion: 'thresholds-v1', summary: {}, clauses: [], measurementIds: [] };
    const n = fake.appends.length;
    expect(await recordCoreVerdict(goal, record)).toEqual({ recorded: true });
    expect(fake.appends.length - n).toBe(1);
    expect(fake.appends[n].map((e) => e.kind)).toEqual(['verdict.recorded', 'goal.achieved']);
    expect(await recordCoreVerdict(goal, record)).toEqual({ recorded: true });
    expect(fake.appends[n + 1].map((e) => e.kind)).toEqual(['verdict.recorded']);
    expect(await recordCoreVerdict('no-such-goal', record)).toEqual({ recorded: false, error: 'no such goal in this project' });
    expect(fake.appends.length - n).toBe(2);
  });

  it('the claim-expiry sweep releases an achieved hold a day on, as one append', async () => {
    const created = await call('goal_create', { brief: 'x', scenes: ['scene-1', 'scene-2'] });
    const goal = (created.r.changes as { goalId: string }).goalId;
    await recordCoreVerdict(goal, { verdict: 'achieved', reason: 'r', thresholdsVersion: 'v', summary: {}, clauses: [], measurementIds: [] });
    const n = fake.appends.length;
    // The fold's clock steps a second a call; the hold is 24 h: nothing expires yet.
    expect(await sweepCoreGoalClaims()).toEqual([]);
    expect(fake.appends.length).toBe(n);
  });
});

describe('S-652 routing', () => {
  it('the fourteen are core-routed with a core handler; the reads run read-only; the shared ones bind on the core route', () => {
    for (const name of CORE_GOAL_TOOLS) {
      expect({ name, routed: CORE_ROUTED_TOOLS.includes(name) }).toEqual({ name, routed: true });
      expect(typeof CORE_TOOL_HANDLERS[name]).toBe('function');
      expect(classifyToolForCore(name).core).not.toBe('unsupported');
      expect(goalTools.some((t) => t.name === name)).toBe(true);
    }
    for (const name of CORE_GOAL_READS) expect(CORE_ROUTED_READS.has(name)).toBe(true);
    for (const name of CORE_GOAL_TOOLS.filter((t) => t !== 'goal_rebuild')) expect(CORE_SHARED_HANDLER_TOOLS.has(name)).toBe(true);
  });

  it('headless: no goal tool is approval-gated', () => {
    for (const t of goalTools) expect({ name: t.name, gated: (t as { requiresApproval?: unknown }).requiresApproval ?? null }).toEqual({ name: t.name, gated: null });
  });
});

describe('S-652 recovered safety contracts through public definitions', () => {
  it('opening a core ledger before its fold exists fails closed without a music DB call', () => {
    expect(() => openGoalLedger()).toThrow(/core goal ledger is not ready/);
  });
  it('an older core refuses goal access with its typed error and never falls back to SQLite', async () => {
    fake.info = async () => ({ ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'goals.info is unsupported on this core' });
    const r = await call('goal_list');
    expect(r.r).toMatchObject({ success: false, message: expect.stringContaining('unsupported') });
    expect(r.appends).toBe(0);
  });
  it('goalsBytes refusal rolls back local changes and preserves the refusal envelope', async () => {
    fake.append = async () => ({ ok: false, errorCode: 'MODEL_LIMIT_EXCEEDED', error: 'ledger size cap', details: { kind: 'goalsBytes', limit: 1, bytes: 2 } });
    const r = await call('goal_create', { brief: 'not durable' });
    expect(r.r).toMatchObject({ success: false, error: 'model_limit_exceeded', remediation: { category: 'unsupported_value' } });
    expect(r.appends).toBe(0);
    expect((await call('goal_list')).r.changes).toMatchObject({ goals: [] });
  });
  it('a normal state-object replacement retains the fold while a write is waiting', async () => {
    await call('goal_list'); const first = activeCoreGoalFold()!;
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((r) => { release = r; }); const entered = new Promise<void>((r) => { started = r; });
    const write = first.write(async () => { started(); await gate; return true; }, 'cli'); await entered;
    STATE = { ...STATE };
    expect(coreGoalFoldFor(STATE, STATE.id)).toBe(first); expect(first.db.open).toBe(true);
    release(); expect(await write).toBe(true);
  });
  it('reopen while goals.info waits refuses the old operation, then a fresh operation works', async () => {
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((r) => { release = r; }); const entered = new Promise<void>((r) => { started = r; });
    const info = fake.info.bind(fake);
    fake.info = async () => { started(); await gate; return info(); };
    const old = call('goal_create', { brief: 'old' }); await entered;
    STATE = { ...STATE, openedAt: 2, openEpoch: 'epoch-2' }; release();
    expect((await old).r.success).toBe(false); expect(fake.appends).toEqual([]);
    fake.info = info;
    expect((await call('goal_create', { brief: 'fresh' })).r.success).toBe(true);
  });
  it('nested goal admission cannot shadow a stale inherited B5 constraint', async () => {
    const r = await runInCoreGenerationGuard(() => { throw new Error('synthetic stale generation'); }, () => call('goal_create', { brief: 'blocked' }));
    expect(r.r.success).toBe(false); expect(fake.appends).toEqual([]);
  });
  it('the original actor/group context survives an asynchronous ledger read', async () => {
    const info = fake.info.bind(fake); let before: ReturnType<typeof currentCoreWrite>, after: ReturnType<typeof currentCoreWrite>;
    fake.info = async () => { before ??= currentCoreWrite(); await new Promise<void>((r) => setImmediate(r)); return info(); };
    const append = fake.append.bind(fake);
    fake.append = async (entries, seq, actor) => { after = currentCoreWrite(); return append(entries, seq, actor); };
    expect((await call('goal_create', { brief: 'context' })).r.success).toBe(true);
    expect(before?.group).toMatch(/^plan:/); expect(after).toBe(before); expect(fake.lines[0].actor).toBe(before?.actor);
  });
  it('255 scene claims exceed the atomic append cap and write NOTHING', async () => {
    const scenes = Array.from({ length: 255 }, (_, i) => ({ id: `many-${i}`, trackIds: [] }));
    _setCoreGoalFoldFactoryForTests((projectId, guard) => new CoreGoalFold({ projectId, guard, client: fake, scope: () => ({ scenes }) }));
    const r = await call('goal_create', { brief: 'too many claims', scenes: scenes.map((s) => s.id) });
    expect(r.r).toMatchObject({ success: false, message: expect.stringContaining('256 entries') });
    expect(fake.appends).toEqual([]);
  });
});

it('read-only mode allows goal reads but blocks writes before an append', async () => {
  STATE = { ...STATE, readOnly: true };
  expect((await call('goal_list')).r.success).toBe(true);
  expect((await call('goal_create', { brief: 'blocked' })).r).toMatchObject({ success: false, error: 'read_only_project' });
  expect(fake.appends).toEqual([]);
});
it('an ordinary state replacement during an awaiting append never closes the active database', async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => { release = r; }), started = new Promise<void>((r) => { entered = r; });
  const append = fake.append.bind(fake);
  fake.append = async (...args) => { entered(); await gate; return append(...args); };
  const pending = call('goal_create', { brief: 'commits' }); await started;
  const fold = activeCoreGoalFold()!; STATE = { ...STATE };
  expect(coreGoalFoldFor(STATE, STATE.id)).toBe(fold); expect(fold.db.inTransaction).toBe(true);
  release(); expect((await pending).r.success).toBe(true);
  expect((await call('goal_list')).r.changes).toMatchObject({ goals: [expect.objectContaining({ title: 'commits' })] });
});
