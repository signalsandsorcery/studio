/**
 * S-339 (2) + (3): what an instrument swap does with the PATCH (the plugin's own raw state).
 *
 * (2) The swap used to store the NEW plugin's freshly loaded state as the track's preset_state — its default, not a
 *     patch, and not even stable while it initializes — and a swap to Surge kept the OLD instrument's patch. The swap
 *     now clears preset_state in the same write that records the new instrument (NULL = "not captured yet").
 * (3) A failed swap rolled the old instrument back by name WITHOUT its patch (it came back on its default). The swap
 *     now reads the old instrument's raw state before removing it and re-applies it on both rollback paths (a failed
 *     load, and the undo of a swap the database refused).
 *
 * Harness: set-track-instrument-sweep-strict-read.test.ts's (PluginHostImpl, a mocked DB, a fake engine that keeps a
 * real rack) — the rack's slots now carry their raw state.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

interface MockEngine {
  getPluginList: MockFn;
  removePlugin: MockFn;
  loadPlugin: MockFn;
  projectSave: MockFn;
  transportGetState: MockFn;
  getSceneList: MockFn;
  getRawPluginState: MockFn;
  setRawPluginState: MockFn;
  setPluginState: MockFn;
}
const mockEngine: MockEngine = {
  getPluginList: jest.fn() as MockFn,
  removePlugin: jest.fn() as MockFn,
  loadPlugin: jest.fn() as MockFn,
  projectSave: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
  getRawPluginState: jest.fn() as MockFn,
  setRawPluginState: jest.fn() as MockFn,
  setPluginState: jest.fn() as MockFn,
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => {}),
}));
const mockDbGet = jest.fn() as MockFn;
const mockDbRun = jest.fn() as MockFn;
const mockSwapUpdate = jest.fn() as MockFn;
const mockSaveTrackPresetState = jest.fn<(id: string, state: unknown) => Promise<void>>().mockResolvedValue(undefined);
const mockGetTrackPresetState = jest.fn<(id: string) => Promise<string | null>>().mockResolvedValue(null);
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { saveTrackPresetState: mockSaveTrackPresetState, getTrackPresetState: mockGetTrackPresetState },
}));
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../../../shared/paths', () => ({ getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data') }));
jest.mock('../debounced-project-save', () => ({ scheduleProjectSave: jest.fn() }));
const INSTRUMENTS = new Set(['Diva', 'Serum', 'Surge XT']);
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn(async (name: string) => (INSTRUMENTS.has(name) ? { name, version: '1.0' } : undefined)),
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
import type { PluginInfo } from '../../../audio-engine/bridge-interface';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

interface Slot {
  name: string;
  type: PluginInfo['type'];
  pluginId: string;
  enabled: boolean;
  state: string;
}

let rack: Slot[] = [];
let nextId = 9000;
const listRack = (): PluginInfo[] =>
  rack.map((s: Slot, index: number): PluginInfo => ({ index, name: s.name, type: s.type, pluginId: s.pluginId, enabled: s.enabled, hasState: s.type !== 'internal' }));
const instrument = (): Slot | undefined => rack.find((s: Slot) => s.type !== 'internal');

function makeOwnedHost(): PluginHostImpl {
  const host = new PluginHostImpl('synth-test', { projectId: 'proj-1' });
  host._setActiveSceneId('scene-X');
  (host as unknown as { ownedTrackIds: Set<string> }).ownedTrackIds.add('engine-track-1');
  return host;
}

describe('S-339: an instrument swap and the patch', () => {
  beforeEach(() => {
    for (const fn of Object.values(mockEngine)) (fn as MockFn).mockReset();
    mockEngine.projectSave.mockResolvedValue({ ok: true });
    mockEngine.transportGetState.mockResolvedValue({ ok: true, data: {} });
    mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
    mockDbGet.mockReset().mockReturnValue({ id: 'db-track-1', instrument_plugin_id: 'Diva' });
    mockDbRun.mockReset().mockReturnValue({ changes: 1 });
    mockSwapUpdate.mockReset().mockReturnValue({ changes: 1 });
    mockSaveTrackPresetState.mockClear();
    mockGetTrackPresetState.mockReset().mockResolvedValue(JSON.stringify({ pluginState: 'DIVA-STORED-OLDER', stateType: 'raw' }));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    // A Diva track whose patch the user changed (its live state differs from the stored, older one).
    rack = [
      { name: 'Diva', type: 'vst3', pluginId: '3300', enabled: true, state: 'DIVA-USER-PATCH' },
      { name: 'Level Meter', type: 'internal', pluginId: '3301', enabled: true, state: '' },
      { name: 'Volume & Pan Plugin', type: 'internal', pluginId: '3303', enabled: true, state: '' },
    ];
    mockEngine.getPluginList.mockImplementation(async () => ({ ok: true, data: listRack() }));
    mockEngine.removePlugin.mockImplementation(async (_t: string, index: number) => {
      rack.splice(index, 1);
      return { ok: true };
    });
    mockEngine.loadPlugin.mockImplementation(async (_t: string, pluginId: string, index?: number) => {
      if (!INSTRUMENTS.has(pluginId)) return { ok: false, error: `Failed to load plugin: ${pluginId}` };
      const at = typeof index === 'number' ? index : rack.length - 1;
      rack.splice(at, 0, { name: pluginId, type: 'vst3', pluginId: String(nextId++), enabled: true, state: `${pluginId}-DEFAULT` });
      return { ok: true, data: at };
    });
    mockEngine.getRawPluginState.mockImplementation(async (_t: string, index: number) => ({ ok: true, data: { state: rack[index]?.state } }));
    mockEngine.setRawPluginState.mockImplementation(async (_t: string, index: number, state: string) => {
      if (rack[index]) rack[index].state = state;
      return { ok: true, data: { success: true } };
    });
    mockEngine.setPluginState.mockImplementation(async (_t: string, index: number, state: string) => {
      if (rack[index]) rack[index].state = `VT:${state}`;
      return { ok: true, data: { success: true } };
    });
  });

  it('(3) a swap the database refused is undone WITH the live patch (not the older stored one)', async () => {
    mockSwapUpdate.mockReturnValue({ changes: 0 });

    await expect(makeOwnedHost().setTrackInstrument('engine-track-1', 'Serum')).rejects.toMatchObject({ code: 'ENGINE_ERROR' });

    expect(instrument()?.name).toBe('Diva');
    expect(instrument()?.state).toBe('DIVA-USER-PATCH');
    expect(mockGetTrackPresetState).not.toHaveBeenCalled();
  });

});
