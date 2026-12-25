/**
 * @jest-environment node
 */
/**
 * The buttons that keep the app in order, pressed through the gate that main installs: with a project open, and while
 * one is being opened. Each is judged by what it leaves behind.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-care-'));
const mockHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
jest.mock('../../../shared/paths', () => ({ ...(jest.requireActual('../../../shared/paths') as object), getLogsPath: () => mockDir }));
jest.mock('electron', () => ({
  app: { getVersion: () => '1.0.0', isPackaged: false, getPath: () => mockDir, getName: () => 'test' },
  ipcMain: { handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => void mockHandlers.set(channel, fn), removeHandler: () => undefined, on: () => undefined },
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
}));
const mockStore = new Map<string, unknown>();
jest.mock('electron-store', () => class {
  get(key: string, other: unknown): unknown { return mockStore.has(key) ? mockStore.get(key) : other; }
  set(key: string, value: unknown): void { mockStore.set(key, value); }
});

let mockOpen = true, mockOpening = false;
jest.mock('../../services/core-project-state', () => ({
  ...(jest.requireActual('../../services/core-project-state') as object),
  getCurrentCoreProject: () => (mockOpen ? { id: 'core:/song.sasproject', mode: 'edit', readOnly: false } : null),
  isCoreProjectOpen: () => mockOpen,
}));
jest.mock('../../services/project-transition-guard', () => ({
  ...(jest.requireActual('../../services/project-transition-guard') as object),
  isProjectTransitionInProgress: () => mockOpening,
  gateProjectWrite: async () => ({ code: 'PROJECT_STILL_LOADING', error: 'still loading' }),
}));
const mockEngine = { runs: 1, song: true };
let mockBack = true;
jest.mock('../../services/audio-engine-manager', () => ({
  getAudioEngineManager: () => ({
    noLongerAnswers: async () => false,
    restart: async ({ reloadProject }: { reloadProject?: boolean }) => { mockEngine.runs += 1; mockEngine.song = reloadProject === true && mockBack; return { status: 'running' }; },
    projectReopened: async () => mockEngine.song,
  }),
}));
jest.mock('../../index', () => ({}));
let mockScan = true;
jest.mock('../../services/core-first-scan', () => ({ cancelCoreFirstScan: async () => { const ran = mockScan; mockScan = false; return ran; } }));

import { ipcMain, type BrowserWindow } from 'electron';
import { getLogPath, log } from '../../logger';
import { reserveRecordingProjectChange } from '../../services/core-recording-store';
import { DiagnosticsService } from '../../services/diagnostics/diagnostics-service';
import { installIpcProjectWriteGate, type IpcHandleRegistrar } from '../../services/project-write-gate';
import { registerEngineControlHandlers } from '../../handlers/engine-control';
import { installDiagnosticsIpc } from '../diagnostics';
import { registerLogFileHandlers } from '../log-file';
import { registerSystemMiscHandlers } from '../system-misc';

const press = async (channel: string, ...args: unknown[]): Promise<unknown> => mockHandlers.get(channel)!({}, ...args);
const bundle = path.join(mockDir, 'report.zip');

beforeAll(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  installIpcProjectWriteGate(ipcMain as unknown as IpcHandleRegistrar);
  registerEngineControlHandlers();
  registerLogFileHandlers();
  registerSystemMiscHandlers({ webContents: { send: () => undefined } } as unknown as BrowserWindow);
  installDiagnosticsIpc({
    createService: () => ({
      hasLogs: () => true,
      defaultBundlePath: () => bundle,
      saveBundle: async (file: string) => { fs.writeFileSync(file, 'zip'); return { path: file, files: ['a'], omitted: [] }; },
    }) as unknown as DiagnosticsService,
    setEngineDiagnostics: () => undefined, pickSavePath: async (file) => file, reveal: () => undefined, names: async () => ({}), manifest: () => ({}),
  });
});
beforeEach(() => { Object.assign(mockEngine, { runs: 1, song: true }); mockBack = mockScan = mockOpen = true; mockOpening = false; fs.rmSync(bundle, { force: true }); });
afterAll(() => { jest.restoreAllMocks(); fs.rmSync(mockDir, { recursive: true, force: true }); });

describe.each([['with a project open', true, false], ['while a project is opened', false, true]])('%s', (_when, open, opening) => {
  beforeEach(() => { mockOpen = open; mockOpening = opening; });

  it('the log stops, starts and is emptied', async () => {
    const said = (): string => (fs.existsSync(getLogPath()) ? fs.readFileSync(getLogPath(), 'utf8') : '');
    await press('logging:enable');
    log.info('first line');
    expect(said()).toContain('first line');
    await press('logging:disable');
    log.info('not kept');
    expect(said()).not.toContain('not kept');
    await press('logging:enable');
    await press('logging:clear');
    expect(said()).not.toContain('first line');
  });

  it('the fault report is saved', async () => {
    expect(await press('diagnostics:save-bundle', { includeNames: false })).toMatchObject({ ok: true, path: bundle });
    expect(fs.existsSync(bundle)).toBe(true);
  });

  it('the first plug-in scan is cancelled', async () => {
    expect(await press('pluginScan:cancel')).toEqual({ cancelled: true });
    expect(mockScan).toBe(false);
  });

  it('the engine is another one, with the song in it', async () => {
    expect(await press('setup:restart-audio-engine')).toEqual({ success: true, status: 'running' });
    expect(mockEngine).toEqual({ runs: 2, song: true });
  });
});

it('Restart says when the song did not come back, and does not cut a recording off', async () => {
  mockBack = false;
  expect(await press('setup:restart-audio-engine')).toMatchObject({ success: false, status: 'error', error: expect.stringContaining('Open it') });
  const release = reserveRecordingProjectChange()!;
  expect(await press('setup:restart-audio-engine')).toMatchObject({ success: false, error: expect.stringContaining('recording is running') });
  release();
  expect(mockEngine.runs).toBe(2);
});
