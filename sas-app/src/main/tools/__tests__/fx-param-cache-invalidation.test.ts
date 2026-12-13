/**
 * FX index-shifting tools MUST drop the synth-parameter table.
 *
 * The cache in plugin-host-mixins/instrument.ts is keyed
 * `${trackId}:${pluginIndex}` and holds the relative-write origin. Moving or
 * removing a plugin renumbers indices, so a stale entry silently routes
 * later parameter writes to the WRONG plugin. The mixin's own mutators
 * invalidate (param-cache-invalidation.test.ts); this suite pins the
 * TOOL-layer paths that reach the engine directly:
 *   fx_remove_plugin / fx_move_plugin (fx-rack-tools)
 *   dsl_fx_remove (fx-tools, selector-addressed)
 */

const invalidateParamCache = jest.fn();
jest.mock('../../services/plugin-host-mixins/instrument', () => ({
  invalidateParamCache: (...args: unknown[]) => invalidateParamCache(...args),
}));

const refreshTrackExternalFxBlobSafe = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('../../services/track-external-fx-service', () => ({
  refreshTrackExternalFxBlobSafe: (...args: unknown[]) => refreshTrackExternalFxBlobSafe(...args),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetCurrentProject = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetTrackList = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockGetPluginList = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockRemovePlugin = jest.fn<any>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockMovePlugin = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    getTrackList: (...args: unknown[]) => mockGetTrackList(...args),
    getPluginList: (...args: unknown[]) => mockGetPluginList(...args),
    removePlugin: (...args: unknown[]) => mockRemovePlugin(...args),
    movePlugin: (...args: unknown[]) => mockMovePlugin(...args),
    getSceneList: async () => ({ ok: false }),
  }),
}));

// dsl_fx_remove resolves its target through the EntityResolver gates — mock
// the gate layer so this suite stays about the invalidation contract.
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: jest.fn(async () => ({ ok: true, project: { id: 'p1' } })),
  findTrackBySelector: jest.fn(async () => ({ ok: true, trackId: 't1', trackName: 'Bass' })),
  requireTrackHasPlugin: jest.fn(async () => ({ ok: true })),
  findFxBySelector: jest.fn(async () => ({
    ok: true,
    trackId: 't1',
    trackName: 'Bass',
    fxId: 'fx-1',
    fxName: 'Reverb',
    fxFamily: 'reverb',
    fxIndex: 2,
  })),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { fx_remove_plugin, fx_move_plugin } from '../fx-rack-tools';
import { dsl_fx_remove } from '../fx-tools';

const PROJECT = { id: 'p1', name: 'Test', activeSceneId: 's1' };
const TRACK = { id: 't1', name: 'Bass' };

beforeEach(() => {
  jest.clearAllMocks();
  mockGetCurrentProject.mockReturnValue(PROJECT);
  mockGetTrackList.mockResolvedValue({ ok: true, data: [TRACK] });
  mockGetPluginList.mockResolvedValue({
    ok: true,
    data: [
      { index: 0, name: 'Surge XT' },
      { index: 1, name: 'EQ' },
      { index: 2, name: 'Reverb' },
    ],
  });
  mockRemovePlugin.mockResolvedValue({ ok: true });
  mockMovePlugin.mockResolvedValue({ ok: true });
});

describe('fx_remove_plugin', () => {
  it('invalidates the param cache for the track on success', async () => {
    const result = await fx_remove_plugin.handler({ trackId: 't1', pluginIndex: 1 });
    expect(result.success).toBe(true);
    expect(invalidateParamCache).toHaveBeenCalledWith('t1');
  });

  it('does NOT invalidate when the engine refuses (indices unchanged)', async () => {
    mockRemovePlugin.mockResolvedValue({ ok: false, error: 'no such plugin' });
    const result = await fx_remove_plugin.handler({ trackId: 't1', pluginIndex: 1 });
    expect(result.success).toBe(false);
    expect(invalidateParamCache).not.toHaveBeenCalled();
  });
});

describe('fx_move_plugin', () => {
  it('invalidates the param cache for the track on success', async () => {
    const result = await fx_move_plugin.handler({ trackId: 't1', fromIndex: 1, toIndex: 2 });
    expect(result.success).toBe(true);
    expect(invalidateParamCache).toHaveBeenCalledWith('t1');
  });

  it('does NOT invalidate when the move fails', async () => {
    mockMovePlugin.mockResolvedValue({ ok: false, error: 'bad index' });
    const result = await fx_move_plugin.handler({ trackId: 't1', fromIndex: 1, toIndex: 2 });
    expect(result.success).toBe(false);
    expect(invalidateParamCache).not.toHaveBeenCalled();
  });
});

describe('dsl_fx_remove', () => {
  it('invalidates the param cache for the resolved track on success', async () => {
    const result = await dsl_fx_remove.handler({ track: 'bass', fx: 'the reverb' });
    expect(result.success).toBe(true);
    expect(mockRemovePlugin).toHaveBeenCalledWith('t1', 2);
    expect(invalidateParamCache).toHaveBeenCalledWith('t1');
  });
});
