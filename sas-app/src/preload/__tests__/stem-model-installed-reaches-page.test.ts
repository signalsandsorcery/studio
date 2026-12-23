/**
 * @jest-environment node
 *
 * Installing the stem model tells the page, so the Stems panel stops asking for it. The signal was sent under a name no
 * one listened to. This runs the whole way: the app's handler, its sender, the preload, the page's listener.
 */
import { EventEmitter } from 'events';

const channel = new EventEmitter();
const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
let page: { mutations: { onToolExecuted(cb: (data: { action: string }) => void): () => void } };

jest.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(name, fn) },
  dialog: {},
  shell: {},
  app: { getPath: () => '', getVersion: () => '0.0.0', isPackaged: false, on: jest.fn() },
  ipcRenderer: {
    on: (name: string, fn: (...args: unknown[]) => void) => channel.on(name, fn),
    removeListener: (name: string, fn: (...args: unknown[]) => void) => channel.removeListener(name, fn),
    invoke: jest.fn(async () => undefined),
    send: jest.fn(),
    sendSync: jest.fn(),
  },
  contextBridge: { exposeInMainWorld: (key: string, api: typeof page) => { if (key === 'electronAPI') page = api; } },
  webUtils: { getPathForFile: jest.fn() },
}));
jest.mock('../../main/surge-manager', () => ({ surgeManager: {} }));
jest.mock('../../main/services/analytics', () => ({ trackSurgeCheck: jest.fn(), trackPresetsInstall: jest.fn() }));

let installed: { state: string; source: string };
jest.mock('../../main/services/stem-splitter-installer', () => ({
  StemSplitterInstallerService: { installModel: async () => installed },
}));

it.each([
  ['installed', { state: 'ready', source: 'installed' }, ['setup:install-stem-model']],
  ['not installed', { state: 'failed', source: 'installed' }, []],
])('the page hears of a stem model that was %s', async (_name, status, heard) => {
  installed = status;
  const { registerSetupSystemHandlers } = await import('../../main/handlers/setup-system');
  const { broadcastMutationsTo } = await import('../../main/services/mutation-broadcaster');
  await import('../index');
  registerSetupSystemHandlers();
  broadcastMutationsTo(() => ({
    isDestroyed: () => false,
    webContents: { send: (name, data) => void channel.emit(name, {}, data) },
  }));
  const actions: string[] = [];
  const off = page.mutations.onToolExecuted((data) => actions.push(data.action));
  await handlers.get('setup:install-stem-model')!();
  off();
  expect(actions).toEqual(heard);
});
