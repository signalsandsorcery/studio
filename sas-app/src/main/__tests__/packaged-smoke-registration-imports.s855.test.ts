/** @jest-environment node */
/** Real registration/definitions; only external persistence, process and network IO are replaced. */
const mockGet = jest.fn();
const mockHas = jest.fn();
const mockStore = jest.fn(() => ({ get: mockGet, set: jest.fn(), delete: jest.fn(), has: mockHas }));
const mockForbiddenIO = jest.fn(() => { throw new Error('Unexpected external IO during registration'); });
jest.mock('electron-store', () => ({ __esModule: true, default: mockStore }));
jest.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => process.env.HOME, getAppPath: () => process.env.HOME,
    getVersion: () => '0.0.0-test', on: jest.fn(), once: jest.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  safeStorage: { isEncryptionAvailable: () => false },
  ipcMain: { on: jest.fn(), handle: jest.fn() }, shell: {}, dialog: {},
}));
jest.mock('child_process', () => ({ spawn: mockForbiddenIO, exec: mockForbiddenIO,
  execSync: mockForbiddenIO, execFile: mockForbiddenIO, execFileSync: mockForbiddenIO,
  spawnSync: mockForbiddenIO, fork: mockForbiddenIO }));
jest.mock('better-sqlite3', () => mockForbiddenIO);
jest.mock('undici', () => ({ fetch: mockForbiddenIO, Agent: jest.fn(() => ({ dispatch: mockForbiddenIO })) }));

const originalDisable = process.env.DISABLE_ANALYTICS;
const originalEnable = process.env.ENABLE_DEV_ANALYTICS;
const originalFetch = global.fetch;
beforeEach(() => {
  jest.resetModules();
  jest.clearAllMocks();
  mockGet.mockReset();
  mockHas.mockReset();
  (require('electron') as { app: { isPackaged: boolean } }).app.isPackaged = true;
  mockStore.mockReset().mockImplementation(() => ({ get: mockGet, set: jest.fn(), delete: jest.fn(), has: mockHas }));
  jest.useFakeTimers();
  process.env.DISABLE_ANALYTICS = 'true';
  global.fetch = mockForbiddenIO;
});
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  global.fetch = originalFetch;
  if (originalEnable === undefined) delete process.env.ENABLE_DEV_ANALYTICS;
  else process.env.ENABLE_DEV_ANALYTICS = originalEnable;
  if (originalDisable === undefined) delete process.env.DISABLE_ANALYTICS;
  else process.env.DISABLE_ANALYTICS = originalDisable;
});

test('actual imports and full registration construct no Store and retain existing definitions', () => {
  const { registerAllTools } = require('../tools/register-all-tools') as typeof import('../tools/register-all-tools');
  const { ToolRegistry } = require('../services/tool-registry') as typeof import('../services/tool-registry');
  expect(mockStore).not.toHaveBeenCalled();
  registerAllTools();
  const registry = ToolRegistry.getInstance();
  const { create_project } = require('../tools/project-tools') as typeof import('../tools/project-tools');
  const { scene_create } = require('../tools/scene-operations') as typeof import('../tools/scene-operations');
  for (const definition of [create_project, scene_create]) {
    expect(registry.get(definition.name)?.handler).toBe(definition.handler);
    expect(registry.get(definition.name)?.inputSchema).toEqual(definition.inputSchema);
  }
  for (const name of ['create_project', 'wait_for_job', 'scene_create', 'scene_activate', 'scene_get_all',
    'set_musical_context', 'get_musical_context', 'sas_project_notes_read', 'sas_project_notes_write',
    'project_switch', 'project_open', 'project_close']) {
    expect(registry.get(name)).toBeDefined();
  }
  expect(mockStore).not.toHaveBeenCalled();
  expect(mockForbiddenIO).not.toHaveBeenCalled();
});

const cases: Array<[string, () => () => unknown]> = [
  ['funnel', () => (require('../auth/funnel-id') as typeof import('../auth/funnel-id')).getFunnelId],
  ['token', () => (require('../auth/token-storage') as typeof import('../auth/token-storage')).hasToken],
  ['audio installer', () => {
    const { AudioToolInstallerService } = require('../services/audio-tool-installer') as typeof import('../services/audio-tool-installer');
    return () => AudioToolInstallerService.getInstallationStatus();
  }],
  ['stem installer', () => {
    const { StemSplitterInstallerService } = require('../services/stem-splitter-installer') as typeof import('../services/stem-splitter-installer');
    return () => StemSplitterInstallerService.getInstallationStatus();
  }],
  ['analytics', () => {
    const analytics = require('../services/analytics') as typeof import('../services/analytics');
    process.env.DISABLE_ANALYTICS = 'false';
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 204 });
    return () => analytics.trackSessionEnd();
  }],
];

test.each(cases)('%s defers construction until first use, reuses it and preserves Store errors', (_name, load) => {
  const use = load();
  expect(mockStore).not.toHaveBeenCalled();
  mockStore.mockImplementationOnce(() => { throw new Error('Store unavailable'); });
  expect(use).toThrow('Store unavailable');
  expect(mockStore).toHaveBeenCalledTimes(1);
  use();
  use();
  expect(mockStore).toHaveBeenCalledTimes(2);
  expect(mockStore.mock.calls.every(args => args.length === 0)).toBe(true);
});

test.each(['explicit', 'development'])('disabled analytics (%s) wrappers do not construct either Store or use network', mode => {
  if (mode === 'development') {
    delete process.env.DISABLE_ANALYTICS;
    delete process.env.ENABLE_DEV_ANALYTICS;
    (require('electron') as { app: { isPackaged: boolean } }).app.isPackaged = false;
  }
  const analytics = require('../services/analytics') as typeof import('../services/analytics');
  analytics.trackInstallIfFirstRun();
  analytics.trackSessionStart();
  analytics.trackAuthLoginStarted();
  analytics.trackAuthLoginSuccess();
  analytics.trackAuthLoginFailed('test');
  analytics.trackAuthLogout();
  analytics.trackAuthBrowserOpened();
  analytics.trackAuthCallbackReceived();
  analytics.trackAuthCallbackFailed('test');
  analytics.trackAuthTokenExchangeSuccess();
  analytics.trackAuthTokenExchangeFailed('test');
  analytics.trackAuthMeFetchSuccess();
  analytics.trackAuthMeFetchFailed('test');
  analytics.trackSignupGateShown();
  analytics.trackSignupBrowserAbandoned();
  analytics.trackSessionEnd();
  expect(mockStore).not.toHaveBeenCalled();
  expect(mockGet).not.toHaveBeenCalled();
  expect(mockForbiddenIO).not.toHaveBeenCalled();
});

// Operation failures retain the original store; they do not silently create a replacement.
test.each(cases)('%s propagates read failures without replacing its initialized Store', (_name, load) => {
  const use = load();
  use();
  const fail = (): never => { throw new Error('Store read failed'); };
  mockGet.mockImplementation(fail);
  mockHas.mockImplementation(fail);
  expect(use).toThrow('Store read failed');
  expect(mockStore).toHaveBeenCalledTimes(1);
  mockGet.mockReset();
  mockHas.mockReset();
  use();
  expect(mockStore).toHaveBeenCalledTimes(1);
});
