/**
 * fx_add_plugin — rack invariant: exactly ONE instrument per track.
 *
 * Regression context (2026-09-04, synth-1788546062089): two Kontakt 8
 * instances on one rack. Instrument plugins take no audio input, so the
 * EMPTY duplicate downstream replaced the patched instrument's audio with
 * silence while MIDI kept playing. fx_add_plugin is the agent-facing path
 * that could build that rack on purpose; it must refuse to add a scanned
 * instrument to a track that already carries one, and say how to fix it.
 *
 * Mocks the engine + project binding + plugin scan cache (structural
 * instrument classification), no DB.
 */

const mockGetCurrentProject = jest.fn<any>();
const mockGetTrackList = jest.fn<any>();
const mockGetPluginList = jest.fn<any>();
const mockLoadPlugin = jest.fn<any>();
const mockRefreshFxBlob = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async () => ({
    getTrackList: (...args: unknown[]) => mockGetTrackList(...args),
    getPluginList: (...args: unknown[]) => mockGetPluginList(...args),
    loadPlugin: (...args: unknown[]) => mockLoadPlugin(...args),
    getSceneList: async () => ({ ok: false }),
  }),
}));

jest.mock('../../services/track-external-fx-service', () => ({
  refreshTrackExternalFxBlobSafe: (...args: unknown[]) => mockRefreshFxBlob(...args),
}));

const KONTAKT_ID = 'VST3-Kontakt 8-8f613ba1-f852a294';
const SERUM_ID = 'VST3-Serum-0a1b2c3d-4e5f6a7b';
const INSTRUMENT_IDS = new Set([KONTAKT_ID, SERUM_ID]);
const INSTRUMENT_NAMES = new Set(['Kontakt 8', 'Serum']);

jest.mock('../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: async (id: string) => (INSTRUMENT_IDS.has(id) ? { name: id } : undefined),
    getInstrumentByName: async (name: string) => (INSTRUMENT_NAMES.has(name) ? { name } : undefined),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { fx_add_plugin } from '../fx-rack-tools';

const PROJECT = { id: 'p1', name: 'Test', activeSceneId: 's1' };
const TRACK = { id: '1123', name: 'synth-1788546062089' };

const RACK_WITH_SERUM = [
  { index: 0, name: 'Serum', type: 'vst3', pluginId: 'inst-serum', identifier: SERUM_ID, enabled: true, hasState: true },
  { index: 1, name: 'Level Meter', type: 'internal', pluginId: 'inst-meter', enabled: true, hasState: true },
  { index: 2, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'inst-vp', enabled: true, hasState: true },
];
const RACK_NO_INSTRUMENT = [
  { index: 0, name: 'Level Meter', type: 'internal', pluginId: 'inst-meter', enabled: true, hasState: true },
  { index: 1, name: 'CHOWTapeModel', type: 'vst3', pluginId: 'inst-tape', identifier: 'VST3-CHOW-1', enabled: true, hasState: true },
  { index: 2, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'inst-vp', enabled: true, hasState: true },
];

describe('fx_add_plugin — one instrument per track', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentProject.mockReturnValue(PROJECT);
    mockGetTrackList.mockResolvedValue({ ok: true, data: [TRACK] });
    mockLoadPlugin.mockResolvedValue({ ok: true, data: 0 });
    mockRefreshFxBlob.mockResolvedValue(undefined);
  });

  it('refuses to add a scanned instrument to a rack that already has one, and does not touch the engine', async () => {
    mockGetPluginList.mockResolvedValue({ ok: true, data: RACK_WITH_SERUM });

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: KONTAKT_ID });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Track already has an instrument');
    expect(result.message).toContain('"Serum" at slot 0');
    expect(result.remediation).toMatchObject({
      category: 'validation_failed',
      mcp: { tool: 'fx_remove_plugin', args: { track: TRACK.name, pluginIndex: 0 } },
    });
    expect(result.remediation?.fix).toContain('dsl_set_preset');
    expect(mockLoadPlugin).not.toHaveBeenCalled();
  });

  it('also recognises the instrument by exact name (the name-fallback lookup)', async () => {
    mockGetPluginList.mockResolvedValue({ ok: true, data: RACK_WITH_SERUM });

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: 'Kontakt 8' });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Track already has an instrument');
    expect(mockLoadPlugin).not.toHaveBeenCalled();
  });

  it('adds an instrument to a rack that has none', async () => {
    mockGetPluginList.mockResolvedValue({ ok: true, data: RACK_NO_INSTRUMENT });

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: KONTAKT_ID, index: 0 });

    expect(result.success).toBe(true);
    expect(mockLoadPlugin).toHaveBeenCalledWith(TRACK.id, KONTAKT_ID, 0);
  });

  it('still adds an FX plugin to a rack that has an instrument', async () => {
    mockGetPluginList.mockResolvedValue({ ok: true, data: RACK_WITH_SERUM });

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: 'VST3-ValhallaSupermassive-1' });

    expect(result.success).toBe(true);
    expect(mockLoadPlugin).toHaveBeenCalledWith(TRACK.id, 'VST3-ValhallaSupermassive-1', undefined);
  });

  // S-042 (Steve, D-028 "7th doubling path (Rec.)"): an unreadable rack is no
  // longer taken for an empty one. The add is refused with chain_unreadable and
  // nothing is loaded (fx-add-plugin-chain-unreadable.test.ts has the detail).
  it('refuses the add when the rack cannot be read (chain_unreadable; best-effort before S-042)', async () => {
    mockGetPluginList.mockResolvedValue({ ok: false, error: 'engine busy' });

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: KONTAKT_ID });

    expect(result.success).toBe(false);
    expect(result.error).toBe('chain_unreadable');
    expect(mockLoadPlugin).not.toHaveBeenCalled();
  });
});
