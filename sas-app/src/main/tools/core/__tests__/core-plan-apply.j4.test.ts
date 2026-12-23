/**
 * @jest-environment node
 *
 * J4 (S-871; D-499 headless, D-679 undo only): sas_apply_plan on a project of the engine core, through the registry
 * (the HTTP / MCP / CLI `sas apply` door) over the fake core (fixtures/core-s4-fake-core.ts):
 *   - the steps run through ToolRegistry.execute (each on its core handler), output references resolve, and every
 *     intent carries ONE D26 group: the plan is one undo step (user_undo reverts it whole);
 *   - checkpoint_undo: a failed step rolls the plan back with ONE intent.undo, after intent.history shows the top step
 *     is the plan's own; a change made by someone else on top is never undone (the applied steps are kept, named);
 *   - no_rollback keeps the applied steps; compensate_per_step is refused in words; dryRun runs nothing;
 *   - the legacy executor, checkpoints, the legacy engine and the music DB are never touched (they throw).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/checkpoint-service', () => ({
  createCheckpoint: () => {
    throw new Error('a checkpoint was taken on a core project');
  },
  restoreCheckpoint: () => {
    throw new Error('a checkpoint was restored on a core project');
  },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { JobManager } from '../../../services/job-manager';
import { IntentLog } from '../../../services/intent-log';
import { peekCoreDocumentStore } from '../../../services/core-document-runtime';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import type { Plan, PlanStep } from '../../../../shared/types/agent-plan';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { buildSceneCreatePlan } from '../../../services/plan-builder';
import { rollbackCorePlan, CORE_PLAN_UNDO } from '../core-plan-apply-handler';

let fake: FakeCore;
const registry = ToolRegistry.getInstance();
const jobs = JobManager.getInstance();

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const sceneNames = (): string[] => (peekCoreDocumentStore()?.getDocument()?.project.decks[0]?.scenes ?? []).map((s) => s.name);

function planOf(steps: PlanStep[], strategy: Plan['rollback']['strategy'] = 'checkpoint_undo'): Plan {
  const p = buildSceneCreatePlan({ intent: 'j4', sceneName: 'Unused' }, { createdBy: 'cli' });
  p.steps = steps;
  p.rollback = { strategy };
  return p;
}

async function apply(params: Record<string, unknown>): Promise<OperationResult> {
  const started = await run('sas_apply_plan', params);
  expect(started).toMatchObject({ success: true, changes: { jobId: expect.any(String) } });
  const job = await jobs.waitForCompletion(String(started.changes!.jobId), 5000);
  return job.result as OperationResult;
}

beforeEach(() => {
  jest.spyOn(Math, 'random').mockReturnValue(0.99);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = { name, description: name, inputSchema: { type: 'object', properties: {}, required: [] }, handler: async (): Promise<OperationResult> => { throw new Error(`the legacy handler of ${name} ran on a core project`); } };
    registry.register(def);
  }
  fake = installFakeCore();
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  jest.restoreAllMocks();
});

describe('sas_apply_plan on core (J4)', () => {
  it('is core-routed', () => {
    expect(classifyToolForCore('sas_apply_plan')).toEqual({ core: 'native', route: 'core' });
  });

  it('runs the steps through the registry with output references, as ONE undo step', async () => {
    const before = sceneNames();
    const plan = planOf([
      { id: 'a', type: 'scene_create', inputs: { name: 'Bridge', barLength: 4 } },
      { id: 'b', type: 'scene_rename', inputs: { sceneId: '${steps.a.outputs.sceneId}', newName: 'Middle 8' } },
    ]);
    const r = await apply({ plan, skipCheckpoint: true });
    expect(r).toMatchObject({ success: true, changes: { apply: { applied_steps: 2, total_steps: 2 }, undo: CORE_PLAN_UNDO, checkpointIgnored: expect.any(String) } });
    expect(sceneNames()).toEqual([...before, 'Middle 8']);
    // the caller's plan is untouched; the reply's copy carries the outputs
    expect(plan.steps[0]!.status).toBeUndefined();
    const ran = (r.changes as { plan: Plan }).plan;
    expect(ran.steps.map((s) => s.status)).toEqual(['completed', 'completed']);
    // every intent of the plan carries the same plan: group
    const groups = new Set(fake.submits().map((s) => s.group));
    expect(groups.size).toBe(1);
    expect([...groups][0]).toMatch(/^plan:/);
    // one user_undo reverts the whole plan
    expect((await run('user_undo')).success).toBe(true);
    expect(sceneNames()).toEqual(before);
  });

  it('checkpoint_undo: a failed step rolls the plan back with one intent.undo after reading the history', async () => {
    const before = sceneNames();
    const r = await apply({
      plan: planOf([
        { id: 'a', type: 'scene_create', inputs: { name: 'Bridge', barLength: 4 } },
        { id: 'b', type: 'scene_rename', inputs: { sceneId: 'No Such Scene', newName: 'X' } },
      ]),
    });
    expect(r).toMatchObject({ success: false, error: 'plan_step_failed', changes: { failed_step_id: 'b', rolledBack: true, rollback: { undoneSteps: 1, complete: true } } });
    expect(r.message).toMatch(/^Apply failed at step 'b': .* rolled back/);
    expect(sceneNames()).toEqual(before);
    const methods = fake.calls.map((c) => c.method);
    expect(methods.filter((m) => m === 'intent.undo')).toHaveLength(1);
    expect(methods.lastIndexOf('intent.history')).toBeLessThan(methods.lastIndexOf('intent.undo'));
    expect((await run('user_redo')).success).toBe(false);
    expect(sceneNames()).toEqual(before);
  });

  it('a failure before any write undoes nothing', async () => {
    const r = await apply({ plan: planOf([{ id: 'a', type: 'scene_rename', inputs: { sceneId: 'No Such Scene', newName: 'X' } }]) });
    expect(r).toMatchObject({ success: false, changes: { rolledBack: false, rollback: { undoneSteps: 0, complete: true } } });
    expect(fake.calls.map((c) => c.method)).not.toContain('intent.undo');
  });

  it('no_rollback keeps the applied steps and says user_undo reverts them', async () => {
    const r = await apply({
      plan: planOf([
        { id: 'a', type: 'scene_create', inputs: { name: 'Bridge', barLength: 4 } },
        { id: 'b', type: 'scene_rename', inputs: { sceneId: 'No Such Scene', newName: 'X' } },
      ], 'no_rollback'),
    });
    expect(r).toMatchObject({ success: false, error: 'plan_step_failed', changes: { rolledBack: false, keptSteps: ['a'] } });
    expect(r.message).toMatch(/user_undo reverts them as one step/);
    expect(sceneNames()).toContain('Bridge');
    expect(fake.calls.map((c) => c.method)).not.toContain('intent.undo');
  });

  it('the rollback never undoes a change it did not make', async () => {
    expect((await run('scene_create', { name: 'Theirs', barLength: 4 })).success).toBe(true);
    const r = await rollbackCorePlan([987_654]);
    expect(r).toEqual({ undoneSteps: 0, complete: false, undoneSeqs: [], reason: expect.stringMatching(/another change/) });
    expect(sceneNames()).toContain('Theirs');
    expect(await rollbackCorePlan([])).toEqual({ undoneSteps: 0, complete: true, undoneSeqs: [] });
  });

  /** Another actor's edit (the CLI, no group) lands right after the plan step that creates `afterName`. */
  function theirsAfter(afterName: string, theirName: string): void {
    const real = registry.execute.bind(registry);
    jest.spyOn(registry, 'execute').mockImplementation(async (name, params, options) => {
      const r = await real(name, params, options);
      if (name === 'scene_create' && (params as { name?: string }).name === afterName) {
        const seqBefore = fake.submits().length;
        const t = await fake.coreIntentSubmit({
          command: 'scene.insert',
          actor: 'cli',
          params: { deckId: 'loop-a', index: 0, clips: [], scene: { buses: [], id: `theirs-${theirName}`, lengthBars: 4, levelDb: 0, meter: { num: 4, den: 4 }, muted: false, name: theirName, tracks: [] } },
        });
        expect(t.ok).toBe(true);
        expect(fake.submits().length).toBe(seqBefore + 1);
      }
      return r;
    });
  }

  it('#139 1c: another actor edits between steps 2 and 3: nothing is undone, both applied steps are kept', async () => {
    theirsAfter('Outro', 'Theirs C');
    const r = await apply({
      plan: planOf([
        { id: 'a', type: 'scene_create', inputs: { name: 'Intro', barLength: 4 } },
        { id: 'b', type: 'scene_create', inputs: { name: 'Outro', barLength: 4 } },
        { id: 'c', type: 'scene_rename', inputs: { sceneId: 'No Such Scene', newName: 'X' } },
      ]),
    });
    expect(r).toMatchObject({ success: false, changes: { rolledBack: false, rollback: { undoneSteps: 0, complete: false }, keptSteps: ['a', 'b'] } });
    expect((r.changes as Record<string, unknown>).rolledBackSteps).toBeUndefined();
    expect(r.message).toMatch(/NOT rolled back: another change was made after the plan's; it was not undone; 2 applied step\(s\) kept \(a, b\)/);
    expect(sceneNames()).toEqual(expect.arrayContaining(['Intro', 'Outro', 'Theirs C']));
  });

  it('#139 M1 (1d): another actor edits between steps 1 and 2: step b is undone and named, only a is kept', async () => {
    theirsAfter('Pre', 'Theirs D');
    const before = sceneNames();
    const r = await apply({
      plan: planOf([
        { id: 'a', type: 'scene_create', inputs: { name: 'Pre', barLength: 4 } },
        { id: 'b', type: 'scene_create', inputs: { name: 'Post', barLength: 4 } },
        { id: 'c', type: 'scene_rename', inputs: { sceneId: 'No Such Scene', newName: 'X' } },
      ]),
    });
    const after = sceneNames();
    // safety: theirs is never undone; the plan's own newer half (b) was undone, a is still there
    expect(after).toContain('Theirs D');
    expect(after).toContain('Pre');
    expect(after).not.toContain('Post');
    expect(after).toHaveLength(before.length + 2);
    // the reply says exactly that
    expect(r).toMatchObject({
      success: false,
      error: 'plan_step_failed',
      changes: { rolledBack: false, partlyRolledBack: true, rollback: { undoneSteps: 1, complete: false }, rolledBackSteps: ['b'], keptSteps: ['a'] },
    });
    expect(r.message).toMatch(/partly rolled back: b undone; 1 applied step\(s\) kept \(a\) because another change was made after the plan's/);
    expect(r.message).not.toMatch(/NOT rolled back/);
    const ran = (r.changes as { plan: Plan }).plan;
    expect(ran.steps.map((s) => [s.id, s.status])).toEqual([['a', 'completed'], ['b', 'pending'], ['c', 'failed']]);
  });

  it('compensate_per_step is refused in words; dryRun runs nothing; an invalid plan is refused at once', async () => {
    const comp = await run('sas_apply_plan', { plan: planOf([{ id: 'a', type: 'scene_create', inputs: { name: 'B' } }], 'compensate_per_step') });
    expect(comp).toMatchObject({ success: false, error: 'plan_validation_failed' });
    expect(comp.suggestion).toMatch(/compensate_per_step\) is not available on projects made with the new engine/);
    const dry = await run('sas_apply_plan', { plan: planOf([{ id: 'a', type: 'scene_create', inputs: { name: 'B' } }]), dryRun: true });
    expect(dry).toMatchObject({ success: true, changes: { dryRun: true, validation: { valid: true } } });
    const synthetic = await run('sas_apply_plan', { plan: planOf([{ id: 'a', type: 'mix_balance', inputs: {} }]) });
    expect(synthetic).toMatchObject({ success: false, error: 'plan_validation_failed' });
    expect(await run('sas_apply_plan', {})).toMatchObject({ success: false, error: 'missing_fields' });
    expect(fake.submits()).toEqual([]);
  });
});
