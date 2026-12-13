/**
 * IPC-level contract for the project transition guard: while ONE project
 * open / create / bind is in flight, every other project-transition IPC
 * (`binding:openProject`, `binding:newProject`, `project:open`; S-591C removed
 * the legacy `binding:bindWithPath`) is refused with a structured `busy` envelope instead of
 * interleaving with it — and the slot is released on every settle path
 * (cancel, error, throw) so the next request proceeds.
 *
 * The in-flight transition is held open by parking the outgoing-project
 * save prompt (`promptSaveIfDirty`), which is the first await in each of the
 * user-facing handlers — so this exercises the real handler wiring without
 * simulating a full engine load.
 *
 * Mock scaffolding mirrors ipc-project-load-routing.test.ts (same setupIPC
 * registration path).
 */

import { ipcMain, BrowserWindow } from 'electron';
import { setupIPC } from '../ipc';
import { ConnectionManager } from '../connection-manager';
import { __resetProjectTransitionGuardForTesting } from '../services/project-transition-guard';

const mockStoreData: Record<string, unknown> = {};

jest.mock('../services/analytics', () => new Proxy({}, { get: () => jest.fn() }));

jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn(),
    removeHandler: jest.fn()
  },
  BrowserWindow: jest.fn(),
  shell: { openExternal: jest.fn() },
  app: {
    getPath: jest.fn(() => '/mock/path'),
    isPackaged: false
  },
  dialog: {
    showMessageBox: jest.fn(),
    showOpenDialog: jest.fn(),
    showSaveDialog: jest.fn()
  }
}));

jest.mock('../index', () => ({
  store: {
    get: jest.fn((key: string) => mockStoreData[key]),
    set: jest.fn((key: string, value: unknown) => { mockStoreData[key] = value; }),
    delete: jest.fn((key: string) => { delete mockStoreData[key]; }),
    clear: jest.fn(),
    store: {},
    onDidChange: jest.fn()
  }
}));
// The settings store moved to config-store (lazy init, D-660 WIP 9015d221); modules import it from there now.
jest.mock('../config-store', () => jest.requireMock('../index'));

jest.mock('../../audio-engine/engine-client', () => {
  const mockEngine = {
    projectLoad: jest.fn().mockResolvedValue({ ok: true, data: null }),
    projectSave: jest.fn().mockResolvedValue({ ok: true, data: null }),
    projectNew: jest.fn().mockResolvedValue({ ok: true, data: null }),
    applyAudioRoutingConfig: jest.fn().mockResolvedValue({ ok: true, data: null }),
    getTrackList: jest.fn().mockResolvedValue({ ok: true, data: [] }),
    getSceneList: jest.fn().mockResolvedValue({ ok: true, data: [] }),
    transportStop: jest.fn().mockResolvedValue({ ok: true }),
    deckStopAll: jest.fn().mockResolvedValue({ ok: true }),
    on: jest.fn(),
    off: jest.fn(),
    isConnected: jest.fn().mockReturnValue(true),
    getDeviceList: jest.fn().mockResolvedValue({ ok: true, data: [] }),
    connect: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockResolvedValue(undefined)
  };
  return {
    getSharedEngine: jest.fn().mockResolvedValue(mockEngine),
    onSharedEngineEvent: jest.fn(),
    EngineClient: jest.fn(),
    __mockEngine: mockEngine
  };
});

jest.mock('../connection-manager');

jest.mock('../auth/clerk-oauth', () => ({
  startOAuthFlow: jest.fn()
}));

jest.mock('../auth/token-storage', () => ({
  storeToken: jest.fn(),
  getToken: jest.fn(),
  clearToken: jest.fn(),
  hasToken: jest.fn()
}));

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getStrictBoundProject: jest.fn(),
    getBoundProject: jest.fn(),
    bindProject: jest.fn(),
    unbindProject: jest.fn(),
    getOrCreateProject: jest.fn(),
    deleteProject: jest.fn(),
  }
}));

// The outgoing-project save prompt is the first await of every user-facing
// project-transition handler — parking it holds a transition open.
const mockPromptSaveIfDirty = jest.fn();
// S-880 P10b: every New is a core project (newCoreProject); the guard's release is proven by the next New running.
jest.mock('../services/core-project-session', () => ({
  ...jest.requireActual<Record<string, unknown>>('../services/core-project-session'),
  newCoreProject: jest.fn(async () => ({ success: true, projectId: 'core:/m/Untitled.sasproject', projectPath: '/m/Untitled.sasproject', projectName: 'Untitled' })),
}));

jest.mock('../services/save-prompt-service', () => ({
  promptSaveIfDirty: (...args: unknown[]) => mockPromptSaveIfDirty(...args),
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface BusyEnvelope {
  success: false;
  busy: true;
  code: string;
  error: string;
  inProgress: { kind: string; label: string };
}

function expectBusy(result: unknown, inFlightKind: string): void {
  const env = result as BusyEnvelope;
  expect(env.success).toBe(false);
  expect(env.busy).toBe(true);
  expect(env.code).toBe('PROJECT_TRANSITION_IN_PROGRESS');
  expect(env.error).toMatch(/A project is still/);
  expect(env.inProgress.kind).toBe(inFlightKind);
}

type Handler = (...args: unknown[]) => Promise<unknown>;

/**
 * Wait until `mock` has been called `times` times. The handlers reach the save
 * prompt only after an `await import(...)`, so a single microtask tick is not
 * enough for them to park on it.
 */
async function untilCalled(mock: jest.Mock, times: number): Promise<void> {
  for (let i = 0; i < 500 && mock.mock.calls.length < times; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  expect(mock.mock.calls.length).toBe(times);
}

describe('project transition guard — IPC handlers', () => {
  let handlers: Map<string, Handler>;
  let mainWindow: jest.Mocked<BrowserWindow>;
  const evt = {} as Electron.IpcMainInvokeEvent;

  beforeEach(() => {
    jest.clearAllMocks();
    __resetProjectTransitionGuardForTesting();
    Object.keys(mockStoreData).forEach((k) => delete mockStoreData[k]);
    handlers = new Map();
    mockPromptSaveIfDirty.mockResolvedValue('clean');
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);

    (ipcMain.handle as jest.Mock).mockImplementation((channel: string, handler: Handler) => {
      handlers.set(channel, handler);
    });

    mainWindow = {
      webContents: { send: jest.fn() },
      isDestroyed: jest.fn().mockReturnValue(false)
    } as unknown as jest.Mocked<BrowserWindow>;

    const connectionManager = {
      getStatus: jest.fn().mockReturnValue({}),
      start: jest.fn(),
      stop: jest.fn(),
      reconnect: jest.fn(),
      syncProject: jest.fn(),
      on: jest.fn(),
      off: jest.fn(),
      emit: jest.fn()
    } as unknown as jest.Mocked<ConnectionManager>;

    setupIPC(mainWindow, connectionManager);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function get(channel: string): Handler {
    const h = handlers.get(channel);
    if (!h) throw new Error(`handler not registered: ${channel}`);
    return h;
  }

  it('registers all three project-transition handlers', () => {
    for (const ch of ['binding:openProject', 'binding:newProject', 'project:open']) {
      expect(handlers.has(ch)).toBe(true);
    }
  });

  it('refuses every other transition while binding:openProject is in flight, then releases on cancel', async () => {
    const gate = deferred<string>();
    mockPromptSaveIfDirty.mockReturnValueOnce(gate.promise);

    const first = get('binding:openProject')(evt, 'proj-1');
    // Let the handler reach (and park on) the save prompt.
    await untilCalled(mockPromptSaveIfDirty, 1);

    expectBusy(await get('binding:openProject')(evt, 'proj-2'), 'open');
    expectBusy(await get('binding:newProject')(evt), 'open');
    expectBusy(await get('project:open')(evt), 'open');
    // None of the refused calls reached their own save prompt / engine work.
    expect(mockPromptSaveIfDirty).toHaveBeenCalledTimes(1);

    gate.resolve('cancelled');
    await expect(first).resolves.toEqual(
      expect.objectContaining({ success: false, cancelled: true })
    );

    // Slot released → the next transition runs for real.
    const created = await get('binding:newProject')(evt);
    expect(created).toEqual(expect.objectContaining({ success: true, kind: 'core' }));
  });

  it('refuses binding:openProject while a new project is being created', async () => {
    const gate = deferred<string>();
    mockPromptSaveIfDirty.mockReturnValueOnce(gate.promise);

    const creating = get('binding:newProject')(evt);
    await untilCalled(mockPromptSaveIfDirty, 1);

    expectBusy(await get('binding:openProject')(evt, 'proj-1'), 'new');

    gate.resolve('cancelled');
    await expect(creating).resolves.toEqual(
      expect.objectContaining({ success: false, cancelled: true })
    );
  });

  it('releases the slot when the in-flight handler throws, so the next request is not stranded', async () => {
    const gate = deferred<string>();
    mockPromptSaveIfDirty.mockReturnValueOnce(gate.promise);

    const first = get('binding:openProject')(evt, 'proj-1');
    await untilCalled(mockPromptSaveIfDirty, 1);
    expectBusy(await get('binding:newProject')(evt), 'open');

    gate.reject(new Error('dialog exploded'));
    await expect(first).rejects.toThrow('dialog exploded');

    const created = await get('binding:newProject')(evt);
    expect(created).toEqual(expect.objectContaining({ success: true, kind: 'core' }));
  });

  it('a busy refusal on binding:openProject does not leave the loading overlay up', async () => {
    const gate = deferred<string>();
    mockPromptSaveIfDirty.mockReturnValueOnce(gate.promise);

    const first = get('binding:openProject')(evt, 'proj-1');
    await untilCalled(mockPromptSaveIfDirty, 1);
    const sends = mainWindow.webContents.send as jest.Mock;
    const loadingBefore = sends.mock.calls.filter((c: unknown[]) => c[0] === 'project:loadingState').length;

    expectBusy(await get('binding:openProject')(evt, 'proj-2'), 'open');
    // The refused call never broadcast a loading state of its own.
    const loadingAfter = sends.mock.calls.filter((c: unknown[]) => c[0] === 'project:loadingState').length;
    expect(loadingAfter).toBe(loadingBefore);

    gate.resolve('cancelled');
    await first;
    // The in-flight call's own cancel path still hides the overlay.
    expect(sends).toHaveBeenCalledWith('project:loadingState', { loading: false });
  });
});
