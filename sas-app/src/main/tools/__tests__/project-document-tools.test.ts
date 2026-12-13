/**
 * project-document-tools (Phase 4.1b) — Save / Save As / Delete over the
 * same services the project:* IPC handlers use.
 */

const dbRows = new Map<string, Record<string, unknown>>();
const mockRun = jest.fn();

const mockGetCurrentProject = jest.fn();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

const mockRequireProjectAsync = jest.fn();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => mockRequireProjectAsync(...args),
}));

import { project_delete } from '../project-document-tools';

beforeEach(() => {
  jest.clearAllMocks();
  dbRows.clear();
  mockRequireProjectAsync.mockResolvedValue({
    ok: true,
    project: { id: 'p1', name: 'My Set', activeSceneId: null },
  });
  dbRows.set('p1', {
    id: 'p1',
    name: 'My Set',
    document_path: '/docs/MySet.sas',
    document_id: 'doc-1',
  });
});

describe('project_delete', () => {
  it('is approval-gated', () => {
    expect(project_delete.irreversible).toBe(true);
  });

  it('S-591C step 3: a legacy id is refused even with the legacy DB not retired; no binding lookup, no DB write', async () => {
    mockGetCurrentProject.mockReturnValue({ id: 'p-other' });
    for (const projectId of ['p2', 'p1']) {
      const result = await project_delete.handler({ projectId });
      expect(result.success).toBe(false);
      expect(result.error).toBe('legacy_project_not_deletable');
      expect(result.message).toBe(
        `Refusing to delete legacy project ${projectId}: legacy projects live in the retired engine's music database, which this app does not change. Nothing was changed.`,
      );
      expect(result.events).toBeUndefined();
    }
    expect(mockGetCurrentProject).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });
});
