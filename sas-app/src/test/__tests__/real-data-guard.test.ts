/**
 * @jest-environment node
 *
 * S-246b: the driver-level guard (jest.real-data-guard.js, loaded by jest.setup.js) refuses any touch
 * of the user's real data folder from a test. Every probe here is harmless even WITHOUT the guard (a
 * read-only must-exist open / a read of a file that doesn't exist / `true`), so this test can never
 * itself touch the real folder; it asserts the refusal came from the guard.
 */
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { promisify } from 'util';
import Database from 'better-sqlite3';

const HOME = os.userInfo().homedir;
const REAL = process.platform === 'win32'
  ? path.join(HOME, 'AppData', 'Roaming', 'signals-and-sorcery')
  : path.join(HOME, 'Library', 'Application Support', 'signals-and-sorcery');
const NOWHERE = path.join(REAL, `no-such-file-${process.pid}.db`);
const guard = /\[real-data-guard\]/;

describe('S-246b: the real-data guard (driver level)', () => {
  it('better-sqlite3 refuses a path in the real folder (new and called), and file: URIs', () => {
    expect(() => new Database(NOWHERE, { readonly: true, fileMustExist: true })).toThrow(guard);
    expect(() => (Database as unknown as (p: string, o: object) => unknown)(NOWHERE, { readonly: true, fileMustExist: true })).toThrow(guard);
    expect(() => new Database(`file:${NOWHERE}?mode=ro`, { readonly: true, fileMustExist: true })).toThrow(guard);
  });

  it('fs refuses reads, writes and copies there (sync and promises)', async () => {
    expect(() => fs.readFileSync(NOWHERE)).toThrow(guard);
    // An address made by a page's own URL class: Node takes it, so the guard has to know it.
    const { href, protocol } = pathToFileURL(NOWHERE);
    expect(() => fs.readFileSync({ href, protocol } as unknown as URL)).toThrow(guard);
    expect(() => fs.copyFileSync(path.join(os.tmpdir(), 'x'), NOWHERE)).toThrow(guard);
    await expect(fs.promises.readFile(NOWHERE)).rejects.toThrow(guard);
  });

  if (process.platform === 'win32') {
    it('knows the folder in other letters, by an address and in the local data too', () => {
      expect(() => fs.readFileSync(NOWHERE.toUpperCase())).toThrow(guard);
      expect(() => fs.readFileSync(pathToFileURL(NOWHERE))).toThrow(guard);
      expect(() => fs.readFileSync(NOWHERE.replace('Roaming', 'Local'))).toThrow(guard);
      expect(() => childProcess.spawnSync('true', [NOWHERE.toLowerCase()])).toThrow(guard);
    });
  }

  it('child processes whose command line names the folder are refused', () => {
    expect(() => childProcess.spawnSync('true', [NOWHERE])).toThrow(guard);
  });

  it('everything else works as before: :memory:, temp files, other commands', () => {
    const db = new Database(':memory:');
    expect(db.prepare('SELECT 1 AS one').get()).toEqual({ one: 1 });
    db.close();
    const tmp = path.join(os.tmpdir(), `guard-${process.pid}.txt`);
    fs.writeFileSync(tmp, 'ok');
    expect(fs.readFileSync(tmp, 'utf8')).toBe('ok');
    fs.unlinkSync(tmp);
    expect(childProcess.spawnSync('true', []).status).toBe(0);
  });
});

/** Each of these would do no harm if the guard were gone: the file is not there, and the command does nothing. */
describe('a test leaves the computer it runs on as it is', () => {
  const refused = '[this-computer-guard]';
  const elsewhere = path.join(os.userInfo().homedir, '.local', 'bin', 'no-such-file-of-a-test');

  it('runs nothing as administrator and no script for other apps, however it is asked for', async () => {
    for (const [program, args] of [['osascript', ['-e', '1']], ['/usr/bin/osascript', ['-e', '1']], ['sudo', ['-n', 'true']], ['pkexec', ['--version']], ['sh', ['-c', 'true && sudo -n true']]] as const) {
      expect(() => childProcess.spawn(program, args)).toThrow(refused);
      expect(() => childProcess.spawnSync(program, args)).toThrow(refused);
      expect(() => childProcess.execFileSync(program, args)).toThrow(refused);
      await expect(promisify(childProcess.execFile)(program, [...args])).rejects.toThrow(refused);
    }
    expect(() => childProcess.execSync('sudo -n true')).toThrow(refused);
    expect(() => childProcess.exec('sudo -n true')).toThrow(refused);
  });

  it('writes, moves and deletes nothing outside the repository and the temp folders, and still reads there', async () => {
    for (const place of [elsewhere, '/usr/local/bin/no-such-folder/file', '/etc/no-such-folder/file']) {
      expect(() => fs.unlinkSync(place)).toThrow(refused);
      expect(() => fs.renameSync(place, path.join(os.tmpdir(), 'moved-here'))).toThrow(refused);
      expect(() => fs.openSync(place, 'r+')).toThrow(refused);
      await expect(fs.promises.rm(place)).rejects.toThrow(refused);
      expect(() => fs.readFileSync(place)).toThrow('ENOENT');
      expect(() => fs.openSync(place, 'r')).toThrow('ENOENT');
    }
    // Windows' TEMP can have a short name (SOMEBO~1), and what runs a test may use the long one.
    const own = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-')));
    fs.copyFileSync(__filename, path.join(own, 'copy'));
    fs.rmSync(own, { recursive: true });
    expect(fs.existsSync(own)).toBe(false);
  });
});
