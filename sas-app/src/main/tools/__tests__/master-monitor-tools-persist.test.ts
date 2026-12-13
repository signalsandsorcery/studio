/**
 * master_monitor_set_fx persists with the mutation it made (S-043).
 *
 * The agent path is a real user mutation, like the drawer: the capture must
 * know which slot moved so a slot whose saved state the boot restore could not
 * apply keeps that state through the index shift.
 */

const mockEngine = {
  getMasterMonitorStatus: jest.fn(async () => ({
    ok: true,
    data: { available: true, fxCount: 1, latencySamples: 0 },
  })),
  loadMasterMonitorFx: jest.fn(async (_pluginId: string, _index?: number) => ({
    ok: true,
    data: { index: 0 },
  })),
  removeMasterMonitorFx: jest.fn(async (_index: number) => ({ ok: true, data: { success: true } })),
  moveMasterMonitorFx: jest.fn(async (_from: number, _to: number) => ({ ok: true, data: { success: true } })),
  setMasterMonitorFxEnabled: jest.fn(async (_index: number, _enabled: boolean) => ({
    ok: true,
    data: { success: true },
  })),
  listMasterMonitorFx: jest.fn(async () => ({ ok: true, data: { available: true, fx: [] } })),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: jest.fn(async () => ({ ok: true, value: { project: { id: 'p1' } } })),
}));

jest.mock('../../services/plugin-scan-cache', () => ({
  pluginScanCache: { getAvailableFx: jest.fn(async () => []), refresh: jest.fn() },
}));

const mockCapture = jest.fn(async (_options?: unknown) => undefined);
jest.mock('../../services/master-monitor-service', () => ({
  captureChainToStore: (options?: unknown) => mockCapture(options),
}));

// S-880 P10b: the core is the only engine; the monitor FX tool is admitted for a core session whose method inventory
// (system.methods) belongs to this engine start.
const mockEngineIdentity = {};
jest.mock('../../services/audio-engine-manager', () => ({
  getAudioEngineManager: () => ({ getProfile: () => ({ kind: 'core' }), getIdentity: () => mockEngineIdentity }),
}));

import { master_monitor_set_fx } from '../master-monitor-tools';
import { CAPABILITY_METHODS, capabilitiesFromMethods, setEngineCapabilities } from '../../services/engine-capabilities';

beforeEach(() => {
  jest.clearAllMocks();
  setEngineCapabilities(capabilitiesFromMethods({ methods: [...CAPABILITY_METHODS.masterMonitor], early: [] })!, mockEngineIdentity);
});

describe('master_monitor_set_fx → captureChainToStore({ mutation })', () => {
  test('add reports the engine’s insert index', async () => {
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce({ ok: true, data: { index: 1 } });

    const result = await master_monitor_set_fx.handler({ action: 'add', pluginId: 'VST3-SoundID', index: 1 });

    expect(result.success).toBe(true);
    expect(mockCapture).toHaveBeenCalledWith({ mutation: { op: 'load', index: 1 } });
  });

  test('remove', async () => {
    await master_monitor_set_fx.handler({ action: 'remove', index: 0 });
    expect(mockCapture).toHaveBeenCalledWith({ mutation: { op: 'remove', index: 0 } });
  });

  test('move', async () => {
    await master_monitor_set_fx.handler({ action: 'move', index: 0, toIndex: 1 });
    expect(mockCapture).toHaveBeenCalledWith({ mutation: { op: 'move', fromIndex: 0, toIndex: 1 } });
  });

  test('bypass', async () => {
    await master_monitor_set_fx.handler({ action: 'bypass', index: 0, enabled: false });
    expect(mockCapture).toHaveBeenCalledWith({ mutation: { op: 'enable', index: 0 } });
  });

  test('a failed add persists nothing', async () => {
    mockEngine.loadMasterMonitorFx.mockResolvedValueOnce({ ok: false, data: undefined } as never);

    const result = await master_monitor_set_fx.handler({ action: 'add', pluginId: 'nope' });

    expect(result.success).toBe(false);
    expect(mockCapture).not.toHaveBeenCalled();
  });
});
