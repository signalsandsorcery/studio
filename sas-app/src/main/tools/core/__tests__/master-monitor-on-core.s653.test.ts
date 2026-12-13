/**
 * @jest-environment node
 *
 * S-653 (sas-engine-core ADR 0005 amendment, mgmt's ruling Q5 on #49) on a core project, headless: the core hosts the
 * master monitor chain in C++'s masterMonitor.* shapes, so master_monitor_inspect and master_monitor_set_fx run as-is
 * with the ledger reason 'engine-session' (they were refused as plugin-hosting before). Their legacy handlers bind
 * the project from the core document, send only masterMonitor.* and persist the chain to electron-store as on
 * The legacy engine; nothing reads the music DB.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

let mockIdentity: object = {};
const mockSaved = new Map<string, unknown>();
jest.mock('../../../index', () => ({ store: { get: (key: string) => mockSaved.get(key), set: (key: string, value: unknown) => mockSaved.set(key, value) } }));
jest.mock('../../../services/audio-engine-manager', () => ({ getAudioEngineManager: () => ({ getProfile: () => ({ kind: 'core' }), getIdentity: () => mockIdentity }) }));
jest.mock('../../../ipc-handlers/engine-access', () => ({ getEngineForTransport: async () => legacyEngine }));
let mockFx: Array<{ index: number; pluginId: string; name: string; enabled: boolean }> = [];
const legacyEngine = {
  getMasterMonitorStatus: jest.fn(async () => ({ ok: true, data: { available: true, fxCount: 0, latencySamples: 0 } })),
  listMasterMonitorFx: jest.fn(async () => ({ ok: true, data: { available: true, fx: mockFx } })),
  loadMasterMonitorFx: jest.fn(async (id: string, _index?: number) => { mockFx.push({ index: 0, pluginId: id, name: id, enabled: true }); return { ok: true, data: { index: 0 } }; }),
  getMasterMonitorFxState: jest.fn(async () => ({ ok: true, data: { state: 'synthetic-state' } })),
};

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => legacyEngine),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/plugin-scan-cache', () => ({
  pluginScanCache: { getAvailableFx: jest.fn(async () => []), refresh: jest.fn() },
}));
const mockCapture = jest.fn(async (_options?: unknown) => undefined);
jest.mock('../../../services/master-monitor-service', () => {
  const actual = jest.requireActual<typeof import('../../../services/master-monitor-service')>('../../../services/master-monitor-service');
  return { ...actual, captureChainToStore: async (options?: Parameters<typeof actual.captureChainToStore>[0]) => { await mockCapture(options); await actual.captureChainToStore(options); } };
});

import { capabilitiesFromMethods, CAPABILITY_METHODS, setEngineCapabilities, resetEngineCapabilities } from '../../../services/engine-capabilities';
import { getSharedEngine } from '../../../../audio-engine/engine-client';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { classifyToolForCore } from '../../tool-core-classification';
import { master_monitor_inspect, master_monitor_set_fx } from '../../master-monitor-tools';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';

const registry = ToolRegistry.getInstance();
const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> =>
  registry.execute(name, params, { provenance: 'user' });

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  mockIdentity = {}; mockFx = []; mockSaved.clear();
  setEngineCapabilities(capabilitiesFromMethods({ methods: [...CAPABILITY_METHODS.masterMonitor] })!, mockIdentity);
  registry.clear();
  registry.register(master_monitor_inspect);
  registry.register(master_monitor_set_fx);
  installFakeCore();
  legacyEngine.loadMasterMonitorFx.mockClear();
  legacyEngine.listMasterMonitorFx.mockClear();
  mockCapture.mockClear();
});

afterEach(() => {
  uninstallFakeCore(); resetEngineCapabilities();
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('runs the master monitor tools as engine-session on a core project', () => {
    for (const t of ['master_monitor_inspect', 'master_monitor_set_fx']) {
      expect(classifyToolForCore(t)).toEqual({ core: 'native', route: 'as-is', why: 'engine-session' });
    }
  });
});

describe('master_monitor_* on a core project', () => {
  it('lists the chain, loads an FX and persists it instead of refusing', async () => {
    const i = await run('master_monitor_inspect');
    expect(i.success).toBe(true);
    expect(legacyEngine.listMasterMonitorFx).toHaveBeenCalled();
    const a = await run('master_monitor_set_fx', { action: 'add', pluginId: 'VST3-SoundID' });
    expect(a.success).toBe(true);
    expect(legacyEngine.loadMasterMonitorFx).toHaveBeenCalledWith('VST3-SoundID', undefined);
    expect(mockCapture).toHaveBeenCalledWith({ mutation: { op: 'load', index: 0 } });
  });
});

it('an older core refuses mutations without altering a saved chain, through the real persistence service', async () => {
  const saved = { version: 1, fx: [{ pluginId: 'synthetic:saved', state: 'keep' }] }; mockSaved.set('masterMonitorChain', saved);
  setEngineCapabilities(capabilitiesFromMethods({ methods: [...CAPABILITY_METHODS.masterMonitor], early: [...CAPABILITY_METHODS.masterMonitor] })!, mockIdentity);
  const r = await run('master_monitor_set_fx', { action: 'add', pluginId: 'synthetic:new' });
  expect(r).toMatchObject({ success: false, error: 'master_monitor_unavailable' });
  expect(legacyEngine.loadMasterMonitorFx).not.toHaveBeenCalled(); expect(mockCapture).not.toHaveBeenCalled(); expect(mockSaved.get('masterMonitorChain')).toEqual(saved);
});
it('a core restart during engine acquisition cannot retarget a public mutation', async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>((r) => { release = r; }), started = new Promise<void>((r) => { entered = r; });
  jest.mocked(getSharedEngine).mockImplementationOnce(async () => { entered(); await gate; return legacyEngine as unknown as Awaited<ReturnType<typeof getSharedEngine>>; });
  const pending = run('master_monitor_set_fx', { action: 'add', pluginId: 'synthetic:stale' }); await started;
  mockIdentity = {}; setEngineCapabilities(capabilitiesFromMethods({ methods: [...CAPABILITY_METHODS.masterMonitor] })!, mockIdentity); release();
  expect((await pending).success).toBe(false); expect(legacyEngine.loadMasterMonitorFx).not.toHaveBeenCalled(); expect(mockCapture).not.toHaveBeenCalled();
});
