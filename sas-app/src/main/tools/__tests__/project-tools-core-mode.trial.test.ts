/** D653/D660: plain create is headless Rust package creation, with no legacy DB or renderer bind. */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockBinding = { projectNameExists: jest.fn<(n: string) => boolean>() };
jest.mock('../../../music-engine/services/project-binding-service', () => ({ projectBindingService: mockBinding }));

const mockExecuteJS = jest.fn<(...a: unknown[]) => Promise<unknown>>();
jest.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: (): unknown[] => [{ isDestroyed: (): boolean => false, webContents: { executeJavaScript: (...a: unknown[]) => mockExecuteJS(...a) } }],
  },
}));

const mockPrepare = jest.fn<() => Promise<unknown>>(async () => ({ ok: true }));
const mockNewCore = jest.fn<() => Promise<unknown>>(async () => ({ success: true, projectId: 'core:/m/Song.sasproject', projectPath: '/m/Song.sasproject' }));
jest.mock('../../services/core-project-session', () => ({
  prepareLegacyOpen: () => mockPrepare(),
  newCoreProject: () => mockNewCore(),
}));

import { create_project, project_create_new_engine } from '../project-tools';
import { JobManager } from '../../services/job-manager';
import { expectAsyncJob } from '../../services/__tests__/helpers/expect-async-job';

function resetJobMgr(): void {
  const mgr = JobManager.getInstance() as unknown as { jobs: Map<string, unknown>; pendingWorkflows: Map<string, unknown> };
  mgr.jobs.clear();
  mgr.pendingWorkflows.clear();
}

describe('create_project makes a core package', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();
    mockBinding.projectNameExists.mockReturnValue(false);
    mockExecuteJS.mockResolvedValue({ success: true, boundProject: { projectId: 'pj-new' } });
    mockPrepare.mockResolvedValue({ ok: true });
  });

  it('plain create uses the core package (S-880 P10b: there is no engine selector)', async () => {
    await expectAsyncJob({ handler: create_project.handler, args: { name: 'Synthetic' }, expectChanges: (c) => expect(c.projectId).toBe('core:/m/Song.sasproject') });
    expect(mockNewCore).toHaveBeenCalledTimes(1);
    expect(mockPrepare).not.toHaveBeenCalled();
    expect(mockExecuteJS).not.toHaveBeenCalled();
    expect(mockBinding.projectNameExists).not.toHaveBeenCalled();
  });

  it('core creation failure fails the job, without legacy bind or fallback', async () => {
    mockNewCore.mockResolvedValueOnce({ success: false, error: 'missing Rust core' });
    await expectAsyncJob({ handler: create_project.handler, args: { name: 'Synthetic' }, expectStatus: 'failed', expectError: (e) => expect(e).toMatch(/missing Rust core/) });
    expect(mockExecuteJS).not.toHaveBeenCalled();
    expect(mockPrepare).not.toHaveBeenCalled();
  });

  it('changes that are not saved: the job ends with the code, one sentence and the way on, as the other doors do', async () => {
    const error = 'The last change to "W" is not saved, because the disk is full. Nothing was closed. Save As… keeps it: choose a place with free space.';
    for (const tool of [create_project, project_create_new_engine]) {
      mockNewCore.mockResolvedValueOnce({ success: false, errorCode: 'OUTGOING_UNSAVED', error });
      await expectAsyncJob({ handler: tool.handler, args: { name: 'Synthetic' }, expectStatus: 'failed', expectError: (e) => expect(e).toBe(error) });
      const job = JobManager.getInstance().listJobs().at(-1)!;
      expect(job.result).toMatchObject({ success: false, action: tool.name, error: 'OUTGOING_UNSAVED', message: error });
      expect(job.remediation).toMatchObject({ fix: expect.stringContaining('discardUnsaved: true') });
      resetJobMgr();
    }
  });

  it('P2 headless create: with no legacy DB (its layer is deleted, D-879) and no window, create_project and project_create_new_engine make a core package', async () => {
    for (const tool of [create_project, project_create_new_engine]) {
      mockNewCore.mockClear();
      await expectAsyncJob({ handler: tool.handler, args: { name: 'Headless' }, expectChanges: (c) => expect(c.projectId).toBe('core:/m/Song.sasproject') });
      expect(mockNewCore).toHaveBeenCalledTimes(1);
    }
    expect(mockPrepare).not.toHaveBeenCalled();
    expect(mockBinding.projectNameExists).not.toHaveBeenCalled();
  });
});
