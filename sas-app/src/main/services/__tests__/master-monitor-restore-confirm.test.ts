/**
 * S-043 — the master monitor restore must never silently lose the saved chain.
 *
 * Regression (2026-09-27, Steve's VSX): at boot `applyPersistedChain` sent
 * `masterMonitor.loadFx` for VSX on the transport's 5 s budget. The sandbox
 * bridge gave up after 15 s and the engine fell back to in-process hosting,
 * so the message thread was busy ~31 s. The app counted the TIMEOUT as a
 * missing plugin ("1 plugin(s) could not be restored: VSX") and skipped
 * `setMasterMonitorFxState`, while the engine loaded VSX anyway — at its
 * DEFAULTS. The next capture (drawer/editor close) would have written those
 * defaults over the saved settings.
 *
 * Contract:
 *   - a failed/timed-out load is confirmed against the engine's own chain
 *     (listFx; masterMonitor.* RPCs queue FIFO, so the first ANSWERED read ran
 *     after the load) and a late load gets its saved state applied;
 *   - a load that truly failed keeps its persisted slot until a real user
 *     mutation; a slot whose saved state could not be applied keeps that state;
 *   - a capture waits for an in-flight restore, never writes a partial or
 *     lossy chain, and only an EMPTY engine chain rehydrates.
 */

import { RPC_TIMEOUT } from '../../../audio-engine/bridge-interface';
import type {
  MasterMonitorFxEntry,
  PersistedMasterMonitorChain,
  PersistedMasterMonitorFx,
} from '../../../shared/types/master-monitor.types';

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

jest.mock('../../index', () => ({
  store: mockStore,
}));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../../config-store', () => jest.requireMock('../../index'));

type Reply<T> = { ok: boolean; data?: T; error?: string; errorCode?: string };

const mockEngine = {
  setMasterMonitorChannels: jest.fn<Promise<Reply<{ success: boolean }>>, []>(),
  getMasterMonitorStatus: jest.fn<
    Promise<Reply<{ available: boolean; fxCount: number; latencySamples: number }>>,
    []
  >(),
  clearMasterMonitorFx: jest.fn<Promise<Reply<{ success: boolean }>>, []>(),
  loadMasterMonitorFx: jest.fn<Promise<Reply<{ index: number }>>, [string]>(),
  setMasterMonitorFxState: jest.fn<Promise<Reply<{ success: boolean }>>, [number, string]>(),
  setMasterMonitorFxEnabled: jest.fn<Promise<Reply<{ success: boolean }>>, [number, boolean]>(),
  listMasterMonitorFx: jest.fn<Promise<Reply<{ available: boolean; fx: MasterMonitorFxEntry[] }>>, []>(),
  getMasterMonitorFxState: jest.fn<Promise<Reply<{ state: string }>>, [number]>(),
};

/** Every test starts from a healthy, fast engine; tests override per call. */
function installEngineDefaults(): void {
  const ok = { ok: true, data: { success: true } };
  mockEngine.setMasterMonitorChannels.mockReset().mockImplementation(async () => ok);
  mockEngine.getMasterMonitorStatus.mockReset().mockImplementation(async () => ({
    ok: true,
    data: { available: true, fxCount: 0, latencySamples: 0 },
  }));
  mockEngine.clearMasterMonitorFx.mockReset().mockImplementation(async () => ok);
  mockEngine.loadMasterMonitorFx.mockReset().mockImplementation(async () => ({ ok: true, data: { index: 0 } }));
  mockEngine.setMasterMonitorFxState.mockReset().mockImplementation(async () => ok);
  mockEngine.setMasterMonitorFxEnabled.mockReset().mockImplementation(async () => ok);
  mockEngine.listMasterMonitorFx.mockReset().mockImplementation(async () => ({
    ok: true,
    data: { available: true, fx: [] },
  }));
  mockEngine.getMasterMonitorFxState.mockReset().mockImplementation(async () => ({ ok: true, data: { state: '' } }));
}

jest.mock('../../ipc-handlers/engine-access', () => ({
  getEngineForTransport: jest.fn(async () => mockEngine),
}));

// S-880 P10b: the core is the only engine. The monitor chain is admitted for a core session whose method inventory
// (system.methods) belongs to this exact engine start, so every test runs on one: a core profile, an identity, and the
// masterMonitor methods published for it.
const mockEngineIdentity = {};
jest.mock('../audio-engine-manager', () => ({
  getAudioEngineManager: () => ({ getProfile: () => ({ kind: 'core' }), getIdentity: () => mockEngineIdentity }),
}));

type ServiceModule = typeof import('../master-monitor-service');

/** Fresh module state (the restore ledger + single-flight) for every test. */
function loadService(): ServiceModule {
  let mod: ServiceModule | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const caps = require('../engine-capabilities') as typeof import('../engine-capabilities');
    caps.setEngineCapabilities(caps.capabilitiesFromMethods({ methods: [...caps.CAPABILITY_METHODS.masterMonitor], early: [] })!, mockEngineIdentity);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    mod = require('../master-monitor-service') as ServiceModule;
  });
  if (!mod) throw new Error('master-monitor-service did not load');
  return mod;
}

const VSX: PersistedMasterMonitorFx = {
  pluginId: 'VST3-VSX-37a2e9e-def77725',
  name: 'VSX',
  enabled: true,
  state: '1603.SAVED-ROOM-SETTINGS',
};
const SOUNDID: PersistedMasterMonitorFx = { pluginId: 'VST3-SoundID', name: 'SoundID', enabled: true };

const live = (index: number, slot: PersistedMasterMonitorFx, enabled = true): MasterMonitorFxEntry => ({
  index,
  pluginId: slot.pluginId,
  name: slot.name,
  enabled,
});

const TIMEOUT = (method: string): Reply<never> => ({
  ok: false,
  error: `Request timeout: ${method}`,
  errorCode: RPC_TIMEOUT,
});

const persisted = (): PersistedMasterMonitorChain =>
  storeData.get('masterMonitorChain') as PersistedMasterMonitorChain;

/** Every chain ever written to the store, in order. */
const writes = (): PersistedMasterMonitorChain[] =>
  mockStore.set.mock.calls
    .filter((call: unknown[]) => call[0] === 'masterMonitorChain')
    .map((call: unknown[]) => call[1] as PersistedMasterMonitorChain);

const FAST = { readbackPollMs: 0 };

/** Let pending promise chains run (jsdom has no setImmediate). */
const flushAsync = (): Promise<void> =>
  new Promise((resolve: () => void) => {
    setTimeout(resolve, 0);
  });

beforeEach(() => {
  jest.clearAllMocks();
  installEngineDefaults();
  storeData.clear();
  storeData.set('masterMonitorChain', { version: 1, fx: [VSX] });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('applyPersistedChain — a timed-out load is not a missing plugin', () => {
  test('RPC timed out but the engine loaded it late: waits for the read-back, THEN applies the saved state', async () => {
    const { applyPersistedChain } = loadService();
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce(TIMEOUT('masterMonitor.loadFx'));
    // The engine is still busy instantiating VSX for the first read-back…
    mockEngine.listMasterMonitorFx
      .mockResolvedValueOnce(TIMEOUT('masterMonitor.listFx'))
      // …then answers: VSX landed at index 0.
      .mockResolvedValueOnce({ ok: true, data: { available: true, fx: [live(0, VSX)] } });

    const result = await applyPersistedChain(FAST);

    expect(mockEngine.setMasterMonitorFxState).toHaveBeenCalledWith(0, VSX.state);
    expect(result.restored).toBe(1);
    expect(result.missing).toEqual([]);
    // Loaded exactly once: the timeout is never answered with a second load.
    expect(mockEngine.loadMasterMonitorFx).toHaveBeenCalledTimes(1);
  });

  test('an answered read-back without the plugin means the load truly failed', async () => {
    const { applyPersistedChain } = loadService();
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce({ ok: false, error: 'Plugin not found: VSX' });

    const result = await applyPersistedChain(FAST);

    expect(result.missing).toEqual(['VSX']);
    expect(mockEngine.setMasterMonitorFxState).not.toHaveBeenCalled();
  });

  test('only an EMPTY engine chain rehydrates — a populated chain is left alone', async () => {
    const { applyPersistedChain } = loadService();
    mockEngine.getMasterMonitorStatus.mockResolvedValueOnce({
      ok: true,
      data: { available: true, fxCount: 1, latencySamples: 0 },
    });

    const result = await applyPersistedChain(FAST);

    expect(result.available).toBe(true);
    expect(mockEngine.clearMasterMonitorFx).not.toHaveBeenCalled();
    expect(mockEngine.loadMasterMonitorFx).not.toHaveBeenCalled();
  });

  test('concurrent callers share ONE restore (never a double load)', async () => {
    const { applyPersistedChain } = loadService();
    let release: (value: Reply<{ index: number }>) => void = () => undefined;
    mockEngine.loadMasterMonitorFx.mockImplementationOnce(
      () => new Promise<Reply<{ index: number }>>((resolve) => { release = resolve; })
    );

    const first = applyPersistedChain(FAST);
    const second = applyPersistedChain(FAST);
    await flushAsync();
    release({ ok: true, data: { index: 0 } });
    await Promise.all([first, second]);

    expect(mockEngine.clearMasterMonitorFx).toHaveBeenCalledTimes(1);
    expect(mockEngine.loadMasterMonitorFx).toHaveBeenCalledTimes(1);
  });

  test('engine never answers within the read-back window: the restore stops instead of queueing more loads', async () => {
    const { applyPersistedChain } = loadService();
    storeData.set('masterMonitorChain', { version: 1, fx: [VSX, SOUNDID] });
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce(TIMEOUT('masterMonitor.loadFx'));
    mockEngine.listMasterMonitorFx.mockResolvedValue(TIMEOUT('masterMonitor.listFx'));

    const result = await applyPersistedChain({ readbackPollMs: 0, readbackDeadlineMs: 0 });

    expect(mockEngine.loadMasterMonitorFx).toHaveBeenCalledTimes(1);
    expect(result.missing).toEqual(['VSX', 'SoundID']);
    expect(mockEngine.setMasterMonitorFxState).not.toHaveBeenCalled();
  });
});

describe('captureChainToStore — never overwrite a saved slot with what the restore failed to land', () => {
  test('a truly failed load keeps its persisted slot AND state through a drawer-close capture', async () => {
    const { applyPersistedChain, captureChainToStore } = loadService();
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce({ ok: false, error: 'Plugin not found: VSX' });
    await applyPersistedChain(FAST);

    // Drawer closes: the engine chain is empty.
    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { available: true, fx: [] } });
    await captureChainToStore();

    expect(persisted().fx).toEqual([VSX]);
  });

  test('a real user mutation retires a slot that could not be restored', async () => {
    const { applyPersistedChain, captureChainToStore } = loadService();
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce({ ok: false, error: 'Plugin not found: VSX' });
    await applyPersistedChain(FAST);

    // The user adds SoundID from the drawer.
    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({
      ok: true,
      data: { available: true, fx: [live(0, SOUNDID)] },
    });
    mockEngine.getMasterMonitorFxState.mockResolvedValueOnce({ ok: true, data: { state: 'S-LIVE' } });
    await captureChainToStore({ mutation: { op: 'load', index: 0 } });

    expect(persisted().fx).toEqual([{ ...SOUNDID, state: 'S-LIVE' }]);
  });

  test('saved state that could not be applied is never overwritten by the live defaults', async () => {
    const { applyPersistedChain, captureChainToStore } = loadService();
    mockEngine.setMasterMonitorFxState.mockResolvedValueOnce(TIMEOUT('masterMonitor.setFxState'));
    await applyPersistedChain(FAST);

    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { available: true, fx: [live(0, VSX)] } });
    mockEngine.getMasterMonitorFxState.mockResolvedValue({ ok: true, data: { state: 'VSX-DEFAULTS' } });
    await captureChainToStore();

    expect(persisted().fx).toEqual([VSX]);
  });

  test('that protection follows VSX when the user inserts another FX in front of it', async () => {
    const { applyPersistedChain, captureChainToStore } = loadService();
    mockEngine.setMasterMonitorFxState.mockResolvedValueOnce({ ok: true, data: { success: false } });
    await applyPersistedChain(FAST);

    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({
      ok: true,
      data: { available: true, fx: [live(0, SOUNDID), live(1, VSX)] },
    });
    mockEngine.getMasterMonitorFxState.mockImplementation(async (index: number) => ({
      ok: true,
      data: { state: index === 0 ? 'S-LIVE' : 'VSX-DEFAULTS' },
    }));
    await captureChainToStore({ mutation: { op: 'load', index: 0 } });

    expect(persisted().fx).toEqual([{ ...SOUNDID, state: 'S-LIVE' }, VSX]);
  });

  test('a capture during an in-flight restore waits for it instead of persisting a partial chain', async () => {
    const { applyPersistedChain, captureChainToStore } = loadService();
    let release: (value: Reply<{ index: number }>) => void = () => undefined;
    mockEngine.loadMasterMonitorFx.mockImplementationOnce(
      () => new Promise<Reply<{ index: number }>>((resolve) => { release = resolve; })
    );
    let restoreDone = false;
    mockEngine.listMasterMonitorFx.mockImplementation(async () => ({
      ok: true,
      data: { available: true, fx: restoreDone ? [live(0, VSX)] : [] },
    }));
    mockEngine.getMasterMonitorFxState.mockResolvedValue({ ok: true, data: { state: VSX.state ?? '' } });

    const restore = applyPersistedChain(FAST);
    await flushAsync();
    const capture = captureChainToStore();
    await flushAsync();
    restoreDone = true;
    release({ ok: true, data: { index: 0 } });
    await Promise.all([restore, capture]);

    expect(writes().some((chain: PersistedMasterMonitorChain) => chain.fx.length === 0)).toBe(false);
    expect(persisted().fx).toEqual([VSX]);
  });

  test('a capture that cannot read a slot’s state leaves the store untouched', async () => {
    const { captureChainToStore } = loadService();
    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { available: true, fx: [live(0, VSX)] } });
    mockEngine.getMasterMonitorFxState.mockResolvedValueOnce(TIMEOUT('masterMonitor.getFxState'));

    await captureChainToStore();

    expect(writes()).toEqual([]);
    expect(persisted().fx).toEqual([VSX]);
  });

  test('an unconfirmed load that landed later keeps its saved state; the slots after it stay persisted', async () => {
    const { applyPersistedChain, captureChainToStore } = loadService();
    storeData.set('masterMonitorChain', { version: 1, fx: [VSX, SOUNDID] });
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce(TIMEOUT('masterMonitor.loadFx'));
    mockEngine.listMasterMonitorFx.mockResolvedValue(TIMEOUT('masterMonitor.listFx'));
    await applyPersistedChain({ readbackPollMs: 0, readbackDeadlineMs: 0 });

    // Still wedged: nothing is written.
    await captureChainToStore();
    expect(writes()).toEqual([]);

    // The engine recovers; VSX had landed at its defaults.
    mockEngine.listMasterMonitorFx.mockResolvedValue({ ok: true, data: { available: true, fx: [live(0, VSX)] } });
    mockEngine.getMasterMonitorFxState.mockResolvedValue({ ok: true, data: { state: 'VSX-DEFAULTS' } });
    await captureChainToStore();

    expect(persisted().fx).toEqual([VSX, SOUNDID]);
  });
});
