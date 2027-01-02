/**
 * S-483 (red team S11): the core branches of the project-lifecycle IPC handlers, registered for real against a
 * captured ipcMain, with the session, the switch path, the dialogs and the engine mocked. Pins, per handler:
 *   - S-880 P10b: one engine, no mode: listProjects merges (no engineImpl field), New creates a core project (an old
 *     `{engine: 'new'}` argument changes nothing), the open dialog accepts .sasproject and routes it to the one open
 *     path, a plain folder is refused, import is refused, remove/save/saveAs
 *     take the core branch (saveAs under the project-transition guard), getState answers from the session,
 *     bindWithPath refuses and launchProject short-circuits while a core project is open.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import { hearCopyNotice } from '../../services/save-as-copy';
import { getSharedEngine } from '../../../audio-engine/engine-client';
import * as os from 'os';
import * as path from 'path';

type Handler = (...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();

const mockOpenWebSong = jest.fn<(...args: unknown[]) => Promise<Record<string, unknown>>>();
const mockToastWarning = jest.fn();
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: jest.fn() }));
jest.mock('../../services/web-song-open', () => ({ openWebSong: (...args: unknown[]) => mockOpenWebSong(...args) }));
const mockOpenArchive = jest.fn<(...a: unknown[]) => Promise<Record<string, unknown>>>();
const mockExportArchive = jest.fn<(...a: unknown[]) => Promise<Record<string, unknown>>>();
jest.mock('../../services/project-archive', () => ({
  openProjectArchive: (...args: unknown[]) => mockOpenArchive(...args),
  exportProjectArchive: (...args: unknown[]) => mockExportArchive(...args),
}));
jest.mock('../../toast-helper', () => ({ toast: { warning: (...args: unknown[]) => mockToastWarning(...args) } }));
jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn((ch: string, fn: Handler) => handlers.set(ch, fn)) },
  dialog: { showOpenDialog: jest.fn(), showSaveDialog: jest.fn(), showMessageBox: jest.fn() },
  app: { getPath: jest.fn(() => '/tmp/s483-never'), isPackaged: false },
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
}));
jest.mock('../../config-store', () => ({ store: { get: jest.fn(), set: jest.fn() } }));
jest.mock('../engine-access', () => ({
  getEngineForTransport: jest.fn(async () => {
    throw new Error('no engine in tests');
  }),
}));
jest.mock('../../services/playback-rule-engine', () => ({ getPlaybackRuleEngine: jest.fn() }));
jest.mock('../../services/user-intent', () => ({
  userIntentHandler: (_name: string, fn: Handler) => fn,
  userEventOptions: () => ({}),
  runUserIntent: (_n: string, _p: unknown, fn: () => void) => fn(),
}));
// S-880 P10b LOW-2: the core New counts project creation.
jest.mock('../../services/analytics', () => ({ trackProjectCreated: jest.fn() }));
jest.mock('../../services/save-prompt-service', () => ({ promptSaveIfDirty: jest.fn(async () => 'clean') }));
jest.mock('../../services/audio-engine-manager', () => ({
  getAudioEngineManager: () => ({ getStatus: async () => ({ status: 'running' }), setRecoveryHandler: jest.fn() }),
}));
jest.mock('../../services/project-switch-service', () => ({
  switchToProjectById: jest.fn(async (id: string) => ({ success: true, projectId: id })),
  cleanupForProjectSwitch: jest.fn(),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    listBoundProjects: jest.fn(() => [{ id: 'legacy-1', name: 'Old', boundProjectPath: '/nope/1.sasproj', updatedAt: '2026-11-01 10:00:00' }]),
    getStrictBoundProject: jest.fn(() => null),
    getCurrentProject: jest.fn(() => null),
  },
}));
const emitted: Array<{ type: string }> = [];
jest.mock('../../services/domain-event-bus', () => ({
  DomainEventBus: { getInstance: () => ({ emit: (e: { type: string }) => emitted.push(e) }) },
}));
jest.mock('../../services/core-project-session', () => ({
  listCoreAwareProjects: jest.fn((legacy: unknown[]) => [{ merged: true, legacy }]),
  newCoreProject: jest.fn(async () => ({
    success: true,
    projectId: 'core:/m/Untitled.sasproject',
    projectPath: '/m/Untitled.sasproject',
    projectName: 'Untitled',
  })),
  removeCoreProjectFromList: jest.fn(() => ({ success: true })),
  saveCoreProject: jest.fn(async () => ({ success: true, core: true })),
  saveCoreProjectAs: jest.fn(async (p: string) => ({ success: true, filePath: p })),
  sanitizeProjectName: (n: string) => n,
  // S-572: the Save As refusal known before the dialog (null: the dialog may be shown)
  coreSaveAsRefusal: jest.fn(() => null),
  coreBindingState: jest.fn(() => ({ success: true, core: true })),
  prepareLegacyOpen: jest.fn(async () => ({ ok: true })),
  REFUSE_LEGACY_IN_CORE_ONLY: 'Made with the legacy engine; not available in this mode.',
}));

import { dialog } from 'electron';
import type { BrowserWindow } from 'electron';
import { registerProjectLifecycleHandlers, saveOpenProjectAs } from '../project-lifecycle';
import { switchToProjectById } from '../../services/project-switch-service';
import * as session from '../../services/core-project-session';
import { currentBindingRevision, notifyCoreProjectMoved, setCoreProjectOpening, setCurrentCoreProject, updateCurrentCoreProject, type CoreProjectState } from '../../services/core-project-state';
import { getProjectTransitionInProgress } from '../../services/project-transition-guard';
import { assertCoreOperationCurrent } from '../../services/core-operation-guard';

const win = { webContents: { send: jest.fn() }, isDestroyed: () => false } as unknown as BrowserWindow;
const call = (ch: string, ...args: unknown[]): Promise<unknown> => {
  const h = handlers.get(ch);
  if (!h) throw new Error(`no handler ${ch}`);
  return h({}, ...args);
};

let scratch: string;
const core: CoreProjectState = {
  id: 'core:/m/A.sasproject',
  path: '/m/A.sasproject',
  uuid: 'u-a',
  name: 'A',
  tempo: 120,
  mode: 'readWrite',
  readOnly: false,
  readOnlyWhy: null,
  seq: 1,
  committed: { generation: 1, lastSeq: 1 },
  notices: [],
  openedAt: 0,
};

beforeAll(() => {
  registerProjectLifecycleHandlers(win);
});

beforeEach(() => {
  jest.clearAllMocks();
  setCurrentCoreProject(null);
  scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 's483-ipc-')));
});
afterEach(() => {
  setCurrentCoreProject(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('the core is the only engine (S-880 P10b: no selector)', () => {
  it('listProjects uses the core-aware session (no engine mode is reported: there is one engine)', async () => {
    const listed = await call('binding:listProjects');
    expect(listed).toMatchObject({ success: true, projects: [{ merged: true }] });
    expect((listed as Record<string, unknown>).engineImpl).toBeUndefined();
    expect(session.listCoreAwareProjects).toHaveBeenCalledTimes(1);
  });

  it('project:open offers portable core packages and folders by default', async () => {
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: true, filePaths: [] } as never);
    await call('project:open');
    expect(dialog.showOpenDialog).toHaveBeenCalledWith(win, {
      title: 'Open Project', filters: [{ name: 'Signals & Sorcery Lab Project', extensions: ['sasproject', 'zip', 'sas', 'sasplay'] }], properties: ['openFile', 'openDirectory'],
    });
  });

  it('project:open for a file offers files only: Windows and Linux show folders alone when both are asked for', async () => {
    const file = path.join(scratch, 'Song.sasproject.zip');
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [file] } as never);
    mockOpenArchive.mockResolvedValueOnce({ success: true, projectId: 'core:/m/Song.sasproject', projectName: 'Song', warnings: [] });
    expect(await call('project:open', 'file')).toMatchObject({ success: true, projectId: 'core:/m/Song.sasproject', outcome: 'imported' });
    expect((dialog.showOpenDialog as jest.Mock).mock.calls[0][1]).toEqual({
      title: 'Open a Project File or Song', filters: [{ name: 'Project file or song', extensions: ['zip', 'sasplay', 'sas'] }], properties: ['openFile'],
    });
  });

  it('plain New creates core without a legacy switch or engine access', async () => {
    expect(await call('binding:newProject')).toMatchObject({ success: true, kind: 'core' });
    expect(session.newCoreProject).toHaveBeenCalledTimes(1);
    expect(session.prepareLegacyOpen).not.toHaveBeenCalled();
    const access = jest.requireMock('../engine-access') as { getEngineForTransport: jest.Mock };
    expect(access.getEngineForTransport).not.toHaveBeenCalled();
  });

  it.each([
    [{ name: '  Night Train ' }, 'Night Train'],
    [{ name: '   ' }, 'Untitled'],
    [{ name: 7 }, 'Untitled'],
    [undefined, 'Untitled'],
  ])('New names the project as asked: %j', async (options, name) => {
    await call('binding:newProject', options);
    expect(session.newCoreProject).toHaveBeenCalledWith({ name }, expect.anything());
  });

  it('explicit New is the same core path without an experimental opt-in', async () => {
    expect(await call('binding:newProject', { engine: 'new' })).toMatchObject({ success: true, kind: 'core' });
    expect(session.newCoreProject).toHaveBeenCalledTimes(1);
    expect(session.prepareLegacyOpen).not.toHaveBeenCalled();
  });

  it('a picked .sasproject uses the core switch and never opens a legacy document', async () => {
    const pkg = path.join(scratch, 'Beat.sasproject'); fs.mkdirSync(pkg);
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [pkg] } as never);
    await call('project:open');
    expect(switchToProjectById).toHaveBeenCalledWith(`core:${pkg}`, expect.anything());
  });

  it('S-591C: legacy ids are refused for save, saveAs and remove; no legacy service runs (J17: the dead project:export channel is gone)', async () => {
    const refused = { success: false, error: 'Made with the legacy engine; not available in this mode.' };
    expect(await call('project:save', 'legacy-1')).toMatchObject(refused);
    expect(await call('project:saveAs', 'legacy-1')).toMatchObject(refused);
    expect(await call('binding:removeProject', 'legacy-1')).toMatchObject(refused);
    expect(session.saveCoreProject).not.toHaveBeenCalled();
    expect(session.removeCoreProjectFromList).not.toHaveBeenCalled();
  });

  it('S-572 (D-452): with a core project open or opening, a legacy id never runs the legacy Save / Save As (no export, no DB write, no dialog)', async () => {
    const { projectBindingService } = jest.requireMock('../../../music-engine/services/project-binding-service') as { projectBindingService: Record<string, jest.Mock> };
    const refusal = { success: false, error: "This window's project is not the open one, so nothing was saved. Save from the open project." };
    (dialog.showSaveDialog as jest.Mock).mockClear();
    for (const m of Object.values(projectBindingService)) m.mockClear?.();
    setCurrentCoreProject(core);
    expect(await call('project:save', 'legacy-album')).toEqual(refusal);
    expect(await call('project:saveAs', 'legacy-album')).toEqual(refusal);
    setCurrentCoreProject(null);
    setCoreProjectOpening(true);
    try {
      expect(await call('project:save', 'legacy-album')).toEqual(refusal);
      expect(await call('project:saveAs', 'legacy-album')).toEqual(refusal);
    } finally {
      setCoreProjectOpening(false);
    }
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    for (const [name, m] of Object.entries(projectBindingService)) expect([name, m.mock?.calls.length ?? 0]).toEqual([name, 0]);
    expect(session.saveCoreProject).not.toHaveBeenCalled();
  });
});

describe('core projects', () => {

  it('listProjects merges through the session, with the mode', async () => {
    expect(await call('binding:listProjects')).toMatchObject({ success: true, projects: [{ merged: true }] });
  });

  it('plain New stays core under the retained compatibility mode', async () => {
    expect(await call('binding:newProject')).toMatchObject({ success: true, kind: 'core' });
    expect(session.newCoreProject).toHaveBeenCalledTimes(1);
    expect(session.prepareLegacyOpen).not.toHaveBeenCalled();
  });

  it('New prompts for unsaved work before creating the next core project', async () => {
    setCurrentCoreProject(core);
    await call('binding:newProject');
    const { promptSaveIfDirty } = jest.requireMock('../../services/save-prompt-service') as { promptSaveIfDirty: jest.Mock };
    const created = session.newCoreProject as unknown as jest.Mock;
    expect(promptSaveIfDirty.mock.invocationCallOrder.at(-1)).toBeLessThan(created.mock.invocationCallOrder[0]);
    expect(session.prepareLegacyOpen).not.toHaveBeenCalled();
  });

  it('only "without the last change" goes on without it, at New and at both ways to open', async () => {
    const { promptSaveIfDirty } = jest.requireMock('../../services/save-prompt-service') as { promptSaveIfDirty: jest.Mock };
    const pkg = path.join(scratch, 'Beat.sasproject'); fs.mkdirSync(pkg);
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [pkg] } as never);
    for (const [answer, discardUnsaved] of [['discarded', true], ['clean', false], ['saved', false]] as const) {
      promptSaveIfDirty.mockResolvedValueOnce(answer as never).mockResolvedValueOnce(answer as never).mockResolvedValueOnce(answer as never);
      await call('binding:newProject');
      expect(session.newCoreProject).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ discardUnsaved }));
      for (const open of [() => call('binding:openProject', `core:${pkg}`), () => call('project:open')]) {
        await open();
        expect(switchToProjectById).toHaveBeenLastCalledWith(`core:${pkg}`, expect.objectContaining({ discardUnsaved }));
      }
    }
  });

  it('failed core New reports the failure without trying legacy fallback', async () => {
    (session.newCoreProject as unknown as jest.Mock).mockResolvedValueOnce({ success: false, errorCode: 'ENGINE_UNAVAILABLE', error: 'Rust core unavailable' } as never);
    expect(await call('binding:newProject')).toMatchObject({ success: false, errorCode: 'ENGINE_UNAVAILABLE' });
    const access = jest.requireMock('../engine-access') as { getEngineForTransport: jest.Mock };
    expect(access.getEngineForTransport).not.toHaveBeenCalled();
    expect(session.prepareLegacyOpen).not.toHaveBeenCalled();
  });

  it('"New project (new engine)" creates a core project, says so (kind core), resets the renderer and emits project:created', async () => {
    emitted.length = 0;
    expect(await call('binding:newProject', { engine: 'new' })).toMatchObject({ success: true, kind: 'core', projectId: 'core:/m/Untitled.sasproject' });
    expect(win.webContents.send).toHaveBeenCalledWith('project:reset');
    expect(emitted.map((e) => e.type)).toContain('project:created');
  });

  it('S-880 P10b LOW-2: a successful core New calls analytics.trackProjectCreated once; a failed or cancelled one does not', async () => {
    const analytics = jest.requireMock('../../services/analytics') as { trackProjectCreated: jest.Mock };
    await call('binding:newProject');
    expect(analytics.trackProjectCreated).toHaveBeenCalledTimes(1);
    (session.newCoreProject as unknown as jest.Mock).mockResolvedValueOnce({ success: false, errorCode: 'ENGINE_UNAVAILABLE', error: 'x' } as never);
    await call('binding:newProject');
    const { promptSaveIfDirty } = jest.requireMock('../../services/save-prompt-service') as { promptSaveIfDirty: jest.Mock };
    promptSaveIfDirty.mockResolvedValueOnce('cancelled' as never);
    await call('binding:newProject');
    expect(analytics.trackProjectCreated).toHaveBeenCalledTimes(1);
  });

  it('newProject: a cancelled save prompt makes no core project', async () => {
    const { promptSaveIfDirty } = jest.requireMock('../../services/save-prompt-service') as { promptSaveIfDirty: jest.Mock };
    promptSaveIfDirty.mockResolvedValueOnce('cancelled' as never);
    expect(await call('binding:newProject', { engine: 'new' })).toMatchObject({ success: false, cancelled: true });
    expect(session.newCoreProject).not.toHaveBeenCalled();
  });

  it('project:open: accepts .sasproject (and folders), and routes one to the one open path', async () => {
    const pkg = path.join(scratch, 'Beat.sasproject');
    fs.mkdirSync(pkg);
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [pkg] } as never);
    const r = await call('project:open');
    expect((dialog.showOpenDialog as jest.Mock).mock.calls[0][1]).toMatchObject({
      filters: [{ extensions: ['sasproject', 'zip', 'sas', 'sasplay'] }],
      properties: ['openFile', 'openDirectory'],
    });
    expect(switchToProjectById).toHaveBeenCalledWith(`core:${pkg}`, expect.anything());
    expect(r).toMatchObject({ success: true, kind: 'core' });
  });

  it.each(['Song.sasplay', 'Loud.SASPLAY'])('project:open: a song file from the Web (%s) becomes a new project, and what is missing is told', async (name) => {
    emitted.length = 0;
    const file = path.join(scratch, name);
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [file] } as never);
    mockOpenWebSong.mockResolvedValueOnce({ success: true, projectId: 'core:/m/Song.sasproject', projectName: 'Song', projectPath: '/m/Song.sasproject', warnings: ['Kick is silent.'] });
    expect(await call('project:open')).toMatchObject({ success: true, kind: 'core', projectId: 'core:/m/Song.sasproject', outcome: 'imported', warnings: ['Kick is silent.'] });
    expect(mockOpenWebSong).toHaveBeenCalledWith(file, expect.anything());
    expect(win.webContents.send).toHaveBeenCalledWith('project:reset');
    expect(emitted.map((e) => e.type)).toContain('project:created');
    expect(mockToastWarning).toHaveBeenCalledWith('Opened as a new project', 'Kick is silent.', expect.any(Number));
    expect(switchToProjectById).not.toHaveBeenCalled();
  });

  it('project:open: a song file that cannot be read is refused in the reader\'s words', async () => {
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [path.join(scratch, 'Bad.sasplay')] } as never);
    mockOpenWebSong.mockResolvedValueOnce({ success: false, errorCode: 'WEB_SONG_FILE', error: 'This file is not a song.' });
    expect(await call('project:open')).toEqual({ success: false, errorCode: 'WEB_SONG_FILE', error: 'This file is not a song.', warnings: [] });
    expect(win.webContents.send).not.toHaveBeenCalledWith('project:reset');
  });

  it('project:open: a project file becomes a new project; what is missing and a refusal are told', async () => {
    const file = path.join(scratch, 'Song.sasproject (1).zip');
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [file] } as never);
    mockOpenArchive.mockResolvedValueOnce({ success: true, projectId: 'core:/m/Song.sasproject', projectName: 'Song', warnings: ['One sound is missing.'] });
    expect(await call('project:open')).toMatchObject({ success: true, kind: 'core', projectId: 'core:/m/Song.sasproject', outcome: 'imported', warnings: ['One sound is missing.'] });
    expect(mockOpenArchive).toHaveBeenCalledWith(file, expect.objectContaining({ discardUnsaved: false }));
    expect(mockToastWarning).toHaveBeenCalledWith('Opened as a new project', 'One sound is missing.', expect.any(Number));
    mockOpenArchive.mockResolvedValueOnce({ success: false, errorCode: 'PROJECT_FILE', error: 'This zip file is not a project.', warnings: [] });
    expect(await call('project:open')).toEqual({ success: false, errorCode: 'PROJECT_FILE', error: 'This zip file is not a project.', warnings: [] });
  });

  it.each(['project.json', 'audio', 'clips/a/b.wav'])('project:open: %s picked inside a project opens the project around it', async (inside) => {
    const project = path.join(scratch, 'Stepped Into.sasproject');
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [path.join(project, inside)] } as never);
    const r = await call('project:open');
    expect(r).not.toMatchObject({ errorCode: 'NOT_A_PACKAGE' });
    expect(switchToProjectById).toHaveBeenCalledWith(`core:${project}`, expect.anything());
  });

  it('non-core folder refuses before any legacy document read', async () => {
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [scratch] } as never);
    expect(await call('project:open')).toMatchObject({ success: false, errorCode: 'NOT_A_PACKAGE', error: expect.stringContaining('.sasproject') });
    (dialog.showOpenDialog as jest.Mock).mockResolvedValue({ canceled: false, filePaths: [path.join(scratch, 'Old Song.sasproj')] } as never);
    expect(await call('project:open')).toMatchObject({ success: false, error: session.REFUSE_LEGACY_IN_CORE_ONLY });
    expect(switchToProjectById).not.toHaveBeenCalled();
  });

  it('remove and save take the core branch for a core id', async () => {
    expect(await call('binding:removeProject', 'core:/m/A.sasproject')).toEqual({ success: true });
    expect(session.removeCoreProjectFromList).toHaveBeenCalledWith('/m/A.sasproject');
    setCurrentCoreProject(core);
    expect(await call('project:save', 'core:/m/A.sasproject')).toEqual({ success: true, core: true });
  });

  it.each(['project:save', 'project:saveAs'])('%s: a stale rendered revision cannot save a reopened copy of the same path', async channel => {
    setCurrentCoreProject(core);
    const old = currentBindingRevision();
    updateCurrentCoreProject({ seq: 2 });
    expect(currentBindingRevision()).toBe(old);
    setCurrentCoreProject(null);
    setCurrentCoreProject({ ...core });
    const fresh = currentBindingRevision();
    expect(fresh).not.toBe(old);
    expect(await call(channel, core.id, old)).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(session.saveCoreProject).not.toHaveBeenCalled();
    expect(session.saveCoreProjectAs).not.toHaveBeenCalled();
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    if (channel === 'project:saveAs') (dialog.showSaveDialog as jest.Mock).mockResolvedValueOnce({ canceled: false, filePath: '/m/B' } as never);
    expect(await call(channel, core.id, fresh)).toMatchObject({ success: true });
    notifyCoreProjectMoved(core.id);
    expect(currentBindingRevision()).not.toBe(fresh);
  });

  it('save: refuses an unbound or stale window without committing a different song', async () => {
    expect(await call('project:save', core.id)).toMatchObject({ success: false, errorCode: 'NO_PROJECT' });
    setCurrentCoreProject({ ...core, id: 'core:/m/B.sasproject', uuid: 'u-b' });
    expect(await call('project:save', core.id)).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(session.saveCoreProject).not.toHaveBeenCalled();
  });

  it('save: a same-path replacement before the service loads cancels the old request', async () => {
    setCurrentCoreProject(core);
    const result = call('project:save', core.id);
    setCurrentCoreProject(null);
    setCurrentCoreProject({ ...core });
    expect(await result).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(session.saveCoreProject).not.toHaveBeenCalled();
  });

  it('save: the guard reaches the delayed engine send and ordinary metadata edits stay valid', async () => {
    setCurrentCoreProject(core);
    const sent = jest.fn();
    (session.saveCoreProject as jest.Mock).mockImplementationOnce(async () => {
      updateCurrentCoreProject({ seq: 4 });
      assertCoreOperationCurrent();
      notifyCoreProjectMoved('core:/m/B.sasproject');
      await Promise.resolve();
      assertCoreOperationCurrent();
      sent();
      return { success: true };
    });
    expect(await call('project:save', core.id)).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(sent).not.toHaveBeenCalled();
    updateCurrentCoreProject({ seq: 5 });
    expect(await call('project:save', core.id)).toMatchObject({ success: true });
  });

  it.each(['picker', 'copy'])('saveAs: refuses a second sender while the %s is outstanding', async phase => {
    setCurrentCoreProject(core);
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    const picker = dialog.showSaveDialog as jest.Mock;
    picker.mockResolvedValue({ canceled: true } as never).mockImplementationOnce(async () => {
      if (phase === 'picker') await held;
      return { canceled: false, filePath: '/m/B' };
    });
    (session.saveCoreProjectAs as jest.Mock).mockImplementationOnce(async () => {
      if (phase === 'copy') await held;
      return { success: true, filePath: '/m/B.sasproject' };
    });
    const saveAs = handlers.get('project:saveAs')!;
    const first = saveAs({ sender: { id: 1 } }, core.id);
    await new Promise<void>(resolve => setImmediate(resolve));
    const guard = getProjectTransitionInProgress();
    const second = await saveAs({ sender: { id: 2 } }, core.id);
    if (phase === 'picker') {
      expect(await call('project:save', core.id)).toMatchObject({ success: true });
      updateCurrentCoreProject({ seq: 2 });
    }
    resume();
    expect(await first).toMatchObject({ success: true });
    expect(guard?.kind ?? null).toBe(phase === 'picker' ? null : 'save-as');
    expect(second).toMatchObject({ success: false, busy: true });
    expect(picker).toHaveBeenCalledTimes(1);
    expect(session.saveCoreProjectAs).toHaveBeenCalledTimes(1);
    expect(getProjectTransitionInProgress()).toBeNull();
  });

  it.each(['other', 'same'])('saveAs: never copies the replacement after reopening the %s path during selection', async which => {
    setCurrentCoreProject(core);
    (dialog.showSaveDialog as jest.Mock).mockImplementationOnce(async () => {
      setCurrentCoreProject(null);
      setCurrentCoreProject(which === 'same' ? { ...core } : { ...core, id: 'core:/m/C.sasproject', uuid: 'u-c' });
      return { canceled: false, filePath: '/m/B' };
    });
    expect(await call('project:saveAs', core.id)).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(session.saveCoreProjectAs).not.toHaveBeenCalled();
    expect(getProjectTransitionInProgress()).toBeNull();
  });

  it('saveAs: a move and return invalidates the picker, but the copy itself may move the project', async () => {
    setCurrentCoreProject(core);
    const chosen = { canceled: false, filePath: '/m/B' };
    (dialog.showSaveDialog as jest.Mock).mockImplementationOnce(async () => {
      notifyCoreProjectMoved('core:/m/C.sasproject');
      notifyCoreProjectMoved(core.id);
      return chosen;
    }).mockResolvedValueOnce(chosen as never);
    expect(await call('project:saveAs', core.id)).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(session.saveCoreProjectAs).not.toHaveBeenCalled();
    (session.saveCoreProjectAs as jest.Mock).mockImplementationOnce(async () => {
      notifyCoreProjectMoved('core:/m/B.sasproject');
      return { success: true, projectId: 'core:/m/B.sasproject', bindingRevision: currentBindingRevision(), filePath: '/m/B.sasproject' };
    });
    expect(await call('project:saveAs', core.id)).toMatchObject({
      success: true, documentPath: '/m/B.sasproject', projectId: 'core:/m/B.sasproject', bindingRevision: currentBindingRevision(),
    });
  });

  it('exportFile: writes the file where the dialog said, and replaces only a name the dialog asked about', async () => {
    setCurrentCoreProject(core);
    mockExportArchive.mockReset();
    (dialog.showSaveDialog as jest.Mock)
      .mockResolvedValueOnce({ canceled: true } as never)
      .mockResolvedValueOnce({ canceled: false, filePath: '/m/Song.sasproject.zip' } as never)
      .mockResolvedValueOnce({ canceled: false, filePath: '/m/Song' } as never);
    expect(await call('project:exportFile')).toMatchObject({ success: false, cancelled: true });
    expect(mockExportArchive).not.toHaveBeenCalled();
    mockExportArchive.mockResolvedValueOnce({ success: true, filePath: '/m/Song.sasproject.zip', bytes: 9, notes: ['One sound is outside.'], warnings: [{ message: 'An edit is pending.' }] });
    expect(await call('project:exportFile')).toEqual({ success: true, filePath: '/m/Song.sasproject.zip', warnings: ['One sound is outside.', 'An edit is pending.'] });
    expect(mockExportArchive).toHaveBeenLastCalledWith('/m/Song.sasproject.zip', { replace: true });
    mockExportArchive.mockResolvedValueOnce({ success: false, errorCode: 'EXPORT_EXISTS', error: 'It already exists.' });
    expect(await call('project:exportFile')).toEqual({ success: false, errorCode: 'EXPORT_EXISTS', error: 'It already exists.' });
    expect(mockExportArchive).toHaveBeenLastCalledWith('/m/Song.sasproject.zip', { replace: false });
  });

  it('exportFile: another project opened behind the dialog is not exported under this one\'s name', async () => {
    setCurrentCoreProject(core);
    mockExportArchive.mockReset();
    (dialog.showSaveDialog as jest.Mock).mockImplementationOnce(async () => {
      setCurrentCoreProject({ ...core, uuid: 'another' });
      return { canceled: false, filePath: '/m/Song.zip' };
    });
    expect(await call('project:exportFile')).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(mockExportArchive).not.toHaveBeenCalled();
  });

  it('saveAs: a stale sender cannot open a picker for a different project', async () => {
    setCurrentCoreProject(core);
    expect(await call('project:saveAs', 'core:/m/C.sasproject')).toMatchObject({ success: false, errorCode: 'PROJECT_CHANGED' });
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  });

  it('saveAs: a cancelled or throwing picker releases the next attempt', async () => {
    setCurrentCoreProject(core);
    (dialog.showSaveDialog as jest.Mock)
      .mockResolvedValueOnce({ canceled: true } as never)
      .mockRejectedValueOnce(new Error('picker unavailable') as never)
      .mockResolvedValueOnce({ canceled: false, filePath: '/m/B' } as never);
    expect(await call('project:saveAs', core.id)).toMatchObject({ cancelled: true });
    expect(await call('project:saveAs', core.id)).toMatchObject({ success: false, error: 'picker unavailable' });
    expect(await call('project:saveAs', core.id)).toMatchObject({ success: true });
    expect(session.saveCoreProjectAs).toHaveBeenCalledTimes(1);
  });

  it('saveAs: the dialog runs OUTSIDE the guard (re-read S-F); only the copy holds it', async () => {
    setCurrentCoreProject(core);
    let duringDialog: unknown = 'unset';
    let duringCopy: unknown = 'unset';
    (dialog.showSaveDialog as jest.Mock).mockImplementation(async () => {
      duringDialog = getProjectTransitionInProgress();
      return { canceled: false, filePath: '/m/B' };
    });
    (session.saveCoreProjectAs as jest.Mock).mockImplementationOnce(async (p: unknown) => {
      duringCopy = getProjectTransitionInProgress();
      return { success: true, filePath: p };
    });
    expect(await call('project:saveAs', core.id)).toEqual({ success: true, filePath: '/m/B.sasproject', documentPath: '/m/B.sasproject' });
    expect(duringDialog).toBeNull();
    expect(duringCopy).toMatchObject({ kind: 'save-as' });
    expect(session.saveCoreProjectAs).toHaveBeenCalledWith('/m/B.sasproject', { cancelToken: expect.any(String) });
    expect(getProjectTransitionInProgress()).toBeNull();
  });

  it('saveAs: a cancelled dialog copies nothing and never takes the guard', async () => {
    setCurrentCoreProject(core);
    (dialog.showSaveDialog as jest.Mock).mockResolvedValue({ canceled: true } as never);
    expect(await call('project:saveAs', core.id)).toMatchObject({ success: false, cancelled: true });
    expect(session.saveCoreProjectAs).not.toHaveBeenCalled();
  });

  describe('saveAs onto an existing project (replace only when the user confirmed that exact final path)', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'save-as-replace-'));
      fs.mkdirSync(path.join(dir, 'Song.sasproject'));
      setCurrentCoreProject(core);
      (dialog.showSaveDialog as jest.Mock).mockReset();
      (dialog.showMessageBox as jest.Mock).mockReset();
      (session.saveCoreProjectAs as jest.Mock).mockClear();
      (session.saveCoreProjectAs as jest.Mock).mockImplementation(async (p: unknown, opts?: unknown) => ({ success: true, filePath: p, ...((opts as { replace?: boolean } | undefined)?.replace ? { replaced: true } : {}) }));
    });
    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const pick = (name: string): void => {
      (dialog.showSaveDialog as jest.Mock).mockResolvedValue({ canceled: false, filePath: path.join(dir, name) } as never);
    };

    it('the picker asks Linux to confirm an existing name', async () => {
      pick('New.sasproject');
      await call('project:saveAs', core.id);
      expect((dialog.showSaveDialog as jest.Mock).mock.calls[0][1]).toMatchObject({ properties: ['showOverwriteConfirmation'] });
    });

    it('a new name: a plain Save As, no question, no replace', async () => {
      pick('New.sasproject');
      expect(await call('project:saveAs', core.id)).toEqual({ success: true, filePath: path.join(dir, 'New.sasproject'), documentPath: path.join(dir, 'New.sasproject') });
      expect((session.saveCoreProjectAs as jest.Mock).mock.calls).toEqual([[path.join(dir, 'New.sasproject'), { cancelToken: expect.any(String) }]]);
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
    });

    it('the exact name the OS dialog returned exists: its question was the yes, so replace is passed', async () => {
      pick('Song.sasproject');
      expect(await call('project:saveAs', core.id)).toEqual({ success: true, filePath: path.join(dir, 'Song.sasproject'), documentPath: path.join(dir, 'Song.sasproject'), replaced: true });
      expect((session.saveCoreProjectAs as jest.Mock).mock.calls).toEqual([[path.join(dir, 'Song.sasproject'), { replace: true, cancelToken: expect.any(String) }]]);
      expect(dialog.showMessageBox).not.toHaveBeenCalled();
    });

    it('the extension gap, answered Replace: the app asks about the longer name, then replace is passed', async () => {
      pick('Song');
      (dialog.showMessageBox as jest.Mock).mockResolvedValue({ response: 0 } as never);
      expect(await call('project:saveAs', core.id)).toMatchObject({ success: true, replaced: true });
      const [, question] = (dialog.showMessageBox as jest.Mock).mock.calls[0] as [unknown, Record<string, unknown>];
      expect(question).toMatchObject({ message: '“Song.sasproject” already exists. Do you want to replace it?', buttons: ['Replace', 'Cancel'], defaultId: 1, cancelId: 1 });
      expect((session.saveCoreProjectAs as jest.Mock).mock.calls).toEqual([[path.join(dir, 'Song.sasproject'), { replace: true, cancelToken: expect.any(String) }]]);
    });

    it('the extension gap, answered Cancel: nothing is copied and the guard is never taken', async () => {
      pick('Song');
      (dialog.showMessageBox as jest.Mock).mockResolvedValue({ response: 1 } as never);
      expect(await call('project:saveAs', core.id)).toMatchObject({ success: false, cancelled: true });
      expect(dialog.showMessageBox).toHaveBeenCalledTimes(1);
      expect(session.saveCoreProjectAs).not.toHaveBeenCalled();
      expect(getProjectTransitionInProgress()).toBeNull();
    });

    describe('files that the song needs are gone', () => {
      const missing = [{ file: 'audio/a.wav', scene: 'Verse', track: 'Keys', clip: 'c1' }];
      const gone = { success: false, errorCode: 'SAVE_AS_SOUNDS_MISSING', error: 'Nothing was saved: 1 file …', missing };
      const save = { menu: () => call('project:saveAs', core.id), question: () => saveOpenProjectAs({ isDestroyed: () => false, webContents: { send: (_: string, state: unknown) => told.push(state) } } as never) };
      const told: unknown[] = [];
      it.each(['menu', 'question'] as const)('from the %s: asked by name with nothing held, and a yes saves without them at the same place', async (door) => {
        pick('Song.sasproject');
        (session.saveCoreProjectAs as jest.Mock).mockImplementationOnce(async () => gone);
        let held: unknown = 'unset';
        (dialog.showMessageBox as jest.Mock).mockImplementation(async () => { held = getProjectTransitionInProgress(); return { response: 0 }; });
        expect(await save[door]()).toMatchObject({ success: true, filePath: path.join(dir, 'Song.sasproject') });
        const [, question] = (dialog.showMessageBox as jest.Mock).mock.calls[0] as [unknown, Record<string, unknown>];
        expect(question).toMatchObject({ message: expect.stringMatching(/Save without it\?$/), detail: expect.stringContaining('an audio clip on "Keys" in "Verse"') });
        expect(held).toBeNull();
        expect((session.saveCoreProjectAs as jest.Mock).mock.calls).toEqual([[path.join(dir, 'Song.sasproject'), { replace: true, cancelToken: expect.any(String) }], [path.join(dir, 'Song.sasproject'), { replace: true, leaveOut: true, cancelToken: expect.any(String) }]]);
        expect(dialog.showSaveDialog).toHaveBeenCalledTimes(1);
        if (door === 'question') expect(told).toEqual([{ loading: true, saving: true }, { loading: false }, { loading: true, saving: true }, { loading: false }]);
      });

      it.each(['menu', 'question'] as const)('from the %s: Cancel ends the copy that is being made, and is no failure', async (door) => {
        pick('New.sasproject');
        told.length = 0;
        let end: (saved: unknown) => void = () => undefined;
        let token: unknown;
        (session.saveCoreProjectAs as jest.Mock).mockImplementationOnce((_: unknown, opts: unknown) => {
          token = (opts as { cancelToken: string }).cancelToken;
          return new Promise((resolve) => { end = resolve; });
        });
        const cancel = jest.fn(async () => { end({ success: false, errorCode: 'SAVE_AS_CANCELLED', error: 'Nothing was saved: Save As was cancelled.' }); return { ok: true, data: { cancelled: true } }; });
        (getSharedEngine as jest.Mock).mockResolvedValue({ coreProjectSaveAsCancel: cancel } as never);
        const saved = save[door]();
        while (token === undefined) await new Promise((resolve) => { setTimeout(resolve, 1); });
        expect(hearCopyNotice({ kind: 'saveAsProgress', cancelToken: token, doneBytes: 5, totalBytes: 9 })).toBe(true);
        expect(await handlers.get('project:cancelSaveAs')!({})).toEqual({ success: true, ended: true });
        expect(cancel).toHaveBeenCalledWith(token);
        expect(await saved).toMatchObject({ success: false, cancelled: true });
        if (door === 'question') expect(told).toEqual([{ loading: true, saving: true }, { loading: true, saving: true, progress: { doneBytes: 5, totalBytes: 9 } }, { loading: false }]);
      });

      it.each(['menu', 'question'] as const)('from the %s: a no saves nothing and is no failure', async (door) => {
        pick('New.sasproject');
        (session.saveCoreProjectAs as jest.Mock).mockImplementationOnce(async () => gone);
        (dialog.showMessageBox as jest.Mock).mockResolvedValue({ response: 1 } as never);
        expect(await save[door]()).toMatchObject({ success: false, cancelled: true });
        expect(session.saveCoreProjectAs).toHaveBeenCalledTimes(1);
      });
    });

    it('a refused replace reaches the user in the session\'s words', async () => {
      pick('Song.sasproject');
      (session.saveCoreProjectAs as jest.Mock).mockImplementationOnce(async () => ({ success: false, errorCode: 'SAVE_AS_REPLACE_UNSUPPORTED', error: "A project can't be replaced safely on this disk or system yet, so nothing was changed. Choose another name." }));
      expect(await call('project:saveAs', core.id)).toMatchObject({ success: false, error: "A project can't be replaced safely on this disk or system yet, so nothing was changed. Choose another name." });
    });
  });

  it('S-572 saveAs: a refusal known before the dialog is answered in words and no dialog is shown', async () => {
    setCurrentCoreProject(core);
    (dialog.showSaveDialog as jest.Mock).mockClear();
    (session.coreSaveAsRefusal as jest.Mock).mockReturnValueOnce({ success: false, errorCode: 'READ_ONLY', error: "This project is read-only (reader mode: newer), so it can't be copied with Save As." });
    expect(await call('project:saveAs', core.id)).toEqual({ success: false, error: "This project is read-only (reader mode: newer), so it can't be copied with Save As." });
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
    expect(session.saveCoreProjectAs).not.toHaveBeenCalled();
  });

  it('with a core project open: getState answers from the session, launchProject short-circuits', async () => {
    setCurrentCoreProject(core);
    expect(await call('binding:getState')).toEqual({ success: true, core: true });
    expect(await call('binding:launchProject')).toEqual({ success: true, projectPath: core.path, projectId: core.id });
  });

  it('S-591C: with none open the app is unbound, there is nothing to launch, and the legacy binding channels are gone', async () => {
    setCurrentCoreProject(null);
    expect(await call('binding:getState')).toMatchObject({ success: true, state: 'UNBOUND', boundProject: null, canOperate: false, requiredAction: 'none' });
    expect(await call('binding:launchProject')).toEqual({ success: false, error: 'No project is open.' });
    for (const ch of ['binding:bind', 'binding:bindWithPath', 'binding:unbind', 'binding:getBoundProject']) expect(handlers.has(ch)).toBe(false);
  });
});
