/**
 * PluginHostImpl pitched-instrument sampler wiring (SDK 1.3.0 additions).
 *
 * Pins the wiring the instrument-generator plugin relies on:
 *
 *   - setTrackInstrumentSampler loads the engine's built-in `sampler`
 *     once per track (idempotent), configures it with the manifest's
 *     disjoint zones via `sampler.setMultiZone`, and persists the
 *     "sas.instrument-sampler" instrument + display name to the
 *     tracks DB row.
 *   - Disjoint-zone validation happens client-side too, so obviously
 *     bad input fails fast without a round-trip.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// ── Engine mock ─────────────────────────────────────────────────────────
interface MockEngine {
  getPluginList: MockFn;
  loadBuiltInPlugin: MockFn;
  setSamplerMultiZone: MockFn;
  transportGetBPM: MockFn;
  transportGetState: MockFn;
  getSceneList: MockFn;
  projectSave: MockFn;
}
const mockEngine: MockEngine = {
  getPluginList: jest.fn() as MockFn,
  loadBuiltInPlugin: jest.fn() as MockFn,
  setSamplerMultiZone: jest.fn() as MockFn,
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
  projectSave: jest.fn() as MockFn,
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => {}),
}));

// ── DB mock — used for the tracks-row UPDATE ───────────────────────────
const mockDbRun = jest.fn() as MockFn;
const mockDbGet = jest.fn() as MockFn;
const mockDbAll = jest.fn().mockReturnValue([]) as MockFn;

// ── Misc dependencies — keep stubs minimal ─────────────────────────────
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

function makeOwnedHost(pluginId = 'instrument-test'): PluginHostImpl {
  const host = new PluginHostImpl(pluginId, { projectId: 'proj-1' });
  host._setActiveSceneId('scene-X');
  (host as unknown as { ownedTrackIds: Set<string> }).ownedTrackIds.add('engine-track-1');
  return host;
}

// Helpers for the three-zone test instrument used across most cases.
const threeZones = [
  { samplePath: '/lib/c3.flac', rootKey: 48, minKey: 0,  maxKey: 53, openEnded: false },
  { samplePath: '/lib/c4.flac', rootKey: 60, minKey: 54, maxKey: 65, openEnded: false },
  { samplePath: '/lib/c5.flac', rootKey: 72, minKey: 66, maxKey: 127, openEnded: false },
];

describe('PluginHostImpl.setTrackInstrumentSampler', () => {
  beforeEach(() => {
    mockEngine.getPluginList.mockReset();
    mockEngine.loadBuiltInPlugin.mockReset();
    mockEngine.setSamplerMultiZone.mockReset();
    mockEngine.projectSave.mockReset().mockResolvedValue({ ok: true });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.transportGetState.mockResolvedValue({ ok: true, data: {} });
    mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
    mockDbRun.mockReset();
    mockDbGet.mockReset();
    mockDbAll.mockReset().mockReturnValue([]);
  });

  it('loads the built-in sampler when none is present, then sets the zones', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [
        { index: 0, name: 'Volume & Pan Plugin', type: 'internal', pluginId: '', enabled: true, hasState: false },
      ],
    });
    mockEngine.loadBuiltInPlugin.mockResolvedValue({
      ok: true,
      data: { success: true, trackId: 'engine-track-1', builtInName: 'sampler', index: 0 },
    });
    mockEngine.setSamplerMultiZone.mockResolvedValue({
      ok: true, data: { success: true, trackId: 'engine-track-1', pluginIndex: 0, zoneCount: 3 },
    });

    const host = makeOwnedHost();
    await host.setTrackInstrumentSampler('engine-track-1', { name: 'Bright Pluck', zones: threeZones });

    expect(mockEngine.loadBuiltInPlugin).toHaveBeenCalledWith('engine-track-1', 'sampler', 0);
    expect(mockEngine.setSamplerMultiZone).toHaveBeenCalledWith('engine-track-1', 0, threeZones);
  });

  it('reuses an existing sampler instead of stacking another one', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [
        { index: 0, name: 'Sampler', type: 'internal', pluginId: 'sampler', enabled: true, hasState: false },
        { index: 1, name: 'Volume & Pan Plugin', type: 'internal', pluginId: '', enabled: true, hasState: false },
      ],
    });
    mockEngine.setSamplerMultiZone.mockResolvedValue({
      ok: true, data: { success: true, trackId: 'engine-track-1', pluginIndex: 0, zoneCount: 3 },
    });

    const host = makeOwnedHost();
    await host.setTrackInstrumentSampler('engine-track-1', { name: 'Bright Pluck', zones: threeZones });

    expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
    expect(mockEngine.setSamplerMultiZone).toHaveBeenCalledWith('engine-track-1', 0, threeZones);
  });

  it('throws on empty zones without touching the engine', async () => {
    const host = makeOwnedHost();
    await expect(
      host.setTrackInstrumentSampler('engine-track-1', { name: 'Empty', zones: [] }),
    ).rejects.toThrow(PluginError);
    expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
    expect(mockEngine.setSamplerMultiZone).not.toHaveBeenCalled();
  });

  it('throws on overlapping zones without touching the engine', async () => {
    const host = makeOwnedHost();
    const overlapping = [
      { samplePath: '/lib/a.flac', rootKey: 60, minKey: 50, maxKey: 70, openEnded: false },
      { samplePath: '/lib/b.flac', rootKey: 72, minKey: 65, maxKey: 80, openEnded: false }, // 65 <= 70
    ];
    await expect(
      host.setTrackInstrumentSampler('engine-track-1', { name: 'Overlap', zones: overlapping }),
    ).rejects.toThrow(/disjoint/i);
    expect(mockEngine.setSamplerMultiZone).not.toHaveBeenCalled();
  });

  it('throws on out-of-range MIDI keys without touching the engine', async () => {
    const host = makeOwnedHost();
    const bad = [
      { samplePath: '/lib/a.flac', rootKey: 200, minKey: 0, maxKey: 127, openEnded: false },
    ];
    await expect(
      host.setTrackInstrumentSampler('engine-track-1', { name: 'BadKey', zones: bad }),
    ).rejects.toThrow(PluginError);
    expect(mockEngine.setSamplerMultiZone).not.toHaveBeenCalled();
  });

  it('throws OWNERSHIP_VIOLATION when called on a track the plugin does not own', async () => {
    const host = makeOwnedHost();
    await expect(
      host.setTrackInstrumentSampler('not-owned', { name: 'X', zones: threeZones }),
    ).rejects.toThrow(/OWNERSHIP|own/i);
  });

  it('propagates an ENGINE_ERROR when the built-in sampler fails to load', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.loadBuiltInPlugin.mockResolvedValue({ ok: false, error: 'plugin load failed' });

    const host = makeOwnedHost();
    await expect(
      host.setTrackInstrumentSampler('engine-track-1', { name: 'X', zones: threeZones }),
    ).rejects.toThrow(PluginError);
  });
});
