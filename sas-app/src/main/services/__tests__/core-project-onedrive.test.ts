/**
 * @jest-environment node
 *
 * On Windows a project folder inside OneDrive is refused before anything closes, and the message names OneDrive. OneDrive
 * often holds Documents and Desktop there without the user having chosen so.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { cloudSyncedReason, defaultCoreProjectsFolder, describeOpenFailure, preflightCreateTarget, preflightOpenTarget } from '../core-project-session';

const KEYS = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'];
const saved = KEYS.map((k) => [k, process.env[k]] as const);
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const on = (value: NodeJS.Platform): void => void Object.defineProperty(process, 'platform', { ...platform, value });
let home = '';
let drive = '';

beforeEach(() => {
  home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'onedrive-')));
  drive = path.join(home, 'OneDrive - Firma');
  fs.mkdirSync(path.join(drive, 'Dokumente'), { recursive: true });
  for (const k of KEYS) delete process.env[k];
  on('win32');
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test.each(KEYS)('a project in the folder that %s names is refused before the close, by name', (key) => {
  process.env[key] = drive;
  const project = path.join(drive, 'Dokumente', 'Lied.sasproject');
  expect(preflightOpenTarget(project, home)).toMatchObject({ ok: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: expect.stringContaining('OneDrive') });
  expect(preflightCreateTarget(project, home)).toMatchObject({ ok: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: expect.stringContaining('OneDrive') });
  expect(cloudSyncedReason(project.toUpperCase(), home)).toBe('OneDrive');
});

test('a folder beside it, and no OneDrive at all, are allowed', () => {
  process.env.OneDrive = drive;
  expect(cloudSyncedReason(path.join(home, 'OneDrive - Firma 2', 'Lied.sasproject'), home)).toBeNull();
  delete process.env.OneDrive;
  expect(cloudSyncedReason(path.join(drive, 'Lied.sasproject'), home)).toBeNull();
});

test('the words name the system\'s own cloud folder', () => {
  expect(describeOpenFailure('PROJECT_CLOUD_SYNCED', '')).toContain('OneDrive');
  expect(describeOpenFailure('PROJECT_CLOUD_SYNCED', '')).not.toContain('iCloud');
  on('darwin');
  process.env.OneDrive = drive;
  expect(describeOpenFailure('PROJECT_CLOUD_SYNCED', '')).toContain('iCloud Drive');
  expect(cloudSyncedReason(path.join(drive, 'Lied.sasproject'), home)).toBeNull();
});

test('a PC on which OneDrive holds Music, Documents and Desktop: a new song has its place, and each refusal names it', () => {
  process.env.OneDrive = path.join(os.homedir(), 'OneDrive');
  const place = defaultCoreProjectsFolder();
  expect(cloudSyncedReason(place, os.homedir())).toBeNull();
  for (const name of ['Music', 'Documents', 'Desktop']) {
    const song = path.join(os.homedir(), 'OneDrive', name, 'Lied.sasproject');
    for (const r of [preflightCreateTarget(song, os.homedir()), preflightOpenTarget(song, os.homedir())]) {
      expect(r).toMatchObject({ ok: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: expect.stringContaining(`only on this computer`) });
      expect((r as { error: string }).error).toContain(place);
    }
  }
});
