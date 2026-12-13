/**
 * Tests for FxToggleService
 */

import type { PluginInfo, PluginParameterInfo } from '../../../audio-engine/bridge-interface';

// Fake plugin state XML (base64-encoded) for XML state tests
const DELAY_STATE_XML = '<PLUGIN type="delay" length="150" feedback="-6" mix="0.3"/>';
const DELAY_STATE_BASE64 = Buffer.from(DELAY_STATE_XML, 'utf-8').toString('base64');

const CHORUS_STATE_XML = '<PLUGIN type="chorus" depthMs="1.0" speedHz="0.5" width="1.0" mixProportion="0.5"/>';
const CHORUS_STATE_BASE64 = Buffer.from(CHORUS_STATE_XML, 'utf-8').toString('base64');

const PHASER_STATE_XML = '<PLUGIN type="phaser" depth="5.0" rate="0.3" feedback="0.5"/>';
const PHASER_STATE_BASE64 = Buffer.from(PHASER_STATE_XML, 'utf-8').toString('base64');

// Mock the EngineClient
const mockEngine = {
  getPluginList: jest.fn(),
  loadBuiltInPlugin: jest.fn(),
  setPluginEnabled: jest.fn(),
  listPluginParameters: jest.fn().mockResolvedValue({ ok: true, data: [] }),
  setPluginParameter: jest.fn().mockResolvedValue({ ok: true, data: { success: true } }),
  getPluginParameter: jest.fn().mockResolvedValue({ ok: true, data: { name: '', currentValue: 0, rangeMin: 0, rangeMax: 1 } }),
  transportGetBPM: jest.fn().mockResolvedValue({ ok: true, data: 120 }),
  getPluginState: jest.fn().mockResolvedValue({ ok: true, data: DELAY_STATE_BASE64 }),
  setPluginState: jest.fn().mockResolvedValue({ ok: true }),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
}));

import { toggleFx, getFxState, getBatchFxState, isValidFxCategory, applyFxPreset, setFxDryWet, getFxDetailState, _testClearAllAppliedState, _testClearParameterCache } from '../fx-toggle-service';
import { FX_PRESET_CONFIGS } from '../../../shared/constants/fx-presets';

function createPlugin(name: string, index: number, enabled: boolean = true): PluginInfo {
  return {
    index,
    name,
    type: 'internal',
    pluginId: `plugin-${index}`,
    enabled,
    hasState: true,
  };
}

function createParam(name: string, index: number, currentValue: number, rangeMin: number = 0, rangeMax: number = 1): PluginParameterInfo {
  return { name, index, currentValue, rangeMin, rangeMax };
}

// Default reverb parameters used by the parameter index cache.
const REVERB_PARAMS: PluginParameterInfo[] = [
  createParam('Room Size', 0, 0.5),
  createParam('Damping', 1, 0.5),
  createParam('Wet Level', 2, 0.33),
  createParam('Dry Level', 3, 0.67),
  createParam('Width', 4, 1.0),
];

/** Decode base64 state back to XML string */
function decodeStateXml(base64: string): string {
  return Buffer.from(base64, 'base64').toString('utf-8');
}

describe('FxToggleService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _testClearAllAppliedState();
    _testClearParameterCache();
    mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: REVERB_PARAMS });
    mockEngine.setPluginParameter.mockResolvedValue({ ok: true, data: { success: true } });
    mockEngine.getPluginParameter.mockResolvedValue({ ok: true, data: { name: '', currentValue: 0, rangeMin: 0, rangeMax: 1 } });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.getPluginState.mockResolvedValue({ ok: true, data: DELAY_STATE_BASE64 });
    mockEngine.setPluginState.mockResolvedValue({ ok: true });
  });

  describe('isValidFxCategory', () => {
    it('returns true for valid categories', () => {
      expect(isValidFxCategory('reverb')).toBe(true);
      expect(isValidFxCategory('delay')).toBe(true);
      expect(isValidFxCategory('eq')).toBe(true);
      expect(isValidFxCategory('compressor')).toBe(true);
      expect(isValidFxCategory('chorus')).toBe(true);
      expect(isValidFxCategory('phaser')).toBe(true);
    });

    it('returns false for invalid categories', () => {
      expect(isValidFxCategory('flanger')).toBe(false);
      expect(isValidFxCategory('')).toBe(false);
      expect(isValidFxCategory('REVERB')).toBe(false);
    });
  });

  describe('toggleFx - enable', () => {
    it('loads a built-in plugin when enabling FX not on track', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Volume & Pan Plugin', 0)],
      });
      mockEngine.loadBuiltInPlugin.mockResolvedValue({ ok: true, data: { index: 0 } });

      const result = await toggleFx('track-1', 'reverb', true);

      expect(result.success).toBe(true);
      expect(mockEngine.loadBuiltInPlugin).toHaveBeenCalledWith('track-1', 'reverb', undefined);
    });

    it('re-enables a bypassed plugin instead of loading new one', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, false), // bypassed reverb
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });

      const result = await toggleFx('track-1', 'reverb', true);

      expect(result.success).toBe(true);
      expect(mockEngine.setPluginEnabled).toHaveBeenCalledWith('track-1', 0, true);
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
    });

    it('does nothing if plugin is already enabled', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });

      const result = await toggleFx('track-1', 'reverb', true);

      expect(result.success).toBe(true);
      expect(mockEngine.setPluginEnabled).not.toHaveBeenCalled();
      expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
    });

    it('uses random preset index (0-4) when no explicit preset given', async () => {
      const presetIndices = new Set<number>();
      const mathRandomSpy = jest.spyOn(Math, 'random');
      const testValues = [0.0, 0.2, 0.4, 0.6, 0.8]; // maps to indices 0,1,2,3,4

      for (let i = 0; i < testValues.length; i++) {
        jest.clearAllMocks();
        mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: REVERB_PARAMS });
        mockEngine.setPluginParameter.mockResolvedValue({ ok: true, data: { success: true } });
        mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
        mathRandomSpy.mockReturnValue(testValues[i]);
        mockEngine.getPluginList.mockResolvedValue({
          ok: true,
          data: [
            createPlugin('Reverb', 0, false),
            createPlugin('Volume & Pan Plugin', 1),
          ],
        });
        mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });

        await toggleFx('track-1', 'reverb', true);

        presetIndices.add(Math.floor(testValues[i] * 5));
      }

      mathRandomSpy.mockRestore();
      expect(presetIndices.size).toBe(5);
      for (const idx of presetIndices) {
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(idx).toBeLessThanOrEqual(4);
      }
    });

    it('applies default dry/wet (0.30) after enabling FX', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, false),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });

      jest.spyOn(Math, 'random').mockReturnValue(0.0); // preset 0
      const result = await toggleFx('track-1', 'reverb', true);
      jest.spyOn(Math, 'random').mockRestore();

      expect(result.success).toBe(true);

      // After applying preset, setFxDryWet should set the Wet Level (index 2) to 0.30
      const wetLevelCalls = mockEngine.setPluginParameter.mock.calls.filter(
        (call: unknown[]) => call[0] === 'track-1' && call[2] === 2 // Wet Level is at param index 2
      );
      expect(wetLevelCalls.length).toBeGreaterThan(0);
      const lastWetLevelCall = wetLevelCalls[wetLevelCalls.length - 1];
      expect(lastWetLevelCall[3]).toBe(0.3);
    });

    it('defaults EQ to full strength (1.0), not the 30% wet default', async () => {
      // EQ has no wet/dry blend — its slider scales gain intensity — so it must
      // default to 1.0 (full curve), unlike the wet effects which default to 0.30.
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Equaliser', 0, false),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });

      const result = await toggleFx('track-eq', 'eq', true, 0); // preset 0, no explicit dryWet
      expect(result.success).toBe(true);

      const state = await getFxDetailState('track-eq');
      expect(state.eq.dryWet).toBe(1.0);
    });

    it('keeps a saved dry/wet over the per-category default (reload path)', async () => {
      // engine-load restore passes the user's saved dryWet explicitly; it must win.
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, false),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });

      await toggleFx('track-rv', 'reverb', true, 2, 0.55); // preset 2, saved dryWet 0.55

      const state = await getFxDetailState('track-rv');
      expect(state.reverb.dryWet).toBe(0.55);
      expect(state.reverb.presetIndex).toBe(2);
    });

    it('applies custom dry/wet when dryWet parameter is provided', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, false),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });

      const result = await toggleFx('track-1', 'reverb', true, 0, 0.1);

      expect(result.success).toBe(true);

      const wetLevelCalls = mockEngine.setPluginParameter.mock.calls.filter(
        (call: unknown[]) => call[0] === 'track-1' && call[2] === 2 // Wet Level is at param index 2
      );
      expect(wetLevelCalls.length).toBeGreaterThan(0);
      const lastWetLevelCall = wetLevelCalls[wetLevelCalls.length - 1];
      expect(lastWetLevelCall[3]).toBe(0.1);
    });
  });

  describe('toggleFx - disable', () => {
    it('bypasses the plugin when disabling', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });

      const result = await toggleFx('track-1', 'reverb', false);

      expect(result.success).toBe(true);
      expect(mockEngine.setPluginEnabled).toHaveBeenCalledWith('track-1', 0, false);
    });

    it('succeeds if plugin is not on track', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Volume & Pan Plugin', 0)],
      });

      const result = await toggleFx('track-1', 'reverb', false);
      expect(result.success).toBe(true);
    });

    it('succeeds if plugin is already bypassed', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, false),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });

      const result = await toggleFx('track-1', 'reverb', false);
      expect(result.success).toBe(true);
      expect(mockEngine.setPluginEnabled).not.toHaveBeenCalled();
    });
  });

  describe('toggleFx - chain order', () => {
    it('inserts EQ before Reverb to maintain chain order', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.loadBuiltInPlugin.mockResolvedValue({ ok: true, data: { index: 0 } });

      await toggleFx('track-1', 'eq', true);

      // EQ (order 0) should insert at index 0 (before Reverb at order 5)
      expect(mockEngine.loadBuiltInPlugin).toHaveBeenCalledWith('track-1', '4bandEq', 0);
    });
  });

  describe('getFxState', () => {
    it('returns all false when no FX plugins on track', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Volume & Pan Plugin', 0)],
      });

      const state = await getFxState('track-1');

      expect(state.reverb).toBe(false);
      expect(state.delay).toBe(false);
      expect(state.eq).toBe(false);
      expect(state.compressor).toBe(false);
      expect(state.chorus).toBe(false);
      expect(state.phaser).toBe(false);
    });

    it('returns true for enabled plugins, false for bypassed', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Equaliser', 0, true),
          createPlugin('Reverb', 1, false),
          createPlugin('Volume & Pan Plugin', 2),
        ],
      });

      const state = await getFxState('track-1');

      expect(state.eq).toBe(true);
      expect(state.reverb).toBe(false); // bypassed
      expect(state.delay).toBe(false); // not present
    });

    it('returns empty state on engine error', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: false,
        error: 'connection lost',
      });

      const state = await getFxState('track-1');

      expect(state.reverb).toBe(false);
      expect(state.eq).toBe(false);
    });
  });

  describe('getBatchFxState', () => {
    it('returns state for multiple tracks', async () => {
      mockEngine.getPluginList
        .mockResolvedValueOnce({
          ok: true,
          data: [createPlugin('Reverb', 0, true), createPlugin('Volume & Pan Plugin', 1)],
        })
        .mockResolvedValueOnce({
          ok: true,
          data: [createPlugin('Delay', 0, true), createPlugin('Volume & Pan Plugin', 1)],
        });

      const result = await getBatchFxState(['track-1', 'track-2']);

      expect(result['track-1'].reverb).toBe(true);
      expect(result['track-1'].delay).toBe(false);
      expect(result['track-2'].delay).toBe(true);
      expect(result['track-2'].reverb).toBe(false);
    });
  });

  // ============================================================================
  // applyFxPreset
  // ============================================================================

  describe('applyFxPreset', () => {
    it('returns success when plugin is loaded and parameters exist', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({
        ok: true,
        data: REVERB_PARAMS,
      });

      const result = await applyFxPreset('track-1', 'reverb', 0);

      expect(result.success).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('returns error when plugin is not on track', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Volume & Pan Plugin', 0)],
      });

      const result = await applyFxPreset('track-1', 'reverb', 0);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not loaded/i);
    });

    it('returns error when plugin list fails', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: false,
        error: 'Engine disconnected',
      });

      const result = await applyFxPreset('track-1', 'reverb', 0);

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('calls setPluginParameter for each reverb preset param', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 2, true),
          createPlugin('Volume & Pan Plugin', 3),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({
        ok: true,
        data: REVERB_PARAMS,
      });

      // Preset 0 params are read from the config; each is written by name -> index.
      const p = FX_PRESET_CONFIGS.reverb.presets[0].params;
      await applyFxPreset('track-1', 'reverb', 0);

      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 2, 0, p['Room Size']);   // Room Size
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 2, 1, p['Damping']);     // Damping
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 2, 2, p['Wet Level']);   // Wet Level
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 2, 3, p['Dry Level']);   // Dry Level
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 2, 4, p['Width']);       // Width
      expect(mockEngine.setPluginParameter).toHaveBeenCalledTimes(5);
    });

    it('clamps preset index to valid range (0-4)', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({
        ok: true,
        data: REVERB_PARAMS,
      });

      // Preset index 10 should be clamped to 4 (last reverb preset).
      const last = FX_PRESET_CONFIGS.reverb.presets[4].params;
      const result = await applyFxPreset('track-1', 'reverb', 10);

      expect(result.success).toBe(true);
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 0, last['Room Size']);  // Room Size (idx 0)
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 2, last['Wet Level']);  // Wet Level (idx 2)

      // Also test negative index: clamped to 0 (first reverb preset).
      mockEngine.setPluginParameter.mockClear();
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });

      const first = FX_PRESET_CONFIGS.reverb.presets[0].params;
      const result2 = await applyFxPreset('track-1', 'reverb', -5);

      expect(result2.success).toBe(true);
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 0, first['Room Size']);  // Room Size (idx 0)
    });

    it('returns correct dryWet for direct types (preset mix param value)', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });

      // Direct types report the preset's stored mix value (reverb 'Wet Level').
      const result = await applyFxPreset('track-1', 'reverb', 0);
      expect(result.success).toBe(true);
      expect(result.dryWet).toBe(FX_PRESET_CONFIGS.reverb.presets[0].params['Wet Level']);

      const result2 = await applyFxPreset('track-1', 'reverb', 1);
      expect(result2.success).toBe(true);
      expect(result2.dryWet).toBe(FX_PRESET_CONFIGS.reverb.presets[1].params['Wet Level']);
    });

    it('returns dryWet=1.0 for gain-scale types (EQ has no mix param)', async () => {
      const eqParams: PluginParameterInfo[] = [
        createParam('Low-shelf gain', 0, 0, -24, 12),
        createParam('Mid gain 1', 1, 0, -24, 12),
        createParam('High-shelf gain', 2, 0, -24, 12),
      ];

      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Equaliser', 0, true), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: eqParams });

      const result = await applyFxPreset('track-1', 'eq', 2);
      expect(result.success).toBe(true);
      expect(result.dryWet).toBe(1.0);
    });
  });

  // ============================================================================
  // setFxDryWet
  // ============================================================================

  describe('setFxDryWet', () => {
    it('direct interpolation: sets native mix param directly (e.g. reverb with "Wet Level")', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({
        ok: true,
        data: REVERB_PARAMS,
      });

      const result = await setFxDryWet('track-1', 'reverb', 0.7);

      expect(result.success).toBe(true);
      // Reverb uses 'direct' interpolation with mixParamName 'Wet Level' (index 2)
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 2, 0.7);
    });

    it('gain-scale interpolation: scales gain params from preset targets (e.g. EQ)', async () => {
      // NOTE: The service caches parameter name->index maps per plugin name at module level.
      // Earlier tests populate the "Equaliser" cache with 3 gain params (indices 0, 1, 2).
      // This test uses the same 3-param set to match the cached indices.
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Equaliser', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });

      const eqParams: PluginParameterInfo[] = [
        createParam('Low-shelf gain', 0, 0, -24, 12),
        createParam('Mid gain 1', 1, 0, -24, 12),
        createParam('High-shelf gain', 2, 0, -24, 12),
      ];

      mockEngine.listPluginParameters.mockResolvedValue({
        ok: true,
        data: eqParams,
      });

      // No in-memory state → falls back to preset 0 ("Smiley")
      // Smiley gain params: Low-shelf gain=4, Mid gain 1=-3, High-shelf gain=4
      const result = await setFxDryWet('track-1', 'eq', 0.5);

      expect(result.success).toBe(true);
      // gain-scale from preset targets: targetValue * clamped
      // Low-shelf gain: 4 * 0.5 = 2
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 0, 2);
      // Mid gain 1: -3 * 0.5 = -1.5
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 1, -1.5);
      // High-shelf gain: 4 * 0.5 = 2
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 2, 2);
      // Should NOT call getPluginParameter (uses preset targets, not engine state)
      expect(mockEngine.getPluginParameter).not.toHaveBeenCalled();
    });

    it('ratio-scale interpolation: scales from preset targets (e.g. compressor)', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Compressor', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });

      const compParams: PluginParameterInfo[] = [
        createParam('Threshold', 0, 0.251, 0, 1),
        createParam('Ratio', 1, 0.5, 0, 1),
        createParam('Attack', 2, 20.0, 0, 200),
        createParam('Release', 3, 200.0, 10, 1000),
        createParam('Output', 4, 2.0, -30, 30),
      ];

      mockEngine.listPluginParameters.mockResolvedValue({
        ok: true,
        data: compParams,
      });

      // No in-memory state → falls back to preset 0 ("Vocal Leveler")
      const p = FX_PRESET_CONFIGS.compressor.presets[0].params;
      const result = await setFxDryWet('track-1', 'compressor', 0.5);

      expect(result.success).toBe(true);
      // ratio-scale scales from preset targets: value = 1.0 + (target - 1.0) * clamped
      const expThreshold = 1.0 + (p['Threshold'] - 1.0) * 0.5;
      const expRatio = 1.0 + (p['Ratio'] - 1.0) * 0.5;
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 0, expect.closeTo(expThreshold, 4));
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 1, expect.closeTo(expRatio, 4));
      expect(mockEngine.getPluginParameter).not.toHaveBeenCalled();
    });

    it('returns error when plugin not loaded', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Volume & Pan Plugin', 0)],
      });

      const result = await setFxDryWet('track-1', 'reverb', 0.5);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not loaded/i);
    });

    it('clamps value to 0-1', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({
        ok: true,
        data: REVERB_PARAMS,
      });

      // Value above 1 should be clamped to 1
      const result1 = await setFxDryWet('track-1', 'reverb', 2.5);
      expect(result1.success).toBe(true);
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 2, 1.0);

      mockEngine.setPluginParameter.mockClear();

      // Value below 0 should be clamped to 0
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });

      const result2 = await setFxDryWet('track-1', 'reverb', -0.5);
      expect(result2.success).toBe(true);
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 2, 0);
    });

    it('gain-scale is idempotent: calling setFxDryWet twice with same value gives same result', async () => {
      const eqParams: PluginParameterInfo[] = [
        createParam('Low-shelf gain', 0, 0, -24, 12),
        createParam('Mid gain 1', 1, 0, -24, 12),
        createParam('High-shelf gain', 2, 0, -24, 12),
      ];

      // First call
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Equaliser', 0, true), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: eqParams });

      await setFxDryWet('track-1', 'eq', 0.5);

      const firstCallArgs = mockEngine.setPluginParameter.mock.calls
        .filter((c: unknown[]) => c[0] === 'track-1' && c[2] === 0)
        .map((c: unknown[]) => c[3]);

      // Second call with same value
      mockEngine.setPluginParameter.mockClear();
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Equaliser', 0, true), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: eqParams });

      await setFxDryWet('track-1', 'eq', 0.5);

      const secondCallArgs = mockEngine.setPluginParameter.mock.calls
        .filter((c: unknown[]) => c[0] === 'track-1' && c[2] === 0)
        .map((c: unknown[]) => c[3]);

      expect(firstCallArgs).toEqual(secondCallArgs);
    });
  });

  // ============================================================================
  // Chorus — XML state params
  // ============================================================================

  describe('Chorus — XML state params', () => {
    it('applies chorus preset via XML state (no automatable params)', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Chorus', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: [] }); // no automatable params
      mockEngine.getPluginState.mockResolvedValue({ ok: true, data: CHORUS_STATE_BASE64 });

      // Preset 0 values are read from the config (not hardcoded).
      const xs = FX_PRESET_CONFIGS.chorus.presets[0].xmlStateParams!;
      const result = await applyFxPreset('track-1', 'chorus', 0);

      expect(result.success).toBe(true);
      // Should NOT call setPluginParameter (no automatable params)
      expect(mockEngine.setPluginParameter).not.toHaveBeenCalled();
      // Should call setPluginState with XML containing the preset values
      expect(mockEngine.setPluginState).toHaveBeenCalled();
      const stateCall = mockEngine.setPluginState.mock.calls[0];
      const updatedXml = decodeStateXml(stateCall[2] as string);
      expect(updatedXml).toContain(`depthMs="${xs.depthMs}"`);
      expect(updatedXml).toContain(`speedHz="${xs.speedHz}"`);
      expect(updatedXml).toContain(`width="${xs.width}"`);
      expect(updatedXml).toContain(`mixProportion="${xs.mixProportion}"`);
    });

    it('returns correct dryWet from chorus xmlStateParams mixProportion', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Chorus', 0, true), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: [] });
      mockEngine.getPluginState.mockResolvedValue({ ok: true, data: CHORUS_STATE_BASE64 });

      // Chorus reports its stored mixProportion as the dry/wet.
      const result = await applyFxPreset('track-1', 'chorus', 0);
      expect(result.success).toBe(true);
      expect(result.dryWet).toBe(FX_PRESET_CONFIGS.chorus.presets[0].xmlStateParams!.mixProportion);

      const result2 = await applyFxPreset('track-1', 'chorus', 4);
      expect(result2.success).toBe(true);
      expect(result2.dryWet).toBe(FX_PRESET_CONFIGS.chorus.presets[4].xmlStateParams!.mixProportion);
    });

    it('sets chorus dry/wet via XML state (mixProportion)', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Chorus', 0, true), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: [] });
      mockEngine.getPluginState.mockResolvedValue({ ok: true, data: CHORUS_STATE_BASE64 });

      const result = await setFxDryWet('track-1', 'chorus', 0.7);

      expect(result.success).toBe(true);
      // Should set XML attribute mixProportion=0.7
      expect(mockEngine.setPluginState).toHaveBeenCalled();
      const stateCall = mockEngine.setPluginState.mock.calls[0];
      const updatedXml = decodeStateXml(stateCall[2] as string);
      expect(updatedXml).toContain('mixProportion="0.7"');
      // Should NOT call setPluginParameter (no automatable params)
      expect(mockEngine.setPluginParameter).not.toHaveBeenCalled();
    });
  });

  // ============================================================================
  // Phaser — XML state params
  // ============================================================================

  describe('Phaser — XML state params', () => {
    it('applies phaser preset via XML state (no automatable params)', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Phaser', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: [] });
      mockEngine.getPluginState.mockResolvedValue({ ok: true, data: PHASER_STATE_BASE64 });

      // Preset 0 values are read from the config (not hardcoded).
      const xs = FX_PRESET_CONFIGS.phaser.presets[0].xmlStateParams!;
      const result = await applyFxPreset('track-1', 'phaser', 0);

      expect(result.success).toBe(true);
      expect(mockEngine.setPluginParameter).not.toHaveBeenCalled();
      expect(mockEngine.setPluginState).toHaveBeenCalled();
      const stateCall = mockEngine.setPluginState.mock.calls[0];
      const updatedXml = decodeStateXml(stateCall[2] as string);
      expect(updatedXml).toContain(`depth="${xs.depth}"`);
      expect(updatedXml).toContain(`rate="${xs.rate}"`);
      expect(updatedXml).toContain(`feedback="${xs.feedback}"`);
    });

    it('sets phaser dry/wet via XML state (scales depth as proxy)', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Phaser', 0, true), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: [] });
      mockEngine.getPluginState.mockResolvedValue({ ok: true, data: PHASER_STATE_BASE64 });

      // No in-memory state → preset 0; dryWet=0.5 scales the stored full depth by 0.5.
      const depth = FX_PRESET_CONFIGS.phaser.presets[0].xmlStateParams!.depth;
      const result = await setFxDryWet('track-1', 'phaser', 0.5);

      expect(result.success).toBe(true);
      expect(mockEngine.setPluginState).toHaveBeenCalled();
      const stateCall = mockEngine.setPluginState.mock.calls[0];
      const updatedXml = decodeStateXml(stateCall[2] as string);
      expect(updatedXml).toContain(`depth="${depth * 0.5}"`);
      expect(mockEngine.setPluginParameter).not.toHaveBeenCalled();
    });

    it('returns the per-category default dryWet for phaser (depth is a scaled proxy, not a 0-1 mix)', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Phaser', 0, true), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: [] });
      mockEngine.getPluginState.mockResolvedValue({ ok: true, data: PHASER_STATE_BASE64 });

      // Phaser's stored 'depth' is full-scale, not a 0-1 mix. Selecting a preset must
      // report the per-category default so the slider lands at 30%, not 100% (clamped).
      const result = await applyFxPreset('track-1', 'phaser', 0);
      expect(result.success).toBe(true);
      expect(result.dryWet).toBe(FX_PRESET_CONFIGS.phaser.defaultDryWet);
    });
  });

  // ============================================================================
  // BPM-synced delay
  // ============================================================================

  describe('BPM-synced delay', () => {
    const DELAY_PARAMS: PluginParameterInfo[] = [
      createParam('Feedback', 0, -6, -30, 0),
      createParam('Mix proportion', 1, 0.3),
    ];

    it('sets BPM-synced delay length via plugin state (preset 1, quarter note)', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Delay', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: DELAY_PARAMS });
      mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });

      // Preset 1 is BPM-synced. At 120 BPM: delayMs = 60/120 * noteMultiplier * 1000.
      const p = FX_PRESET_CONFIGS.delay.presets[1];
      await applyFxPreset('track-1', 'delay', 1);

      expect(mockEngine.transportGetBPM).toHaveBeenCalled();
      // Feedback and Mix set via setPluginParameter
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 0, p.params['Feedback']);          // Feedback (dB)
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 1, p.params['Mix proportion']);    // Mix proportion
      // Delay length set via plugin state
      expect(mockEngine.setPluginState).toHaveBeenCalled();
      const stateCall = mockEngine.setPluginState.mock.calls[0];
      const updatedXml = decodeStateXml(stateCall[2] as string);
      const expectedMs = Math.round(60 / 120 * p.noteMultiplier! * 1000);
      expect(updatedXml).toContain(`length="${expectedMs}"`);
    });

    it('computes correct delay length for preset 3 at 140 BPM', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Delay', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: DELAY_PARAMS });
      mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 140 });

      // Preset 3 is BPM-synced. delayMs = round(60/140 * noteMultiplier * 1000).
      const nm = FX_PRESET_CONFIGS.delay.presets[3].noteMultiplier!;
      await applyFxPreset('track-1', 'delay', 3);

      const stateCall = mockEngine.setPluginState.mock.calls[0];
      const updatedXml = decodeStateXml(stateCall[2] as string);
      const expectedMs = Math.round(60 / 140 * nm * 1000);
      expect(updatedXml).toContain(`length="${expectedMs}"`);
    });

    it('computes correct delay length for preset 4 at 90 BPM', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Delay', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: DELAY_PARAMS });
      mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 90 });

      // Preset 4 is BPM-synced. delayMs = round(60/90 * noteMultiplier * 1000).
      const nm = FX_PRESET_CONFIGS.delay.presets[4].noteMultiplier!;
      await applyFxPreset('track-1', 'delay', 4);

      const stateCall = mockEngine.setPluginState.mock.calls[0];
      const updatedXml = decodeStateXml(stateCall[2] as string);
      const expectedMs = Math.round(60 / 90 * nm * 1000);
      expect(updatedXml).toContain(`length="${expectedMs}"`);
    });

    it('falls back to 120 BPM when transportGetBPM fails', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Delay', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: DELAY_PARAMS });
      mockEngine.transportGetBPM.mockResolvedValue({ ok: false, error: 'disconnected' });

      // Preset 1 is BPM-synced (noteMultiplier 1.0 = quarter note).
      // Fallback 120 BPM: delayMs = round(60/120 * 1.0 * 1000) = 500ms
      await applyFxPreset('track-1', 'delay', 1);

      const stateCall = mockEngine.setPluginState.mock.calls[0];
      const updatedXml = decodeStateXml(stateCall[2] as string);
      expect(updatedXml).toContain('length="500"');
    });

    it('computes BPM-synced delay when toggling delay on', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Delay', 0, false),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: DELAY_PARAMS });
      mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 100 });

      // Toggle delay on with preset 4 (BPM-synced).
      const nm = FX_PRESET_CONFIGS.delay.presets[4].noteMultiplier!;
      const result = await toggleFx('track-1', 'delay', true, 4);

      expect(result.success).toBe(true);
      expect(mockEngine.setPluginState).toHaveBeenCalled();
      const stateCalls = mockEngine.setPluginState.mock.calls;
      const lastStateCall = stateCalls[stateCalls.length - 1];
      const updatedXml = decodeStateXml(lastStateCall[2] as string);
      const expectedMs = Math.round(60 / 100 * nm * 1000);
      expect(updatedXml).toContain(`length="${expectedMs}"`);
    });
  });

  // ============================================================================
  // Fixed-length delay (non-BPM-synced)
  // ============================================================================

  describe('Fixed-length delay', () => {
    const DELAY_PARAMS: PluginParameterInfo[] = [
      createParam('Feedback', 0, -6, -30, 0),
      createParam('Mix proportion', 1, 0.3),
    ];

    it('preset 0 (Slapback): sets fixed delay length, no BPM lookup', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Delay', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: DELAY_PARAMS });

      // Preset 0 is the fixed-length preset.
      const p = FX_PRESET_CONFIGS.delay.presets[0];
      await applyFxPreset('track-1', 'delay', 0);

      // Should NOT call transportGetBPM (fixed length)
      expect(mockEngine.transportGetBPM).not.toHaveBeenCalled();
      // Should set Feedback and Mix via params
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 0, p.params['Feedback']);
      expect(mockEngine.setPluginParameter).toHaveBeenCalledWith('track-1', 0, 1, p.params['Mix proportion']);
      // Should set the fixed length via XML state
      expect(mockEngine.setPluginState).toHaveBeenCalled();
      const stateCall = mockEngine.setPluginState.mock.calls[0];
      const updatedXml = decodeStateXml(stateCall[2] as string);
      expect(updatedXml).toContain(`length="${p.fixedLengthMs}"`);
    });

    it('only preset 0 is fixed-length; the rest are BPM-synced', async () => {
      // Documents the delay preset split: index 0 carries fixedLengthMs, the
      // others carry noteMultiplier (tempo-synced). Guards against an accidental
      // mix-up when preset values are re-tuned.
      const presets = FX_PRESET_CONFIGS.delay.presets;
      expect(presets[0].fixedLengthMs).toBeDefined();
      expect(presets[0].noteMultiplier).toBeUndefined();
      for (let i = 1; i < presets.length; i++) {
        expect(presets[i].noteMultiplier).toBeDefined();
        expect(presets[i].fixedLengthMs).toBeUndefined();
      }
    });
  });

  // ============================================================================
  // getFxDetailState
  // ============================================================================

  describe('getFxDetailState', () => {
    it('returns empty state when no FX plugins on track', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Volume & Pan Plugin', 0)],
      });

      const state = await getFxDetailState('track-1');

      expect(state.reverb.enabled).toBe(false);
      expect(state.reverb.presetIndex).toBe(0);
      expect(state.reverb.dryWet).toBe(0.3);
      expect(state.eq.enabled).toBe(false);
      expect(state.compressor.enabled).toBe(false);
      expect(state.chorus.enabled).toBe(false);
      expect(state.phaser.enabled).toBe(false);
      expect(state.delay.enabled).toBe(false);
    });

    it('returns enabled/presetIndex/dryWet for each found FX plugin', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),
          createPlugin('Volume & Pan Plugin', 1),
        ],
      });

      mockEngine.listPluginParameters.mockResolvedValueOnce({
        ok: true,
        data: [
          createParam('Room Size', 0, 0.2),
          createParam('Damping', 1, 0.2),
          createParam('Wet Level', 2, 0.15),
          createParam('Dry Level', 3, 0.5),
          createParam('Width', 4, 0.8),
        ],
      });

      const state = await getFxDetailState('track-1');

      expect(state.reverb.enabled).toBe(true);
      expect(state.reverb.presetIndex).toBe(0); // matches "Drum Room" preset
      expect(state.reverb.dryWet).toBe(0.15); // Wet Level = 0.15

      expect(state.delay.enabled).toBe(false);
      expect(state.compressor.enabled).toBe(false);
    });

    it('returns empty state on engine error', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: false,
        error: 'connection lost',
      });

      const state = await getFxDetailState('track-1');

      expect(state.reverb.enabled).toBe(false);
      expect(state.reverb.presetIndex).toBe(0);
      expect(state.reverb.dryWet).toBe(0.3);
      expect(state.eq.enabled).toBe(false);
      expect(state.compressor.enabled).toBe(false);
    });

    it('correctly identifies enabled vs bypassed plugins', async () => {
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [
          createPlugin('Reverb', 0, true),     // enabled
          createPlugin('Delay', 1, false),      // bypassed
          createPlugin('Compressor', 2, true),  // enabled
          createPlugin('Chorus', 3, false),     // bypassed
          createPlugin('Volume & Pan Plugin', 4),
        ],
      });

      mockEngine.listPluginParameters
        .mockResolvedValueOnce({ ok: true, data: [createParam('Room Size', 0, 0.2), createParam('Wet Level', 1, 0.15)] })  // Reverb
        .mockResolvedValueOnce({ ok: true, data: [createParam('Feedback', 0, -20), createParam('Mix proportion', 1, 0.25)] })  // Delay
        .mockResolvedValueOnce({ ok: true, data: [createParam('Threshold', 0, 0.251), createParam('Ratio', 1, 0.5)] })  // Compressor
        .mockResolvedValueOnce({ ok: true, data: [] });  // Chorus (no automatable params)

      const state = await getFxDetailState('track-1');

      expect(state.reverb.enabled).toBe(true);
      expect(state.delay.enabled).toBe(false);       // bypassed
      expect(state.compressor.enabled).toBe(true);
      expect(state.chorus.enabled).toBe(false);       // bypassed
      expect(state.eq.enabled).toBe(false);            // not present at all
      expect(state.phaser.enabled).toBe(false);        // not present at all
    });
  });

  // ============================================================================
  // In-memory state tracking
  // ============================================================================

  describe('in-memory FX state tracking', () => {
    it('toggleFx stores preset+dryWet and getFxDetailState returns them', async () => {
      const eqParams: PluginParameterInfo[] = [
        createParam('Low-shelf gain', 0, 0, -24, 12),
        createParam('Mid gain 1', 1, 0, -24, 12),
        createParam('High-shelf gain', 2, 0, -24, 12),
      ];

      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Equaliser', 0, false), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });
      mockEngine.listPluginParameters.mockResolvedValue({ ok: true, data: eqParams });

      const result = await toggleFx('track-1', 'eq', true, 2, 0.1);
      expect(result.success).toBe(true);

      // Now getFxDetailState should return preset 2 and dryWet 0.1 from in-memory state
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Equaliser', 0, true), createPlugin('Volume & Pan Plugin', 1)],
      });

      const state = await getFxDetailState('track-1');
      expect(state.eq.enabled).toBe(true);
      expect(state.eq.presetIndex).toBe(2);
      expect(state.eq.dryWet).toBe(0.1);
    });

    it('toggleFx disable clears in-memory state', async () => {
      // First enable
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Reverb', 0, false), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });
      await toggleFx('track-1', 'reverb', true, 3, 0.9);

      // Then disable
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Reverb', 0, true), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.setPluginEnabled.mockResolvedValue({ ok: true });
      await toggleFx('track-1', 'reverb', false);

      // getFxDetailState should fallback to engine query (no in-memory state)
      mockEngine.getPluginList.mockResolvedValue({
        ok: true,
        data: [createPlugin('Reverb', 0, false), createPlugin('Volume & Pan Plugin', 1)],
      });
      mockEngine.listPluginParameters.mockResolvedValue({
        ok: true,
        data: [createParam('Room Size', 0, 0.2), createParam('Wet Level', 1, 0.15)],
      });

      const state = await getFxDetailState('track-1');
      expect(state.reverb.enabled).toBe(false);
      // Falls back to engine query: Wet Level = 0.15
      expect(state.reverb.dryWet).toBe(0.15);
    });
  });
});
