/**
 * async-job-helper integration test.
 *
 * Exercises the full async-job contract through a synthetic tool handler:
 *   - immediate envelope shape (success + jobId + nextSteps)
 *   - postCompletionNextSteps default falls back to next-steps-engine REGISTRY
 *   - postCompletionNextSteps override wins when set
 *   - dependsOn-queued envelope reports status='queued'
 *   - terminalNextSteps reaches the caller via wait_for_job
 *
 * Uses the singleton JobManager (because async-job-helper is wired to
 * `JobManager.getInstance()`). Resets it between tests by clearing the
 * internal map directly — we can't easily swap the singleton.
 */

import { JobManager } from '../job-manager';
import {
  startAsyncJob,
  reportProgressForCurrentJob,
  getCurrentJobId,
} from '../async-job-helper';
import { expectAsyncJob } from './helpers/expect-async-job';

/** Reset the singleton between tests. */
function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // Clear all internal state via the public surface.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

describe('async-job-helper', () => {
  beforeEach(() => {
    resetJobMgr();
  });

  it('returns success+jobId+nextSteps immediately for a tool with no deps', async () => {
    const handler = async (params: Record<string, unknown>) =>
      startAsyncJob(
        {
          toolName: 'fake_tool',
          metadata: { name: params.name },
          etaSeconds: { min: 1, max: 2 },
          blockingDownstream: [],
          postCompletionNextSteps: () => [
            {
              description: 'Do the next thing',
              cli: 'sas run next_tool',
              mcp: { tool: 'next_tool', args: {} },
              priority: 'primary',
            },
          ],
        },
        async () => ({ ok: true, data: { changes: { id: 'fake-1', name: params.name } } }),
      );

    await expectAsyncJob({
      handler,
      args: { name: 'thing' },
      expectTerminalTools: ['next_tool'],
      expectChanges: (changes) => {
        expect(changes.id).toBe('fake-1');
        expect(changes.name).toBe('thing');
      },
    });
  });

  it('falls back to next-steps-engine REGISTRY when postCompletionNextSteps unset', async () => {
    // scene_create has a registered entry in next-steps-engine
    const handler = async () =>
      startAsyncJob(
        {
          toolName: 'scene_create',
          metadata: {},
          etaSeconds: { min: 1, max: 2 },
          blockingDownstream: [],
        },
        async () => ({ ok: true, data: { changes: { sceneId: 'scene-x' } } }),
      );

    await expectAsyncJob({
      handler,
      args: {},
      // scene_create's REGISTRY entry suggests compose_scene + scene_activate
      expectTerminalTools: ['compose_scene', 'scene_activate'],
    });
  });

  it('returns status=queued when dependsOn is set', async () => {
    const mgr = JobManager.getInstance();
    const depJobId = mgr.createJob('parent');

    const handler = async () =>
      startAsyncJob(
        {
          toolName: 'fake_dependent',
          metadata: {},
          etaSeconds: { min: 1, max: 2 },
          blockingDownstream: [],
          dependsOn: [depJobId],
        },
        async () => ({ ok: true, data: { changes: { ok: true } } }),
      );

    const result = await handler();
    expect(result.success).toBe(true);
    expect(result.changes?.status).toBe('queued');
    expect(result.changes?.dependsOn).toEqual([depJobId]);
    expect(result.suggestion).toMatch(/Queued behind/);
  });

  it('dependent workflow runs when dep completes; reads resolvedDeps', async () => {
    const mgr = JobManager.getInstance();

    // First job: emit a scene with sceneId
    const parentJobId = mgr.createJob('scene_create');
    mgr.enqueueWorkflow(parentJobId, async () => {
      mgr.complete(parentJobId, { changes: { sceneId: 'verse-1' } });
    });

    // Dependent handler reads resolvedDependencies in its workflow.
    let observedSceneId: string | undefined;
    const handler = async () =>
      startAsyncJob(
        {
          toolName: 'add_instrument',
          metadata: {},
          etaSeconds: { min: 1, max: 2 },
          blockingDownstream: [],
          dependsOn: [parentJobId],
        },
        async (_report, resolvedDeps) => {
          observedSceneId = resolvedDeps[parentJobId]?.sceneId as string | undefined;
          return { ok: true, data: { changes: { trackId: 't1', sceneId: observedSceneId } } };
        },
      );

    await expectAsyncJob({
      handler,
      args: {},
      expectChanges: (changes) => {
        expect(changes.trackId).toBe('t1');
        expect(changes.sceneId).toBe('verse-1');
      },
    });
    expect(observedSceneId).toBe('verse-1');
  });

  it('cascade-fails dependent when parent fails — wait_for_job returns failed', async () => {
    const mgr = JobManager.getInstance();
    const parentJobId = mgr.createJob('scene_create');
    mgr.enqueueWorkflow(parentJobId, async () => {
      mgr.fail(parentJobId, 'engine offline');
    });

    const handler = async () =>
      startAsyncJob(
        {
          toolName: 'add_instrument',
          metadata: {},
          etaSeconds: { min: 1, max: 2 },
          blockingDownstream: [],
          dependsOn: [parentJobId],
        },
        async () => ({ ok: true, data: { changes: {} } }),
      );

    await expectAsyncJob({
      handler,
      args: {},
      expectStatus: 'failed',
      expectError: (err) => {
        expect(err).toMatch(/Cascade fail/);
        expect(err).toMatch(/engine offline/);
      },
    });
  });

  it('workflow returning ok:false maps to failed terminal state', async () => {
    const handler = async () =>
      startAsyncJob(
        {
          toolName: 'fake_failing_tool',
          metadata: {},
          etaSeconds: { min: 1, max: 2 },
          blockingDownstream: [],
        },
        async () => ({ ok: false, error: 'validation failed: name required' }),
      );

    await expectAsyncJob({
      handler,
      args: {},
      expectStatus: 'failed',
      expectError: (err) => {
        expect(err).toMatch(/validation failed/);
      },
    });
  });

  it('workflow returning ok:false with remediation lifts it onto JobState + wait_for_job snapshot', async () => {
    const mgr = JobManager.getInstance();

    const handler = async () =>
      startAsyncJob(
        {
          toolName: 'fake_failing_tool_with_chain',
          metadata: {},
          etaSeconds: { min: 1, max: 2 },
          blockingDownstream: [],
        },
        async () => ({
          ok: false,
          error: 'Track has no plugin at slot 0',
          remediation: {
            category: 'track_not_found',
            reason: 'Track has no plugin at slot 0',
            fix: 'Add a plugin to slot 0 first via dsl_set_track_fx.',
            prerequisiteChain: [
              {
                id: 'track_has_plugin',
                status: 'missing',
                description: 'Track must have a plugin in the requested slot',
                cli: 'sas run dsl_set_track_fx --track ...',
                mcp: { tool: 'dsl_set_track_fx', args: {} },
              },
            ],
          },
        }),
      );

    const queued = await handler();
    const jobId = (queued.changes as Record<string, unknown>).jobId as string;
    // Wait for the job to actually transition to failed.
    const job = await mgr.waitForCompletion(jobId, 2000);
    expect(job.status).toBe('failed');
    expect(job.remediation).toBeDefined();
    expect(job.remediation?.category).toBe('track_not_found');
    expect(job.remediation?.prerequisiteChain?.[0]?.id).toBe('track_has_plugin');
  });

  it('reportProgressForCurrentJob reaches JobManager via AsyncLocalStorage', async () => {
    const seenProgress: Array<{ pct: number; msg?: string; jobId?: string }> = [];

    const handler = async () =>
      startAsyncJob(
        {
          toolName: 'fake_with_helper',
          metadata: {},
          etaSeconds: { min: 1, max: 2 },
          blockingDownstream: [],
        },
        async () => {
          // Simulate a plugin (or any helper) calling reportProgressForCurrentJob
          // without knowing the jobId. ALS should route it to the active job.
          const jobId = getCurrentJobId();
          reportProgressForCurrentJob(25, 'a quarter');
          await new Promise((r) => setTimeout(r, 0));
          reportProgressForCurrentJob(75, 'almost there');
          // Snapshot what JobManager sees mid-flight.
          const mid = JobManager.getInstance().getJob(jobId!)!;
          seenProgress.push({
            pct: mid.progress ?? -1,
            msg: mid.progressMessage,
            jobId,
          });
          return { ok: true, data: { changes: { ok: true } } };
        },
      );

    await expectAsyncJob({ handler, args: {} });
    expect(seenProgress).toHaveLength(1);
    expect(seenProgress[0].pct).toBe(75);
    expect(seenProgress[0].msg).toBe('almost there');
    expect(seenProgress[0].jobId).toMatch(/.+/);
  });

  it('reportProgressForCurrentJob no-ops outside a job context', () => {
    // Should not throw, should not affect any job.
    expect(() => reportProgressForCurrentJob(50, 'orphan')).not.toThrow();
    expect(getCurrentJobId()).toBeUndefined();
  });

  it('rejects createJob with unknown dependsOn (handler returns error envelope)', async () => {
    const handler = async () =>
      startAsyncJob(
        {
          toolName: 'fake_tool',
          metadata: {},
          etaSeconds: { min: 1, max: 2 },
          blockingDownstream: [],
          dependsOn: ['not-a-real-jobid'],
        },
        async () => ({ ok: true, data: { changes: {} } }),
      );

    const result = await handler();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/unknown dependsOn/);
  });
});
