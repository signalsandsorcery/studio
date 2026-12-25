/**
 * @jest-environment node
 */
/**
 * S-484: the sweeper gzips CLOSED files only and applies the caps. Never touched: the files `current` and `previous`
 * point to (mgmt's R3, the links resolved first), the newest part of a live session (the app's stand-in for the
 * core's flock; Node has none), and any file not of the D5 pattern (the lab's `salt`, anything else).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { sweepDiagFolders } from '../diag-sweeper';
import { heldByAnotherProgram } from '../../__tests__/fixtures/held-file';

const slash = (p: string): string => p.replace(/\\/g, '/');

let root: string;
let core: string;
let host: string;
let app: string;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(Date.UTC(2026, 10, 10, 12));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 's484-sweep-'));
  core = path.join(root, 'core');
  host = path.join(root, 'host');
  app = path.join(root, 'app');
  for (const d of [core, host, app]) fs.mkdirSync(d);
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function put(dir: string, name: string, body: string, ageMs: number = DAY): string {
  const f = path.join(dir, name);
  fs.writeFileSync(f, body);
  const t = new Date(NOW.getTime() - ageMs);
  fs.utimesSync(f, t, t);
  return f;
}

const dead = (): boolean => false;

describe('sweepDiagFolders', () => {
  it('gzips closed files, keeping content and mtime', async () => {
    const f = put(core, 'core-20261109T000000Z-100.log', '{"msg":"a"}\n');
    const mtime = fs.statSync(f).mtimeMs;
    const r = await sweepDiagFolders({ folders: [core, host, app], now: () => NOW, isPidAlive: dead });
    expect(r.gzipped.map(slash)).toEqual(['core/core-20261109T000000Z-100.log.gz']);
    expect(fs.existsSync(f)).toBe(false);
    const gz = `${f}.gz`;
    expect(zlib.gunzipSync(fs.readFileSync(gz)).toString()).toBe('{"msg":"a"}\n');
    expect(Math.abs(fs.statSync(gz).mtimeMs - mtime)).toBeLessThan(1000);
    expect(fs.statSync(gz).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
  });

  it('R3: never gzips or deletes the targets of current and previous (links resolved first)', async () => {
    put(core, 'core-20261101T000000Z-1.log', 'old previous\n', 30 * DAY);
    put(core, 'core-20261102T000000Z-2.log', 'current\n', 30 * DAY);
    fs.symlinkSync('core-20261101T000000Z-1.log', path.join(core, 'previous'));
    fs.symlinkSync('core-20261102T000000Z-2.log', path.join(core, 'current'));
    put(app, 'app-20261101T000000Z-3.log.gz', zlib.gzipSync('x').toString('latin1'), 30 * DAY);
    fs.symlinkSync('app-20261101T000000Z-3.log.gz', path.join(app, 'current'));
    const r = await sweepDiagFolders({ folders: [core, host, app], now: () => NOW, isPidAlive: dead, globalCapBytes: 0 });
    expect(r.gzipped.map(slash)).toEqual([]);
    expect(r.removed.map(slash)).toEqual([]);
    expect(fs.readFileSync(path.join(core, 'core-20261101T000000Z-1.log'), 'utf8')).toBe('old previous\n');
    expect(fs.readFileSync(path.join(core, 'core-20261102T000000Z-2.log'), 'utf8')).toBe('current\n');
    expect(fs.existsSync(path.join(app, 'app-20261101T000000Z-3.log.gz'))).toBe(true);
    expect(fs.readlinkSync(path.join(core, 'current'))).toBe('core-20261102T000000Z-2.log');
  });

  it('skips the newest part of a live session (its writer may hold it), gzips its older parts', async () => {
    put(host, 'host-20261110T000000Z-555.log', 'part0\n');
    put(host, 'host-20261110T000000Z-555-1.log', 'part1\n');
    put(host, 'host-20261110T000000Z-555-2.log', 'part2 (active)\n');
    const r = await sweepDiagFolders({ folders: [core, host, app], now: () => NOW, isPidAlive: (pid) => pid === 555 });
    expect(r.gzipped.map(slash).sort()).toEqual(['host/host-20261110T000000Z-555-1.log.gz', 'host/host-20261110T000000Z-555.log.gz']);
    expect(r.skippedOpen.map(slash)).toEqual(['host/host-20261110T000000Z-555-2.log']);
    expect(fs.existsSync(path.join(host, 'host-20261110T000000Z-555-2.log'))).toBe(true);
  });

  it('removes closed files past 14 days and applies the global cap oldest first', async () => {
    put(core, 'core-20261001T000000Z-1.log.gz', 'x', 20 * DAY);
    put(core, 'core-20261105T000000Z-2.log.gz', 'a'.repeat(400), 5 * DAY);
    put(app, 'app-20261106T000000Z-3.log.gz', 'b'.repeat(400), 4 * DAY);
    put(host, 'host-20261107T000000Z-4.log.gz', 'c'.repeat(400), 3 * DAY);
    const r = await sweepDiagFolders({ folders: [core, host, app], now: () => NOW, isPidAlive: dead, globalCapBytes: 900 });
    expect(r.removed.map(slash)).toEqual(['core/core-20261001T000000Z-1.log.gz', 'core/core-20261105T000000Z-2.log.gz']);
    expect(fs.existsSync(path.join(app, 'app-20261106T000000Z-3.log.gz'))).toBe(true);
    expect(fs.existsSync(path.join(host, 'host-20261107T000000Z-4.log.gz'))).toBe(true);
  });

  it('never touches a file outside the D5 pattern (the lab salt, a stray file)', async () => {
    put(core, 'salt', '00'.repeat(16), 60 * DAY);
    put(core, 'notes.txt', 'x', 60 * DAY);
    put(core, 'core-20261001T000000Z-1.log', 'x', 60 * DAY);
    const r = await sweepDiagFolders({ folders: [core], now: () => NOW, isPidAlive: dead, globalCapBytes: 0 });
    expect(r.removed.map(slash)).toEqual(['core/core-20261001T000000Z-1.log.gz']);
    expect(fs.readdirSync(core).sort()).toEqual(['notes.txt', 'salt']);
  });

  it('NIT 3: an existing .log.gz is never replaced (the .log stays)', async () => {
    put(core, 'core-20261109T000000Z-100.log', 'new\n');
    put(core, 'core-20261109T000000Z-100.log.gz', 'OLD');
    const r = await sweepDiagFolders({ folders: [core], now: () => NOW, isPidAlive: dead });
    expect(r.gzipped.map(slash)).toEqual([]);
    expect(r.skippedExisting.map(slash)).toEqual(['core/core-20261109T000000Z-100.log']);
    expect(fs.readFileSync(path.join(core, 'core-20261109T000000Z-100.log.gz'), 'utf8')).toBe('OLD');
    expect(fs.existsSync(path.join(core, 'core-20261109T000000Z-100.log'))).toBe(true);
  });

  it('NIT 3: a gzip that fails leaves no temporary and keeps the .log', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const f = put(core, 'core-20261109T000000Z-100.log', 'x\n');
    // Windows has no bit that keeps the owner from reading: there another program has the file.
    const held = process.platform === 'win32' ? await heldByAnotherProgram(f, 'None') : null;
    fs.chmodSync(f, 0o000);
    const r = await sweepDiagFolders({ folders: [core], now: () => NOW, isPidAlive: dead });
    fs.chmodSync(f, 0o600);
    await held?.letGo();
    expect(r.errors).toBe(1);
    expect(fs.readdirSync(core)).toEqual(['core-20261109T000000Z-100.log']);
    warn.mockRestore();
  });
});
