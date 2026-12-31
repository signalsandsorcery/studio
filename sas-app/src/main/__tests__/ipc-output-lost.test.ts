/** The one line that starts the return to the system default: the engine's word that its output is lost reaches it. */
import { BrowserWindow } from 'electron';
import { setupIPC } from '../ipc';
import { ConnectionManager } from '../connection-manager';

type EngineEvent = { eventName: string; params?: Record<string, unknown> };
const mockListeners: Array<(event: EngineEvent) => void> = [];
const mockOnLost = jest.fn(async (_reason?: unknown) => true);
const mockOnDefaultChanged = jest.fn(async (_follow: () => void) => undefined);

jest.mock('../services/output-loss-follow', () => ({ outputLossFollow: () => ({ onLost: mockOnLost, onDefaultChanged: mockOnDefaultChanged }) }));
jest.mock('../services/analytics', () => new Proxy({}, { get: () => jest.fn() }));
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), on: jest.fn(), removeHandler: jest.fn() },
  BrowserWindow: jest.fn(),
  shell: { openExternal: jest.fn() },
  app: { getPath: jest.fn(() => '/mock/path'), isPackaged: false },
  dialog: {},
}));
jest.mock('../index', () => ({ store: { get: jest.fn(), set: jest.fn(), delete: jest.fn(), clear: jest.fn(), store: {}, onDidChange: jest.fn() } }));
jest.mock('../config-store', () => jest.requireMock('../index'));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({ on: jest.fn(), off: jest.fn(), isConnected: () => false })),
  onSharedEngineEvent: (listener: (event: EngineEvent) => void) => void mockListeners.push(listener),
  EngineClient: jest.fn(),
}));
jest.mock('../connection-manager');
jest.mock('../auth/clerk-oauth', () => ({ startOAuthFlow: jest.fn() }));
jest.mock('../auth/token-storage', () => ({ storeToken: jest.fn(), getToken: jest.fn(), clearToken: jest.fn(), hasToken: jest.fn() }));
jest.mock('../services/engine-health-monitor', () => ({ getEngineHealthMonitor: () => ({ startPolling: jest.fn() }) }));

const settle = () => new Promise((done) => setTimeout(done, 50));

it('a lost output starts one try to go on; no other word from the engine does', async () => {
  const send = jest.fn();
  setupIPC({ isDestroyed: () => false, webContents: { send, on: jest.fn() }, on: jest.fn() } as unknown as BrowserWindow, new ConnectionManager());
  const tell = (event: EngineEvent) => mockListeners.forEach((listener) => listener(event));

  for (const kind of ['deviceRefused', 'recordingRecovered', 'memoryLow']) tell({ eventName: 'projectNotice', params: { kind } });
  tell({ eventName: 'audioDevicesChanged', params: { kind: 'deviceLost', devices: [] } });
  await settle();
  expect(mockOnLost).not.toHaveBeenCalled();

  tell({ eventName: 'projectNotice', params: { kind: 'deviceLost', device: 'Speakers', reason: 'died' } });
  await settle();
  expect(mockOnLost.mock.calls).toEqual([['died']]);

  // The window hears of a moved default only through the same place.
  const channel = 'engine:systemDefaultDeviceChanged';
  tell({ eventName: 'systemDefaultDeviceChanged', params: { deviceName: 'Speakers', isCurrent: false } });
  await settle();
  expect(send).not.toHaveBeenCalledWith(channel, expect.anything());
  mockOnDefaultChanged.mock.calls[0][0]();
  expect(send).toHaveBeenCalledWith(channel, { deviceName: 'Speakers', isCurrent: false });
});
