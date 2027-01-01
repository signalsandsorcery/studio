/**
 * @jest-environment node
 *
 * On Linux a project in the folder of a sync program is refused before anything closes, as the engine would refuse it
 * after the close: by the folder's name, or by what the program leaves at the top of it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cloudSyncedReason, describeOpenFailure, preflightCreateTarget, preflightOpenTarget } from '../core-project-session';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const on = (value: NodeJS.Platform): void => void Object.defineProperty(process, 'platform', { ...platform, value });
let top = '';
let home = '';

/** A folder below `top`, with a project in it. Where `mark` is given the sync program left that at `folder`. */
function song(folder: string, mark?: string): string {
  const project = path.join(top, folder, 'Songs', 'Lied.sasproject');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'manifest.json'), JSON.stringify({ schema: 'sas-project/1' }));
  if (mark) {
    const file = path.join(top, folder, mark);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (mark.endsWith('/')) fs.mkdirSync(file);
    else fs.writeFileSync(file, '');
  }
  return project;
}

beforeEach(() => {
  top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'linux-cloud-')));
  home = path.join(top, 'home', 'me');
  fs.mkdirSync(home, { recursive: true });
  on('linux');
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  fs.rmSync(top, { recursive: true, force: true });
});

test.each([
  ['home/me/Dropbox', undefined, 'Dropbox'],
  ['disk/dropbox', undefined, 'Dropbox'],
  ['disk/Files', '.dropbox', 'Dropbox'],
  ['home/me/OneDrive', undefined, 'OneDrive'],
  ['home/me/OneDrive - Firma', undefined, 'OneDrive'],
  ['home/me/Nextcloud', '._sync_0123abcd.db', 'Nextcloud or ownCloud'],
  ['home/me/Cloud', '.sync_0123abcd.db', 'Nextcloud or ownCloud'],
  ['disk/Shared', '.stfolder/', 'Syncthing'],
  ['home/me/Shared', '.sync/IgnoreList', 'Resilio Sync'],
])('%s with %s is refused before the close, by the name of the service', (folder, mark, service) => {
  const project = song(folder, mark);
  expect(cloudSyncedReason(project, home)).toBe(service);
  for (const refused of [preflightOpenTarget(project, home), preflightCreateTarget(path.join(path.dirname(project), 'New.sasproject'), home)]) {
    expect(refused).toMatchObject({ ok: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: expect.stringContaining(`(${service})`) });
  }
});

test.each([
  ['home/me/Music', undefined],
  ['home/me/My Dropbox songs', undefined],
  ['home/me/OneDriveBackup', undefined],
  ['home/me/Music/OneDrive', undefined],
  // A folder of that name which no program syncs: the engine works in it.
  ['home/me/Nextcloud', undefined],
  ['home/me/Music', '.sync/other'],
  ['home/me/Music', 'sync_notes.db'],
])('%s with %s is no cloud folder', (folder, mark) => {
  const project = song(folder, mark);
  expect(cloudSyncedReason(project, home)).toBeNull();
  expect(preflightOpenTarget(project, home)).toEqual({ ok: true });
});

test('the home and what is above it are not looked into', () => {
  const project = song('home/me/Music');
  fs.writeFileSync(path.join(home, '.dropbox'), '');
  fs.writeFileSync(path.join(top, 'home', '.dropbox'), '');
  expect(cloudSyncedReason(project, home)).toBeNull();
});

test('a link into the folder leads there', () => {
  const project = song('disk/Files', '.dropbox');
  fs.symlinkSync(path.dirname(project), path.join(home, 'Songs'));
  expect(cloudSyncedReason(path.join(home, 'Songs', 'Lied.sasproject'), home)).toBe('Dropbox');
});

test('the words name the services that Linux has, and the other systems keep theirs', () => {
  expect(describeOpenFailure('PROJECT_CLOUD_SYNCED', '')).toContain('(OneDrive, Nextcloud, Dropbox)');
  const project = song('home/me/Dropbox');
  for (const [system, words] of [['darwin', '(iCloud Drive, Dropbox)'], ['win32', '(OneDrive, Dropbox)']] as const) {
    on(system);
    expect(describeOpenFailure('PROJECT_CLOUD_SYNCED', '')).toContain(words);
    expect(cloudSyncedReason(project, home)).toBeNull();
  }
});
