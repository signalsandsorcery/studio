/**
 * @jest-environment node
 */
/**
 * S-484: the app's diagnostic writer: nothing until a record passes the level, the shared schema, session.start /
 * session.end, previous + previousClean (a torn last line skipped), rotation, and the component caps.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DiagLogWriter, appDiag, enforceComponentCaps, installAppDiagLog, previousWasClean } from '../diag-log';

/** The mode Windows reports for any file it may write; it has no such bits (the folder's own rights hold there). */
const mode = (unix: number): number => (process.platform === 'win32' ? 0o666 : unix);

const SALT = '000102030405060708090a0b0c0d0e0f';
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's484-log-'));
});
afterEach(() => {
  installAppDiagLog(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

function lines(file: string): Array<Record<string, unknown>> {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function writer(pid: number, at: Date, extra: Partial<ConstructorParameters<typeof DiagLogWriter>[0]> = {}): DiagLogWriter {
  return new DiagLogWriter({ dir, salt: SALT, level: 'info', now: () => at, mono: () => 123456789n, pid, ...extra });
}

describe('DiagLogWriter', () => {
  it('writes nothing until a record passes its level', () => {
    const w = writer(10, new Date(Date.UTC(2026, 10, 10)));
    w.record('rpc', 'debug', 'rpc.call', { method: 'x' });
    w.flush();
    expect(fs.readdirSync(dir)).toEqual([]);
    w.close();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('the shared schema, session.start first and session.end last, 0600, current link', () => {
    const w = writer(10, new Date(Date.UTC(2026, 10, 10, 1, 2, 3)));
    w.record('rpc', 'info', 'rpc.call', { method: 'track.add', id: 4, ms: 3 }, 'abc-1');
    w.record('bridge', 'warn', 'bridge.exit', { code: 1 }, 'bad corr!');
    w.close();
    const file = path.join(dir, 'app-20261110T010203Z-10.log');
    expect(fs.statSync(file).mode & 0o777).toBe(mode(0o600));
    expect(fs.readlinkSync(path.join(dir, 'current'))).toBe('app-20261110T010203Z-10.log');
    const recs = lines(file);
    expect(recs.map((r) => r.msg)).toEqual(['session.start', 'rpc.call', 'bridge.exit', 'session.end']);
    for (const r of recs) {
      expect(Object.keys(r).sort()).toEqual(['area', 'comp', 'corr', 'fields', 'level', 'mono', 'msg', 'pid', 'seq', 'thread', 'ts'].sort());
      expect(r.comp).toBe('app');
      expect(r.mono).toBe(123456789);
      expect(r.ts).toBe('2026-11-10T01:02:03.000000Z');
    }
    expect(recs.map((r) => r.seq)).toEqual([1, 2, 3, 4]);
    expect(recs[1]?.corr).toBe('abc-1');
    expect(recs[2]?.corr).toBeNull(); // a malformed corr is never written
    expect(recs[0]?.fields).toEqual({ previous: null, previousClean: null, levels: { app: 'info' } });
  });

  it('the next session names the previous one and whether it ended cleanly', () => {
    const a = writer(10, new Date(Date.UTC(2026, 10, 10, 1, 0, 0)));
    a.record('app', 'info', 'x');
    a.close();
    const b = writer(11, new Date(Date.UTC(2026, 10, 10, 2, 0, 0)));
    b.record('app', 'info', 'y');
    b.flush();
    // b is still open (no session.end): torn line appended to imitate a kill mid-write
    fs.appendFileSync(path.join(dir, 'app-20261110T020000Z-11.log'), '{"torn":');
    const c = writer(12, new Date(Date.UTC(2026, 10, 10, 3, 0, 0)));
    c.record('app', 'info', 'z');
    c.close();
    const first = JSON.parse(fs.readFileSync(path.join(dir, 'app-20261110T020000Z-11.log'), 'utf8').split('\n')[0] ?? '{}') as Record<string, unknown>;
    expect(first?.fields).toMatchObject({ previous: 'app-20261110T010000Z-10.log', previousClean: true });
    const third = fs.readFileSync(path.join(dir, 'app-20261110T030000Z-12.log'), 'utf8').split('\n')[0] ?? '';
    expect(JSON.parse(third).fields).toMatchObject({ previous: 'app-20261110T020000Z-11.log', previousClean: false });
    expect(fs.readlinkSync(path.join(dir, 'previous'))).toBe('app-20261110T020000Z-11.log');
    b.close();
  });

  it('rotates at the size limit in whole lines, current follows', () => {
    const w = writer(10, new Date(Date.UTC(2026, 10, 10)), { rotateBytes: 600 });
    for (let i = 0; i < 12; i++) w.record('rpc', 'info', 'rpc.call', { i });
    w.close();
    const part = (n: string): number => Number(/-10-(\d+)\.log$/.exec(n)?.[1] ?? 0);
    const files = fs.readdirSync(dir).filter((n) => n.endsWith('.log')).sort((a, b) => part(a) - part(b));
    expect(files.length).toBeGreaterThan(1);
    expect(fs.readlinkSync(path.join(dir, 'current'))).toBe(files[files.length - 1]);
    let seqs: unknown[] = [];
    for (const f of files) {
      expect(fs.statSync(path.join(dir, f)).size).toBeLessThanOrEqual(600);
      seqs = seqs.concat(lines(path.join(dir, f)).map((r) => r.seq));
    }
    expect(seqs).toEqual(Array.from({ length: 14 }, (_, i) => i + 1));
  });

  it('appDiag is a no-op until a writer is installed', () => {
    appDiag('rpc', 'error', 'x');
    expect(fs.readdirSync(dir)).toEqual([]);
    installAppDiagLog(writer(10, new Date(Date.UTC(2026, 10, 10))));
    appDiag('rpc', 'error', 'x');
    expect(fs.readdirSync(dir).some((n) => n.endsWith('.log'))).toBe(true);
  });
});

describe('component caps and previousWasClean', () => {
  it('oldest first by count, never the kept file, other components untouched', () => {
    const now = new Date(Date.UTC(2026, 10, 10));
    for (let i = 0; i < 6; i++) {
      const f = path.join(dir, `app-20261101T00000${i}Z-${i + 1}.log`);
      fs.writeFileSync(f, 'x');
      const t = new Date(now.getTime() - (10 - i) * 1000);
      fs.utimesSync(f, t, t);
    }
    fs.writeFileSync(path.join(dir, 'core-20261101T000000Z-9.log'), 'x');
    const keep = path.join(dir, 'app-20261101T000000Z-1.log'); // the oldest, but kept
    const removed = enforceComponentCaps(dir, 'app', keep, now, { files: 3, bytes: 1e9, ageMs: 1e12 });
    expect(removed).toEqual(['app-20261101T000001Z-2.log', 'app-20261101T000002Z-3.log', 'app-20261101T000003Z-4.log']);
    expect(fs.existsSync(keep)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'core-20261101T000000Z-9.log'))).toBe(true);
  });
  it('a file past the age cap goes', () => {
    const now = new Date(Date.UTC(2026, 10, 30));
    const f = path.join(dir, 'app-20261101T000000Z-1.log');
    fs.writeFileSync(f, 'x');
    fs.utimesSync(f, new Date(Date.UTC(2026, 10, 1)), new Date(Date.UTC(2026, 10, 1)));
    expect(enforceComponentCaps(dir, 'app', null, now)).toEqual(['app-20261101T000000Z-1.log']);
  });
  it('previousWasClean skips a torn last line', () => {
    const f = path.join(dir, 'p.log');
    fs.writeFileSync(f, '{"msg":"session.end"}\n{"to');
    expect(previousWasClean(f)).toBe(true);
    fs.writeFileSync(f, '{"msg":"rpc.call"}\n');
    expect(previousWasClean(f)).toBe(false);
    expect(previousWasClean(path.join(dir, 'missing.log'))).toBeNull();
  });
});
