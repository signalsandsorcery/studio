/**
 * ableton-export-tools (Phase 4.4) — async-job export twins sharing the
 * service glue with the IPC handlers.
 */

const mockAbletonBundlePath = jest.fn();
const mockRunLockedExport = jest.fn();
const mockExportScene = jest.fn();
const mockExportProject = jest.fn();
jest.mock('../../services/ableton-export-service', () => ({
  abletonBundlePath: (...args: unknown[]) => mockAbletonBundlePath(...args),
  runLockedAbletonExport: (...args: unknown[]) => mockRunLockedExport(...args),
  exportSceneToAbletonBundle: (...args: unknown[]) => mockExportScene(...args),
  exportProjectToAbletonBundle: (...args: unknown[]) => mockExportProject(...args),
  ABLETON_EXPORT_ROOT: '/handoff',
}));

// ableton_clear_exports reuses the SAME pure deletion function the
// 'ableton:clearExports' IPC handler calls (app-paths-core) — the mock proves
// the shared chokepoint.
const mockClearAbletonExports = jest.fn();
jest.mock('../../ipc-handlers/app-paths-core', () => ({
  clearAbletonExports: (...args: unknown[]) => mockClearAbletonExports(...args),
}));

const mockEmitAll = jest.fn();
jest.mock('../../services/domain-event-bus', () => ({
  DomainEventBus: { getInstance: () => ({ emitAll: mockEmitAll }) },
}));

// Run the workflow inline so the test observes the terminal outcome
// directly instead of plumbing through JobManager.
type Outcome = { ok: boolean; data?: unknown; error?: string };
const mockStartAsyncJob = jest.fn(
  async (
    _opts: unknown,
    workflow: (report: (p: number, m?: string) => void) => Promise<Outcome>,
  ) => {
    const outcome = await workflow(() => {});
    return {
      success: outcome.ok,
      action: 'test',
      message: 'inline',
      changes: { jobId: 'job-1', outcome },
    };
  },
);
jest.mock('../../services/async-job-helper', () => ({
  startAsyncJob: (...args: unknown[]) =>
    mockStartAsyncJob(...(args as Parameters<typeof mockStartAsyncJob>)),
}));

const mockRequireProjectAsync = jest.fn();
const mockFindSceneBySelector = jest.fn();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => mockRequireProjectAsync(...args),
  findSceneBySelector: (...args: unknown[]) => mockFindSceneBySelector(...args),
}));

import {
  ableton_export_scene,
  ableton_export_project,
  ableton_clear_exports,
  abletonExportTools,
} from '../ableton-export-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireProjectAsync.mockResolvedValue({
    ok: true,
    project: { id: 'p1', name: 'My Set', activeSceneId: null },
  });
  mockFindSceneBySelector.mockResolvedValue({
    ok: true,
    sceneId: 'scene-1',
    sceneName: 'Chorus',
  });
  mockAbletonBundlePath.mockImplementation(async (name: unknown) => `/handoff/${String(name)} (Ableton)`);
  mockRunLockedExport.mockImplementation(async (run: (deps: unknown) => Promise<unknown>) =>
    run({ onProgress: undefined }),
  );
  mockExportScene.mockResolvedValue({
    success: true,
    outputDir: '/handoff/My Set - Chorus (Ableton)',
    sceneCount: 1,
    trackCount: 4,
    warnings: [],
  });
  mockExportProject.mockResolvedValue({
    success: true,
    outputDir: '/handoff/My Set (Ableton)',
    sceneCount: 3,
    trackCount: 12,
    warnings: ['one empty scene skipped'],
  });
});

describe('ableton_export_scene', () => {
  it('is approval-gated metadata-wise (irreversible)', () => {
    expect(ableton_export_scene.irreversible).toBe(true);
    expect(ableton_export_project.irreversible).toBe(true);
  });

  it('runs the locked export into the handoff bundle dir and emits completion', async () => {
    const result = await ableton_export_scene.handler({ scene: 'Chorus' });
    expect(result.success).toBe(true);
    expect(mockAbletonBundlePath).toHaveBeenCalledWith('My Set - Chorus');
    expect(mockExportScene).toHaveBeenCalledWith(expect.anything(), {
      projectId: 'p1',
      sceneId: 'scene-1',
      outputDir: '/handoff/My Set - Chorus (Ableton)',
    });
    expect(mockEmitAll).toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'ableton:export-completed',
        payload: { scope: 'scene', bundlePath: '/handoff/My Set - Chorus (Ableton)' },
      }),
    ]);
    const outcome = (result.changes as { outcome: Outcome }).outcome;
    expect(outcome.data).toMatchObject({ sceneCount: 1, trackCount: 4 });
  });

  it('propagates scene clarification envelopes', async () => {
    const errorResult = { success: false, action: 'ableton_export_scene', message: 'ambiguous' };
    mockFindSceneBySelector.mockResolvedValue({ ok: false, errorResult });
    const result = await ableton_export_scene.handler({ scene: 'verse' });
    expect(result).toBe(errorResult);
    expect(mockStartAsyncJob).not.toHaveBeenCalled();
  });

  it('export failure surfaces as a failed outcome (no completion event)', async () => {
    mockExportScene.mockResolvedValue({ success: false, warnings: [], error: 'render died' });
    const result = await ableton_export_scene.handler({ scene: 'Chorus' });
    const outcome = (result.changes as { outcome: Outcome }).outcome;
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toBe('render died');
    expect(mockEmitAll).not.toHaveBeenCalled();
  });
});

describe('ableton_export_project', () => {
  it('exports all scenes into the project bundle dir', async () => {
    const result = await ableton_export_project.handler({});
    expect(result.success).toBe(true);
    expect(mockAbletonBundlePath).toHaveBeenCalledWith('My Set');
    expect(mockExportProject).toHaveBeenCalledWith(expect.anything(), {
      projectId: 'p1',
      outputDir: '/handoff/My Set (Ableton)',
    });
    expect(mockEmitAll).toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'ableton:export-completed',
        payload: { scope: 'project', bundlePath: '/handoff/My Set (Ableton)' },
      }),
    ]);
  });
});

describe('ableton_clear_exports (Phase 5)', () => {
  beforeEach(() => {
    mockClearAbletonExports.mockReturnValue({ success: true, removed: 3 });
  });

  it('is in the group, project-scoped, deferred, and irreversible', () => {
    expect(abletonExportTools.map((t) => t.name)).toContain('ableton_clear_exports');
    expect(ableton_clear_exports.scope).toBe('project');
    expect(ableton_clear_exports.deferLoading).toBe(true);
    expect(ableton_clear_exports.irreversible).toBe(true);
  });

  it('clears via the SAME app-paths-core function the IPC handler uses (extraction parity)', async () => {
    const result = await ableton_clear_exports.handler({});
    expect(result.success).toBe(true);
    // Same (root, fs) call shape as registerAppPathsHandlers' handler.
    expect(mockClearAbletonExports).toHaveBeenCalledTimes(1);
    const [root, fsImpl] = mockClearAbletonExports.mock.calls[0] as [string, { rmSync: unknown }];
    expect(root).toBe('/handoff');
    expect(typeof fsImpl.rmSync).toBe('function');
    expect(result.changes).toMatchObject({ removed: 3, exportRoot: '/handoff' });
    expect(result.events?.[0]).toMatchObject({
      type: 'ableton:exports-cleared',
      payload: { removed: 3 },
    });
  });

  it('reports an already-empty folder as success with removed: 0', async () => {
    mockClearAbletonExports.mockReturnValue({ success: true, removed: 0 });
    const result = await ableton_clear_exports.handler({});
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({ removed: 0 });
    expect(result.message).toMatch(/already empty/i);
  });

  it('surfaces deletion failures as a failed envelope (never throws)', async () => {
    mockClearAbletonExports.mockReturnValue({ success: false, removed: 0, error: 'EACCES' });
    const result = await ableton_clear_exports.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('EACCES');
    expect(result.events).toBeUndefined();
  });
});
