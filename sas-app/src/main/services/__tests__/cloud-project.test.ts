/**
 * @jest-environment node
 *
 * A project in a cloud folder: copied here, checked and opened, or the copy from before is opened. The projects are made up.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockSwitch = jest.fn();
const mockPrepared = jest.fn();
const mockLocal = jest.fn();
const mockBox = jest.fn();
jest.mock('electron', () => ({ dialog: { showMessageBox: (...a: unknown[]) => mockBox(...a) } }));
jest.mock('../project-switch-service', () => ({ switchToProjectById: (...a: unknown[]) => mockSwitch(...a) }));
const mockPlace = (folder: string, name: string): string => {
  for (let i = 1; ; i++) {
    const p = path.join(folder, `${i === 1 ? name : `${name} ${i}`}.sasproject`);
    if (!fs.existsSync(p)) return p;
  }
};
jest.mock('../core-project-session', () => ({
  openPreparedCoreProject: (...a: unknown[]) => mockPrepared(...a),
  uniquePackagePath: (folder: string, name: string) => mockPlace(folder, name),
  localCopiesOf: (...a: unknown[]) => mockLocal(...a),
}));

import { cloudProjectFacts, copyProjectInto, openForPerson } from '../cloud-project';
import { endCopy, type CopyProgress, type SavingState } from '../save-as-copy';

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const tone = Buffer.from(Array.from({ length: 50_000 }, (_, i) => (i * 7919) % 251));
let root: string, cloud: string, projects: string;

function writeProject(at: string): void {
  const files: Record<string, Buffer> = { 'project.json': Buffer.from(JSON.stringify({ id: 'u-1', name: 'Song' })), [`audio/${sha(tone)}.wav`]: tone };
  const manifest = {
    schema: 'sas-project/1', generation: 4, savedAt: '2026-12-30T10:00:00.000Z',
    files: Object.fromEntries(Object.entries(files).map(([k, b]) => [k, { sha256: sha(b), size: b.length }])), logs: {},
    audio: { [sha(tone)]: { mode: 'embedded', ext: 'wav' } },
  };
  for (const [rel, bytes] of Object.entries({ ...files, 'manifest.json': Buffer.from(JSON.stringify(manifest)) })) {
    fs.mkdirSync(path.dirname(path.join(at, rel)), { recursive: true });
    fs.writeFileSync(path.join(at, rel), bytes);
  }
}
const tree = (dir: string): Record<string, string> => Object.fromEntries((fs.readdirSync(dir, { recursive: true }) as string[])
  .filter((rel) => fs.statSync(path.join(dir, rel)).isFile()).sort().map((rel) => [rel, sha(fs.readFileSync(path.join(dir, rel)))]));
const left = (): string[] => (fs.existsSync(projects) ? fs.readdirSync(projects) : []);
const copy = (o: Partial<Parameters<typeof copyProjectInto>[2]> = {}) =>
  copyProjectInto(cloud, projects, { place: (name) => mockPlace(projects, name), signal: new AbortController().signal, ...o });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-project-'));
  cloud = path.join(root, 'Dropbox', 'Song.sasproject');
  projects = path.join(root, 'projects');
  writeProject(cloud);
  for (const mock of [mockSwitch, mockPrepared, mockLocal, mockBox]) mock.mockReset();
  mockLocal.mockResolvedValue([]);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('the copy', () => {
  it('is the project byte for byte without lock, cache and Finder file; twice makes two; the source is as it was', async () => {
    const whole = tree(cloud);
    fs.writeFileSync(path.join(cloud, '.lock'), 'held');
    fs.writeFileSync(path.join(cloud, '.DS_Store'), 'x');
    fs.mkdirSync(path.join(cloud, '.cache'));
    fs.writeFileSync(path.join(cloud, '.cache', 'peaks'), 'x');
    const before = tree(cloud);
    const told: CopyProgress[] = [];
    expect(await copy({ told: (p) => told.push(p) })).toEqual({ ok: true, path: path.join(projects, 'Song.sasproject') });
    expect(await copy()).toEqual({ ok: true, path: path.join(projects, 'Song 2.sasproject') });
    expect(tree(path.join(projects, 'Song.sasproject'))).toEqual(whole);
    expect(tree(cloud)).toEqual(before);
    expect(left().sort()).toEqual(['Song 2.sasproject', 'Song.sasproject']);
    expect(told[0].doneBytes).toBe(0);
    expect(told.at(-1)!.doneBytes).toBe(told[0].totalBytes);
  });

  (process.platform === 'darwin' ? it : it.skip)('carries no mark of the cloud service: a marked copy would be refused again', async () => {
    const { execFileSync } = jest.requireActual<typeof import('child_process')>('child_process');
    for (const at of [cloud, path.join(cloud, 'project.json')]) execFileSync('/usr/bin/xattr', ['-w', 'com.dropbox.attributes', 'x', at]);
    expect((await copy()).ok).toBe(true);
    expect(execFileSync('/usr/bin/xattr', ['-r', path.join(projects, 'Song.sasproject')]).toString()).not.toContain('dropbox');
  });

  it.each<[string, () => void, string, RegExp]>([
    ['a file that iCloud has not downloaded', () => fs.renameSync(path.join(cloud, 'project.json'), path.join(cloud, '.project.json.icloud')), 'CLOUD_FILE_NOT_HERE', /"project\.json" is not on this computer yet/],
    ['a file that is missing', () => fs.rmSync(path.join(cloud, 'project.json')), 'PROJECT_INCOMPLETE', /wait until it is done/],
    ['a sound cut short', () => fs.truncateSync(path.join(cloud, 'audio', `${sha(tone)}.wav`), 9), 'PROJECT_INCOMPLETE', /missing or damaged/],
    ['a link out of the project', () => fs.symlinkSync(root, path.join(cloud, 'out')), 'PROJECT_FOLDER', /neither a file nor a folder: out/],
  ])('%s: refused in words, nothing is left behind', async (_what, spoil, errorCode, words) => {
    spoil();
    expect(await copy()).toEqual({ ok: false, errorCode, error: expect.stringMatching(words) });
    expect(left()).toEqual([]);
  });

  it('no room on the disk is said before anything is written', async () => {
    expect(await copy({ freeBytes: async () => 10 })).toMatchObject({ ok: false, errorCode: 'DISK_FULL' });
    expect(left()).toEqual([]);
  });

  it('a Cancel ends it at once and leaves nothing behind', async () => {
    const stop = new AbortController();
    expect(await copy({ signal: stop.signal, told: () => stop.abort(new Error('cancelled')) })).toMatchObject({ ok: false, errorCode: 'COPY_CANCELLED' });
    for (let i = 0; i < 100 && left().length > 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(left()).toEqual([]);
  });
});

describe('opening for a person', () => {
  const refused = { success: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: 'in a cloud folder' };
  const window = {} as never;
  const states: SavingState[] = [];
  const open = () => openForPerson(window, cloud, { discardUnsaved: true }, (s) => states.push(s));
  beforeEach(() => {
    states.length = 0;
    mockPrepared.mockImplementation(async (prepare: (folder: string) => Promise<{ ok: boolean; path: string }>) => {
      const made = await prepare(projects);
      return made.ok ? { success: true, projectId: `core:${made.path}`, projectPath: made.path } : { success: false, ...made };
    });
  });

  it('asks nothing when the project opens, and nothing for another refusal', async () => {
    for (const answer of [{ success: true, projectId: 'core:x' }, { success: false, errorCode: 'PROJECT_LOCKED', error: 'open elsewhere' }]) {
      mockSwitch.mockResolvedValueOnce(answer);
      expect(await open()).toBe(answer);
    }
    expect(mockBox).not.toHaveBeenCalled();
  });

  it('one press copies and opens; the window hears that it copies, and that it is over', async () => {
    mockSwitch.mockResolvedValueOnce(refused);
    mockBox.mockResolvedValueOnce({ response: 0 });
    const made = path.join(projects, 'Song.sasproject');
    expect(await open()).toMatchObject({ success: true, kind: 'core', projectId: `core:${made}`, projectPath: made });
    expect(mockBox.mock.calls[0][1]).toMatchObject({ message: expect.stringContaining('"Song"'), buttons: ['Copy to Local Projects and Open', 'Cancel'], defaultId: 0 });
    expect(states).toContainEqual({ loading: true, saving: true, here: true });
    expect(states.at(-1)).toEqual({ loading: false });
    expect(mockPrepared).toHaveBeenCalledWith(expect.any(Function), { discardUnsaved: true });
  });

  it('Cancel in the question changes nothing and is no error', async () => {
    mockSwitch.mockResolvedValueOnce(refused);
    mockBox.mockResolvedValueOnce({ response: 1 });
    expect(await open()).toMatchObject({ success: false, cancelled: true });
    expect(left()).toEqual([]);
  });

  it('a copy made before comes first, so the work since then is not left behind; copying again is the second button', async () => {
    const mine = path.join(projects, 'Song.sasproject');
    writeProject(mine);
    mockLocal.mockResolvedValue([{ path: mine, savedAt: '2026-12-31T10:00:00.000Z' }]);
    mockSwitch.mockResolvedValueOnce(refused).mockResolvedValueOnce({ success: true, projectId: `core:${mine}` });
    mockBox.mockResolvedValueOnce({ response: 0 });
    expect(await open()).toMatchObject({ success: true, projectId: `core:${mine}` });
    expect(mockLocal).toHaveBeenCalledWith(cloud, 'u-1');
    expect(mockBox.mock.calls[0][1]).toMatchObject({ buttons: ['Open the Copy on This Computer', 'Copy Again and Open', 'Cancel'], cancelId: 2 });
    expect(left()).toEqual(['Song.sasproject']);
    mockSwitch.mockResolvedValueOnce(refused);
    mockBox.mockResolvedValueOnce({ response: 1 });
    expect(await open()).toMatchObject({ success: true, projectPath: path.join(projects, 'Song 2.sasproject') });
  });

  it('the Cancel of the window that waits ends the copy, and is no error', async () => {
    mockSwitch.mockResolvedValueOnce(refused);
    mockBox.mockResolvedValueOnce({ response: 0 });
    const engine = jest.fn();
    const r = await openForPerson(window, cloud, {}, (s) => { if (s.loading && !s.progress) void endCopy(engine); });
    expect(r).toMatchObject({ success: false, cancelled: true });
    expect(engine).not.toHaveBeenCalled();
  });

  it('what cannot be read at once is not waited for', async () => {
    fs.writeFileSync(path.join(cloud, 'manifest.json'), 'half');
    mockLocal.mockReturnValue(new Promise(() => undefined));
    expect(await cloudProjectFacts(cloud, 50)).toEqual({ savedAt: null, localCopies: [] });
    expect(await cloudProjectFacts(path.join(root, 'Gone.sasproject'))).toEqual({ savedAt: null, localCopies: [] });
  });
});
