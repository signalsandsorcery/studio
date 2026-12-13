/**
 * Tests for fx-rack-tools — Phase 3 surface.
 *
 * Mocks the engine + projectBindingService + track-list lookup. Verifies:
 *   - happy paths for list/add/remove/bypass/set-param
 *   - prereq chains (project_bound, track_exists, track_has_plugin)
 *   - validation_failed remediations on bad indices
 */

const mockGetCurrentProject = jest.fn<any>();
const mockGetTrackList = jest.fn<any>();
const mockGetTrackInfo = jest.fn<any>();
const mockGetPluginList = jest.fn<any>();
const mockListPluginParameters = jest.fn<any>();
const mockLoadPlugin = jest.fn<any>();
const mockLoadBuiltInPlugin = jest.fn<any>();
const mockRemovePlugin = jest.fn<any>();
const mockSetPluginEnabled = jest.fn<any>();
const mockSetPluginParameter = jest.fn<any>();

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
    listPluginParameters: (...args: unknown[]) => mockListPluginParameters(...args),
    loadPlugin: (...args: unknown[]) => mockLoadPlugin(...args),
    loadBuiltInPlugin: (...args: unknown[]) => mockLoadBuiltInPlugin(...args),
    removePlugin: (...args: unknown[]) => mockRemovePlugin(...args),
    setPluginEnabled: (...args: unknown[]) => mockSetPluginEnabled(...args),
    setPluginParameter: (...args: unknown[]) => mockSetPluginParameter(...args),
    getSceneList: async () => ({ ok: false }),
  }),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  fx_list_plugins,
  fx_list_params,
  fx_add_plugin,
  fx_remove_plugin,
  fx_set_bypass,
  fx_set_param,
  fxRackTools,
} from '../fx-rack-tools';

const PROJECT = { id: 'p1', name: 'Test', activeSceneId: 's1' };
const TRACK = { id: 't1', name: 'Bass' };

describe('FX Rack Tools', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentProject.mockReturnValue(PROJECT);
    mockGetTrackList.mockResolvedValue({ ok: true, data: [TRACK] });
    mockGetTrackInfo.mockResolvedValue({
      ok: true,
      data: { plugins: [{ id: 'reverb', name: 'Reverb' }] },
    });
    mockGetPluginList.mockResolvedValue({
      ok: true,
      data: [{ id: 'reverb', name: 'Reverb', index: 0, enabled: true }],
    });
    mockListPluginParameters.mockResolvedValue({
      ok: true,
      data: [{ name: 'wet', index: 0, value: 0.5, min: 0, max: 1 }],
    });
    mockLoadPlugin.mockResolvedValue({ ok: true, data: 0 });
    mockLoadBuiltInPlugin.mockResolvedValue({
      ok: true,
      data: { success: true, trackId: 't1', builtInName: 'reverb', index: 0 },
    });
    mockRemovePlugin.mockResolvedValue({ ok: true });
    mockSetPluginEnabled.mockResolvedValue({ ok: true });
    mockSetPluginParameter.mockResolvedValue({ ok: true, data: { success: true } });
  });

  it('fxRackTools registers all 8 surfaces', () => {
    // 7th: fx_open_editor (Tier-B navigation — native FX editor window).
    // 8th: fx_move_plugin (rack reorder — fx-move-plugin-tool.test.ts).
    expect(fxRackTools).toHaveLength(8);
    expect(fxRackTools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'fx_list_plugins',
        'fx_list_params',
        'fx_add_plugin',
        'fx_remove_plugin',
        'fx_move_plugin',
        'fx_set_bypass',
        'fx_set_param',
      ]),
    );
  });

  describe('fx_list_plugins', () => {
    it('returns plugin list for an existing track', async () => {
      const result = await fx_list_plugins.handler({ track: 'Bass' });
      expect(result.success).toBe(true);
      expect(result.changes).toEqual(
        expect.objectContaining({
          trackId: 't1',
          plugins: expect.any(Array),
        }),
      );
    });

    it('refuses without a project', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await fx_list_plugins.handler({ track: 'Bass' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('no_project_bound');
    });

    it('refuses with track_not_found remediation when track missing', async () => {
      const result = await fx_list_plugins.handler({ track: 'GhostTrack' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('track_not_found');
    });
  });

  describe('fx_add_plugin', () => {
    it('never touches loadBuiltInPlugin — built-in FX are retired (3rd-party only)', async () => {
      const result = await fx_add_plugin.handler({
        track: 'Bass',
        pluginId: 'AU/Surge XT',
      });
      expect(result.success).toBe(true);
      expect(mockLoadPlugin).toHaveBeenCalledWith('t1', 'AU/Surge XT', undefined);
      expect(mockLoadBuiltInPlugin).not.toHaveBeenCalled();
    });

    it('loads a VST plugin via loadPlugin with explicit index', async () => {
      const result = await fx_add_plugin.handler({
        track: 'Bass',
        pluginId: 'AU/Surge XT',
        index: 2,
      });
      expect(result.success).toBe(true);
      expect(mockLoadPlugin).toHaveBeenCalledWith('t1', 'AU/Surge XT', 2);
    });

    it('rejects empty pluginId', async () => {
      const result = await fx_add_plugin.handler({ track: 'Bass', pluginId: '' });
      expect(result.success).toBe(false);
      expect(mockLoadPlugin).not.toHaveBeenCalled();
    });
  });

  describe('fx_remove_plugin', () => {
    it('removes by index', async () => {
      const result = await fx_remove_plugin.handler({
        track: 'Bass',
        pluginIndex: 0,
      });
      expect(result.success).toBe(true);
      expect(mockRemovePlugin).toHaveBeenCalledWith('t1', 0);
    });

    it('rejects negative pluginIndex with validation_failed remediation', async () => {
      const result = await fx_remove_plugin.handler({
        track: 'Bass',
        pluginIndex: -1,
      });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(mockRemovePlugin).not.toHaveBeenCalled();
    });

    it('blocks when track has no plugins (track_has_plugin gate)', async () => {
      // Empty rack per plugin.list — the gate's real source. (The old
      // getTrackInfo mock advertised a plugins field the engine never
      // returns, which is how the always-refusing gate went unnoticed.)
      mockGetPluginList.mockResolvedValue({ ok: true, data: [] });
      const result = await fx_remove_plugin.handler({
        track: 'Bass',
        pluginIndex: 0,
      });
      expect(result.success).toBe(false);
      expect(mockRemovePlugin).not.toHaveBeenCalled();
    });
  });

  describe('fx_set_bypass', () => {
    it('bypasses (enabled=false)', async () => {
      const result = await fx_set_bypass.handler({
        track: 'Bass',
        pluginIndex: 0,
        bypass: true,
      });
      expect(result.success).toBe(true);
      expect(mockSetPluginEnabled).toHaveBeenCalledWith('t1', 0, false);
      expect(result.changes).toEqual(
        expect.objectContaining({ enabled: false, bypassed: true }),
      );
    });

    it('un-bypasses (enabled=true)', async () => {
      const result = await fx_set_bypass.handler({
        track: 'Bass',
        pluginIndex: 0,
        bypass: false,
      });
      expect(result.success).toBe(true);
      expect(mockSetPluginEnabled).toHaveBeenCalledWith('t1', 0, true);
    });

    it('rejects non-boolean bypass', async () => {
      const result = await fx_set_bypass.handler({
        track: 'Bass',
        pluginIndex: 0,
        bypass: 'yes',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('fx_set_param', () => {
    it('sets parameter value', async () => {
      const result = await fx_set_param.handler({
        track: 'Bass',
        pluginIndex: 0,
        paramIndex: 3,
        value: 0.7,
      });
      expect(result.success).toBe(true);
      expect(mockSetPluginParameter).toHaveBeenCalledWith('t1', 0, 3, 0.7);
    });

    it('rejects negative paramIndex', async () => {
      const result = await fx_set_param.handler({
        track: 'Bass',
        pluginIndex: 0,
        paramIndex: -1,
        value: 0.5,
      });
      expect(result.success).toBe(false);
      expect(mockSetPluginParameter).not.toHaveBeenCalled();
    });

    it('rejects non-finite value', async () => {
      const result = await fx_set_param.handler({
        track: 'Bass',
        pluginIndex: 0,
        paramIndex: 0,
        value: NaN,
      });
      expect(result.success).toBe(false);
      expect(mockSetPluginParameter).not.toHaveBeenCalled();
    });
  });

  describe('fx_list_params', () => {
    it('returns parameter list for an existing plugin', async () => {
      const result = await fx_list_params.handler({
        track: 'Bass',
        pluginIndex: 0,
      });
      expect(result.success).toBe(true);
      expect(result.changes).toEqual(
        expect.objectContaining({
          pluginIndex: 0,
          parameters: expect.any(Array),
        }),
      );
    });

    it('rejects when plugin slot is empty (track_has_plugin gate)', async () => {
      mockGetPluginList.mockResolvedValue({ ok: true, data: [] });
      const result = await fx_list_params.handler({
        track: 'Bass',
        pluginIndex: 0,
      });
      expect(result.success).toBe(false);
    });
  });
});
