/**
 * S-042 (1): fx_add_plugin never stacks a second instrument on a rack it
 * could not read (Steve, D-028: "7th doubling path (Rec.)").
 *
 * The one-instrument guard read the rack with `findRackInstruments`, which
 * answers [] on a FAILED plugin.list, so a failed or timed-out read looked
 * like "no instrument" and the add went through (loadPlugin always inserts):
 * the S-037/S-040 doubling bug on the agent's FX-rack path. Now the rack is
 * read strictly (`findRackInstrumentsStrict`: one longer retry of a timed-out
 * read, decided by the structural `errorCode`, never by error text); a read
 * that still fails refuses with `chain_unreadable` in the tool's envelope and
 * a retryable remediation, and nothing is loaded. A successful read behaves
 * exactly as before (refuse when an instrument is there, add when none is),
 * and adding an FX plugin never reads the rack at all.
 *
 * Same harness as fx-add-plugin-instrument-guard.test.ts (engine, project
 * binding and plugin scan cache mocked, no DB).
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
import { RPC_TIMEOUT } from '../../../audio-engine/bridge-interface';

const PROJECT = { id: 'p1', name: 'Test', activeSceneId: 's1' };
const TRACK = { id: '1123', name: 'synth-1788546062089' };

const RACK_WITH_SERUM = [
  { index: 0, name: 'Serum', type: 'vst3', pluginId: 'inst-serum', identifier: SERUM_ID, enabled: true, hasState: true },
  { index: 1, name: 'Level Meter', type: 'internal', pluginId: 'inst-meter', enabled: true, hasState: true },
  { index: 2, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'inst-vp', enabled: true, hasState: true },
];
const RACK_NO_INSTRUMENT = [
  { index: 0, name: 'Level Meter', type: 'internal', pluginId: 'inst-meter', enabled: true, hasState: true },
  { index: 1, name: 'Volume & Pan Plugin', type: 'internal', pluginId: 'inst-vp', enabled: true, hasState: true },
];
const TIMED_OUT = { ok: false, error: 'plugin.list timed out', errorCode: RPC_TIMEOUT };

describe('S-042: fx_add_plugin refuses an instrument on a rack it could not read (chain_unreadable)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetPluginList.mockReset();
    mockGetCurrentProject.mockReturnValue(PROJECT);
    mockGetTrackList.mockResolvedValue({ ok: true, data: [TRACK] });
    mockLoadPlugin.mockResolvedValue({ ok: true, data: 0 });
    mockRefreshFxBlob.mockResolvedValue(undefined);
  });

  it('a failed read (not a timeout) is final: chain_unreadable, retryable remediation, ONE read, nothing loaded', async () => {
    mockGetPluginList.mockResolvedValue({ ok: false, error: 'engine busy' });

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: KONTAKT_ID });

    expect(result).toMatchObject({ success: false, action: 'fx_add_plugin', error: 'chain_unreadable' });
    expect(result.message).toBe(
      `Could not read the plugin chain of "${TRACK.name}" (engine busy), so "${KONTAKT_ID}" was not loaded: the track ` +
        'may already have one, and loading on an unknown chain would stack a second instrument. Nothing was changed; ' +
        'try again once the engine answers.'
    );
    expect(result.remediation).toMatchObject({ category: 'engine_unreachable', retryable: true });
    expect(result.remediation?.reason).toBe(result.message);
    expect(result.remediation?.fix).toMatch(/Retry the same call once the engine answers/);
    expect(result.suggestion).toBeDefined();
    expect(result.changes).toEqual({ trackId: TRACK.id, pluginId: KONTAKT_ID });
    expect(mockGetPluginList).toHaveBeenCalledTimes(1);
    expect(mockLoadPlugin).not.toHaveBeenCalled();
    expect(mockRefreshFxBlob).not.toHaveBeenCalled();
  });

  it('a timed-out read is retried ONCE with the longer budget; still failing → chain_unreadable, nothing loaded', async () => {
    mockGetPluginList.mockResolvedValue(TIMED_OUT);

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: KONTAKT_ID });

    expect(result).toMatchObject({ success: false, error: 'chain_unreadable' });
    expect(result.message).toMatch(/^Could not read the plugin chain of ".*" \(plugin\.list timed out\)/);
    expect(mockGetPluginList.mock.calls).toEqual([[TRACK.id], [TRACK.id, { timeoutMs: 15_000 }]]);
    expect(mockLoadPlugin).not.toHaveBeenCalled();
  });

  it('a timed-out read that answers on the retry with an instrument is the ordinary one-instrument refusal', async () => {
    mockGetPluginList.mockResolvedValueOnce(TIMED_OUT).mockResolvedValue({ ok: true, data: RACK_WITH_SERUM });

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: KONTAKT_ID });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Track already has an instrument');
    expect(mockLoadPlugin).not.toHaveBeenCalled();
  });

  it('a timed-out read that answers on the retry with NO instrument adds it (the legitimate empty rack)', async () => {
    mockGetPluginList.mockResolvedValueOnce(TIMED_OUT).mockResolvedValue({ ok: true, data: RACK_NO_INSTRUMENT });

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: KONTAKT_ID, index: 0 });

    expect(result.success).toBe(true);
    expect(mockLoadPlugin).toHaveBeenCalledTimes(1);
    expect(mockLoadPlugin).toHaveBeenCalledWith(TRACK.id, KONTAKT_ID, 0);
  });

  it('adding an FX plugin never reads the rack, so an unreadable engine list changes nothing for it', async () => {
    mockGetPluginList.mockResolvedValue({ ok: false, error: 'engine busy' });

    const result = await fx_add_plugin.handler({ track: TRACK.name, pluginId: 'VST3-ValhallaSupermassive-1' });

    expect(result.success).toBe(true);
    expect(mockGetPluginList).not.toHaveBeenCalled();
    expect(mockLoadPlugin).toHaveBeenCalledWith(TRACK.id, 'VST3-ValhallaSupermassive-1', undefined);
  });
});
