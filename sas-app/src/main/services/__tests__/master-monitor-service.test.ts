/**
 * master-monitor-service — persistence + monitoring-pair derivation for the
 * global, MONITOR-ONLY output chain.
 *
 * The two behaviours worth locking down here:
 *   1. The chain persists to electron-store (machine-scoped), never the
 *      project DB — a project opened on another machine must not carry
 *      somebody else's room correction.
 *   2. Correction is scoped to the pair the user listens on — the single
 *      routing output pair everything plays on.
 */

const storeData = new Map<string, unknown>();
const mockStore = {
  get: jest.fn((key: string) => storeData.get(key)),
  set: jest.fn((key: string, value: unknown) => {
    storeData.set(key, value);
  }),
  delete: jest.fn((key: string) => {
    storeData.delete(key);
  }),
};

jest.mock('../../config-store', () => ({
  store: mockStore,
}));

const mockEngine = {
  setMasterMonitorChannels: jest.fn(async () => ({ ok: true, data: { success: true } })),
  getMasterMonitorStatus: jest.fn(async () => ({
    ok: true,
    data: { available: true, fxCount: 0, latencySamples: 0 },
  })),
  clearMasterMonitorFx: jest.fn(async () => ({ ok: true, data: { success: true } })),
  loadMasterMonitorFx: jest.fn(async () => ({ ok: true, data: { index: 0 } })),
  setMasterMonitorFxState: jest.fn(async () => ({ ok: true, data: { success: true } })),
  setMasterMonitorFxEnabled: jest.fn(async () => ({ ok: true, data: { success: true } })),
  listMasterMonitorFx: jest.fn(async () => ({ ok: true, data: { available: true, fx: [] } })),
  getMasterMonitorFxState: jest.fn(async () => ({ ok: true, data: { state: '' } })),
};

jest.mock('../../ipc-handlers/engine-access', () => ({
  getEngineForTransport: jest.fn(async () => mockEngine),
}));

/** The running engine's kind: always the core (D-672). */
let mockEngineKind = 'core' as const;
let mockEngineIdentity: object | null = {};
jest.mock('../audio-engine-manager', () => ({
  getAudioEngineManager: () => ({ getProfile: () => ({ kind: mockEngineKind }), getIdentity: () => mockEngineIdentity }),
}));

import { CAPABILITY_METHODS, capabilitiesFromMethods, setEngineCapabilities, resetEngineCapabilities, allCapabilities, noCapabilities, getEngineCapabilitiesSession } from '../engine-capabilities';
import {
  applyPersistedChain,
  syncMonitorChannels,
  captureChainToStore,
  readPersistedChain,
  resolveMonitorChannels,
  writePersistedChain,
} from '../master-monitor-service';
import type { AudioRoutingConfig } from '../../../shared/types/audio-routing.types';

const baseRouting = (overrides: Partial<AudioRoutingConfig>): AudioRoutingConfig => ({
  outputDeviceId: 'dev',
  outputPair: { left: 1, right: 2 },
  inputDeviceId: '',
  recordingLatencyOffsetSamples: 0,
  recordingInputGainDb: 0,
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  storeData.clear();
  mockEngineIdentity = {}; resetEngineCapabilities();
  // S-591A: the engine is always the core, so the default is a core session with the monitor chain in its inventory.
  coreInventory();
});

describe('resolveMonitorChannels', () => {
  test('uses the output pair, converted to 0-indexed channels', () => {
    const config = baseRouting({ outputPair: { left: 3, right: 4 } });
    expect(resolveMonitorChannels(config)).toEqual({ left: 2, right: 3 });
  });

  test('falls back to channels 1/2 when no config exists', () => {
    expect(resolveMonitorChannels(undefined)).toEqual({ left: 0, right: 1 });
  });

  test('falls back rather than producing negative channels', () => {
    const config = baseRouting({ outputPair: { left: 0, right: 0 } });
    expect(resolveMonitorChannels(config)).toEqual({ left: 0, right: 1 });
  });
});

describe('chain persistence', () => {
  test('round-trips through electron-store, not the project database', () => {
    writePersistedChain({
      version: 1,
      fx: [{ pluginId: 'vst3:SoundID', name: 'SoundID Reference', enabled: true, state: 'Zm9v' }],
    });

    expect(mockStore.set).toHaveBeenCalledWith('masterMonitorChain', expect.any(Object));
    const restored = readPersistedChain();
    expect(restored.fx).toHaveLength(1);
    expect(restored.fx[0]).toMatchObject({
      pluginId: 'vst3:SoundID',
      enabled: true,
      state: 'Zm9v',
    });
  });

  test('returns an empty chain when nothing is stored', () => {
    expect(readPersistedChain()).toEqual({ version: 1, fx: [] });
  });

  test('a corrupt payload degrades to empty rather than throwing', () => {
    storeData.set('masterMonitorChain', { version: 99, fx: 'not-an-array' });
    expect(readPersistedChain()).toEqual({ version: 1, fx: [] });
  });

  test('drops individual malformed slots but keeps the usable ones', () => {
    storeData.set('masterMonitorChain', {
      version: 1,
      fx: [
        { pluginId: 'good', name: 'Good', enabled: true },
        { name: 'no plugin id', enabled: true },
        null,
      ],
    });
    const restored = readPersistedChain();
    expect(restored.fx).toHaveLength(1);
    expect(restored.fx[0].pluginId).toBe('good');
  });
});

describe('applyPersistedChain', () => {
  test('clears before loading so a re-apply cannot double-load the chain', async () => {
    storeData.set('masterMonitorChain', {
      version: 1,
      fx: [{ pluginId: 'a', name: 'A', enabled: true }],
    });

    await applyPersistedChain();

    expect(mockEngine.clearMasterMonitorFx).toHaveBeenCalledTimes(1);
    expect(mockEngine.loadMasterMonitorFx).toHaveBeenCalledWith('a');
  });

  test('restores plugin state and bypass flags', async () => {
    storeData.set('masterMonitorChain', {
      version: 1,
      fx: [{ pluginId: 'a', name: 'A', enabled: false, state: 'Zm9v' }],
    });

    await applyPersistedChain();

    expect(mockEngine.setMasterMonitorFxState).toHaveBeenCalledWith(0, 'Zm9v');
    expect(mockEngine.setMasterMonitorFxEnabled).toHaveBeenCalledWith(0, false);
  });

  test('a plugin that no longer resolves does not cost you the rest of the chain', async () => {
    storeData.set('masterMonitorChain', {
      version: 1,
      fx: [
        { pluginId: 'missing', name: 'Missing', enabled: true },
        { pluginId: 'present', name: 'Present', enabled: true },
      ],
    });
    mockEngine.loadMasterMonitorFx
      .mockResolvedValueOnce({ ok: false, data: undefined } as never)
      .mockResolvedValueOnce({ ok: true, data: { index: 0 } } as never);

    const result = await applyPersistedChain();

    expect(result.restored).toBe(1);
    expect(result.missing).toEqual(['Missing']);
  });

  test('reports unavailable without touching the engine chain', async () => {
    mockEngine.getMasterMonitorStatus.mockResolvedValueOnce({
      ok: true,
      data: { available: false, fxCount: 0, latencySamples: 0 },
    } as never);

    const result = await applyPersistedChain();

    expect(result).toEqual({ restored: 0, missing: [], available: false });
    expect(mockEngine.clearMasterMonitorFx).not.toHaveBeenCalled();
  });
});

describe('captureChainToStore', () => {
  test("snapshots each slot's own plugin state so a calibration profile survives a restart", async () => {
    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({
      ok: true,
      data: {
        available: true,
        fx: [{ index: 0, pluginId: 'vst3:SoundID', name: 'SoundID', enabled: true }],
      },
    } as never);
    mockEngine.getMasterMonitorFxState.mockResolvedValueOnce({
      ok: true,
      data: { state: 'cHJvZmlsZQ==' },
    } as never);

    await captureChainToStore();

    expect(storeData.get('masterMonitorChain')).toEqual({
      version: 1,
      fx: [
        {
          pluginId: 'vst3:SoundID',
          name: 'SoundID',
          enabled: true,
          state: 'cHJvZmlsZQ==',
        },
      ],
    });
  });

  test('does not overwrite the store when the chain is unavailable', async () => {
    storeData.set('masterMonitorChain', { version: 1, fx: [{ pluginId: 'keep', name: 'K', enabled: true }] });
    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({
      ok: true,
      data: { available: false, fx: [] },
    } as never);

    await captureChainToStore();

    expect(readPersistedChain().fx[0].pluginId).toBe('keep');
  });
});

/**
 * S-653 (sas-engine-core ADR 0005 amendment, mgmt's ruling Q5 on #49): the engine core hosts the master monitor chain
 * in C++'s masterMonitor.* shapes, so the app treats it exactly as the legacy engine: an empty engine chain rehydrates from the
 * saved one (clear, loadFx, setFxState), and a capture writes the engine's chain. S-650's "no master FX" branch for the
 * core is gone, with no capability field in its place.
 */
describe.each(['core'] as const)('on the %s engine', (kind) => {
  const saved = { version: 1, fx: [{ pluginId: 'vst3:SoundID', name: 'SoundID', enabled: true, state: 'cA==' }] };

  test('an empty engine chain rehydrates from the saved one', async () => {
    mockEngineKind = kind;
    if (kind === 'core') coreInventory();
    storeData.set('masterMonitorChain', saved);

    const result = await applyPersistedChain();

    expect(result).not.toHaveProperty('noMasterFx');
    expect(mockEngine.clearMasterMonitorFx).toHaveBeenCalled();
    expect(mockEngine.loadMasterMonitorFx).toHaveBeenCalledWith('vst3:SoundID');
    expect(mockEngine.setMasterMonitorFxState).toHaveBeenCalledWith(0, 'cA==');
  });

  test("a capture writes the engine's chain", async () => {
    mockEngineKind = kind;
    if (kind === 'core') coreInventory();
    storeData.set('masterMonitorChain', saved);
    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({
      ok: true,
      data: { available: true, fx: [{ index: 0, pluginId: 'vst3:Other', name: 'Other', enabled: false }] },
    } as never);
    mockEngine.getMasterMonitorFxState.mockResolvedValueOnce({ ok: true, data: { state: 'b3RoZXI=' } } as never);

    await captureChainToStore();

    expect(storeData.get('masterMonitorChain')).toEqual({
      version: 1,
      fx: [{ pluginId: 'vst3:Other', name: 'Other', enabled: false, state: 'b3RoZXI=' }],
    });
  });
});


function coreInventory(early: string[] = []): void {
  mockEngineKind = 'core';
  setEngineCapabilities(capabilitiesFromMethods({ methods: [...CAPABILITY_METHODS.masterMonitor], early })!, mockEngineIdentity);
}
const syntheticSaved = { version: 1 as const, fx: [{ pluginId: 'synthetic:room', name: 'Room', enabled: true, state: 'saved-state' }] };
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve };
}

describe('S-653 older engine and engine-session persistence safety', () => {
  beforeEach(() => { storeData.set('masterMonitorChain', syntheticSaved); });
  test('an older core available:true/empty chain never overwrites saved settings, even before restore or with mutation options', async () => {
    coreInventory([...CAPABILITY_METHODS.masterMonitor]);
    await captureChainToStore(); await captureChainToStore({ mutation: { op: 'remove', index: 0 } });
    expect(await applyPersistedChain()).toMatchObject({ available: true, restored: 0 });
    expect(mockEngine.clearMasterMonitorFx).not.toHaveBeenCalled(); expect(mockEngine.loadMasterMonitorFx).not.toHaveBeenCalled();
    expect(mockStore.set).not.toHaveBeenCalled(); expect(storeData.get('masterMonitorChain')).toEqual(syntheticSaved);
  });
  test.each(['default', 'mismatch', 'unavailable', 'no-identity', 'old-identity'])('missing or mismatched inventory fails closed: %s', async (mode) => {
    mockEngineKind = 'core';
    if (mode === 'default') resetEngineCapabilities();
    if (mode === 'mismatch') setEngineCapabilities(allCapabilities('core'), mockEngineIdentity);
    if (mode === 'unavailable') setEngineCapabilities(noCapabilities('core'), mockEngineIdentity);
    if (mode === 'no-identity') { coreInventory(); mockEngineIdentity = null; }
    if (mode === 'old-identity') { coreInventory(); mockEngineIdentity = {}; }
    await captureChainToStore(); expect(await applyPersistedChain()).toMatchObject({ restored: 0, available: false });
    expect(mockStore.set).not.toHaveBeenCalled(); expect(mockEngine.clearMasterMonitorFx).not.toHaveBeenCalled();
  });
  test('a proven unsupported mutation blocks later empty captures despite optimistic inventory', async () => {
    coreInventory();
    mockEngine.clearMasterMonitorFx.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL_ERROR', error: 'MASTER_MONITOR_UNAVAILABLE' } as never);
    expect(await applyPersistedChain()).toMatchObject({ restored: 0, available: true });
    await captureChainToStore({ mutation: { op: 'remove', index: 0 } });
    expect(mockEngine.loadMasterMonitorFx).not.toHaveBeenCalled(); expect(mockStore.set).not.toHaveBeenCalled();
    expect(storeData.get('masterMonitorChain')).toEqual(syntheticSaved);
  });
  test('a failed clear never starts loads and preserves saved slots through a later snapshot', async () => {
    coreInventory(); mockEngine.clearMasterMonitorFx.mockResolvedValueOnce({ ok: false, error: 'synthetic timeout' } as never);
    expect(await applyPersistedChain()).toMatchObject({ restored: 0, available: false });
    await captureChainToStore(); expect(mockEngine.loadMasterMonitorFx).not.toHaveBeenCalled();
    expect(storeData.get('masterMonitorChain')).toEqual(syntheticSaved);
  });
  test('a restart while capture waits for an empty list cannot erase settings', async () => {
    coreInventory(); const gate = deferred<{ ok: boolean; data: { available: boolean; fx: never[] } }>();
    mockEngine.listMasterMonitorFx.mockReturnValueOnce(gate.promise);
    const capture = captureChainToStore(); await Promise.resolve();
    mockEngineIdentity = {}; coreInventory(); gate.resolve({ ok: true, data: { available: true, fx: [] } });
    await capture; expect(mockStore.set).not.toHaveBeenCalled(); expect(storeData.get('masterMonitorChain')).toEqual(syntheticSaved);
  });
  test('a restarted engine does not join the previous pending restore or load into its session', async () => {
    coreInventory(); const gate = deferred<{ ok: boolean; data: { available: boolean; fxCount: number; latencySamples: number } }>();
    mockEngine.getMasterMonitorStatus.mockReturnValueOnce(gate.promise);
    const old = applyPersistedChain(); const oldFailure = old.catch((e: unknown) => String(e)); await Promise.resolve();
    mockEngineIdentity = {}; coreInventory();
    mockEngine.getMasterMonitorStatus.mockResolvedValueOnce({ ok: true, data: { available: true, fxCount: 1, latencySamples: 0 } });
    const fresh = applyPersistedChain(); expect(fresh).not.toBe(old); expect(await fresh).toMatchObject({ alreadyPopulated: true });
    gate.resolve({ ok: true, data: { available: true, fxCount: 0, latencySamples: 0 } }); await oldFailure;
    expect(mockEngine.clearMasterMonitorFx).not.toHaveBeenCalled(); expect(mockEngine.loadMasterMonitorFx).not.toHaveBeenCalled(); expect(mockStore.set).not.toHaveBeenCalled();
  });
  test('a restarted engine does not inherit the old protected-slot ledger', async () => {
    coreInventory(); mockEngine.setMasterMonitorFxState.mockResolvedValueOnce({ ok: false, error: 'synthetic state refusal' } as never);
    await applyPersistedChain();
    mockEngineIdentity = {}; coreInventory();
    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { available: true, fx: [{ index: 0, pluginId: 'synthetic:room', name: 'Room', enabled: true }] } } as never);
    mockEngine.getMasterMonitorFxState.mockResolvedValueOnce({ ok: true, data: { state: 'new-session-state' } });
    await captureChainToStore(); expect(storeData.get('masterMonitorChain')).toMatchObject({ fx: [{ state: 'new-session-state' }] });
  });
  test('reset, absent-session, and the legacy engine capability setters clear the local association', () => {
    coreInventory(); expect(getEngineCapabilitiesSession()).toBe(mockEngineIdentity);
    setEngineCapabilities(capabilitiesFromMethods({ methods: [...CAPABILITY_METHODS.masterMonitor] })!); expect(getEngineCapabilitiesSession()).toBeNull();
    coreInventory(); setEngineCapabilities(allCapabilities()); expect(getEngineCapabilitiesSession()).toBeNull();
    coreInventory(); resetEngineCapabilities(); expect(getEngineCapabilitiesSession()).toBeNull();
  });
});


test('S-653 old-core FX refusal does not suppress monitor channel routing', async () => {
  coreInventory([...CAPABILITY_METHODS.masterMonitor]); storeData.set('audioRouting', baseRouting({ outputPair: { left: 3, right: 4 } }));
  await syncMonitorChannels(); expect(mockEngine.setMasterMonitorChannels).toHaveBeenCalledWith(2, 3); expect(mockStore.set).not.toHaveBeenCalled();
});
test('S-653 a restart while reading plugin state prevents a stale settings write', async () => {
  coreInventory(); storeData.set('masterMonitorChain', syntheticSaved);
  mockEngine.listMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { available: true, fx: [{ index: 0, pluginId: 'synthetic:room', name: 'Room', enabled: true }] } } as never);
  const gate = deferred<{ ok: boolean; data: { state: string } }>(), started = deferred<void>();
  mockEngine.getMasterMonitorFxState.mockImplementationOnce(async () => { started.resolve(); return gate.promise; });
  const pending = captureChainToStore(); await started.promise;
  mockEngineIdentity = {}; coreInventory(); gate.resolve({ ok: true, data: { state: 'stale' } }); await pending;
  expect(mockStore.set).not.toHaveBeenCalled(); expect(storeData.get('masterMonitorChain')).toEqual(syntheticSaved);
});
test('S-653 a restarted engine cannot receive an old restore read-back state', async () => {
  coreInventory(); storeData.set('masterMonitorChain', syntheticSaved);
  mockEngine.loadMasterMonitorFx.mockResolvedValueOnce({ ok: false, error: 'synthetic timeout' } as never);
  const gate = deferred<{ ok: boolean; data: { available: boolean; fx: Array<{ index: number; pluginId: string; name: string; enabled: boolean }> } }>(), started = deferred<void>();
  mockEngine.listMasterMonitorFx.mockImplementationOnce(async () => { started.resolve(); return gate.promise as never; });
  const pending = applyPersistedChain({ readbackDeadlineMs: 0 }).catch((e: unknown) => String(e)); await started.promise;
  mockEngineIdentity = {}; coreInventory(); gate.resolve({ ok: true, data: { available: true, fx: [{ index: 0, pluginId: 'synthetic:room', name: 'Room', enabled: true }] } });
  await pending; expect(mockEngine.setMasterMonitorFxState).not.toHaveBeenCalled(); expect(mockStore.set).not.toHaveBeenCalled();
});
