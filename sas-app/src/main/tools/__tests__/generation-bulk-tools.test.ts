/**
 * Tests for generation-bulk-tools — Phase 6 surface.
 *
 * Verifies that generate_scene_midi_bulk:
 *   - delegates to dsl_generate_midi for each track in the scene
 *   - filters by onlyEmpty (default true)
 *   - reports per-track success/failure
 *   - respects the active-scene prereq
 */

const mockGetCurrentProject = jest.fn<any>();
const mockGetSceneInfo = jest.fn<any>();
const mockGetTrackInfo = jest.fn<any>();
const mockExecute = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    getSceneInfo: (...args: unknown[]) => mockGetSceneInfo(...args),
    getTrackInfo: (...args: unknown[]) => mockGetTrackInfo(...args),
    getSceneList: async () => ({ ok: false }),
    getTrackList: async () => ({ ok: false }),
  }),
}));

jest.mock('../../services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      execute: (...args: unknown[]) => mockExecute(...args),
    }),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  generate_scene_midi_bulk,
  generationBulkTools,
} from '../generation-bulk-tools';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../job-tools';

/** Drive generate_scene_midi_bulk's async-job to terminal state. */
async function driveBulk(args: Record<string, unknown>): Promise<{
  queued: Awaited<ReturnType<typeof generate_scene_midi_bulk.handler>>;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await generate_scene_midi_bulk.handler(args);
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
  if (!waited) throw new Error(`driveBulk: jobId=${jobId} timed out`);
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

const PROJECT = { id: 'p1', name: 'Test', activeSceneId: 's1' };

describe('Generation Bulk Tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();
    mockGetCurrentProject.mockReturnValue(PROJECT);
    mockGetSceneInfo.mockResolvedValue({
      ok: true,
      data: { trackIds: ['t1', 't2', 't3'] },
    });
    mockGetTrackInfo.mockResolvedValue({
      ok: true,
      data: { midiClips: [] }, // all empty by default
    });
    mockExecute.mockResolvedValue({
      success: true,
      action: 'dsl_generate_midi',
      message: 'Generated',
    });
  });

  it('generationBulkTools registers 1 surface', () => {
    expect(generationBulkTools).toHaveLength(1);
    expect(generationBulkTools[0].name).toBe('generate_scene_midi_bulk');
  });

  it('generates MIDI for every empty track in the active scene (via async job)', async () => {
    const { workflowResult } = await driveBulk({});
    expect(workflowResult?.success).toBe(true);
    expect(mockExecute).toHaveBeenCalledTimes(3);
    expect(mockExecute).toHaveBeenCalledWith('dsl_generate_midi', {
      trackId: 't1',
      prompt: '',
    });
    const generated = (workflowResult?.changes as { generated: unknown[] }).generated;
    expect(generated).toHaveLength(3);
  });

  it('skips tracks that already have MIDI when onlyEmpty=true', async () => {
    mockGetTrackInfo.mockImplementation(async (id: string) => ({
      ok: true,
      data: { midiClips: id === 't2' ? [{}] : [] },
    }));
    const { workflowResult } = await driveBulk({});
    expect(workflowResult?.success).toBe(true);
    expect(mockExecute).toHaveBeenCalledTimes(2);
  });

  it('regenerates ALL tracks when onlyEmpty=false', async () => {
    mockGetTrackInfo.mockResolvedValue({
      ok: true,
      data: { midiClips: [{}] }, // every track already has MIDI
    });
    const { workflowResult } = await driveBulk({ onlyEmpty: false });
    expect(workflowResult?.success).toBe(true);
    expect(mockExecute).toHaveBeenCalledTimes(3);
  });

  it('returns success with empty list when scene has no tracks', async () => {
    mockGetSceneInfo.mockResolvedValue({
      ok: true,
      data: { trackIds: [] },
    });
    const { workflowResult } = await driveBulk({});
    expect(workflowResult?.success).toBe(true);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  it('refuses SYNCHRONOUSLY with no_active_scene when no scene is active', async () => {
    mockGetCurrentProject.mockReturnValue({
      ...PROJECT,
      activeSceneId: null,
    });
    const { queued } = await driveBulk({});
    // Active-scene gate is a SYNC gate — no jobId queued.
    expect(queued.success).toBe(false);
    expect(queued.changes?.jobId).toBeUndefined();
    expect(queued.remediation?.category).toBe('no_active_scene');
  });

  it('reports partial success when some tracks fail', async () => {
    mockExecute.mockImplementation((_action: string, params: any) => ({
      success: params.trackId !== 't2',
      action: 'dsl_generate_midi',
      ...(params.trackId === 't2' ? { error: 'oops' } : { message: 'ok' }),
    }));
    const { workflowResult } = await driveBulk({});
    expect(workflowResult?.success).toBe(true);
    const generated = (workflowResult?.changes as {
      generated: Array<{ trackId: string; success: boolean }>;
    }).generated;
    const failed = generated.filter((g) => !g.success);
    expect(failed).toHaveLength(1);
    expect(failed[0].trackId).toBe('t2');
  });

  it('passes the prompt to every dsl_generate_midi call', async () => {
    await driveBulk({ prompt: 'moody indie rock' });
    for (const call of mockExecute.mock.calls) {
      expect(call[1]).toEqual(
        expect.objectContaining({ prompt: 'moody indie rock' }),
      );
    }
  });
});
