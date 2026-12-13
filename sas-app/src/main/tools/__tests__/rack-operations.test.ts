/**
 * Tests for Rack Operations
 *
 * Verifies rack_set_instrument, rack_apply_random_fx, check_surge_xt_loadable.
 * Mocks getSharedEngine and filesystem.
 */

const mockEngine = {
  loadPlugin: jest.fn<any>(),
  getTrackList: jest.fn<any>(),
  scanPlugins: jest.fn<any>(),
  projectSave: jest.fn<any>(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
}));

// Mock fs module
jest.mock('fs', () => ({
  existsSync: jest.fn().mockReturnValue(false),
  statSync: jest.fn().mockReturnValue({ isDirectory: () => true }),
  readdirSync: jest.fn().mockReturnValue([]),
  readFileSync: jest.fn().mockReturnValue(''),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { rack_set_instrument, rack_apply_random_fx, check_surge_xt_loadable, rackTools } from '../rack-operations';

describe('Rack Operations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEngine.projectSave.mockResolvedValue({ ok: true });
  });

  it('rackTools has 8 entries', () => {
    // 4th/5th: list_instruments + dsl_set_instrument_sampler (2026-07
    // host-ledger parity flip). 6th/7th: instrument_open_editor /
    // instrument_close_editor (Tier-B navigation).
    // 8th: list_effects (#527 follow-up).
    expect(rackTools).toHaveLength(8);
  });

  // --- rack_set_instrument ---

  describe('rack_set_instrument', () => {
    it('resolves track by GUID and loads plugin', async () => {
      mockEngine.loadPlugin.mockResolvedValue({ ok: true, data: 0 });

      const result = await rack_set_instrument.handler({
        trackGuid: '{guid-1}',
        presetPath: '/path/to/MyPreset.RfxChain',
      });

      expect(mockEngine.loadPlugin).toHaveBeenCalledWith('{guid-1}', 'Surge XT');
      expect(result.success).toBe(true);
      expect(result.changes?.trackId).toBe('{guid-1}');
    });

    it('resolves track by index when no GUID provided', async () => {
      mockEngine.getTrackList.mockResolvedValue({
        ok: true,
        data: [
          { id: '{guid-a}', index: 0 },
          { id: '{guid-b}', index: 1 },
        ],
      });
      mockEngine.loadPlugin.mockResolvedValue({ ok: true, data: 0 });

      const result = await rack_set_instrument.handler({
        trackIndex: 1,
        presetPath: '/path/to/preset.RfxChain',
      });

      expect(mockEngine.loadPlugin).toHaveBeenCalledWith('{guid-b}', 'Surge XT');
      expect(result.success).toBe(true);
    });

    it('returns error when no track identifier provided', async () => {
      const result = await rack_set_instrument.handler({
        presetPath: '/path/to/preset.RfxChain',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('trackGuid or trackIndex');
    });

    it('engine loadPlugin failure returns { success: false }', async () => {
      mockEngine.loadPlugin.mockResolvedValue({ ok: false, error: 'plugin not found' });

      const result = await rack_set_instrument.handler({
        trackGuid: '{guid-1}',
        presetPath: '/path/to/preset.RfxChain',
      });

      expect(result.success).toBe(false);
    });

    it('does NOT call projectSave (removed to avoid blocking audio)', async () => {
      mockEngine.loadPlugin.mockResolvedValue({ ok: true, data: 0 });

      await rack_set_instrument.handler({
        trackGuid: '{guid-1}',
        presetPath: '/path/to/preset.RfxChain',
      });

      expect(mockEngine.projectSave).not.toHaveBeenCalled();
    });
  });

  // --- rack_apply_random_fx ---

  describe('rack_apply_random_fx', () => {
    it('returns error when no track identifier provided', async () => {
      const result = await rack_apply_random_fx.handler({});

      expect(result.success).toBe(false);
      expect(result.error).toContain('trackGuid or trackIndex');
    });

    it('runs successfully with no presets found (no FX loaded)', async () => {
      // getRandomPresetFromCategory returns null when no presets found (readdirSync returns [])
      const result = await rack_apply_random_fx.handler({ trackGuid: '{guid-1}' });

      expect(result.success).toBe(true);
      expect(result.changes?.fxCount).toBe(0);
    });
  });

  // --- check_surge_xt_loadable ---

  describe('check_surge_xt_loadable', () => {
    it('returns loadable=true when Surge XT is found', async () => {
      mockEngine.scanPlugins.mockResolvedValue({
        ok: true,
        data: [
          { name: 'EQ' },
          { name: 'Surge XT' },
          { name: 'Reverb' },
        ],
      });

      const result = await check_surge_xt_loadable.handler({});

      expect(result.success).toBe(true);
      expect(result.changes?.loadable).toBe(true);
      expect(result.changes?.ret).toBe(1);
    });

    it('returns loadable=false when Surge XT is not found', async () => {
      mockEngine.scanPlugins.mockResolvedValue({
        ok: true,
        data: [
          { name: 'EQ' },
          { name: 'Reverb' },
        ],
      });

      const result = await check_surge_xt_loadable.handler({});

      expect(result.success).toBe(true);
      expect(result.changes?.loadable).toBe(false);
      expect(result.changes?.ret).toBe(0);
    });

    it('returns loadable=false when plugin scan fails', async () => {
      mockEngine.scanPlugins.mockResolvedValue({ ok: false });

      const result = await check_surge_xt_loadable.handler({});

      expect(result.success).toBe(true);
      expect(result.changes?.loadable).toBe(false);
    });

    it('engine throw returns { success: false }', async () => {
      mockEngine.scanPlugins.mockRejectedValue(new Error('disconnected'));

      const result = await check_surge_xt_loadable.handler({});

      expect(result.success).toBe(false);
      expect(result.error).toBe('disconnected');
    });
  });
});
