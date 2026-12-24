/**
 * The Transition Designer's agent tools outside a core project: their gates, the checks of their inputs, and that they
 * refuse there. What they do on a core project is tested in core-transitions.j3.
 */

const mockProjectBindingService = {
  getCurrentProject: jest.fn<any>(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (...args: unknown[]) => mockProjectBindingService.getCurrentProject(...args),
  },
}));

const mockEngine = {
  getSceneList: jest.fn<any>(),
  getTrackList: jest.fn<any>(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
  onSharedEngineEvent: jest.fn(() => () => {}),
}));

const mockIsRendering = jest.fn<any>(() => false);
jest.mock('../../services/transition-render-lock', () => ({
  isTransitionRenderInProgress: () => mockIsRendering(),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  transition_add_crossfade,
  transition_add_fade,
  transition_remove,
  transitionDesignerTools,
} from '../transition-designer-tools';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../job-tools';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

/** Drive an async-job tool to its terminal state via wait_for_job. */
async function driveJob(
  handler: (params: Record<string, unknown>) => Promise<any>,
  args: Record<string, unknown>,
): Promise<{
  queued: any;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await handler(args);
  const jobId = (queued.changes as Record<string, unknown> | undefined)?.jobId as string | undefined;
  if (!jobId) return { queued, workflowResult: null, jobError: undefined, jobStatus: undefined };
  let stillWaiting = true;
  let waited;
  const deadline = Date.now() + 5000;
  while (stillWaiting && Date.now() < deadline) {
    waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    stillWaiting = (waited.changes as Record<string, unknown> | undefined)?.stillWaiting === true;
  }
  if (!waited) throw new Error(`driveJob: jobId=${jobId} timed out`);
  const changes = waited.changes as Record<string, unknown>;
  return {
    queued,
    workflowResult: (changes.result as Record<string, unknown> | undefined) ?? null,
    jobError: changes.error as string | undefined,
    jobStatus: changes.status as string | undefined,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  resetJobMgr();
  mockIsRendering.mockReturnValue(false);

  mockProjectBindingService.getCurrentProject.mockReturnValue({
    id: 'project-1',
    name: 'Test',
    activeSceneId: 'db-tr',
  });
  mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
  mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
});

describe('transition_add_crossfade — gates + validation matrix', () => {
  it('fails with no_project_bound when unbound', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    const result = await transition_add_crossfade.handler({ originTrack: 'bass', targetTrack: 'bass' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
  });

  it('refuses while a transition render holds the lock', async () => {
    mockIsRendering.mockReturnValue(true);
    const result = await transition_add_crossfade.handler({ originTrack: 'bass', targetTrack: 'bass' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('TRANSITION_RENDER_IN_PROGRESS');
  });

  it('rejects an out-of-range sliderPos with validation_failed', async () => {
    const result = await transition_add_crossfade.handler({ originTrack: 'a', targetTrack: 'b', sliderPos: 1.5 });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
    expect(result.error).toContain('sliderPos');
  });
});

// Off a core project which transition, its pools and its layers were the retired music DB's (D-672): after their gates the
// add tools answer a job that fails (they keep their async-job shape, the manifest's asyncJob) and transition_remove
// refuses. On a core project all three are core-routed (core-transitions.j3, core-perf-deck-handlers.s642).
describe('off a core project (the retired music DB)', () => {
  it.each([
    ['transition_add_crossfade', () => transition_add_crossfade.handler, { originTrack: 'Verse Bass', targetTrack: 'Drop Bass' }],
    ['transition_add_fade', () => transition_add_fade.handler, { track: 'Warm Pad' }],
  ])('%s queues a job that fails, running no workflow', async (name, handler, args) => {
    const { queued, jobStatus, jobError } = await driveJob(handler(), args);
    expect(queued.changes?.jobId).toBeDefined();
    expect(jobStatus).toBe('failed');
    expect(jobError).toContain(`${name}: the active transition`);
  });

  it('transition_remove refuses, removing nothing', async () => {
    await expect(transition_remove.handler({ target: 'layer-o' })).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
  });
});

describe('registration surface', () => {
  it('the tools are project-scoped, deferred, and declare what they emit', () => {
    expect(transitionDesignerTools.map((t) => t.name)).toEqual([
      'transition_add_crossfade',
      'transition_add_fade',
      'transition_move',
      'transition_remove',
    ]);
    for (const tool of transitionDesignerTools) {
      expect(tool.scope).toBe('project');
      expect(tool.deferLoading).toBe(true);
      expect((tool.emits && tool.emits.length) || tool.emitsNone).toBeTruthy();
      expect(tool.description).toContain('WHEN TO USE');
      expect(tool.description).toContain('WHEN NOT TO USE');
    }
  });
});
