/**
 * summarize_project tests — Phase 5C composite (read-only).
 *
 * Mocks the project-binding service, prerequisite-graph state, and
 * checkpoint-service so these tests don't need the audio engine or DB.
 */

import {
  summarizeProjectWorkflow,
  summarize_project,
} from '../summarize-project';

const mockGetCurrentProject = jest.fn();
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

const mockGatherCurrentState = jest.fn();
jest.mock('../../../services/prerequisite-graph', () => ({
  gatherCurrentState: () => mockGatherCurrentState(),
}));

const mockListCheckpoints = jest.fn();
jest.mock('../../../services/checkpoint-service', () => ({
  listCheckpoints: () => mockListCheckpoints(),
}));

const mockRequireProjectAsync = jest.fn();
jest.mock('../../../tools/lib/prerequisites', () => ({
  requireProjectAsync: () => mockRequireProjectAsync(),
}));

beforeEach(() => {
  mockGetCurrentProject.mockReset();
  mockGatherCurrentState.mockReset();
  mockListCheckpoints.mockReset().mockReturnValue([]);
  mockRequireProjectAsync.mockReset();
});

describe('summarizeProjectWorkflow', () => {
  it('returns an error when no project is bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const result = await summarizeProjectWorkflow();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/no project/i);
    }
  });

  it('produces a one-paragraph concise summary by default', async () => {
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'Test Project',
      tempo: 120,
      activeSceneId: 's1',
    });
    mockGatherCurrentState.mockResolvedValue({
      boundProject: { id: 'p1', name: 'Test Project', activeSceneId: 's1' },
      scenes: [{ id: 's1', name: 'Verse' }, { id: 's2', name: 'Chorus' }],
      tracks: [
        { id: 't1', name: 'Bass' },
        { id: 't2', name: 'Drums' },
        { id: 't3', name: 'Keys' },
      ],
      engineReachable: true,
    });
    mockListCheckpoints.mockReturnValue([
      {
        id: 'c1',
        name: 'pre-verse',
        created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        created_by: 'cli',
        project_id: 'p1',
      },
    ]);

    const result = await summarizeProjectWorkflow();
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.verbosity).toBe('concise');
    expect(result.data.counts).toEqual({ scenes: 2, tracks: 3, checkpoints: 1 });
    expect(result.data.summary).toContain("'Test Project'");
    expect(result.data.summary).toContain('2 scenes');
    expect(result.data.summary).toContain('3 tracks');
    expect(result.data.summary).toContain("'Verse'");
    expect(result.data.summary).toContain('120 BPM');
    expect(result.data.summary).toContain('pre-verse');
    expect(result.data.summary).toContain('5m ago');
    // Concise mode skips the per-track roster.
    expect(result.data.summary).not.toContain("'Bass'");
  });

  it('detailed mode includes the track roster', async () => {
    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'P', tempo: 90, activeSceneId: null });
    mockGatherCurrentState.mockResolvedValue({
      boundProject: { id: 'p1', name: 'P', activeSceneId: null },
      scenes: [{ id: 's1', name: 'A' }],
      tracks: [
        { id: 't1', name: 'Bass' },
        { id: 't2', name: 'Drums' },
      ],
      engineReachable: true,
    });
    mockListCheckpoints.mockReturnValue([]);

    const result = await summarizeProjectWorkflow({ verbosity: 'detailed' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.verbosity).toBe('detailed');
    expect(result.data.summary).toContain("'Bass'");
    expect(result.data.summary).toContain("'Drums'");
    // No scene active mentioned because there are scenes but no activeSceneId.
    expect(result.data.summary).toContain('No scene is active');
  });

  it('handles a fresh project (no scenes, no checkpoints)', async () => {
    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'Fresh', tempo: null, activeSceneId: null });
    mockGatherCurrentState.mockResolvedValue({
      boundProject: { id: 'p1', name: 'Fresh', activeSceneId: null },
      scenes: [],
      tracks: [],
      engineReachable: true,
    });
    mockListCheckpoints.mockReturnValue([]);

    const result = await summarizeProjectWorkflow();
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.counts).toEqual({ scenes: 0, tracks: 0, checkpoints: 0 });
    expect(result.data.summary).toContain('0 scenes');
    expect(result.data.summary).toContain('0 tracks');
    expect(result.data.summary).toContain('No checkpoints yet');
    // No tempo line because tempo is null.
    expect(result.data.summary).not.toContain('BPM');
  });

  it('formats checkpoint ages with appropriate units', async () => {
    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'X', tempo: null, activeSceneId: null });
    mockGatherCurrentState.mockResolvedValue({
      boundProject: { id: 'p1', name: 'X', activeSceneId: null },
      scenes: [],
      tracks: [],
      engineReachable: true,
    });
    mockListCheckpoints.mockReturnValue([
      {
        id: 'c1',
        name: 'old',
        created_at: new Date(Date.now() - 3 * 60 * 60_000).toISOString(), // 3h ago
        created_by: 'cli',
        project_id: 'p1',
      },
    ]);

    const result = await summarizeProjectWorkflow();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.summary).toContain('3h ago');
  });
});

describe('summarize_project ToolDefinition', () => {
  it('returns the requireProjectAsync error envelope when no project is bound', async () => {
    const errorEnvelope = {
      success: false,
      action: 'summarize_project',
      message: 'No project bound',
      error: 'no_project_bound',
    };
    mockRequireProjectAsync.mockResolvedValue({ ok: false, errorResult: errorEnvelope });

    const result = await summarize_project.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('no_project_bound');
  });

  it('passes through the workflow result on success', async () => {
    mockRequireProjectAsync.mockResolvedValue({
      ok: true,
      project: { id: 'p1', name: 'Test', tempo: 100, activeSceneId: null },
    });
    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'Test', tempo: 100, activeSceneId: null });
    mockGatherCurrentState.mockResolvedValue({
      boundProject: { id: 'p1', name: 'Test', activeSceneId: null },
      scenes: [{ id: 's1', name: 'A' }],
      tracks: [],
      engineReachable: true,
    });
    mockListCheckpoints.mockReturnValue([]);

    const result = await summarize_project.handler({ verbosity: 'concise' });
    expect(result.success).toBe(true);
    expect(result.action).toBe('summarize_project');
    expect(result.changes).toMatchObject({
      verbosity: 'concise',
      counts: { scenes: 1, tracks: 0, checkpoints: 0 },
    });
    expect(result.message).toContain("'Test'");
  });

  it("treats invalid verbosity values as 'concise'", async () => {
    mockRequireProjectAsync.mockResolvedValue({
      ok: true,
      project: { id: 'p1', name: 'P', tempo: null, activeSceneId: null },
    });
    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'P', tempo: null, activeSceneId: null });
    mockGatherCurrentState.mockResolvedValue({
      boundProject: { id: 'p1', name: 'P', activeSceneId: null },
      scenes: [],
      tracks: [],
      engineReachable: true,
    });
    mockListCheckpoints.mockReturnValue([]);

    const result = await summarize_project.handler({ verbosity: 'verbose' });
    expect(result.success).toBe(true);
    expect((result.changes as { verbosity: string }).verbosity).toBe('concise');
  });
});
