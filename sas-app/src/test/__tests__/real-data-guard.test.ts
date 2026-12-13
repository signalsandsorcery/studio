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
import Database from 'better-sqlite3';

const REAL = path.join(os.userInfo().homedir, 'Library', 'Application Support', 'signals-and-sorcery');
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
    expect(() => fs.copyFileSync(path.join(os.tmpdir(), 'x'), NOWHERE)).toThrow(guard);
    await expect(fs.promises.readFile(NOWHERE)).rejects.toThrow(guard);
  });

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
