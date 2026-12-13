/**
 * Tests for fx_move_plugin — the id-based rack-reorder tool (the agent twin
 * of PluginHost.moveTrackExternalFx, full-rack superset like the rest of the
 * fx_rack_* family). Split from fx-rack-tools.test.ts (new-file convention);
 * same harness: engine + projectBindingService mocked.
 *
 * Verifies:
 *   - happy path forwards the untranslated slot indices to engine.movePlugin
 *   - prereq chain (project_bound, track_exists, track_has_plugin)
 *   - validation_failed remediation on bad indices (engine never called)
 *   - engine refusal → success:false envelope
 */

const mockGetCurrentProject = jest.fn<any>();
const mockGetTrackList = jest.fn<any>();
const mockGetTrackInfo = jest.fn<any>();
const mockGetPluginList = jest.fn<any>();
const mockMovePlugin = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    getTrackList: (...args: unknown[]) => mockGetTrackList(...args),
    getTrackInfo: (...args: unknown[]) => mockGetTrackInfo(...args),
    getPluginList: (...args: unknown[]) => mockGetPluginList(...args),
    movePlugin: (...args: unknown[]) => mockMovePlugin(...args),
    getSceneList: async () => ({ ok: false }),
  }),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { fx_move_plugin, fxRackTools } from '../fx-rack-tools';

const PROJECT = { id: 'p1', name: 'Test', activeSceneId: 's1' };
const TRACK = { id: 't1', name: 'Bass' };

describe('fx_move_plugin', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentProject.mockReturnValue(PROJECT);
    mockGetTrackList.mockResolvedValue({ ok: true, data: [TRACK] });
    mockGetTrackInfo.mockResolvedValue({
      ok: true,
      data: { plugins: [{ id: 'reverb', name: 'Reverb' }, { id: 'comp', name: 'Comp' }] },
    });
    mockGetPluginList.mockResolvedValue({
      ok: true,
      data: [
        { id: 'reverb', name: 'Reverb', index: 0, enabled: true },
        { id: 'comp', name: 'Comp', index: 1, enabled: true },
      ],
    });
    mockMovePlugin.mockResolvedValue({ ok: true });
  });

  it('is registered in fxRackTools', () => {
    expect(fxRackTools.map((t) => t.name)).toContain('fx_move_plugin');
  });

  it('moves a plugin and reports the slots', async () => {
    const result = await fx_move_plugin.handler({ track: 'Bass', fromIndex: 1, toIndex: 0 });
    expect(result.success).toBe(true);
    expect(mockMovePlugin).toHaveBeenCalledWith('t1', 1, 0);
    expect(result.changes).toEqual({ trackId: 't1', fromIndex: 1, toIndex: 0 });
  });

  it('refuses without a project', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const result = await fx_move_plugin.handler({ track: 'Bass', fromIndex: 1, toIndex: 0 });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
    expect(mockMovePlugin).not.toHaveBeenCalled();
  });

  it('refuses with track_not_found when the track is missing', async () => {
    const result = await fx_move_plugin.handler({ track: 'GhostTrack', fromIndex: 1, toIndex: 0 });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('track_not_found');
    expect(mockMovePlugin).not.toHaveBeenCalled();
  });

  it('returns validation_failed on negative or non-integer indices', async () => {
    for (const [fromIndex, toIndex] of [[-1, 0], [0, -2], [0.5, 1], [0, NaN]] as const) {
      const result = await fx_move_plugin.handler({ track: 'Bass', fromIndex, toIndex });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
    }
    expect(mockMovePlugin).not.toHaveBeenCalled();
  });

  it('surfaces an engine refusal as a failed envelope', async () => {
    mockMovePlugin.mockResolvedValue({ ok: false, error: 'index out of range' });
    const result = await fx_move_plugin.handler({ track: 'Bass', fromIndex: 0, toIndex: 5 });
    expect(result.success).toBe(false);
    expect(result.error).toContain('index out of range');
  });
});
