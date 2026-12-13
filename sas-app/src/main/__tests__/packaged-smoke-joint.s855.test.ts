/** @jest-environment node */
import * as fs from 'fs';
import { EventEmitter } from 'events';
import { smokeFixture } from './smoke-contract-fixture';
import { readSmokeContract } from '../packaged-smoke-contract';
import { runPackagedSmoke } from '../packaged-smoke-runtime';
import type { SmokeApiIntegration } from '../packaged-smoke-api';
import type { SmokeContract } from '../packaged-smoke-contract';
import { SmokeJointModel, jointTransport } from './smoke-joint-fixture';

// Real adapter choreography only; never invoke run(), launch(), or authenticatedClient().
const adapter: { syntheticProof(input: { call(action: string, params: Record<string, unknown>): Promise<unknown>; contract: SmokeContract }): Promise<unknown> } = require('../../../scripts/release-headless-smoke');
let mockIntegration: SmokeApiIntegration;
let mockModel: SmokeJointModel;
let mockOwnership = true;

const mockEvents: string[] = [];
const mockExit = jest.fn();
const mockSetPath = jest.fn((...args: unknown[]) => { void args; mockEvents.push('path'); });
const mockLease = Object.assign(jest.fn(() => { if (!mockOwnership) throw new Error('Owned lease lost'); }), { dispose: jest.fn() });
const mockChild = new EventEmitter();
const mockStop = jest.fn(async () => undefined);
const mockOwnedServers = jest.fn(async () => undefined);
const mockApiStart = jest.fn();
const mockRegister = jest.fn();
const mockSettings = jest.fn(() => { mockEvents.push('settings'); });
const mockManager = { start: jest.fn(async () => ({ status: 'running', pid: 1235 })), verifyOwnedSmokeCore: jest.fn(async () => undefined), stopOwnedStartupChild: jest.fn(async () => undefined) };
jest.mock('electron', () => ({ app: { isPackaged: true, setPath: (...args: unknown[]) => mockSetPath(...args), exit: (code: number) => mockExit(code), on: jest.fn(), whenReady: async () => undefined } }));
jest.mock('../config-store', () => ({ initializeSettingsStore: () => mockSettings() }));
jest.mock('../services/core-document-runtime', () => ({ activeCoreDocument: () => mockModel.current ? { state: { path: mockModel.current.path }, doc: { project: {} } } : null }));
jest.mock('../services/core-document', () => ({ coreScenes: () => (mockModel.current?.sceneIds ?? []).map(id => ({ scene: { id } })) }));
jest.mock('../services/packaged-smoke-lifecycle', () => ({
  PackagedSmokeLifecycle: class { constructor(_layout: unknown, _io: unknown, _timeout: number, assertRpc: (method: string, params: Record<string, unknown>) => void) { mockModel.admission = { assertRpc }; } start = async (): Promise<unknown> => ({ process: mockChild, identity: 'owned' }); stop = mockStop; },
  installSmokeLifecycle: () => jest.fn(), captureSmokeLease: () => mockLease,
}));
jest.mock('../services/packaged-smoke-owned-launch', () => ({ ownedSmokeLaunchIO: () => ({}), waitForOwnedSmokeServers: () => mockOwnedServers() }));
jest.mock('../services/audio-engine-manager', () => ({ getAudioEngineManager: () => mockManager }));
jest.mock('../services/core-project-session', () => ({ defaultCoreProjectSessionDeps: () => ({}), setCoreProjectSessionDeps: jest.fn() }));
jest.mock('../services/rust-core-startup', () => ({ wireRustCoreStartup: jest.fn(async () => undefined) }));
jest.mock('../tools/register-all-tools', () => ({ registerAllTools: () => mockRegister() }));
jest.mock('../api-server', () => ({ SASApiServer: class { constructor(integration: SmokeApiIntegration) { mockIntegration = integration; } start = mockApiStart; stop = jest.fn(); } }));
jest.mock('../mcp-server', () => ({ SasMcpServer: class { start = async (): Promise<void> => undefined; stop = mockStop; } }));
let f: ReturnType<typeof smokeFixture>;
beforeEach(() => { jest.clearAllMocks(); mockEvents.length = 0; mockChild.removeAllListeners(); f = smokeFixture(); mockModel = new SmokeJointModel(f.contract); mockOwnership = true; });
afterEach(() => { f.dispose(); });

async function settleCleanup(): Promise<void> {
  // Drain promise-based owned teardown; no native timer/port polling.
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

test('actual adapter sequence crosses runtime-installed auth and admission through switch/close/reopen', async () => {
  await runPackagedSmoke(readSmokeContract(f.env, f.identity));
  expect(fs.existsSync(f.contract.ack)).toBe(true);
  const transport = jointTransport(mockIntegration, mockModel);
  transport.authenticate();
  await adapter.syntheticProof({ call: transport.call, contract: f.contract });
  expect(mockModel.actions.filter(action => action === 'create_project')).toHaveLength(2);
  expect(mockModel.actions.filter(action => action === 'sas_project_notes_read')).toHaveLength(3);
  expect(mockModel.actions.filter(action => action === 'get_musical_context')).toHaveLength(3);
  expect(mockModel.actions.filter(action => action === 'project_switch')).toHaveLength(1);
  expect(mockModel.actions.filter(action => action === 'project_open')).toHaveLength(1);
  expect(mockModel.actions.filter(action => action === 'project_close')).toHaveLength(2);
  expect(mockModel.documents.size).toBe(2);
  expect(mockModel.current).toBeNull();
  expect(mockModel.rpc).toContain('journal.put');
  expect(mockModel.rpc).toContain('intent.submit');
  // Real authenticated socket close must initiate owned cleanup, not leave services alive.
  transport.socket.emit('close');
  await settleCleanup();
  expect(mockManager.stopOwnedStartupChild).toHaveBeenCalledTimes(1);
  expect(mockExit).toHaveBeenCalledWith(1);
  transport.socket.destroy();
});

test.each(['bad-mac', 'lost-lease', 'unadmitted-tool'])('%s after auth permits no dispatch and cleans up once', async failure => {
  await runPackagedSmoke(readSmokeContract(f.env, f.identity));
  const transport = jointTransport(mockIntegration, mockModel);
  transport.authenticate();
  if (failure === 'bad-mac') transport.tamper.mac = true;
  if (failure === 'lost-lease') mockOwnership = false;
  const action = failure === 'unadmitted-tool' ? 'plugin_scan' : 'create_project';
  await expect(transport.call(action, { name: `Release-${f.contract.nonce.slice(0, 12)}` })).rejects.toThrow('refused dispatch');
  await expect(transport.call(action, {})).rejects.toThrow('refused dispatch');
  await settleCleanup();
  expect(mockModel.actions).toEqual([]);
  expect(mockManager.stopOwnedStartupChild).toHaveBeenCalledTimes(1);
  expect(mockExit).toHaveBeenCalledTimes(1);
  transport.socket.destroy();
});

test('lease revoked during listener verification produces no ACK and still attempts every owned cleanup', async () => {
  mockOwnedServers.mockImplementationOnce(async () => { mockOwnership = false; });
  mockManager.stopOwnedStartupChild.mockRejectedValueOnce(new Error('owned cleanup failed'));
  await runPackagedSmoke(readSmokeContract(f.env, f.identity));
  expect(fs.existsSync(f.contract.ack)).toBe(false);
  expect(mockManager.stopOwnedStartupChild).toHaveBeenCalledTimes(1);
  expect(mockStop).toHaveBeenCalledTimes(2); // MCP and lifecycle, despite manager cleanup failure
  expect(mockLease.dispose).toHaveBeenCalledTimes(1);
  expect(mockExit).toHaveBeenCalledWith(1);
});

