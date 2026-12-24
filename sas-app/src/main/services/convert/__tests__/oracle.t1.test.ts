/**
 * @jest-environment node
 *
 * S-550 slice A1 (note §5 T1, T1m, T1s; §8 "The order puts the no-write proof first"): the byte oracle and its
 * mutants, against a DO-NOTHING converter, before any converting code exists.
 *
 *   T1  — a null run leaves every protected byte, mtime and listing as it was.
 *   T1m — each byte-changing mutant turns T1 red (B5: the DB mutant changes a value that differs, and BOTH the -wal
 *         hash and the logical dump go red).
 *   T1s — under the lab's pinned fswatch recorder, the null run makes no write-mode open of a v1 path, and each
 *         syscall mutant is caught. A missing or wrong recorder is a FAILURE when the lab exists (red team S7).
 *
 * Synthetic fixtures only (D-456): helpers/v1-fixture.ts.
 */
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';
import { buildT1Fixture as buildV1Fixture, type T1Fixture as V1Fixture } from './helpers/generated-v1-t1';
import { diffV1, fingerprintV1, type V1Fingerprint } from '../oracle';
import { FSWATCH_PIN, FSWATCH_SHA256, judgeT1s, parseFswatchLog, t1sGreen, type T1sJudgement } from '../fswatch-v3';
import { notOnWindows } from '../../../../test/helpers/not-on-windows';

jest.setTimeout(60_000);

let fx: V1Fixture;
const fingerprint = (): V1Fingerprint => fingerprintV1({ userData: fx.userData, dbPath: fx.dbPath, media: fx.mediaFiles }, fx.db);

/** The do-nothing converter of A1: it must pass T1. */
async function nullConvert(): Promise<void> {
  /* nothing */
}

beforeEach(async () => {
  fx = await buildV1Fixture('s550-t1');
});
afterEach(() => fx.close());

describe('T1: the null converter changes nothing', () => {
  it('fingerprints before and after a null run are equal', async () => {
    const before = fingerprint();
    await nullConvert();
    expect(diffV1(before, fingerprint())).toEqual([]);
  });

  it('the fingerprint covers what §0.2 protects (DB, -wal, dump, .sasproj, backups, caches, media; -shm excluded)', () => {
    const f = fingerprint();
    expect(f.dbMain?.kind).toBe('file');
    expect(f.dbWal?.kind).toBe('file');
    expect(f.logicalDump).toMatch(/^[0-9a-f]{64}$/);
    const keys = Object.keys(f.tree);
    expect(keys).toEqual(expect.arrayContaining([
      'sas-music-engine.db',
      'sas-music-engine.db-wal',
      `projects/${path.basename(fx.sasprojPath)}`,
      `projects/.sasproj-backups/${path.basename(path.dirname(fx.backupPath))}/${path.basename(fx.backupPath)}`,
      'render-cache/scene-render-1.wav',
      'layer-stems/stem-1.wav',
    ]));
    expect(fs.existsSync(`${fx.dbPath}-shm`)).toBe(true);
    expect(keys.some((k) => k.endsWith('-shm'))).toBe(false);
    for (const m of fx.mediaFiles) expect(f.media[m]?.kind).toBe('file');
  });

  it('a read-only reader (a second connection, SELECT only) keeps T1 green', () => {
    const before = fingerprint();
    const ro = new Database(fx.dbPath, { readonly: true, fileMustExist: true });
    ro.prepare('SELECT COUNT(*) AS n FROM tracks').get();
    ro.close();
    expect(diffV1(before, fingerprint())).toEqual([]);
  });
});

describe('T1m: every byte-changing mutant turns T1 red', () => {
  it('the DB mutant (B5): updated_at to 1970 through a second connection; BOTH the -wal and the dump go red', () => {
    const was = fx.db.prepare(`SELECT updated_at FROM tracks WHERE id = ?`).get(fx.ids.midiTrack) as { updated_at: string };
    expect(was.updated_at).not.toBe('1970-01-01 00:00:00'); // the value differs, so the write changes bytes
    const before = fingerprint();
    const second = new Database(fx.dbPath);
    second.prepare(`UPDATE tracks SET updated_at = '1970-01-01 00:00:00' WHERE id = ?`).run(fx.ids.midiTrack);
    second.close();
    const d = diffV1(before, fingerprint());
    expect(d).toContain('db-wal: the -wal changed');
    expect(d).toContain('db-dump: the logical dump changed');
  });

  it("stage A pwrites one byte into a sample's SOURCE", () => {
    const before = fingerprint();
    const fd = fs.openSync(fx.media.kick, 'r+');
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, 50);
    fs.writeSync(fd, Buffer.from([b[0] ^ 0xff]), 0, 1, 50);
    fs.closeSync(fd);
    expect(diffV1(before, fingerprint())).toContain(`media: ${fx.media.kick} changed`);
  });

  it('stage A futimes a .sasproj (no byte changes: the mtime alone is seen)', () => {
    const before = fingerprint();
    // Windows changes the times only of a file that is open for writing.
    const fd = fs.openSync(fx.sasprojPath, process.platform === 'win32' ? 'r+' : 'r');
    fs.futimesSync(fd, new Date(), new Date(Date.now() - 86_400_000));
    fs.closeSync(fd);
    expect(diffV1(before, fingerprint())).toContain(`sasproj: projects/${path.basename(fx.sasprojPath)} changed`);
  });

  it('stage B writes a file under render-cache/', () => {
    const before = fingerprint();
    fs.writeFileSync(path.join(fx.userData, 'render-cache', 'new.wav'), 'x');
    expect(diffV1(before, fingerprint())).toContain('render-cache: render-cache/new.wav added');
  });

  it('a same-value DB write is NOT a valid mutant (why B5 picks a differing value): the dump stays equal', () => {
    const before = fingerprint();
    const second = new Database(fx.dbPath);
    second.prepare(`UPDATE tracks SET updated_at = updated_at WHERE id = ?`).run(fx.ids.midiTrack);
    second.close();
    expect(diffV1(before, fingerprint())).not.toContain('db-dump: the logical dump changed');
  });
});

// ---- T1s: the recorder ---------------------------------------------------------------------------------------------

const LAB = path.join(os.userInfo().homedir, 'sas-lab');
const RECORDER = path.join(LAB, 'bin', 'test-plugins', FSWATCH_PIN, 'recorders', 'libsas_lab_fswatch.dylib');
const PROBE = path.join(__dirname, 'fixtures', 't1s-probe.js');
/** The lab exists on this machine: then the recorder MUST be there and be the pinned one (S7: never a silent skip). */
const labHere = process.platform === 'darwin' && fs.existsSync(LAB);
const describeLab = labHere ? describe : describe.skip;

function recorded(mode: string, args: Record<string, unknown>, scratch: string): { log: string } {
  const logPath = path.join(scratch, `fswatch-${mode}-${process.pid}-${Date.now()}.log`);
  execFileSync(process.execPath, [PROBE, mode, JSON.stringify(args)], {
    env: { ...process.env, DYLD_INSERT_LIBRARIES: RECORDER, SAS_FSWATCH_LOG: logPath },
    stdio: 'pipe',
  });
  return { log: fs.readFileSync(logPath, 'utf8') };
}

describeLab('T1s: the pinned fswatch recorder judges the null run and the syscall mutants', () => {
  let scratch: string;
  let sqlite: string;
  beforeEach(() => {
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's550-t1s-')));
    sqlite = require.resolve('better-sqlite3');
  });
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

  const rules = (): Parameters<typeof judgeT1s>[1] => ({
    protectedRoots: [fx.userData, path.dirname(fx.media.kick)],
    exemptions: [{ path: `${fx.dbPath}-shm`, why: "SQLite's wal-index read-mark (note §5 T1s)" }],
    input: fx.media.kick,
  });
  const judge = (log: string): T1sJudgement => judgeT1s(parseFswatchLog(log), rules());

  it('the recorder is the pinned one (sha256)', () => {
    const sha = createHash('sha256').update(fs.readFileSync(RECORDER)).digest('hex');
    expect(sha).toBe(FSWATCH_SHA256);
  });

  it('the null run: no write-mode open of a v1 path; the recorder saw the input (positive control)', () => {
    const before = fingerprint();
    const j = judge(recorded('null', { input: fx.media.kick }, scratch).log);
    expect(j.unreadable).toEqual([]);
    expect(j.sawAnything).toBe(true);
    expect(j.sawInput).toBe(true);
    expect(j.protectedWrites.map((r) => r.line)).toEqual([]);
    expect(j.unplaceableWrites.map((r) => r.line)).toEqual([]);
    expect(t1sGreen(j)).toBe(true);
    expect(diffV1(before, fingerprint())).toEqual([]);
  });

  it('a write inside the run\'s own folder is seen and allowed', () => {
    const own = path.join(scratch, 'made.json');
    const log = recorded('outside-dest', { input: fx.media.kick, outside: own }, scratch).log;
    expect(parseFswatchLog(log).records.filter((r) => r.locations?.includes(own) && r.write)).not.toEqual([]);
    expect(t1sGreen(judge(log))).toBe(true);
  });

  it('mutant: a source sample opened O_RDWR without writing is caught (T1 alone cannot see it)', () => {
    const before = fingerprint();
    const j = judge(recorded('rdwr-sample', { input: fx.media.kick, sample: fx.media.kick }, scratch).log);
    expect(j.protectedWrites.map((r) => r.locations)).toEqual([[fx.media.kick]]);
    expect(t1sGreen(j)).toBe(false);
    // The bytes are unchanged: only the recorder sees this mutant.
    expect(diffV1(before, fingerprint()).filter((l) => l.startsWith('media:'))).toEqual([]);
  });

  it('mutant: the live DB opened without SQLITE_OPEN_READONLY is caught', () => {
    const j = judge(recorded('db-rw', { input: fx.media.kick, sqlite, dbPath: fx.dbPath }, scratch).log);
    expect(j.protectedWrites.some((r) => r.locations?.includes(fx.dbPath))).toBe(true);
    expect(t1sGreen(j)).toBe(false);
  });

  it('mutant: a file created outside the run folder (in the v1 userData) is caught', () => {
    const outside = path.join(fx.userData, 'stray.json');
    const j = judge(recorded('outside-dest', { input: fx.media.kick, outside }, scratch).log);
    expect(j.protectedWrites.some((r) => r.locations?.includes(outside))).toBe(true);
    expect(t1sGreen(j)).toBe(false);
  });
});

describe('T1s fails closed on what it cannot read', () => {
  it('a header of another version, a record before the header, and an unplaceable write are violations', () => {
    expect(parseFswatchLog('fswatch\tv2\tpid=9\n').unreadable.length).toBe(1);
    expect(parseFswatchLog('open\tpid=9,tid=1,seq=1,flags=0x0\t/x\n').unreadable.length).toBe(1);
    const log = parseFswatchLog('fswatch\tv3\tpid=9\tcwd=?\nopen\tpid=9,tid=1,seq=1,flags=0x601,mode=0644\trelative.txt\n');
    const j = judgeT1s(log, { protectedRoots: ['/nowhere'] });
    expect(j.unplaceableWrites.length).toBe(1);
    expect(t1sGreen(j)).toBe(false);
  });

  notOnWindows('the recorder is a macOS library, and its paths are too')("reads the write rule as lab_watch does: O_RDONLY is a read; O_RDWR, O_CREAT, unlink, rename's target are writes", () => {
    const log = parseFswatchLog(
      [
        'fswatch\tv3\tpid=9\tcwd=/w',
        'open\tpid=9,tid=1,seq=1,flags=0x1000000\t/p/a',
        'open\tpid=9,tid=1,seq=2,flags=0x2\t/p/b',
        'openat\tpid=9,tid=1,seq=3,dirfd=5,dirpath=/p,flags=0x601,mode=0644\tc',
        'unlink\tpid=9,tid=1,seq=4\t/p/d',
        'rename\tpid=9,tid=1,seq=5\t/q/e\t/p/f',
        'open\tpid=9,tid=1,seq=6,flags=0x0\trel',
      ].join('\n')
    );
    expect(log.unreadable).toEqual([]);
    const j = judgeT1s(log, { protectedRoots: ['/p'] });
    expect(j.protectedWrites.map((r) => r.keys.seq)).toEqual(['2', '3', '4', '5']);
    expect(log.records.find((r) => r.keys.seq === '6')?.locations).toEqual(['/w/rel']);
  });
});

describe('D-462 guard 1: T1 fails on ANY change to the -wal (bytes, size or mtime)', () => {
  it('a -wal mtime change alone is red', () => {
    const before = fingerprint();
    const t = new Date(Date.now() - 3_600_000);
    fs.utimesSync(`${fx.dbPath}-wal`, t, t);
    expect(diffV1(before, fingerprint())).toContain('db-wal: the -wal changed');
  });
  it('a -wal size change alone is red (bytes appended past the last frame: no logical change)', () => {
    const before = fingerprint();
    fs.appendFileSync(`${fx.dbPath}-wal`, Buffer.alloc(16));
    const d = diffV1(before, fingerprint());
    expect(d).toContain('db-wal: the -wal changed');
    expect(d).not.toContain('db-dump: the logical dump changed');
  });
});
