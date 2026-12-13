/**
 * Unit tests for plan-executor.
 *
 * Mocks ToolRegistry + checkpoint-service + audio-preview-service.
 * Covers:
 *   - happy path: every step runs, outputs flow forward
 *   - placeholder resolution (whole-string + interpolation)
 *   - failure path with checkpoint_undo: restore fires
 *   - failure path with compensate_per_step: LIFO compensate fires
 *   - idempotent re-run: completed steps are skipped
 *   - synthetic step: audio_preview routes through audio-preview-service
 */

const mockExecute = jest.fn<any>();
const mockCreateCheckpoint = jest.fn<any>();
const mockRestoreCheckpoint = jest.fn<any>();
const mockGetOrRender = jest.fn<any>();

jest.mock('../tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      execute: (...args: unknown[]) => mockExecute(...args),
    }),
  },
}));

jest.mock('../checkpoint-service', () => ({
  createCheckpoint: (...args: unknown[]) => mockCreateCheckpoint(...args),
  restoreCheckpoint: (...args: unknown[]) => mockRestoreCheckpoint(...args),
}));

jest.mock('../audio-preview-service', () => ({
  getOrRender: (...args: unknown[]) => mockGetOrRender(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { executePlan } from '../plan-executor';
import { buildSceneCreatePlan } from '../plan-builder';
import type { Plan } from '../../../shared/types/agent-plan';

beforeEach(() => {
  jest.clearAllMocks();
  // Realistic mock: return whatever name the executor asked for so that
  // assertions can check the executor's naming convention.
  mockCreateCheckpoint.mockImplementation(async (opts: { name: string }) => ({
    ok: true,
    checkpoint: {
      id: 'ckpt-' + opts.name,
      name: opts.name,
      project_id: 'p1',
      created_at: new Date().toISOString(),
      created_by: 'auto-pre-apply',
      expires_at: new Date(Date.now() + 86400000).toISOString(),
    },
  }));
  mockRestoreCheckpoint.mockImplementation(async (name: string) => ({
    ok: true,
    checkpoint: { id: 'ckpt-' + name, name },
  }));
});

describe('executePlan — happy path', () => {
  it('runs every step in order and flows outputs forward', async () => {
    let callCount = 0;
    mockExecute.mockImplementation(async (name: string) => {
      callCount++;
      if (name === 'scene_create') {
        return { success: true, action: name, changes: { sceneId: 's-new' } };
      }
      if (name === 'dsl_track_create') {
        return { success: true, action: name, changes: { trackId: `t-${callCount}` } };
      }
      if (name === 'dsl_generate_midi') {
        return { success: true, action: name, changes: { notes_generated: 8 } };
      }
      return { success: false, action: name, error: 'unexpected' };
    });

    const plan = buildSceneCreatePlan({ intent: 'beat', roles: ['bass'] }, { createdBy: 'cli' });
    const r = await executePlan(plan, { source: 'cli' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.apply.applied_steps).toBe(3);
    expect(r.apply.total_steps).toBe(3);
    expect(r.apply.checkpoint).toBe('pre-apply-' + plan.id);

    // Verify the second call (dsl_track_create) received the resolved sceneId
    const trackCreateCall = mockExecute.mock.calls.find(
      (c) => c[0] === 'dsl_track_create'
    ) as [string, Record<string, unknown>] | undefined;
    expect(trackCreateCall?.[1].sceneId).toBe('s-new');

    // Third call (dsl_generate_midi) received the trackId from step 2
    const midiCall = mockExecute.mock.calls.find(
      (c) => c[0] === 'dsl_generate_midi'
    ) as [string, Record<string, unknown>] | undefined;
    expect(midiCall?.[1].trackGuid).toBe('t-2');
  });

  it('creates a checkpoint pre-apply when strategy is checkpoint_undo', async () => {
    mockExecute.mockResolvedValue({
      success: true,
      action: 'scene_create',
      changes: { sceneId: 's' },
    });
    const plan = makeSimplePlan();
    await executePlan(plan, { source: 'cli' });
    expect(mockCreateCheckpoint).toHaveBeenCalledTimes(1);
  });

  it('skips checkpoint when skipCheckpoint=true', async () => {
    mockExecute.mockResolvedValue({
      success: true,
      action: 'scene_create',
      changes: { sceneId: 's' },
    });
    const plan = makeSimplePlan();
    await executePlan(plan, { skipCheckpoint: true });
    expect(mockCreateCheckpoint).not.toHaveBeenCalled();
  });

  it('extracts standard outputs (audio + quality) into step.outputs', async () => {
    mockExecute.mockResolvedValue({
      success: true,
      action: 'scene_create',
      changes: {
        sceneId: 's-1',
        audio: { url: 'file:///x.wav', durationSeconds: 4 },
        quality: { density_class: 'moderate' },
      },
    });
    const plan = makeSimplePlan();
    await executePlan(plan, { skipCheckpoint: true });
    expect(plan.steps[0].outputs?.sceneId).toBe('s-1');
    expect(plan.steps[0].outputs?.audio).toBeDefined();
    expect(plan.steps[0].outputs?.quality).toBeDefined();
  });
});

describe('executePlan — failure paths', () => {
  it('rolls back to checkpoint when a step fails (checkpoint_undo)', async () => {
    let count = 0;
    mockExecute.mockImplementation(async () => {
      count++;
      if (count === 1) return { success: true, changes: { sceneId: 's' } };
      return { success: false, error: 'midi failed' };
    });
    const plan = buildSceneCreatePlan({ intent: 'beat', roles: ['bass'] }, { createdBy: 'cli' });
    const r = await executePlan(plan, { source: 'cli' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failed_step_id).toBeDefined();
    expect(r.rolled_back_to).toBe('pre-apply-' + plan.id);
    expect(mockRestoreCheckpoint).toHaveBeenCalledWith('pre-apply-' + plan.id);
  });

  it('runs LIFO compensate hooks when strategy is compensate_per_step', async () => {
    let count = 0;
    mockExecute.mockImplementation(async (name: string) => {
      count++;
      if (name === 'scene_create') return { success: true, changes: { sceneId: 's' } };
      if (name === 'dsl_track_create' && count === 2) {
        return { success: true, changes: { trackId: 't' } };
      }
      if (name === 'scene_delete' || name === 'dsl_track_delete') {
        return { success: true, action: name };
      }
      return { success: false, error: 'midi failed' };
    });
    const plan = buildSceneCreatePlan(
      { intent: 'beat', roles: ['bass'] },
      { createdBy: 'cli' }
    );
    plan.rollback = { strategy: 'compensate_per_step' };
    const r = await executePlan(plan);
    expect(r.ok).toBe(false);
    if (r.ok) return;

    // Compensate calls: dsl_track_delete then scene_delete (LIFO).
    const compensateNames = mockExecute.mock.calls
      .map((c) => c[0])
      .filter((n) => n === 'dsl_track_delete' || n === 'scene_delete');
    expect(compensateNames).toEqual(['dsl_track_delete', 'scene_delete']);
    expect(r.compensated_steps).toHaveLength(2);
  });

  it('marks compensated steps with status=compensated', async () => {
    let count = 0;
    mockExecute.mockImplementation(async (name: string) => {
      count++;
      if (name === 'scene_create') return { success: true, changes: { sceneId: 's' } };
      if (name === 'scene_delete') return { success: true };
      return { success: false, error: 'fail' };
    });
    const plan = makeSimplePlan();
    plan.rollback = { strategy: 'compensate_per_step' };
    // Add a second failing step so step 0 needs compensation
    plan.steps.push({
      id: 'p1.1.failer',
      type: 'dsl_generate_midi',
      inputs: { trackGuid: 't' },
      status: 'pending',
    });
    await executePlan(plan);
    expect(plan.steps[0].status).toBe('compensated');
    expect(plan.steps[1].status).toBe('failed');
  });
});

describe('executePlan — idempotency', () => {
  it("skips steps already marked 'completed' on re-run", async () => {
    mockExecute.mockResolvedValue({
      success: true,
      action: 'scene_create',
      changes: { sceneId: 's' },
    });
    const plan = makeSimplePlan();
    plan.steps[0].status = 'completed';
    plan.steps[0].outputs = { sceneId: 'pre-existing' };
    await executePlan(plan, { skipCheckpoint: true });
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('uses prior step outputs when resolving placeholders on re-run', async () => {
    mockExecute.mockResolvedValue({
      success: true,
      action: 'dsl_track_create',
      changes: { trackId: 't-1' },
    });
    const plan: Plan = {
      id: 'p2',
      intent: 'x',
      type: 'composite',
      preconditions: { project_bound: true },
      steps: [
        {
          id: 'p2.0.scene_create',
          type: 'scene_create',
          inputs: { name: 'V' },
          status: 'completed',
          outputs: { sceneId: 'prior-scene' },
        },
        {
          id: 'p2.1.dsl_track_create',
          type: 'dsl_track_create',
          inputs: {
            sceneId: '${steps.p2.0.scene_create.outputs.sceneId}',
            name: 'Bass',
            role: 'bass',
          },
          status: 'pending',
        },
      ],
      rollback: { strategy: 'no_rollback' },
      metadata: {
        created_at: new Date().toISOString(),
        created_by: 'cli',
        plan_schema_version: 1,
      },
    };
    await executePlan(plan, { skipCheckpoint: true });
    expect(mockExecute).toHaveBeenCalledWith(
      'dsl_track_create',
      expect.objectContaining({ sceneId: 'prior-scene' }),
      expect.anything()
    );
  });
});

describe('executePlan — synthetic step types', () => {
  it('routes audio_preview through getOrRender', async () => {
    mockGetOrRender.mockResolvedValue({
      ok: true,
      preview: {
        url: 'file:///r.wav',
        durationSeconds: 4,
        sampleRate: 44100,
        contentHash: 'h',
        summary: '4 bars',
        cacheHit: false,
        staleness: 'rendered_now',
      },
    });
    const plan: Plan = {
      id: 'p3',
      intent: 'preview',
      type: 'render_preview',
      preconditions: { project_bound: true },
      steps: [
        {
          id: 'p3.0.audio_preview',
          type: 'audio_preview',
          inputs: { sceneId: 's-1' },
          status: 'pending',
        },
      ],
      rollback: { strategy: 'no_rollback' },
      metadata: {
        created_at: new Date().toISOString(),
        created_by: 'cli',
        plan_schema_version: 1,
      },
    };
    const r = await executePlan(plan, { skipCheckpoint: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(mockGetOrRender).toHaveBeenCalled();
    expect(plan.steps[0].outputs?.audio).toBeDefined();
  });

  it('returns a clear error for unimplemented synthetic types', async () => {
    const plan: Plan = {
      id: 'p4',
      intent: 'mix',
      type: 'mix_balance',
      preconditions: { project_bound: true },
      steps: [
        {
          id: 'p4.0.mix_balance',
          type: 'mix_balance',
          inputs: { sceneId: 's' },
          status: 'pending',
        },
      ],
      rollback: { strategy: 'no_rollback' },
      metadata: {
        created_at: new Date().toISOString(),
        created_by: 'cli',
        plan_schema_version: 1,
      },
    };
    const r = await executePlan(plan, { skipCheckpoint: true });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    // Error code is the structured tag; message is the human-readable form.
    expect(r.error).toBe('mix_balance_not_implemented');
  });
});

// Helpers ---------------------------------------------------------------

function makeSimplePlan(): Plan {
  return {
    id: 'p1',
    intent: 'simple',
    type: 'scene_create',
    preconditions: { project_bound: true },
    steps: [
      {
        id: 'p1.0.scene_create',
        type: 'scene_create',
        inputs: { name: 'V' },
        compensate: { tool: 'scene_delete', args: { sceneId: '${steps.p1.0.scene_create.outputs.sceneId}' } },
        status: 'pending',
      },
    ],
    rollback: { strategy: 'checkpoint_undo' },
    metadata: {
      created_at: new Date().toISOString(),
      created_by: 'cli',
      plan_schema_version: 1,
    },
  };
}
