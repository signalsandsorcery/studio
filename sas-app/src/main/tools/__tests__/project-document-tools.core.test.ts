/**
 * @jest-environment node
 *
 * S-704 (D-499 headless, plan S-699 §13.4): `project_open` takes the project:open IPC's core fork, and `project_close`
 * closes the open core project. Under the core flag a `.sasproject` package goes to `switchToProjectById('core:<path>')`
 * in ONE `open-file` transition, never to the `.sas` importer (S-880 P10b: there is no engine flag to refuse it).
 * `project_close` calls `closeCoreProject` once on a core project, answers `closed: false` with none open, refuses a
 * legacy project, and is refused while another transition runs. Engine-free: every service is mocked.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockSwitch = jest.fn();
const mockOpenWebSong = jest.fn<Promise<Record<string, unknown>>, [string]>();
jest.mock('../../services/web-song-open', () => ({ openWebSong: (file: string) => mockOpenWebSong(file) }));
const mockOpenArchive = jest.fn<Promise<Record<string, unknown>>, [string, unknown]>();
jest.mock('../../services/project-archive', () => ({ openProjectArchive: (file: string, hooks: unknown) => mockOpenArchive(file, hooks) }));
jest.mock('../../services/project-switch-service', () => ({ switchToProjectById: (...a: unknown[]) => mockSwitch(...a) }));


const mockCopyHere = jest.fn();
jest.mock('../../services/cloud-project', () => ({
  copyProjectHereAndOpen: (...a: unknown[]) => mockCopyHere(...a), cloudProjectFacts: async () => ({ savedAt: null, localCopies: mockLocalCopies() }),
}));
const mockLocalCopies = jest.fn();

const mockCore = { value: null as null | { id: string; path: string; name: string; mode: string; readOnlyWhy: string | null; notices?: { kind: string }[] } };
jest.mock('../../services/core-project-state', () => ({ getCurrentCoreProject: () => mockCore.value }));

const mockClose = jest.fn();
jest.mock('../../services/core-project-session', () => ({
  REFUSE_LEGACY_IN_CORE_ONLY: 'This project was made with version 5.1 or earlier. This version cannot open or convert it yet. Nothing was opened or changed.',
  LEGACY_PROJECT_REFUSED_CODE: 'LEGACY_REFUSED',
  closeCoreProject: (...a: unknown[]) => mockClose(...a),
}));

const mockLegacy = { value: null as null | { id: string; name: string } };
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => mockLegacy.value },
}));

import { project_close, project_open, project_switch, projectDocumentTools } from '../project-document-tools';
import { runExclusiveProjectTransition, TRANSITION_STARTER_TOOLS } from '../../services/project-transition-guard';
import { classifyToolForCore } from '../tool-core-classification';

let dir: string;
let pkg: string;
let sas: string;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  mockCore.value = null;
  mockLegacy.value = null;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's704-open-'));
  pkg = path.join(dir, 'Jazz Funk.sasproject');
  fs.mkdirSync(pkg);
  sas = path.join(dir, 'Old Song.sas');
  fs.writeFileSync(sas, 'zip');
  mockSwitch.mockImplementation(async (id: string) => {
    if (typeof id === 'string' && id.startsWith('core:')) {
      mockCore.value = { id, path: id.slice(5), name: 'Jazz Funk', mode: 'readWrite', readOnlyWhy: null };
      return { success: true, kind: 'core', projectId: id };
    }
    return { success: true, projectId: id, projectPath: '/x' };
  });
  mockClose.mockResolvedValue({ success: true });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('project_switch identity', () => {
  it.each([true, false])('uses the adopted id when available (%s)', async (resolved) => {
    const requested = 'core:' + path.join(dir, 'Alias.sasproject');
    const adopted = 'core:' + pkg;
    const expected = resolved ? adopted : requested;
    mockSwitch.mockResolvedValueOnce({ success: true, projectId: resolved ? adopted : undefined, projectPath: pkg });
    const result = await project_switch.handler({ projectId: requested });
    expect(mockSwitch).toHaveBeenCalledWith(requested, { emitSwitchedEvent: false, discardUnsaved: false });
    expect(result.changes).toMatchObject({ projectId: expected, projectPath: pkg });
    expect(result.message).toContain(expected);
    expect(result.events).toHaveLength(1);
    expect(result.events?.[0]).toMatchObject({ type: 'project:switched', payload: { projectId: expected } });
  });
});

describe('the open project has changes that could not be saved', () => {
  const error = 'The last change to "Song" is not saved, because the disk is full. Nothing was closed.';
  const dropped = { projectName: 'Song', changes: 1, cause: 'disk-full' };
  const refused = { success: false, error: 'OUTGOING_UNSAVED', message: error, remediation: { fix: expect.stringContaining('discardUnsaved: true') } };

  it('switch, open and close are refused with a code, and nothing goes on by itself', async () => {
    mockSwitch.mockResolvedValue({ success: false, errorCode: 'OUTGOING_UNSAVED', error });
    expect(await project_switch.handler({ projectId: `core:${pkg}` })).toMatchObject(refused);
    expect(await project_open.handler({ path: pkg })).toMatchObject(refused);
    expect(mockSwitch.mock.calls.map(([, how]) => (how as { discardUnsaved: boolean }).discardUnsaved)).toEqual([false, false]);
    mockCore.value = { id: `core:${pkg}`, path: pkg, name: 'Song', mode: 'readWrite', readOnlyWhy: null };
    mockClose.mockResolvedValue({ success: false, errorCode: 'OUTGOING_UNSAVED', error });
    expect(await project_close.handler({})).toMatchObject(refused);
    expect(mockClose).toHaveBeenCalledWith(expect.objectContaining({ discardUnsaved: false }));
  });

  it('discardUnsaved: true goes on, and the answer says what was given up', async () => {
    mockSwitch.mockResolvedValue({ success: true, projectId: `core:${pkg}`, dropped });
    const said = expect.stringContaining('The last change to "Song" could not be saved.');
    expect(await project_switch.handler({ projectId: `core:${pkg}`, discardUnsaved: true })).toMatchObject({ success: true, message: said, changes: { dropped } });
    expect(await project_open.handler({ path: pkg, discardUnsaved: true })).toMatchObject({ success: true, message: said, changes: { dropped } });
    expect(mockSwitch.mock.calls.map(([, how]) => (how as { discardUnsaved: boolean }).discardUnsaved)).toEqual([true, true]);
    mockCore.value = { id: `core:${pkg}`, path: pkg, name: 'Song', mode: 'readWrite', readOnlyWhy: null };
    mockClose.mockResolvedValue({ success: true, saved: false, message: 'gone', dropped });
    expect(await project_close.handler({ discardUnsaved: true })).toMatchObject({ success: true, changes: { closed: true, unsaved: true, dropped } });
  });
});

describe('project_open: the core fork', () => {
  it('a .sasproject opens on the core through switchToProjectById(core:<path>)', async () => {
    const r = await project_open.handler({ path: pkg });
    expect(r.success).toBe(true);
    expect(mockSwitch).toHaveBeenCalledTimes(1);
    expect(mockSwitch).toHaveBeenCalledWith(`core:${pkg}`, { emitSwitchedEvent: false, discardUnsaved: false });
    expect(r.changes).toEqual({ projectId: `core:${pkg}`, projectName: 'Jazz Funk', kind: 'core', outcome: 'switched', warnings: [] });
    expect(r.events?.map((e) => e.type)).toEqual(['project:switched']);
  });

  it('says what the page says about the open: a damaged save and a newer format, and nothing that only informs', async () => {
    mockSwitch.mockImplementationOnce(async (id: string) => {
      mockCore.value = { id, path: id.slice(5), name: 'Jazz Funk', mode: 'reader', readOnlyWhy: null, notices: [{ kind: 'fellBack' }, { kind: 'upgraded' }, { kind: 'formatNewer' }] };
      return { success: true, projectId: id };
    });
    const r = await project_open.handler({ path: pkg });
    expect(r.changes).toMatchObject({ warnings: [expect.stringMatching(/^The last save of this project was damaged\. /), expect.stringMatching(/made by a newer version/)] });
    expect(r.message).toMatch(/^Project 'Jazz Funk' opened\. The last save of this project was damaged\. /);
  });

  it.each([
    ['recovery', null, /^This project could not be opened normally, so it opened read-only to keep it safe\. Nothing in it can be changed\.$/],
    ['readOnly', 'the drive is read-only', /^This project can't be changed \(the drive is read-only\)\.$/],
  ])('says that nothing in it can be changed, when it opened so and no notice gives the reason (%s)', async (mode, readOnlyWhy, words) => {
    mockSwitch.mockImplementationOnce(async (id: string) => {
      mockCore.value = { id, path: id.slice(5), name: 'Jazz Funk', mode, readOnlyWhy, notices: [{ kind: 'fellBack' }] };
      return { success: true, projectId: id };
    });
    const r = await project_open.handler({ path: pkg });
    expect(r.changes).toMatchObject({ warnings: [expect.stringMatching(words), expect.stringMatching(/^The last save of this project was damaged/)] });
  });

  it('a trailing slash and a relative path resolve to the absolute package', async () => {
    const r = await project_open.handler({ path: `${pkg}/` });
    expect(r.success).toBe(true);
    expect(mockSwitch).toHaveBeenCalledWith(`core:${pkg}`, { emitSwitchedEvent: false, discardUnsaved: false });
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      mockSwitch.mockClear();
      await project_open.handler({ path: 'Jazz Funk.sasproject' });
      expect(mockSwitch).toHaveBeenCalledWith(`core:${fs.realpathSync(pkg)}`, { emitSwitchedEvent: false, discardUnsaved: false });
    } finally {
      process.chdir(cwd);
    }
  });

  it('a path inside a package opens the package around it', async () => {
    const r = await project_open.handler({ path: path.join(pkg, 'project.json') });
    expect(r.success).toBe(true);
    expect(mockSwitch).toHaveBeenCalledWith(`core:${pkg}`, { emitSwitchedEvent: false, discardUnsaved: false });
  });

  it('a project in a cloud folder is refused with the way on; copyToLocal copies it and opens the copy', async () => {
    const refusal = { success: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: 'This project is in a cloud-synced folder.' };
    mockSwitch.mockResolvedValueOnce(refusal);
    mockLocalCopies.mockReturnValueOnce([{ path: '/m/Mine.sasproject', savedAt: null }]);
    const r = await project_open.handler({ path: pkg });
    expect(r).toMatchObject({ success: false, error: 'project_cloud_synced', changes: { localCopies: [{ path: '/m/Mine.sasproject' }] } });
    expect(r.message).toContain('open /m/Mine.sasproject to go on with it');
    expect(r.message).toContain('copyToLocal: true');
    expect(mockCopyHere).not.toHaveBeenCalled();
    mockSwitch.mockResolvedValueOnce(refusal);
    mockCopyHere.mockResolvedValueOnce({ success: true, projectId: 'core:/m/New.sasproject', projectPath: '/m/New.sasproject' });
    expect(await project_open.handler({ path: pkg, copyToLocal: true })).toMatchObject({ success: true, changes: { outcome: 'copied', projectId: 'core:/m/New.sasproject', path: '/m/New.sasproject' } });
    mockCopyHere.mockClear();
    expect(await project_open.handler({ path: pkg, copyToLocal: true })).toMatchObject({ success: true, changes: { outcome: 'switched' } });
    expect(mockCopyHere).not.toHaveBeenCalled();
  });

  it('a failed core open answers its error; nothing imported', async () => {
    mockSwitch.mockResolvedValueOnce({ success: false, error: 'NOT_A_PACKAGE: not a package' });
    const r = await project_open.handler({ path: pkg });
    expect(r.success).toBe(false);
    expect(r.error).toBe('NOT_A_PACKAGE: not a package');
  });

  it('D-672: a .sas or .sasproj is refused before it is read; the file stays byte-identical; nothing imported or switched', async () => {
    const sasproj = path.join(dir, 'Old Song.sasproj');
    fs.writeFileSync(sasproj, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xde, 0xad, 0xbe, 0xef]));
    for (const file of [sas, sasproj, path.join(dir, 'Loud.SAS')]) {
      if (!fs.existsSync(file)) fs.writeFileSync(file, 'zip');
      const before = fs.readFileSync(file);
      const stat = fs.statSync(file);
      const r = await project_open.handler({ path: file });
      expect(r.success).toBe(false);
      expect(r.error).toBe('LEGACY_REFUSED');
      expect(r.message).toMatch(/^This project was made with version 5\.1 or earlier\. This version cannot open or convert it yet\./);
      expect(fs.readFileSync(file).equals(before)).toBe(true);
      expect(fs.statSync(file).mtimeMs).toBe(stat.mtimeMs);
    }
    expect(mockSwitch).not.toHaveBeenCalled();
  });

  it('D-672: a legacy path is refused even when it does not exist (no existence probe first), and a non-project path is not_a_project', async () => {
    const r = await project_open.handler({ path: path.join(dir, 'Gone.sas') });
    expect(r.error).toBe('LEGACY_REFUSED');
    const other = await project_open.handler({ path: path.join(dir, 'notes.txt') });
    expect(other.error).toBe('not_a_project');
    expect(mockSwitch).not.toHaveBeenCalled();
  });

  it('a song file saved on the Web opens as a new project, and says what did not come across', async () => {
    mockOpenWebSong.mockResolvedValueOnce({ success: true, projectId: 'core:/m/Web Song.sasproject', projectName: 'Web Song', projectPath: '/m/Web Song.sasproject', warnings: ['Kick is silent.'] });
    const song = path.join(dir, 'Web Song.SASPLAY');
    const r = await project_open.handler({ path: song });
    expect(mockOpenWebSong).toHaveBeenCalledWith(song);
    expect(r).toMatchObject({ success: true, changes: { projectId: 'core:/m/Web Song.sasproject', outcome: 'imported', kind: 'core', warnings: ['Kick is silent.'] } });
    expect(r.message).toContain('Kick is silent.');
    expect(r.events?.map((e) => e.type)).toEqual(['project:created']);
    expect(mockSwitch).not.toHaveBeenCalled();
  });

  it('a song file that cannot be read is refused in the reader\'s own words', async () => {
    mockOpenWebSong.mockResolvedValueOnce({ success: false, errorCode: 'WEB_SONG_FILE', error: 'This file is not a song.' });
    const r = await project_open.handler({ path: path.join(dir, 'Web Song.sasplay') });
    expect(r).toMatchObject({ success: false, error: 'web_song_file' });
    expect(r.message).toContain('This file is not a song.');
    expect(mockSwitch).not.toHaveBeenCalled();
  });

  it('a project file opens as a new project, and says what is not in it', async () => {
    mockOpenArchive.mockResolvedValueOnce({ success: true, projectId: 'core:/m/Song.sasproject', projectName: 'Song', projectPath: '/m/Song.sasproject', warnings: ['One sound is missing.'] });
    const file = path.join(dir, 'Song.sasproject.zip');
    const r = await project_open.handler({ path: file });
    expect(mockOpenArchive).toHaveBeenCalledWith(file, { discardUnsaved: false, emitSwitchedEvent: false });
    expect(r).toMatchObject({ success: true, changes: { projectId: 'core:/m/Song.sasproject', path: '/m/Song.sasproject', outcome: 'imported', warnings: ['One sound is missing.'] } });
    expect(r.events?.map((e) => e.type)).toEqual(['project:switched']);
  });

  it.each([['PROJECT_FILE', 'project_file'], ['PROJECT_NOT_FOUND', 'file_not_found'], ['DISK_FULL', 'DISK_FULL']])('a project file that does not open (%s) is refused as %s, in its own words', async (errorCode, error) => {
    mockOpenArchive.mockResolvedValueOnce({ success: false, errorCode, error: 'The reason.', warnings: [] });
    const r = await project_open.handler({ path: path.join(dir, 'Song.zip') });
    expect(r).toMatchObject({ success: false, error });
    expect(r.message).toContain('The reason.');
  });

  it('a busy transition is refused with the busy envelope; nothing opened', async () => {
    let release: () => void = () => undefined;
    const held = runExclusiveProjectTransition('open', 'other', () => new Promise<void>((r) => { release = r; }));
    const r = await project_open.handler({ path: pkg });
    expect(r.success).toBe(false);
    expect(r.message).toContain('Open refused');
    expect(mockSwitch).not.toHaveBeenCalled();
    release();
    await held;
  });
});

describe('project_close', () => {
  it('is registered, deferred, LIFECYCLE on core, a transition starter, emits project:closed, CLI project close', () => {
    expect(projectDocumentTools).toContain(project_close);
    expect(project_close.deferLoading).toBe(true);
    expect(project_close.emits).toEqual(['project:closed']);
    expect(project_close.cli?.command).toBe('project close');
    expect(classifyToolForCore('project_close')).toEqual({ core: 'native', route: 'as-is', why: 'lifecycle' });
    expect(TRANSITION_STARTER_TOOLS.has('project_close')).toBe(true);
  });

  it('a core project: closeCoreProject once; closed true, unsaved false; project:closed', async () => {
    mockCore.value = { id: `core:${pkg}`, path: pkg, name: 'Jazz Funk', mode: 'readWrite', readOnlyWhy: null };
    const r = await project_close.handler({});
    expect(mockClose).toHaveBeenCalledTimes(1);
    expect(r.success).toBe(true);
    expect(r.changes).toEqual({ closed: true, unsaved: false });
    expect(r.events?.[0]).toMatchObject({ type: 'project:closed', payload: { projectId: `core:${pkg}`, unsaved: false } });
  });

  it('a close whose commit did not land: closed, unsaved true, with the words', async () => {
    mockCore.value = { id: `core:${pkg}`, path: pkg, name: 'Jazz Funk', mode: 'readWrite', readOnlyWhy: null };
    mockClose.mockResolvedValueOnce({ success: true, saved: false, message: 'Jazz Funk closed without saving its last edits.' });
    const r = await project_close.handler({});
    expect(r.changes).toEqual({ closed: true, unsaved: true, message: 'Jazz Funk closed without saving its last edits.' });
    expect(r.message).toBe('Jazz Funk closed without saving its last edits.');
  });

  it.each([true, false])('a late close notice cannot reset the next binding (same id %s)', async (same) => {
    const dirty = await import('../../services/document-dirty-service');
    const { DomainEventBus } = await import('../../services/domain-event-bus');
    const id = 'core:' + pkg;
    mockCore.value = { id, path: pkg, name: 'Jazz Funk', mode: 'readWrite', readOnlyWhy: null };
    const result = await project_close.handler({});
    const event = result.events![0];
    expect(event.payload).toEqual({ projectId: id, unsaved: false });
    dirty.__resetDocumentDirtyForTesting();
    try {
      dirty.initDocumentDirtyTracking();
      const next = same ? id : 'core:' + path.join(dir, 'Next.sasproject');
      dirty.markDocumentDirty(next);
      DomainEventBus.getInstance().emit({ ...event, provenance: 'agent' });
      expect(dirty.getDocumentDirtyState()).toEqual({ projectId: next, dirty: true });
    } finally {
      dirty.__resetDocumentDirtyForTesting();
    }
  });

  it('a failed close answers its error', async () => {
    mockCore.value = { id: `core:${pkg}`, path: pkg, name: 'Jazz Funk', mode: 'readWrite', readOnlyWhy: null };
    mockClose.mockResolvedValueOnce({ success: false, error: 'RPC_TIMEOUT' });
    const r = await project_close.handler({});
    expect(r.success).toBe(false);
    expect(r.error).toBe('RPC_TIMEOUT');
  });

  it('does not encourage retry or emit a close when the take is unresolved', async () => {
    mockCore.value = { id: `core:${pkg}`, path: pkg, name: 'Jazz Funk', mode: 'readWrite', readOnlyWhy: null };
    mockClose.mockResolvedValueOnce({ success: false, errorCode: 'RECORDING_UNRESOLVED', error: 'Check the Recorder.' });
    const r = await project_close.handler({});
    expect(r).toMatchObject({ success: false, error: 'RECORDING_UNRESOLVED', remediation: { retryable: false } });
    expect(r.message).toContain('Check the Recorder');
    expect(r.events).toBeUndefined();
  });

  it('no project open: success, closed false; nothing closed', async () => {
    const r = await project_close.handler({});
    expect(r.success).toBe(true);
    expect(r.changes).toEqual({ closed: false, unsaved: false });
    expect(mockClose).not.toHaveBeenCalled();
  });

  it('a legacy project: refused unsupported_in_legacy_project; nothing closed (legacy unchanged)', async () => {
    mockLegacy.value = { id: 'legacy-1', name: 'Old Song' };
    const r = await project_close.handler({});
    expect(r.success).toBe(false);
    expect(r.error).toBe('unsupported_in_legacy_project');
    expect(mockClose).not.toHaveBeenCalled();
  });

  it('a busy transition is refused; nothing closed', async () => {
    mockCore.value = { id: `core:${pkg}`, path: pkg, name: 'Jazz Funk', mode: 'readWrite', readOnlyWhy: null };
    let release: () => void = () => undefined;
    const held = runExclusiveProjectTransition('open', 'other', () => new Promise<void>((r) => { release = r; }));
    const r = await project_close.handler({});
    expect(r.success).toBe(false);
    expect(r.message).toContain('Close refused');
    expect(mockClose).not.toHaveBeenCalled();
    release();
    await held;
  });

  it('close then reopen: the package opens again on the core', async () => {
    await project_open.handler({ path: pkg });
    await project_close.handler({});
    mockCore.value = null;
    const r = await project_open.handler({ path: pkg });
    expect(r.success).toBe(true);
    expect(mockClose).toHaveBeenCalledTimes(1);
    expect(mockSwitch).toHaveBeenCalledTimes(2);
  });
});
