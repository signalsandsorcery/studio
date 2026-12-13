/**
 * masterMonitor:* IPC replies (S-043).
 *
 * 1. A FAILED probe is not an answer. When the engine is unreachable or the
 *    RPC times out, getStatus/listFx reply `available:false` for shape
 *    compatibility, but flag `retryable: true` so the strip re-probes instead
 *    of latching hidden. The engine's own "no chain" answer carries no flag.
 * 2. Every chain mutation tells the capture WHICH mutation happened, so a slot
 *    whose saved state never landed keeps it through index shifts, and a slot
 *    that could not be restored is retired only by a real user mutation.
 */

let mockMonitorKind: 'spy' | 'core' = 'spy';
let mockMonitorIdentity: object = {};
const mockSettings = new Map<string, unknown>();
jest.mock('../../index', () => ({ store: { get: (key: string) => mockSettings.get(key), set: (key: string, value: unknown) => mockSettings.set(key, value) } }));
jest.mock('../../services/audio-engine-manager', () => ({ getAudioEngineManager: () => ({ getProfile: () => ({ kind: mockMonitorKind }), getIdentity: () => mockMonitorIdentity }) }));
const ipcHandlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      ipcHandlers.set(channel, handler);
    }),
    removeHandler: jest.fn(),
    on: jest.fn(),
  },
}));

type Reply<T> = { ok: boolean; data?: T; error?: string; errorCode?: string };

const mockEngine = {
  getMasterMonitorStatus: jest.fn<Promise<Reply<{ available: boolean; fxCount: number; latencySamples: number }>>, []>(),
  listMasterMonitorFx: jest.fn<Promise<Reply<{ available: boolean; fx: unknown[] }>>, []>(),
  loadMasterMonitorFx: jest.fn<Promise<Reply<{ index: number }>>, [string, number | undefined]>(),
  removeMasterMonitorFx: jest.fn<Promise<Reply<{ success: boolean }>>, [number]>(),
  moveMasterMonitorFx: jest.fn<Promise<Reply<{ success: boolean }>>, [number, number]>(),
  setMasterMonitorFxEnabled: jest.fn<Promise<Reply<{ success: boolean }>>, [number, boolean]>(),
};

const mockGetEngine = jest.fn(async () => mockEngine);
jest.mock('../engine-access', () => ({
  getEngineForTransport: () => mockGetEngine(),
}));

const mockCapture = jest.fn(async (_options?: unknown) => undefined);
jest.mock('../../services/master-monitor-service', () => {
  const actual = jest.requireActual<typeof import('../../services/master-monitor-service')>('../../services/master-monitor-service');
  return { ...actual, applyPersistedChain: jest.fn(), syncMonitorChannels: jest.fn(), captureChainToStore: async (options?: Parameters<typeof actual.captureChainToStore>[0]) => {
    await mockCapture(options);
    if (mockMonitorKind === 'core') await actual.captureChainToStore(options);
  } };
});

jest.mock('../../services/plugin-scan-cache', () => ({
  pluginScanCache: { getAvailableFx: jest.fn(async () => []), refresh: jest.fn() },
}));

import { CAPABILITY_METHODS, capabilitiesFromMethods, setEngineCapabilities, resetEngineCapabilities } from '../../services/engine-capabilities';
import { registerMasterMonitorHandlers } from '../master-monitor';

const invoke = async (channel: string, payload?: unknown): Promise<unknown> => {
  const handler = ipcHandlers.get(channel);
  if (!handler) throw new Error(`no handler for ${channel}`);
  return handler({}, payload);
};

beforeAll(() => {
  registerMasterMonitorHandlers();
});

beforeEach(() => {
  jest.clearAllMocks(); mockSettings.clear(); mockMonitorKind = 'spy'; mockMonitorIdentity = {}; resetEngineCapabilities();
  // S-591A: the engine is always the core, so every session is a core session (identity + a system.methods inventory with
  // the monitor chain). `mockMonitorKind` now only says whether the real capture runs ('core') or only the spy.
  setEngineCapabilities(capabilitiesFromMethods({ methods: [...CAPABILITY_METHODS.masterMonitor] })!, mockMonitorIdentity);
  mockGetEngine.mockImplementation(async () => mockEngine);
});

describe('probe replies distinguish a failed probe from the engine’s answer', () => {
  test('engine unreachable → getStatus is retryable, not a verdict', async () => {
    mockGetEngine.mockRejectedValueOnce(new Error('Not connected to the audio engine'));

    const reply = await invoke('masterMonitor:getStatus');

    expect(reply).toMatchObject({ available: false, retryable: true });
  });

  test('RPC timeout → getStatus is retryable', async () => {
    mockEngine.getMasterMonitorStatus.mockResolvedValueOnce({
      ok: false,
      error: 'Request timeout: masterMonitor.getStatus',
      errorCode: 'RPC_TIMEOUT',
    });

    expect(await invoke('masterMonitor:getStatus')).toMatchObject({ available: false, retryable: true });
  });

  test('the engine’s own "no chain" answer is final (no retryable flag)', async () => {
    mockEngine.getMasterMonitorStatus.mockResolvedValueOnce({
      ok: true,
      data: { available: false, fxCount: 0, latencySamples: 0 },
    });

    const reply = (await invoke('masterMonitor:getStatus')) as Record<string, unknown>;

    expect(reply.available).toBe(false);
    expect(reply.retryable).toBeUndefined();
  });

  test('a timed-out listFx is retryable (the strip must not hide on it)', async () => {
    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({
      ok: false,
      error: 'Request timeout: masterMonitor.listFx',
      errorCode: 'RPC_TIMEOUT',
    });

    expect(await invoke('masterMonitor:listFx')).toMatchObject({ available: false, fx: [], retryable: true });
  });
});

describe('mutations tell the capture what changed', () => {
  test('loadFx reports the engine’s insert index', async () => {
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { index: 2 } });

    await invoke('masterMonitor:loadFx', { pluginId: 'VST3-SoundID' });

    expect(mockCapture).toHaveBeenCalledWith({ mutation: { op: 'load', index: 2 } });
  });

  test('removeFx', async () => {
    mockEngine.removeMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { success: true } });

    await invoke('masterMonitor:removeFx', { index: 1 });

    expect(mockCapture).toHaveBeenCalledWith({ mutation: { op: 'remove', index: 1 } });
  });

  test('moveFx', async () => {
    mockEngine.moveMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { success: true } });

    await invoke('masterMonitor:moveFx', { fromIndex: 0, toIndex: 2 });

    expect(mockCapture).toHaveBeenCalledWith({ mutation: { op: 'move', fromIndex: 0, toIndex: 2 } });
  });

  test('setFxEnabled', async () => {
    mockEngine.setMasterMonitorFxEnabled.mockResolvedValueOnce({ ok: true, data: { success: true } });

    await invoke('masterMonitor:setFxEnabled', { index: 0, enabled: false });

    expect(mockCapture).toHaveBeenCalledWith({ mutation: { op: 'enable', index: 0 } });
  });

  test('drawer close (captureState) is a snapshot, not a mutation', async () => {
    await invoke('masterMonitor:captureState');

    expect(mockCapture).toHaveBeenCalledWith(undefined);
  });

  test('a failed load captures nothing', async () => {
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce({ ok: false, error: 'Plugin not found: X' });

    await invoke('masterMonitor:loadFx', { pluginId: 'X' });

    expect(mockCapture).not.toHaveBeenCalled();
  });
});


function coreMonitorSession(): void {
  mockMonitorKind = 'core'; mockMonitorIdentity = {};
  setEngineCapabilities(capabilitiesFromMethods({ methods: [...CAPABILITY_METHODS.masterMonitor] })!, mockMonitorIdentity);
}
describe('S-653 IPC original-session and refusal persistence', () => {
  test('an unsupported IPC mutation protects a later captureState from overwriting saved settings', async () => {
    coreMonitorSession(); const saved = { version: 1, fx: [{ pluginId: 'synthetic:saved', state: 'keep' }] }; mockSettings.set('masterMonitorChain', saved);
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL_ERROR', error: 'MASTER_MONITOR_UNAVAILABLE' });
    expect(await invoke('masterMonitor:loadFx', { pluginId: 'synthetic:new' })).toMatchObject({ success: false });
    mockEngine.listMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { available: true, fx: [] } });
    await invoke('masterMonitor:captureState'); expect(mockSettings.get('masterMonitorChain')).toEqual(saved);
  });
  test('an IPC mutation cannot retarget after engine acquisition waits across a restart', async () => {
    coreMonitorSession(); let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => { release = r; }), started = new Promise<void>((r) => { entered = r; });
    mockGetEngine.mockImplementationOnce(async () => { entered(); await gate; return mockEngine; });
    const pending = invoke('masterMonitor:loadFx', { pluginId: 'synthetic:stale' }); await started; coreMonitorSession(); release();
    expect(await pending).toMatchObject({ success: false }); expect(mockEngine.loadMasterMonitorFx).not.toHaveBeenCalled(); expect(mockCapture).not.toHaveBeenCalled();
  });
  test('a mutation reply arriving after restart cannot recapture a new session', async () => {
    coreMonitorSession();
    mockEngine.loadMasterMonitorFx.mockImplementationOnce(async () => { coreMonitorSession(); return { ok: true, data: { index: 0 } }; });
    expect(await invoke('masterMonitor:loadFx', { pluginId: 'synthetic:old' })).toMatchObject({ success: false }); expect(mockCapture).not.toHaveBeenCalled();
  });
});
