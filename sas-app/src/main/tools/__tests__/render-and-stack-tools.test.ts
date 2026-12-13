/**
 * Phase 5a — render-cache tools (D-674: the performance-stack tools tested here were retired with Deck B).
 */

const mockRequireProjectAsync = jest.fn();
const mockFindSceneBySelector = jest.fn();
const mockRequireActiveSceneAsync = jest.fn();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => mockRequireProjectAsync(...args),
  findSceneBySelector: (...args: unknown[]) => mockFindSceneBySelector(...args),
  requireActiveSceneAsync: (...args: unknown[]) => mockRequireActiveSceneAsync(...args),
}));

// --- Per-scene mastering surface (scene_get/set_render_config + render_ensure) ---

const mockDbSceneIdFromAnyId = jest.fn();
jest.mock('../../services/scene-service', () => ({
  dbSceneIdFromAnyId: (...args: unknown[]) => mockDbSceneIdFromAnyId(...args),
}));

const mockGetSceneRenderConfig = jest.fn();
const mockSetSceneRenderConfig = jest.fn();
jest.mock('../../services/scene-render-config-service', () => ({
  getSceneRenderConfig: (...args: unknown[]) => mockGetSceneRenderConfig(...args),
  setSceneRenderConfig: (...args: unknown[]) => mockSetSceneRenderConfig(...args),
}));

const mockReRenderSceneWithConfig = jest.fn();
jest.mock('../../services/scene-render-mastering-service', () => ({
  reRenderSceneWithConfig: (...args: unknown[]) => mockReRenderSceneWithConfig(...args),
}));

const mockDbGet = jest.fn();

const mockGetCurrentProject = jest.fn();
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (...args: unknown[]) => mockGetCurrentProject(...args),
  },
}));

import {
  render_get_status,
  render_mark_stale,
  render_cleanup_stale,
  scene_get_render_config,
  scene_set_render_config,
  render_ensure,
} from '../render-cache-tools';
import { JobManager } from '../../services/job-manager';
import { expectAsyncJob } from '../../services/__tests__/helpers/expect-async-job';

const VALID_CONFIG = {
  version: 1,
  master_gain_db: -3,
  limiter: { enabled: true, ceiling_dbfs: -0.3, soft_knee: 0.9 },
};

/** Reset the JobManager singleton so render_ensure jobIds don't bleed between tests. */
function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireProjectAsync.mockResolvedValue({ ok: true, project: { id: 'p1', name: 'P' } });
  mockFindSceneBySelector.mockResolvedValue({ ok: true, sceneId: 's1', sceneName: 'Chorus' });
  mockRequireActiveSceneAsync.mockResolvedValue({
    ok: true,
    project: { id: 'p1', name: 'P' },
    sceneId: 'active-db-uuid',
  });
  mockDbSceneIdFromAnyId.mockReturnValue('db-s1');
  mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'P', tempo: 124, activeSceneId: 'active-db-uuid' });
  mockDbGet.mockReturnValue({ length_bars: 8 });
  mockGetSceneRenderConfig.mockReturnValue({
    config: VALID_CONFIG,
    configVersion: 3,
    appliedConfig: VALID_CONFIG,
    appliedVersion: 2,
  });
  mockSetSceneRenderConfig.mockReturnValue({ configVersion: 4 });
  mockReRenderSceneWithConfig.mockResolvedValue({
    filePath: '/cache/mastered.wav',
    renderId: 'r-new',
    appliedVersion: 4,
    appliedConfig: VALID_CONFIG,
    durationSeconds: 7.5,
    mastering: { peakBeforeDb: -1, peakAfterDb: -0.3, clippedSamples: 0 },
  });
});

describe('render-cache tools', () => {
  // Off a core project the renders table was the retired music DB's (D-672): each tool refuses in its caught envelope.
  // On a core project they are core-routed.
  it.each([
    ['render_get_status', () => render_get_status.handler({})],
    ['render_mark_stale', () => render_mark_stale.handler({ sourceId: 'db-s1', sourceType: 'scene' })],
    ['render_cleanup_stale', () => render_cleanup_stale.handler({})],
  ])('%s refuses: the renders table is retired', async (name, run) => {
    const result = await run();
    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).toContain(`${name}: the renders table`);
  });
});

describe('scene_get_render_config', () => {
  it('resolves a selector → DB UUID and returns the snapshot with isDefault=false', async () => {
    const result = await scene_get_render_config.handler({ sceneId: 'Chorus' });

    expect(result.success).toBe(true);
    expect(mockFindSceneBySelector).toHaveBeenCalledWith('Chorus', 'scene_get_render_config');
    expect(mockDbSceneIdFromAnyId).toHaveBeenCalledWith('s1', 'p1');
    expect(mockGetSceneRenderConfig).toHaveBeenCalledWith('p1', 'db-s1');
    expect(result.changes).toEqual({
      sceneId: 'db-s1',
      config: VALID_CONFIG,
      configVersion: 3,
      appliedConfig: VALID_CONFIG,
      appliedVersion: 2,
      isDefault: false,
    });
  });

  it('defaults to the active scene when sceneId is omitted', async () => {
    const result = await scene_get_render_config.handler({});

    expect(result.success).toBe(true);
    expect(mockFindSceneBySelector).not.toHaveBeenCalled();
    expect(mockGetSceneRenderConfig).toHaveBeenCalledWith('p1', 'active-db-uuid');
  });

  it('flags isDefault=true when the scene was never configured (version 0)', async () => {
    mockGetSceneRenderConfig.mockReturnValue({
      config: VALID_CONFIG,
      configVersion: 0,
      appliedConfig: null,
      appliedVersion: 0,
    });

    const result = await scene_get_render_config.handler({});

    expect(result.success).toBe(true);
    expect(result.changes?.isDefault).toBe(true);
    expect(result.message).toContain('default render config');
  });

  it('propagates selector failure envelopes', async () => {
    const errorResult = { success: false, action: 'x', message: 'no such scene' };
    mockFindSceneBySelector.mockResolvedValue({ ok: false, errorResult });

    const result = await scene_get_render_config.handler({ sceneId: 'nope' });

    expect(result).toBe(errorResult);
    expect(mockGetSceneRenderConfig).not.toHaveBeenCalled();
  });
});

describe('scene_set_render_config', () => {
  it('validates then stages the config and points nextSteps at render_ensure', async () => {
    const result = await scene_set_render_config.handler({
      sceneId: 'Chorus',
      config: VALID_CONFIG,
    });

    expect(result.success).toBe(true);
    expect(mockSetSceneRenderConfig).toHaveBeenCalledWith('p1', 'db-s1', VALID_CONFIG);
    expect(result.changes).toEqual({
      sceneId: 'db-s1',
      config: VALID_CONFIG,
      configVersion: 4,
    });
    const stepTools = (result.nextSteps ?? []).map((s) => s.mcp?.tool);
    expect(stepTools).toContain('render_ensure');
    // Staging a config makes the applied render stale w.r.t. it.
    expect(result.events?.[0]).toMatchObject({
      type: 'render:cache-stale',
      payload: { sourceType: 'scene', sourceId: 'db-s1' },
    });
  });

  it('returns the validator message on an invalid config without touching the DB', async () => {
    const result = await scene_set_render_config.handler({
      config: { version: 2, master_gain_db: 0 },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('version must be 1');
    expect(result.remediation?.category).toBe('validation_failed');
    expect(mockSetSceneRenderConfig).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range master_gain_db via the shared validator', async () => {
    const result = await scene_set_render_config.handler({
      config: { ...VALID_CONFIG, master_gain_db: 40 },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('master_gain_db');
    expect(mockSetSceneRenderConfig).not.toHaveBeenCalled();
  });

  it('defaults to the active scene when sceneId is omitted', async () => {
    const result = await scene_set_render_config.handler({ config: VALID_CONFIG });

    expect(result.success).toBe(true);
    expect(mockSetSceneRenderConfig).toHaveBeenCalledWith('p1', 'active-db-uuid', VALID_CONFIG);
  });
});

describe('render_ensure', () => {
  beforeEach(() => {
    resetJobMgr();
  });

  it('returns an async-job envelope and completes with the render output', async () => {
    await expectAsyncJob({
      handler: render_ensure.handler,
      args: { sceneId: 'Chorus' },
      expectTerminalTools: ['sas_render_preview'],
      expectChanges: (changes) => {
        expect(changes.sceneId).toBe('db-s1');
        expect(changes.filePath).toBe('/cache/mastered.wav');
        expect(changes.renderId).toBe('r-new');
        expect(changes.appliedVersion).toBe(4);
      },
    });
  });

  it('off a core project defaults bpm from the project tempo and bars to 4, with no DB read', async () => {
    await expectAsyncJob({
      handler: render_ensure.handler,
      args: { sceneId: 'Chorus' },
    });

    expect(mockReRenderSceneWithConfig).toHaveBeenCalledWith({
      projectId: 'p1',
      sceneId: 'db-s1',
      bpm: 124,
      bars: 4,
    });
    expect(mockDbGet).not.toHaveBeenCalled();
  });

  it('passes explicit bpm/bars through untouched (no DB read for bars)', async () => {
    await expectAsyncJob({
      handler: render_ensure.handler,
      args: { sceneId: 'Chorus', bpm: 90, bars: 2 },
    });

    expect(mockReRenderSceneWithConfig).toHaveBeenCalledWith({
      projectId: 'p1',
      sceneId: 'db-s1',
      bpm: 90,
      bars: 2,
    });
    expect(mockDbGet).not.toHaveBeenCalled();
  });

  it('defaults to the active scene when sceneId is omitted', async () => {
    await expectAsyncJob({
      handler: render_ensure.handler,
      args: {},
    });

    expect(mockReRenderSceneWithConfig).toHaveBeenCalledWith(
      expect.objectContaining({ sceneId: 'active-db-uuid' }),
    );
  });

  it('falls back to bars=4 / bpm=120 when no scene row and no project tempo exist', async () => {
    mockDbGet.mockReturnValue(undefined);
    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'P' });

    await expectAsyncJob({
      handler: render_ensure.handler,
      args: { sceneId: 'Chorus' },
    });

    expect(mockReRenderSceneWithConfig).toHaveBeenCalledWith(
      expect.objectContaining({ bpm: 120, bars: 4 }),
    );
  });

  it('surfaces a mastering-service throw as a failed job', async () => {
    mockReRenderSceneWithConfig.mockRejectedValue(new Error('render lock timeout'));

    await expectAsyncJob({
      handler: render_ensure.handler,
      args: { sceneId: 'Chorus' },
      expectStatus: 'failed',
      expectError: (err) => {
        expect(err).toContain('render lock timeout');
      },
    });
  });

  it('propagates selector failure envelopes synchronously (no job created)', async () => {
    const errorResult = { success: false, action: 'x', message: 'no such scene' };
    mockFindSceneBySelector.mockResolvedValue({ ok: false, errorResult });

    const result = await render_ensure.handler({ sceneId: 'nope' });

    expect(result).toBe(errorResult);
    expect(mockReRenderSceneWithConfig).not.toHaveBeenCalled();
  });
});
