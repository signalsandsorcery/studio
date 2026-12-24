/** @jest-environment node */
import * as fs from 'fs';
import { EventEmitter } from 'events';
import { smokeFixture } from './smoke-contract-fixture';
import { readSmokeContract } from '../packaged-smoke-contract';
import { runPackagedSmoke } from '../packaged-smoke-runtime';
import { notOnWindows } from '../../test/helpers/not-on-windows';

const itOnMac = notOnWindows('the packaged smoke is a macOS tool');

const mockEvents: string[] = [];
const mockExit = jest.fn();
const mockSetPath = jest.fn((...args: unknown[]) => { void args; mockEvents.push('path'); });
const mockLease = Object.assign(jest.fn(), { dispose: jest.fn() });
const mockChild = new EventEmitter();
const mockStop = jest.fn(async () => undefined);
const mockOwnedServers = jest.fn(async () => undefined);
const mockApiStart = jest.fn();
const mockProof = { challenge: jest.fn(), authorize: jest.fn(), revoke: jest.fn() };
const mockMakeProof = jest.fn((...args: unknown[]) => { void args; return mockProof; });
const mockRegister = jest.fn();
const mockSettings = jest.fn(() => { mockEvents.push('settings'); });
const mockManager = { start: jest.fn(async () => ({ status: 'running', pid: 1235 })), verifyOwnedSmokeCore: jest.fn(async () => undefined), stopOwnedStartupChild: jest.fn(async () => undefined) };
jest.mock('electron', () => ({ app: { isPackaged: true, setPath: (...args: unknown[]) => mockSetPath(...args), exit: (code: number) => mockExit(code), on: jest.fn(), whenReady: async () => undefined } }));
jest.mock('../config-store', () => ({ initializeSettingsStore: () => mockSettings() }));
jest.mock('../services/core-document-runtime', () => ({ activeCoreDocument: () => null }));
jest.mock('../services/core-document', () => ({ coreScenes: () => [] }));
jest.mock('../services/packaged-smoke-lifecycle', () => ({
  PackagedSmokeLifecycle: class { start = async (): Promise<unknown> => ({ process: mockChild, identity: 'owned' }); stop = mockStop; },
  installSmokeLifecycle: () => jest.fn(), captureSmokeLease: () => mockLease,
}));
jest.mock('../services/packaged-smoke-owned-launch', () => ({ ownedSmokeLaunchIO: () => ({}), waitForOwnedSmokeServers: () => mockOwnedServers() }));
jest.mock('../services/audio-engine-manager', () => ({ getAudioEngineManager: () => mockManager }));
jest.mock('../packaged-smoke-proof-session', () => ({ createSmokeProofSession: (...args: unknown[]) => mockMakeProof(...args) }));
jest.mock('../services/core-project-session', () => ({ defaultCoreProjectSessionDeps: () => ({}), setCoreProjectSessionDeps: jest.fn() }));
jest.mock('../services/rust-core-startup', () => ({ wireRustCoreStartup: jest.fn(async () => undefined) }));
jest.mock('../tools/register-all-tools', () => ({ registerAllTools: () => mockRegister() }));
jest.mock('../api-server', () => ({ SASApiServer: class { start = mockApiStart; stop = jest.fn(); } }));
jest.mock('../mcp-server', () => ({ SasMcpServer: class { start = async (): Promise<void> => undefined; stop = mockStop; } }));
let f: ReturnType<typeof smokeFixture>;
beforeEach(() => { jest.clearAllMocks(); mockEvents.length = 0; mockChild.removeAllListeners(); f = smokeFixture(); });
afterEach(() => { f.dispose(); });

itOnMac('sets paths before settings, runs real orchestration, binds owned servers before secret-free ACK', async () => {
  await runPackagedSmoke(readSmokeContract(f.env, f.identity));
  expect(mockEvents.slice(0, 6)).toEqual(Array(6).fill('path'));
  expect(mockEvents[6]).toBe('settings');
  expect(mockManager.verifyOwnedSmokeCore).toHaveBeenCalledTimes(1);
  expect(mockRegister).toHaveBeenCalledTimes(1);
  expect(mockApiStart).toHaveBeenCalledTimes(1);
  expect(mockOwnedServers).toHaveBeenCalledTimes(1);
  const text = fs.readFileSync(f.contract.ack, 'utf8');
  expect(text).not.toContain(f.contract.auth.key);
  expect(JSON.parse(text).metadataHelper).toEqual(f.contract.metadataHelper);
  expect(JSON.parse(text)).toMatchObject({ status: 'ready', corePid: 1235, engine: { kind: 'core', selection: 'default' } });
  expect(mockExit).not.toHaveBeenCalled();
});

itOnMac('listener ownership failure writes no ACK and invokes owned cleanup with unsuccessful exit', async () => {
  mockOwnedServers.mockRejectedValueOnce(new Error('foreign listener'));
  await runPackagedSmoke(readSmokeContract(f.env, f.identity));
  expect(fs.existsSync(f.contract.ack)).toBe(false);
  expect(mockExit).toHaveBeenCalledWith(1);
  expect(mockManager.stopOwnedStartupChild).toHaveBeenCalledTimes(1);
  expect(mockProof.revoke).toHaveBeenCalledTimes(1);
});

itOnMac('identity failure prevents later API start and acknowledgement', async () => {
  mockManager.verifyOwnedSmokeCore.mockImplementationOnce(async () => { throw new Error('identity failed'); });
  await runPackagedSmoke(readSmokeContract(f.env, f.identity));
  expect(mockApiStart).not.toHaveBeenCalled();
  expect(fs.existsSync(f.contract.ack)).toBe(false);
  expect(mockExit).toHaveBeenCalledWith(1);
});

itOnMac('core exit before deferred API import completes prevents dispatch server and ACK', async () => {
  mockRegister.mockImplementationOnce(() => { mockChild.emit('exit'); });
  await runPackagedSmoke(readSmokeContract(f.env, f.identity));
  expect(mockApiStart).not.toHaveBeenCalled();
  expect(fs.existsSync(f.contract.ack)).toBe(false);
  expect(mockExit).toHaveBeenCalledWith(1);
});
