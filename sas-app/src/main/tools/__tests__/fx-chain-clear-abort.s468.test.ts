/**
 * S-468 R9 (L5 audit §2 row 23): dsl_load_fx_chain clearExisting used to skip a FAILED
 * plugin.list and ignore failed removes, then stack the new chain on the old one and report
 * success. A failed list or remove now aborts before the load. It also addressed the engine with
 * the raw selector instead of the resolved engine id.
 */

const mockEngine = {
  loadPlugin: jest.fn<any>(),
  getPluginList: jest.fn<any>(),
  removePlugin: jest.fn<any>(),
  getTrackList: jest.fn<any>(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
}));

// Mock project-binding-service so fx-chain-tools' transitive prerequisites
// import doesn't pull in the DB layer (which can't initialize in tests).
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn<any>(),
  },
}));

const mockFs = {
  existsSync: jest.fn<any>(),
  statSync: jest.fn<any>(),
  readdirSync: jest.fn<any>(),
};

jest.mock('fs', () => mockFs);

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { dsl_load_fx_chain } from '../fx-chain-tools';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../job-tools';

/** Drive a handler through its async-job to terminal state. */
async function driveLoadFxChain(args: Record<string, unknown>): Promise<{
  queued: Awaited<ReturnType<typeof dsl_load_fx_chain.handler>>;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await dsl_load_fx_chain.handler(args);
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
  if (!waited) throw new Error(`driveLoadFxChain: jobId=${jobId} timed out`);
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

describe('dsl_load_fx_chain clearExisting aborts on a failed clear (S-468 R9)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();
    mockFs.existsSync.mockReturnValue(true);
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: '1025', name: 'Bass' }] });
    mockEngine.loadPlugin.mockResolvedValue({ ok: true });
  });

  it('a failed plugin.list aborts: nothing removed, nothing loaded', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: false, error: 'timed out', errorCode: 'RPC_TIMEOUT' });
    const { jobStatus, jobError } = await driveLoadFxChain({ track: 'Bass', chainPath: '/x/Chain.RfxChain', clearExisting: true });
    expect(jobStatus).toBe('failed');
    expect(jobError).toMatch(/could not read|clear/i);
    expect(mockEngine.removePlugin).not.toHaveBeenCalled();
    expect(mockEngine.loadPlugin).not.toHaveBeenCalled();
  });

  it('a failed remove aborts before the load', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: ['p1', 'p2'] });
    mockEngine.removePlugin.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, error: 'nope' });
    const { jobStatus, jobError } = await driveLoadFxChain({ track: 'Bass', chainPath: '/x/Chain.RfxChain', clearExisting: true });
    expect(jobStatus).toBe('failed');
    expect(jobError).toMatch(/remove|clear/i);
    expect(mockEngine.loadPlugin).not.toHaveBeenCalled();
  });

  it('an ok remove answering {success:false} counts as failed', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: ['p1'] });
    mockEngine.removePlugin.mockResolvedValue({ ok: true, data: { success: false } });
    const { jobStatus } = await driveLoadFxChain({ track: 'Bass', chainPath: '/x/Chain.RfxChain', clearExisting: true });
    expect(jobStatus).toBe('failed');
    expect(mockEngine.loadPlugin).not.toHaveBeenCalled();
  });

  it('addresses the engine by the RESOLVED engine id, not the selector text', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: ['p1'] });
    mockEngine.removePlugin.mockResolvedValue({ ok: true });
    const { workflowResult } = await driveLoadFxChain({ track: 'Bass', chainPath: '/x/Chain.RfxChain', clearExisting: true });
    expect(workflowResult?.success).toBe(true);
    expect(mockEngine.getPluginList).toHaveBeenCalledWith('1025');
    expect(mockEngine.removePlugin).toHaveBeenCalledWith('1025', 0);
    expect(mockEngine.loadPlugin).toHaveBeenCalledWith('1025', 'Chain');
  });
});
