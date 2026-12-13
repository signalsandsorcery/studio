/**
 * @jest-environment node
 *
 * S-388: the goal ledger tools end to end through `ToolRegistry.execute` (real registry). S-591C: on a project of the
 * engine core, over the core goal fold (core-goal-ledger.ts: the core path's in-memory fold DB over the core's
 * `goals.*` ledger, here an in-memory fake); the music DB is never opened. Covers the envelope contract (events on
 * every mutation, readOnly reads, remediation on refusals, a clarification for an ambiguous current goal),
 * `goal_current --brief` = the briefing bytes, and project scoping.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

type State = { id: string; openedAt: number; openEpoch: string; readOnly: boolean };
let STATE: State | null = null;
let activeSceneId: string | null = null;
const SCENES = [
  { id: 'scene-1', name: 'Verse', tracks: [{ id: 'track-1' }] },
  { id: 'scene-2', name: 'Chorus', tracks: [] as Array<{ id: string }> },
];
const doc = (): unknown => ({ project: { name: STATE?.id, decks: [{ id: 'loop-a', scenes: SCENES }] }, session: { decks: { 'loop-a': { activeSceneId } } } });

jest.mock('../../services/core-document-runtime', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../services/core-document-runtime');
  return { ...actual, activeCoreDocument: () => (STATE ? { state: STATE, doc: doc(), store: {} } : null) };
});
jest.mock('../../services/core-project-state', () => {
  const actual = jest.requireActual<Record<string, unknown>>('../../services/core-project-state');
  return { ...actual, isCoreProjectOpen: () => STATE !== null, getCurrentCoreProject: () => STATE };
});
jest.mock('../lib/prerequisites', () => {
  const actual = jest.requireActual<{ requireProjectAsync: (action: string) => Promise<unknown> }>('../lib/prerequisites');
  return {
    ...actual,
    requireProjectAsync: async (action: string) =>
      STATE ? { ok: true, project: { id: STATE.id, name: STATE.id, activeSceneId } } : actual.requireProjectAsync(action),
  };
});
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => null },
}));

import { ToolRegistry } from '../../services/tool-registry';
import { goalTools } from '../goal-tools';
import { validateToolDescription } from '../lib/tool-description';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { _setCoreGoalFoldFactoryForTests } from '../../services/goals/core-goal-ledger';
import { NO_CORE_PROJECT, openGoalLedger } from '../../services/goals/goal-ledger';
import { GoalLedgerError } from '../../services/goals/goal-store';
import { coreGoalFolds, type CoreGoalFolds } from '../../../test/helpers/core-goal-fold-fixtures';

let registry: ToolRegistry;
let folds: CoreGoalFolds;
const p1 = 'core:/lab/One.sasproject';
const p2 = 'core:/lab/Two.sasproject';
const scene1 = 'scene-1';

/** Open core project `projectId` (a new open epoch per project), or none. */
function bind(projectId: string | null, scene: string | null = null): void {
  activeSceneId = scene;
  STATE = projectId ? { id: projectId, openedAt: projectId === p1 ? 1 : 2, openEpoch: `epoch-${projectId}`, readOnly: false } : null;
}

async function run(name: string, params: Record<string, unknown> = {}, provenance: 'cli' | 'agent' | 'user' = 'cli'): Promise<OperationResult> {
  return registry.execute(name, params, { provenance });
}

function changes(r: OperationResult): Record<string, unknown> {
  expect(r.changes).toBeDefined();
  return r.changes as Record<string, unknown>;
}

function goalIdOf(r: OperationResult): string {
  const id = changes(r).goalId;
  expect(typeof id).toBe('string');
  return id as string;
}

beforeEach(() => {
  folds = coreGoalFolds(() => ({ scenes: SCENES.map((sc) => ({ id: sc.id, trackIds: sc.tracks.map((t) => t.id) })) }));
  _setCoreGoalFoldFactoryForTests(folds.factory);
  registry = ToolRegistry.getInstance();
  registry.clear();
  registry.registerAll(goalTools, { scope: 'project' });
  bind(p1);
});

afterEach(() => {
  _setCoreGoalFoldFactoryForTests(null);
  registry.clear();
  bind(null);
});

describe('goal tool definitions', () => {
  it('14 project-scoped deferred tools with `sas goal …` / `sas memory …` commands', () => {
    expect(goalTools.map((t) => t.name)).toEqual([
      'goal_create',
      'goal_update',
      'goal_list',
      'goal_show',
      'goal_activate',
      'goal_park',
      'goal_abandon',
      'goal_decide',
      'goal_briefing',
      'goal_current',
      'goal_rebuild',
      'memory_write',
      'memory_query',
      'memory_retire',
    ]);
    for (const t of goalTools) {
      expect(t.deferLoading).toBe(true);
      const [group, verb] = (t.cli?.command ?? '').split(' ');
      expect(`${group}_${verb}`).toBe(t.name);
      expect(t.cli?.examples.length).toBeGreaterThan(0);
      expect(validateToolDescription(t.description)).toMatchObject({ valid: true });
      if (t.readOnly) expect(t.emits ?? []).toEqual([]);
      else expect((t.emits ?? []).length).toBeGreaterThan(0);
    }
    expect(goalTools.filter((t) => t.readOnly).map((t) => t.name).sort()).toEqual(
      ['goal_briefing', 'goal_current', 'goal_list', 'goal_show', 'memory_query'].sort()
    );
  });

  it('are listed only with includeDeferred', () => {
    expect(registry.listTools({ scope: 'project' }).map((t) => t.name)).toEqual([]);
    expect(registry.listTools({ scope: 'project', includeDeferred: true })).toHaveLength(14);
  });
});

describe('goal_create → current → briefing', () => {
  it('creates, emits goal:created, becomes current, and `goal_current --brief` is the briefing bytes', async () => {
    const created = await run('goal_create', { brief: 'make the chorus hit harder', scenes: [scene1] }, 'agent');
    expect(created.success).toBe(true);
    expect(created.events?.map((e) => [e.type, e.provenance])).toEqual([['goal:created', 'agent']]);
    const goalId = goalIdOf(created);
    expect(changes(created).goal).toMatchObject({ title: 'make the chorus hit harder', status: 'active', origin: 'chat', claims: [{ scopeKind: 'scene', scopeId: scene1, mode: 'shared' }] });
    expect(created.nextSteps?.map((s) => s.mcp?.tool)).toEqual(['goal_update', 'goal_briefing']);
    // the write went to the core's ledger (one goals.append), never to a music DB
    expect(folds.ledgers.get(p1)?.appends).toHaveLength(1);

    const current = await run('goal_current', {}, 'agent'); // S-387: the active goal is per participant — same caller as goal_create
    expect(changes(current)).toMatchObject({ resolvedVia: 'activation', goal: { id: goalId } });
    expect(current.events).toBeUndefined();

    const briefing = await run('goal_briefing', {}, 'agent');
    const text = changes(briefing).briefing as string;
    expect(text.startsWith('# Goal: make the chorus hit harder')).toBe(true);
    expect(changes(briefing).bytes).toBe(Buffer.byteLength(text, 'utf8'));

    const brief = await run('goal_current', { brief: true }, 'agent');
    expect(brief.message).toBe(text);
    expect(brief.nextSteps).toEqual([]);
    expect(changes(brief).sha256).toBe(changes(briefing).sha256);
  });

  it('CLI-style string params are coerced (scenes as a comma list, activate as a string)', async () => {
    const scene2 = 'scene-2';
    const created = await run('goal_create', { brief: 'b', scenes: `${scene1},${scene2}`, activate: 'true' });
    expect(created.success).toBe(true);
    expect((changes(created).goal as { claims: unknown[] }).claims).toHaveLength(2);
  });

  it('refusals carry remediation: empty brief, bad enum, a malformed outcome', async () => {
    const noBrief = await run('goal_create', { brief: '   ' });
    expect(noBrief).toMatchObject({ success: false, error: 'invalid_input', remediation: { category: 'validation_failed' } });
    const badOrigin = await run('goal_create', { brief: 'b', origin: 'telepathy' });
    expect(badOrigin.success).toBe(false);
    const badOutcome = await run('goal_create', { brief: 'b', outcome: { clauses: [] } });
    expect(badOutcome).toMatchObject({ success: false, error: 'invalid_input' });
  });

  it('no project bound → the standard prerequisite envelope', async () => {
    bind(null);
    const r = await run('goal_list');
    expect(r.success).toBe(false);
    expect(r.remediation?.category).toBe('no_project_bound');
  });

  it('S-591C: with no core project open the ledger itself is refused (GoalLedgerError), never the music DB', () => {
    bind(null);
    expect(() => openGoalLedger()).toThrow(GoalLedgerError);
    expect(() => openGoalLedger()).toThrow(NO_CORE_PROJECT);
  });

});

describe('resolution envelopes', () => {
  it('no goals → goal_current succeeds with goal null; goal_briefing explains there is none', async () => {
    const current = await run('goal_current');
    expect(current).toMatchObject({ success: true, changes: { goal: null } });
    const briefing = await run('goal_briefing');
    expect(briefing).toMatchObject({ success: false, error: 'no_current_goal' });
  });

  it('no selection and no scene claim → a clarification listing the two most recent goals (never a guess)', async () => {
    const a = goalIdOf(await run('goal_create', { brief: 'a' }));
    const b = goalIdOf(await run('goal_create', { brief: 'b' }));
    await run('goal_park', { goal: b, note: 'later' });
    await run('goal_park', { goal: a, note: 'later' });
    const r = await run('goal_briefing');
    expect(r).toMatchObject({ success: false, error: 'goal_ambiguous', remediation: { category: 'clarification_needed' } });
    expect(r.clarification?.options.map((o) => o.mcp.args.goal)).toEqual([a, b]);
    expect(r.clarification?.options[0].cli).toBe(`sas goal briefing --goal ${a}`);
  });

  it('the single live goal claiming the active scene resolves when no selection is live', async () => {
    const a = goalIdOf(await run('goal_create', { brief: 'a', scenes: [scene1] }));
    const b = goalIdOf(await run('goal_create', { brief: 'b' }));
    await run('goal_park', { goal: b, note: 'later' });
    bind(p1, scene1);
    expect(changes(await run('goal_current'))).toMatchObject({ resolvedVia: 'scene', goal: { id: a } });
  });

  it('an unknown goal id → goal_not_found with a goal list remediation', async () => {
    const r = await run('goal_activate', { goal: 'does-not-exist' });
    expect(r).toMatchObject({ success: false, error: 'goal_not_found', remediation: { cli: 'sas goal list' } });
  });

  it('goalId / goal_id aliases resolve to goal', async () => {
    const a = goalIdOf(await run('goal_create', { brief: 'a' }));
    expect((await run('goal_show', { goalId: a })).success).toBe(true);
    expect((await run('goal_show', { goal_id: a.slice(0, 8) })).success).toBe(true);
  });
});

describe('mutations emit their events', () => {
  it('update / activate / park / abandon / decide / rebuild', async () => {
    const id = goalIdOf(await run('goal_create', { brief: 'a' }));
    const upd = await run('goal_update', { goal: id, outcome: { version: 'outcome-1', clauses: [{ kind: 'bars', value: 4 }] }, blocker: 'needs_user_choice', blockerDetail: 'which sax?' });
    expect(upd.events?.map((e) => e.type)).toEqual(['goal:updated', 'goal:status-changed']);
    expect(changes(upd)).toMatchObject({ fields: ['outcome', 'blockers'], goal: { status: 'blocked', statusReason: 'needs_user_choice' } });
    const unblock = await run('goal_update', { goal: id, clearBlocker: 'needs_user_choice' });
    expect(unblock.events?.map((e) => e.type)).toEqual(['goal:updated', 'goal:status-changed']);
    const decide = await run('goal_decide', { choice: 'tenor sax', why: 'the user picked it', alternatives: 'alto,soprano' });
    expect(decide.events?.[0]).toMatchObject({ type: 'goal:decision-recorded', payload: { goalId: id, choice: 'tenor sax' } });
    const park = await run('goal_park', { note: 'bar 3 next' });
    expect(park.events?.[0]).toMatchObject({ type: 'goal:status-changed', payload: { from: 'active', to: 'paused' } });
    const act = await run('goal_activate', { goal: id });
    expect(act.events?.[0]).toMatchObject({ type: 'goal:status-changed', payload: { from: 'paused', to: 'active' } });
    const ab = await run('goal_abandon', { goal: id, reason: 'changed my mind' });
    expect(ab.events?.[0]).toMatchObject({ type: 'goal:status-changed', payload: { to: 'abandoned', reason: 'changed my mind' } });
    const rb = await run('goal_rebuild');
    expect(rb).toMatchObject({ success: true, changes: { goalCount: 1, changedGoalIds: [] } });
    expect(rb.events?.[0].type).toBe('goal:rebuilt');

    const show = await run('goal_show', { goal: id, events: 100 });
    const kinds = (changes(show).events as Array<{ kind: string }>).map((e) => e.kind);
    expect(kinds).toEqual([
      'goal.created',
      'goal.activated',
      'outcome.revised',
      'blocker.set',
      'blocker.cleared',
      'decision.recorded',
      'goal.parked',
      'goal.activated',
      'goal.abandoned',
    ]);
  });
});

describe('memory tools', () => {
  it('write / query / retire, with the user’s word standing over an inference', async () => {
    const said = await run('memory_write', { statement: 'no reverb on the kick', kind: 'preference', source: 'user_said', tags: 'kick,fx' });
    expect(said.events?.[0]).toMatchObject({ type: 'memory:written', payload: { scope: 'project', conflict: false } });
    const saidId = (changes(said).memory as { id: string }).id;

    const inferred = await run('memory_write', { statement: 'the kick wants a plate', kind: 'preference', supersedes: saidId }, 'agent');
    expect(inferred).toMatchObject({ success: true, changes: { conflict: true, memory: { source: 'brain_inferred', supersededBy: saidId } } });
    expect(inferred.message).toContain('which stands');

    const q = await run('memory_query', { tags: 'kick' });
    expect((changes(q).memories as Array<{ id: string }>).map((m) => m.id)).toEqual([saidId]);
    expect(q.events).toBeUndefined();

    const goalId = goalIdOf(await run('goal_create', { brief: 'a' }));
    const gm = await run('memory_write', { goal: goalId, statement: 'brass clips above -6 dB', kind: 'know_how' });
    expect(changes(gm).memory).toMatchObject({ scope: 'goal', goalId });

    const producer = await run('memory_write', { statement: 's', kind: 'fact', scope: 'producer' });
    expect(producer).toMatchObject({ success: false, error: 'invalid_input' });

    const retired = await run('memory_retire', { memory: saidId });
    expect(retired.events?.[0]).toMatchObject({ type: 'memory:retired', payload: { memoryId: saidId } });
    expect((await run('memory_retire', { memory: 'nope' })).error).toBe('memory_not_found');
  });
});

describe('project scoping through the tools', () => {
  it('a goal made in one project is invisible from another', async () => {
    const id = goalIdOf(await run('goal_create', { brief: 'one' }));
    await run('memory_write', { statement: 'p1 only', kind: 'fact' });
    bind(p2);
    expect(changes(await run('goal_list'))).toMatchObject({ goals: [], total: 0 });
    expect((await run('goal_show', { goal: id })).error).toBe('goal_not_found');
    expect(changes(await run('memory_query'))).toMatchObject({ total: 0 });
    expect(changes(await run('goal_current'))).toMatchObject({ goal: null });
    expect(folds.ledgers.get(p2)?.appends ?? []).toHaveLength(0);
  });
});
