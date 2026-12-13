/**
 * project-tools async-job contract tests for create_project.
 *
 * create_project was wrapped with startAsyncJob in the Universal Async
 * Status Endpoint rollout. These tests assert:
 *   - sync validation gates short-circuit BEFORE queueing (no jobId)
 *   (S-880 P10b: the legacy window/DB create path is retired; the core package create and its failures are pinned
 *   in project-tools-core-mode.trial.test.ts)
 *   - dependsOn jobs queue rather than running immediately
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockBinding = {
  projectNameExists: jest.fn<any>(),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockBinding,
}));

// Mock Electron for the dynamic import inside the workflow.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockExecuteJS = jest.fn<any>();
let mainWinAvailable = true;
let mainWinDestroyed = false;
jest.mock(
  'electron',
  () => ({
    BrowserWindow: {
      getAllWindows: (): unknown[] =>
        mainWinAvailable
          ? [
              {
                isDestroyed: (): boolean => mainWinDestroyed,
                webContents: {
                  executeJavaScript: (...args: unknown[]) => mockExecuteJS(...args),
                },
              },
            ]
          : [],
    },
  }),
);

import { create_project } from '../project-tools';
import { JobManager } from '../../services/job-manager';

function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

describe('create_project (async-job-wrapped)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();
    mockBinding.projectNameExists.mockReturnValue(false);
    mainWinAvailable = true;
    mainWinDestroyed = false;
    mockExecuteJS.mockResolvedValue({
      success: true,
      boundProject: { projectId: 'pj-123' },
    });
  });

  describe('sync gates (fail before queueing)', () => {
    it('rejects missing name synchronously without queueing a job', async () => {
      const result = await create_project.handler({});
      expect(result.success).toBe(false);
      expect(result.error).toBe('missing name');
      expect(result.changes?.jobId).toBeUndefined();
    });

    it('rejects blank name synchronously without queueing a job', async () => {
      const result = await create_project.handler({ name: '   ' });
      expect(result.success).toBe(false);
      expect(result.error).toBe('missing name');
      expect(result.changes?.jobId).toBeUndefined();
    });

  });

  describe('dependsOn', () => {
    it('queues behind dependsOn jobs (status=queued, workflow not run yet)', async () => {
      const mgr = JobManager.getInstance();
      const parentId = mgr.createJob('parent');

      const result = await create_project.handler({
        name: 'Dependent',
        dependsOn: [parentId],
      });

      expect(result.success).toBe(true);
      expect(result.changes?.status).toBe('queued');
      expect(result.changes?.dependsOn).toEqual([parentId]);
      // Workflow blocked — Electron IPC should not have been called.
      expect(mockExecuteJS).not.toHaveBeenCalled();
    });
  });
});
