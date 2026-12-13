/**
 * Unit tests for plan-tools.
 *
 * Mocks plan-builder + plan-validator + plan-executor. Tests:
 *   - sas_create_plan with free-text intent routes correctly
 *   - sas_create_plan with explicit type+inputs builds typed plans
 *   - sas_validate_plan returns validation result
 *   - sas_apply_plan refuses invalid plans
 *   - sas_apply_plan dry-run skips execution
 *   - sas_apply_plan happy path returns updated plan + apply
 *   - sas_apply_plan failure returns rollback metadata
 */

const mockBuildPlanFromIntent = jest.fn<any>();
const mockBuildSceneCreatePlan = jest.fn<any>();
const mockBuildTrackRevisePlan = jest.fn<any>();
const mockValidatePlan = jest.fn<any>();
const mockExecutePlan = jest.fn<any>();

jest.mock('../../services/plan-builder', () => ({
  buildPlanFromIntent: (...args: unknown[]) => mockBuildPlanFromIntent(...args),
  buildSceneCreatePlan: (...args: unknown[]) => mockBuildSceneCreatePlan(...args),
  buildTrackRevisePlan: (...args: unknown[]) => mockBuildTrackRevisePlan(...args),
  buildSceneRevisePlan: jest.fn<any>(),
  buildTransitionCreatePlan: jest.fn<any>(),
  buildMixBalancePlan: jest.fn<any>(),
  buildRenderPreviewPlan: jest.fn<any>(),
}));

jest.mock('../../services/plan-validator', () => ({
  validatePlan: (...args: unknown[]) => mockValidatePlan(...args),
}));

jest.mock('../../services/plan-executor', () => ({
  executePlan: (...args: unknown[]) => mockExecutePlan(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  sas_create_plan,
  sas_validate_plan,
  sas_apply_plan,
} from '../plan-tools';
import type { Plan } from '../../../shared/types/agent-plan';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../job-tools';

/** Drive sas_apply_plan's async-job to terminal state. */
async function driveApply(args: Record<string, unknown>): Promise<{
  queued: Awaited<ReturnType<typeof sas_apply_plan.handler>>;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await sas_apply_plan.handler(args);
  const jobId = (queued.changes as Record<string, unknown> | undefined)?.jobId as string | undefined;
  if (!jobId) {
    return { queued, workflowResult: null, jobError: undefined, jobStatus: undefined };
  }
  let stillWaiting = true;
  let waited;
  const deadline = Date.now() + 5000;
  while (stillWaiting && Date.now() < deadline) {
    waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    stillWaiting = (waited.changes as Record<string, unknown> | undefined)?.stillWaiting === true;
  }
  if (!waited) throw new Error(`driveApply: jobId=${jobId} timed out`);
  const changes = waited.changes as Record<string, unknown>;
  const inner = changes.result as Record<string, unknown> | undefined;
  return {
    queued,
    workflowResult: inner ?? null,
    jobError: changes.error as string | undefined,
    jobStatus: changes.status as string | undefined,
  };
}

function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

const samplePlan: Plan = {
  id: 'plan-test',
  intent: 'test',
  type: 'scene_create',
  preconditions: { project_bound: true },
  steps: [
    {
      id: 'plan-test.0.scene_create',
      type: 'scene_create',
      inputs: { name: 'V' },
      status: 'pending',
    },
  ],
  rollback: { strategy: 'checkpoint_undo' },
  metadata: {
    created_at: '2026-05-04T00:00:00Z',
    created_by: 'cli',
    plan_schema_version: 1,
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  resetJobMgr();
  mockBuildPlanFromIntent.mockReturnValue({
    plan: samplePlan,
    routing: { type: 'scene_create', matched_keyword: 'beat' },
  });
  mockBuildSceneCreatePlan.mockReturnValue(samplePlan);
  mockBuildTrackRevisePlan.mockReturnValue({
    ...samplePlan,
    type: 'track_revise',
  });
  mockValidatePlan.mockResolvedValue({
    valid: true,
    errors: [],
    warnings: [],
    preview: { riskLevel: 'low', requiresConfirmation: false },
  });
  mockExecutePlan.mockResolvedValue({
    ok: true,
    plan: samplePlan,
    apply: {
      plan_id: samplePlan.id,
      type: samplePlan.type,
      checkpoint: 'pre-apply-test',
      applied_steps: 1,
      total_steps: 1,
    },
    changes: {},
  });
});

describe('sas_create_plan', () => {
  it('routes free-text intent through buildPlanFromIntent', async () => {
    const r = await sas_create_plan.handler({ intent: 'make a beat' });
    expect(r.success).toBe(true);
    expect(mockBuildPlanFromIntent).toHaveBeenCalledWith('make a beat', {
      createdBy: 'cli',
    });
    expect((r.changes as any).plan).toBe(samplePlan);
    expect((r.changes as any).routing.type).toBe('scene_create');
  });

  it('builds explicit scene_create plan when type is given', async () => {
    const r = await sas_create_plan.handler({
      type: 'scene_create',
      intent: 'beat',
      vibe: 'lo-fi',
      bars: 4,
    });
    expect(r.success).toBe(true);
    expect(mockBuildSceneCreatePlan).toHaveBeenCalledWith(
      expect.objectContaining({ vibe: 'lo-fi', bars: 4 }),
      expect.anything()
    );
  });

  it('rejects track_revise without trackId', async () => {
    const r = await sas_create_plan.handler({
      type: 'track_revise',
      direction: 'darker',
    });
    expect(r.success).toBe(false);
    expect(r.error).toBe('missing_required_fields');
  });

  it('rejects track_revise without direction', async () => {
    const r = await sas_create_plan.handler({
      type: 'track_revise',
      trackId: 't1',
    });
    expect(r.success).toBe(false);
  });

  it('rejects unknown plan types', async () => {
    const r = await sas_create_plan.handler({ type: 'totally_made_up' });
    expect(r.success).toBe(false);
    expect(r.message).toContain('Unknown plan type');
  });
});

describe('sas_validate_plan', () => {
  it('passes plan through to validator', async () => {
    const r = await sas_validate_plan.handler({ plan: samplePlan });
    expect(r.success).toBe(true);
    expect(mockValidatePlan).toHaveBeenCalledWith(samplePlan);
    const c = r.changes as any;
    expect(c.validation.valid).toBe(true);
  });

  it('reports validation issues in summary', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: false,
      errors: [{ code: 'bad', message: 'x', path: '$' }],
      warnings: [],
      preview: { riskLevel: 'high', requiresConfirmation: true },
    });
    const r = await sas_validate_plan.handler({ plan: samplePlan });
    expect(r.success).toBe(true); // tool succeeded; the validation says invalid
    expect(r.message).toContain('1 error(s)');
    expect((r.changes as any).validation.valid).toBe(false);
  });

  it('errors when plan is missing', async () => {
    const r = await sas_validate_plan.handler({});
    expect(r.success).toBe(false);
    expect(r.error).toBe('missing_required_fields');
  });
});

describe('sas_apply_plan (async-job-wrapped)', () => {
  it('runs validation + execution and returns success (via async job)', async () => {
    const { workflowResult } = await driveApply({ plan: samplePlan });
    expect(workflowResult?.success).toBe(true);
    expect(mockValidatePlan).toHaveBeenCalled();
    expect(mockExecutePlan).toHaveBeenCalled();
    const c = workflowResult?.changes as any;
    expect(c.apply.applied_steps).toBe(1);
  });

  it('refuses to apply invalid plans SYNCHRONOUSLY (no jobId, no execute)', async () => {
    mockValidatePlan.mockResolvedValue({
      valid: false,
      errors: [{ code: 'bad', message: 'fix me', path: '$' }],
      warnings: [],
      preview: { riskLevel: 'high', requiresConfirmation: true },
    });
    const r = await sas_apply_plan.handler({ plan: samplePlan });
    // Plan validation is a sync gate — fails before queueing.
    expect(r.success).toBe(false);
    expect(r.changes?.jobId).toBeUndefined();
    expect(r.error).toBe('plan_validation_failed');
    expect(mockExecutePlan).not.toHaveBeenCalled();
  });

  it('dry-run stays sync and skips execution', async () => {
    const r = await sas_apply_plan.handler({ plan: samplePlan, dryRun: true });
    expect(r.success).toBe(true);
    expect(r.changes?.jobId).toBeUndefined();
    expect(r.message).toContain('dry-run');
    expect(mockExecutePlan).not.toHaveBeenCalled();
  });

  it('async job FAILS with rollback context on executor failure', async () => {
    mockExecutePlan.mockResolvedValue({
      ok: false,
      plan: samplePlan,
      error: 'midi failed',
      failed_step_id: 'plan-test.1.dsl_generate_midi',
      rolled_back_to: 'pre-apply-plan-test',
      compensated_steps: [],
      apply: {
        plan_id: samplePlan.id,
        type: samplePlan.type,
        applied_steps: 1,
        total_steps: 2,
      },
    });
    const { jobStatus, jobError } = await driveApply({ plan: samplePlan });
    expect(jobStatus).toBe('failed');
    expect(jobError).toContain('midi failed');
    expect(jobError).toContain('plan-test.1.dsl_generate_midi');
    expect(jobError).toContain('pre-apply-plan-test');
  });

  it('errors when plan is missing (sync, no jobId)', async () => {
    const r = await sas_apply_plan.handler({});
    expect(r.success).toBe(false);
    expect(r.changes?.jobId).toBeUndefined();
    expect(r.error).toBe('missing_required_fields');
  });

  it('passes checkpointName + skipCheckpoint to executor (via async job)', async () => {
    await driveApply({
      plan: samplePlan,
      checkpointName: 'my-ckpt',
      skipCheckpoint: false,
    });
    expect(mockExecutePlan).toHaveBeenCalledWith(
      samplePlan,
      expect.objectContaining({
        checkpointName: 'my-ckpt',
        skipCheckpoint: false,
      })
    );
  });
});
