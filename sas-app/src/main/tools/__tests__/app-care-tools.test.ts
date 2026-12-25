/**
 * @jest-environment node
 */
/** The tools that keep the app in order, each judged by what it leaves behind: files, a held recorder, a new engine. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-care-'));
jest.mock('../../../shared/paths', () => ({ ...(jest.requireActual('../../../shared/paths') as object), getLogsPath: () => mockDir }));
jest.mock('electron', () => ({ app: { getVersion: () => '1.0.0', isPackaged: false } }));
jest.mock('electron-store', () => class { get(_key: string, other: unknown): unknown { return other; } set(): void { /* kept nowhere */ } });

const mockRestart = jest.fn(), mockReopened = jest.fn();
let mockHung = false;
let mockLeft: object | null = null;
jest.mock('../../services/core-project-session', () => ({ ...(jest.requireActual('../../services/core-project-session') as object), unsavedInMemory: async () => mockLeft }));
jest.mock('../../services/audio-engine-manager', () => ({ getAudioEngineManager: () => ({ restart: mockRestart, projectReopened: mockReopened, noLongerAnswers: async () => mockHung }) }));
let mockBusy = false;
jest.mock('../../services/transition-render-lock', () => ({ isTransitionRenderInProgress: () => mockBusy }));
let mockCancelled = false;
jest.mock('../../services/core-first-scan', () => ({ cancelCoreFirstScan: async () => mockCancelled }));
let mockService: unknown;
jest.mock('../../services/diagnostics/diagnostics-service', () => ({ ...(jest.requireActual('../../services/diagnostics/diagnostics-service') as object), getDiagnosticsService: () => mockService }));

import { DiagnosticsService } from '../../services/diagnostics/diagnostics-service';
import { reserveRecordingProjectChange } from '../../services/core-recording-store';
import { getLogPath, log } from '../../logger';
import { audio_engine_restart, diagnostics_save_bundle, logs_clear, plugin_scan_cancel } from '../app-care-tools';

beforeEach(() => { mockBusy = false; mockHung = false; mockRestart.mockReset(); mockReopened.mockReset().mockResolvedValue(true); });
afterAll(() => fs.rmSync(mockDir, { recursive: true, force: true }));

describe('audio_engine_restart', () => {
  it('starts the engine again, does not stand in the way of its project, and answers once that is back', async () => {
    let back = false;
    mockRestart.mockResolvedValue({ status: 'running' });
    mockReopened.mockImplementation(async () => {
      // As opening a project does: it asks the recorder first.
      const release = reserveRecordingProjectChange();
      await new Promise((next) => setTimeout(next, 20));
      release?.();
      back = release !== undefined;
      return back;
    });
    expect(await audio_engine_restart.handler({})).toMatchObject({ success: true, changes: { status: 'running' } });
    expect(mockRestart).toHaveBeenCalledWith({ reloadProject: true });
    expect(back).toBe(true);
  });

  it('says that the project did not come back with the engine', async () => {
    mockRestart.mockResolvedValue({ status: 'running' });
    mockReopened.mockResolvedValue(false);
    expect(await audio_engine_restart.handler({})).toMatchObject({ success: false, error: 'project_not_reopened', message: expect.stringContaining('Open it') });
  });

  it('says why the engine did not come back, and frees the recorder', async () => {
    mockRestart.mockResolvedValue({ status: 'error', error: 'no device' });
    expect(await audio_engine_restart.handler({})).toMatchObject({ success: false, message: expect.stringContaining('no device') });
    const release = reserveRecordingProjectChange();
    expect(release).toBeDefined();
    release!();
  });

  it('is refused while a recording has the engine, and while something renders', async () => {
    const release = reserveRecordingProjectChange()!;
    expect(await audio_engine_restart.handler({})).toMatchObject({ success: false, error: 'recording_in_progress' });
    release();
    mockBusy = true;
    expect((await audio_engine_restart.handler({})).success).toBe(false);
    expect(mockRestart).not.toHaveBeenCalled();
  });

  it('does not empty an engine that alone has the last changes, unless they may go; one that hangs still has them', async () => {
    mockLeft = { projectName: 'Song', changes: 1, cause: 'disk-full' };
    mockRestart.mockResolvedValue({ status: 'running' });
    expect(await audio_engine_restart.handler({})).toMatchObject({ success: false, error: 'OUTGOING_UNSAVED', remediation: { fix: expect.stringContaining('discardUnsaved: true') } });
    expect(mockRestart).not.toHaveBeenCalled();
    expect(await audio_engine_restart.handler({ discardUnsaved: true })).toMatchObject({ success: true, message: 'The audio engine runs again. The last change to "Song" could not be saved.', changes: { dropped: mockLeft } });
    mockHung = true;
    mockBusy = true;
    expect(await audio_engine_restart.handler({})).toMatchObject({ success: false, error: 'OUTGOING_UNSAVED' });
    expect(await audio_engine_restart.handler({ discardUnsaved: true })).toMatchObject({ success: true });
    mockLeft = null;
  });

  it('is not refused for that when the engine no longer answers', async () => {
    mockHung = true;
    mockBusy = true;
    mockRestart.mockResolvedValue({ status: 'running' });
    expect((await audio_engine_restart.handler({})).success).toBe(true);
  });
});

it('plugin_scan_cancel says whether a scan was there to stop', async () => {
  mockCancelled = true;
  expect(await plugin_scan_cancel.handler({})).toMatchObject({ success: true, changes: { cancelled: true } });
  mockCancelled = false;
  expect(await plugin_scan_cancel.handler({})).toMatchObject({ success: false, error: 'no_scan' });
});

it('logs_clear empties the log and the older half that the rotation put aside', async () => {
  log.transports.console.level = false;
  log.info('a line from before');
  const old = path.join(mockDir, 'main.old.log');
  fs.writeFileSync(old, 'older lines');
  expect(fs.readFileSync(getLogPath(), 'utf8')).toContain('a line from before');
  expect((await logs_clear.handler({})).success).toBe(true);
  expect(fs.readFileSync(getLogPath(), 'utf8')).not.toContain('a line from before');
  expect(fs.existsSync(old)).toBe(false);
  expect(logs_clear.irreversible).toBe(true);
});

it('diagnostics_save_bundle writes one zip with the engine\'s logs, and says so when there are none', async () => {
  const home = path.join(mockDir, 'home'), core = path.join(home, 'Library', 'Logs', 'Signals & Sorcery', 'core');
  const service = new DiagnosticsService({ homeDir: home, userDataDir: path.join(mockDir, 'ud'), platform: 'darwin', store: { get: () => undefined, set: () => undefined }, startSweeper: () => () => undefined });
  mockService = service;
  expect(await diagnostics_save_bundle.handler({})).toMatchObject({ success: false, error: 'no_logs' });
  fs.mkdirSync(core, { recursive: true });
  fs.mkdirSync(path.join(home, 'Desktop'));
  fs.writeFileSync(path.join(core, 'core-20261110T000000Z-1.log'), '{"msg":"x"}\n');
  const save = jest.spyOn(service, 'saveBundle');
  const { success, message, changes } = await diagnostics_save_bundle.handler({});
  expect([success, message]).toEqual([true, expect.stringMatching(/^Saved /)]);
  const { path: file, fileCount } = changes as { path: string; fileCount: number };
  expect(fs.readFileSync(file).subarray(0, 2).toString()).toBe('PK');
  expect(fs.readFileSync(file).includes('core-20261110T000000Z-1.log')).toBe(true);
  expect(fileCount).toBeGreaterThan(0);
  expect(save.mock.calls[0]![1]).toBe(false);
});
