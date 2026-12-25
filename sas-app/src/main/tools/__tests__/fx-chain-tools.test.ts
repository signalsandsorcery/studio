/**
 * Tests for FX Chain Tools
 *
 * Verifies dsl_load_fx_chain, dsl_get_random_fx_chain, dsl_get_preset_categories.
 * Mocks getSharedEngine and filesystem.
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
import { dsl_load_fx_chain, dsl_get_random_fx_chain, dsl_get_preset_categories, fxChainTools } from '../fx-chain-tools';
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

describe('FX Chain Tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();
    // Default: the prerequisite helper's track lookup finds whatever the test supplies
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [
        { id: 'Test Track', name: 'Test Track' },
        { id: 'track-1', name: 'track-1' },
      ],
    });
  });

  it('fxChainTools has 3 entries', () => {
    expect(fxChainTools).toHaveLength(3);
  });

  // --- dsl_load_fx_chain ---

  describe('dsl_load_fx_chain (async-job-wrapped)', () => {
    it('loads FX chain when file exists (via async job)', async () => {
      mockFs.existsSync.mockReturnValue(true);
      mockEngine.loadPlugin.mockResolvedValue({ ok: true });

      const { workflowResult } = await driveLoadFxChain({
        track: 'track-1',
        chainPath: '/path/to/MyEQ.RfxChain',
      });

      expect(workflowResult?.success).toBe(true);
      const inner = workflowResult?.changes as Record<string, unknown>;
      expect(inner?.presetName).toBe('MyEQ');
    });

    it('expands ~/ paths', async () => {
      mockFs.existsSync.mockReturnValue(true);
      mockEngine.loadPlugin.mockResolvedValue({ ok: true });

      const { workflowResult } = await driveLoadFxChain({
        track: 'track-1',
        chainPath: '~/Library/FX/MyEQ.RfxChain',
      });

      expect(workflowResult?.success).toBe(true);
    });

    it('returns error SYNCHRONOUSLY (no jobId) when file does not exist', async () => {
      mockFs.existsSync.mockReturnValue(false);

      const { queued } = await driveLoadFxChain({
        track: 'track-1',
        chainPath: '/nonexistent/path.RfxChain',
      });

      // Filesystem check is a sync gate — no jobId queued.
      expect(queued.success).toBe(false);
      expect(queued.changes?.jobId).toBeUndefined();
      expect(queued.error).toBe('File does not exist');
    });

    it('async job FAILS when engine loadPlugin fails', async () => {
      mockFs.existsSync.mockReturnValue(true);
      mockEngine.loadPlugin.mockResolvedValue({ ok: false, error: 'load failed' });

      const { jobStatus, jobError } = await driveLoadFxChain({
        track: 'track-1',
        chainPath: '/path/to/Chain.RfxChain',
      });

      expect(jobStatus).toBe('failed');
      expect(jobError).toContain('load failed');
    });

    it('clearExisting removes plugins before loading', async () => {
      mockFs.existsSync.mockReturnValue(true);
      mockEngine.getPluginList.mockResolvedValue({ ok: true, data: ['p1', 'p2'] });
      mockEngine.removePlugin.mockResolvedValue({ ok: true });
      mockEngine.loadPlugin.mockResolvedValue({ ok: true });

      const { workflowResult } = await driveLoadFxChain({
        track: 'track-1',
        chainPath: '/path/to/Chain.RfxChain',
        clearExisting: true,
      });

      expect(mockEngine.removePlugin).toHaveBeenCalledTimes(2);
      // Verify reverse order removal
      expect(mockEngine.removePlugin).toHaveBeenNthCalledWith(1, 'track-1', 1);
      expect(mockEngine.removePlugin).toHaveBeenNthCalledWith(2, 'track-1', 0);
      expect(workflowResult?.success).toBe(true);
    });
  });

  // --- dsl_get_random_fx_chain ---

  describe('dsl_get_random_fx_chain', () => {
    it('picks random preset from directory', async () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.statSync.mockReturnValue({ isDirectory: () => true });
      mockFs.readdirSync.mockReturnValue(['Preset1.RfxChain', 'Preset2.RfxChain', 'readme.txt']);

      const result = await dsl_get_random_fx_chain.handler({
        categoryPath: '/fx/Reverb',
      });

      expect(result.success).toBe(true);
      expect(result.changes?.totalFiles).toBe(2); // only .RfxChain files
      expect(result.changes?.presetName).toBeDefined();
    });

    it('returns error for nonexistent directory', async () => {
      mockFs.existsSync.mockReturnValue(false);

      const result = await dsl_get_random_fx_chain.handler({
        categoryPath: '/nonexistent/path',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Directory does not exist');
    });

    it('returns error when path is not a directory', async () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.statSync.mockReturnValue({ isDirectory: () => false });

      const result = await dsl_get_random_fx_chain.handler({
        categoryPath: '/path/to/file.txt',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Not a directory');
    });

    it('returns error when no RfxChain files found', async () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.statSync.mockReturnValue({ isDirectory: () => true });
      mockFs.readdirSync.mockReturnValue(['readme.txt', 'notes.md']);

      const result = await dsl_get_random_fx_chain.handler({
        categoryPath: '/fx/Empty',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('No RfxChain files');
    });

    it('excludes specified preset from selection', async () => {
      mockFs.existsSync.mockReturnValue(true);
      mockFs.statSync.mockReturnValue({ isDirectory: () => true });
      mockFs.readdirSync.mockReturnValue(['A.RfxChain', 'B.RfxChain']);

      const result = await dsl_get_random_fx_chain.handler({
        categoryPath: '/fx/Reverb',
        excludePreset: 'A',
      });

      expect(result.success).toBe(true);
      expect(result.changes?.availableFiles).toBe(1);
      expect(result.changes?.presetName).toBe('B');
    });
  });

  // --- dsl_get_preset_categories ---

  describe('dsl_get_preset_categories', () => {
    it('returns available categories', async () => {
      // The module is dynamically imported inside the handler
      // We need to mock the module
      jest.mock('../../../services/rfxchain-preset-service', () => ({
        rfxChainPresetService: {
          getAllUniqueCategories: jest.fn().mockReturnValue(['EQ', 'Reverb', 'Delay']),
        },
      }));

      mockFs.existsSync.mockReturnValue(true);
      mockFs.readdirSync.mockImplementation((dir: string) => (/FX$/.test(dir) ? ['Mine'] : ['Reverb']).map((name) => ({ name, isDirectory: () => true })));

      const result = await dsl_get_preset_categories.handler({});

      expect(result.success).toBe(true);
      expect(result.changes?.count).toBe(3);
      // Where dsl_get_random_fx_chain can look.
      expect(result.changes?.effects).toEqual([{ category: 'Reverb', path: expect.stringMatching(/FX.Mine.Reverb$/) }]);
    });
  });
});
