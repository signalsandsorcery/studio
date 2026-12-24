/**
 * S-509 r3 (the S8 red team, 2026-11-06: B1, S1, S2, S8): the proof harness's safety half
 * (scripts/live-electron/core-proof-safety.js), driven with fakes only. No real process is signalled, and no path
 * outside a temp dir is touched.
 *
 *   - B1: a pid is signalled only while its {pid, lstart, comm} record matches `ps`. This is checked with a fake `ps`
 *     whose pid is REUSED, and with kill trees read live from the root.
 *   - S1: every guard runs before any spawn, and a dry run spawns nothing and creates nothing.
 *   - S8: claimScratch, prepareScratch and stageAppRoot on a real temp dir, plus the fingerprint covering -wal, -shm,
 *     every file under sas-core, and the Electron plist.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { notOnWindows } from '../../src/test/helpers/not-on-windows';

const itOnMac = notOnWindows('the live proof is a macOS tool');

type Rec = { pid: number; lstart: string; comm: string; role: string };
type Ps = { lstart: string; comm: string; ppid: number } | null;
interface Tracker {
  adopt: (pid: number, role: string) => Rec | null;
  adoptRoot: (pid: number, comm: RegExp) => { rec: Rec | null; why: string };
  matches: (rec: Rec) => boolean;
  signal: (rec: Rec, sig: string) => boolean;
  liveTree: (root: Rec) => Rec[];
  killAll: (reason: string) => number[];
  owned: Map<number, Rec>;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const safety = require('../live-electron/core-proof-safety.js') as {
  MARKER: string;
  FINGERPRINT_FILES: readonly string[];
  FINGERPRINT_NOT_COVERED: readonly string[];
  makeProcessTracker: (deps: { ps: (pid: number) => Ps; children: (pid: number) => number[]; kill: (pid: number, sig: string) => void; selfPid: number; log?: (...a: unknown[]) => void }) => Tracker;
  coreSignalViolation: (rec: Rec | null, staged: string, port: number, t: Tracker, deps: { exeOf: (pid: number) => string; realpath: (p: string) => string; listeners: (port: number) => number[] | null }) => string;
  compareFingerprints: (a: Record<string, string>, b: Record<string, string>, running: boolean) => { verdict: string; moved: string[]; info: string[] };
  stevesAppRunning: (procs: Array<{ pid: number; comm: string }>, realHome: string, ownPids: Set<number>) => boolean;
  parsePsList: (out: string) => Array<{ pid: number; comm: string }>;
  ownPidsNow: (t: Tracker) => Set<number>;
  PROOF_BUNDLE_ID: string;
  PROOF_HELPER_BUNDLE_ID: string;
  PROOF_PREFERENCE_FILES: readonly string[];
  stageElectronApp: (scratch: string, electronApp: string, deps: { fs: typeof fs; clone: (s: string, d: string) => void; run: (cmd: string, args: string[]) => { status: number | null; stderr?: string }; realpath: (p: string) => string }) => { app: string; exe: string };
  launchExecutableViolation: (exe: string, scratch: string, realpath: (p: string) => string) => string;
  removeProofPreferences: (realHome: string, f: typeof fs) => string[];
  MOVES_WHILE_STEVES_APP_RUNS: readonly string[];
  parsePsLine: (out: string) => Ps;
  resolveScratch: (p: string, f: typeof fs) => string;
  claimScratch: (scratch: string, f: typeof fs) => string;
  prepareScratch: (scratch: string, f: typeof fs) => void;
  stageAppRoot: (scratch: string, appRoot: string, coreBin: string, sqlite: string, deps: { fs: typeof fs; clone: (s: string, d: string) => void; arch: string }) => { root: string; staged: string };
  realProfileFingerprint: (home: string, deps: { fs: typeof fs }) => Record<string, string>;
  runPreflight: (
    opts: { dryRun: boolean; coreBin: string },
    deps: {
      guards: () => string[];
      portsToCheck: Record<string, number>;
      listeners: (port: number) => number[] | null;
      fingerprint: () => unknown;
      claim: () => string;
      checkArgs: (build: string) => string[];
      spawn: (bin: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
    }
  ) => { problems: string[]; spawned: string[][]; coreBuild: string | null; before: unknown };
};

/** A fake process table: pid → {lstart, comm, ppid}. Mutate it to model exits and pid reuse. */
function fakeProcs(table: Record<number, { lstart: string; comm: string; ppid: number }>) {
  const signals: Array<[number, string]> = [];
  const deps = {
    ps: (pid: number): Ps => (table[pid] ? { ...table[pid] } : null),
    children: (pid: number): number[] => Object.entries(table).filter(([, p]) => p.ppid === pid).map(([k]) => Number(k)),
    kill: (pid: number, sig: string): void => {
      if (!table[pid]) throw new Error('ESRCH');
      signals.push([pid, sig]);
      if (sig === 'SIGKILL') delete table[pid];
    },
    selfPid: 4242,
  };
  return { deps, signals, table };
}

const ELECTRON = '/w/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';

describe('the process tracker (B1)', () => {
  it('never adopts pid <= 1 or itself', () => {
    const { deps } = fakeProcs({ 1: { lstart: 'a', comm: 'launchd', ppid: 0 }, 4242: { lstart: 'b', comm: 'node', ppid: 1 } });
    const t = safety.makeProcessTracker(deps);
    expect(t.adopt(0, 'root')).toBeNull();
    expect(t.adopt(1, 'root')).toBeNull();
    expect(t.adopt(-1, 'root')).toBeNull();
    expect(t.adopt(4242, 'root')).toBeNull();
    expect(t.owned.size).toBe(0);
  });

  it('a REUSED pid (same number, another start time or command) is never signalled, and is dropped', () => {
    const f = fakeProcs({ 500: { lstart: 'Fri Nov 6 17:00:00 2026', comm: ELECTRON, ppid: 99 } });
    const t = safety.makeProcessTracker(f.deps);
    const rec = t.adopt(500, 'root') as Rec;
    // Our Electron exits; the pid is handed to one of Steve's processes.
    f.table[500] = { lstart: 'Fri Nov 6 17:20:00 2026', comm: '/bin/zsh', ppid: 1 };
    expect(t.signal(rec, 'SIGKILL')).toBe(false);
    expect(t.killAll('test')).toEqual([]);
    expect(f.signals).toEqual([]);
    expect(f.table[500]?.comm).toBe('/bin/zsh');
    expect(t.owned.size).toBe(0);
  });

  it('kills the live tree under a verified root: stops the root first, children before the root, never a stale child', () => {
    const f = fakeProcs({
      500: { lstart: 'L500', comm: ELECTRON, ppid: 99 },
      510: { lstart: 'L510', comm: 'Electron Helper', ppid: 500 },
      520: { lstart: 'L520', comm: '/s/approot/resources/sas-core/arm64/sas-core', ppid: 500 },
      530: { lstart: 'L530', comm: '/usr/sbin/lsof', ppid: 500 },
      900: { lstart: 'L900', comm: '/bin/zsh', ppid: 1 },
    });
    const t = safety.makeProcessTracker(f.deps);
    t.adopt(500, 'root');
    // A transient child seen earlier (the app's own lsof) exits, and its pid is reused by an unrelated process that
    // is NOT under our root: it must not be killed.
    delete f.table[530];
    f.table[530] = { lstart: 'L530b', comm: '/usr/bin/vim', ppid: 900 };
    const killed = t.killAll('test');
    expect(killed.sort()).toEqual([500, 510, 520]);
    expect(f.signals[0]).toEqual([500, 'SIGSTOP']);
    expect(f.signals[f.signals.length - 1]).toEqual([500, 'SIGKILL']);
    expect(f.table[530]?.comm).toBe('/usr/bin/vim');
    expect(f.table[900]).toBeDefined();
    expect(f.signals.some(([p]) => p === 530 || p === 900)).toBe(false);
    // Confirmed dead: a second teardown is a no-op.
    expect(t.killAll('again')).toEqual([]);
  });

  it('a child whose ps parent is no longer the root is skipped (reparented or reused between pgrep and ps)', () => {
    const f = fakeProcs({ 500: { lstart: 'L', comm: ELECTRON, ppid: 99 }, 510: { lstart: 'C', comm: 'x', ppid: 500 } });
    const deps = { ...f.deps, children: (): number[] => [510] };
    f.table[510] = { lstart: 'C2', comm: 'other', ppid: 1 };
    const t = safety.makeProcessTracker(deps);
    const root = t.adopt(500, 'root') as Rec;
    expect(t.liveTree(root)).toEqual([]);
  });

  it('a recorded core is killed only while its record matches (the root already gone)', () => {
    const f = fakeProcs({ 520: { lstart: 'L520', comm: 'sas-core', ppid: 1 } });
    const t = safety.makeProcessTracker(f.deps);
    const core = t.adopt(520, 'core') as Rec;
    expect(t.killAll('test')).toEqual([520]);
    f.table[520] = { lstart: 'other', comm: 'sas-core', ppid: 1 };
    t.owned.set(520, core);
    expect(t.killAll('test')).toEqual([]);
  });
});

describe('coreSignalViolation (B1: before SIGSTOP / SIGCONT)', () => {
  const staged = '/s/approot/resources/sas-core/arm64/sas-core';
  const setup = () => {
    const f = fakeProcs({ 520: { lstart: 'L', comm: staged, ppid: 500 } });
    const t = safety.makeProcessTracker(f.deps);
    return { f, t, rec: t.adopt(520, 'core') as Rec };
  };
  const ok = { exeOf: (): string => staged, realpath: (p: string): string => p, listeners: (): number[] => [520] };

  it('passes only for our record, the staged exe and the proof port', () => {
    const { t, rec } = setup();
    expect(safety.coreSignalViolation(rec, staged, 12480, t, ok)).toBe('');
    expect(safety.coreSignalViolation(null, staged, 12480, t, ok)).toMatch(/no core/);
    expect(safety.coreSignalViolation(rec, staged, 12480, t, { ...ok, exeOf: () => '/Users/x/sas-lab/target/debug/sas-core' })).toMatch(/not the staged/);
    expect(safety.coreSignalViolation(rec, staged, 12480, t, { ...ok, listeners: () => [777] })).toMatch(/does not listen/);
  });

  it('refuses a reused pid', () => {
    const { f, t, rec } = setup();
    f.table[520] = { lstart: 'L2', comm: staged, ppid: 1 };
    expect(safety.coreSignalViolation(rec, staged, 12480, t, ok)).toMatch(/gone or reused/);
  });
});

describe('parsePsLine', () => {
  it('reads lstart (5 fields), ppid and a comm with spaces', () => {
    expect(safety.parsePsLine('Fri Nov  6 17:31:16 2026   501 /Applications/Electron.app/Contents/MacOS/Electron Helper\n')).toEqual({
      lstart: 'Fri Nov 6 17:31:16 2026',
      ppid: 501,
      comm: '/Applications/Electron.app/Contents/MacOS/Electron Helper',
    });
    expect(safety.parsePsLine('')).toBeNull();
  });
});

describe('the scratch dir (S8, N1)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's509-safety-')));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('resolveScratch realpaths a symlink, and a path that does not exist yet through its parent', () => {
    const target = path.join(tmp, 'target');
    fs.mkdirSync(target);
    fs.symlinkSync(target, path.join(tmp, 'link'));
    expect(safety.resolveScratch(path.join(tmp, 'link'), fs)).toBe(target);
    expect(safety.resolveScratch(path.join(tmp, 'link', 'new', 'run'), fs)).toBe(path.join(target, 'new', 'run'));
  });

  it('claimScratch makes a new dir ours, keeps ours, and refuses a foreign non-empty one', () => {
    const fresh = path.join(tmp, 'fresh');
    expect(safety.claimScratch(fresh, fs)).toBe('');
    expect(fs.existsSync(path.join(fresh, safety.MARKER))).toBe(true);
    fs.mkdirSync(path.join(fresh, 'home'));
    expect(safety.claimScratch(fresh, fs)).toBe('');
    const foreign = path.join(tmp, 'foreign');
    fs.mkdirSync(foreign);
    fs.writeFileSync(path.join(foreign, 'precious.txt'), 'x');
    expect(safety.claimScratch(foreign, fs)).toMatch(/not empty/);
    expect(fs.existsSync(path.join(foreign, safety.MARKER))).toBe(false);
  });

  it('prepareScratch refuses without the marker, and wipes only its four subdirs', () => {
    const s = path.join(tmp, 's');
    fs.mkdirSync(path.join(s, 'home'), { recursive: true });
    expect(() => safety.prepareScratch(s, fs)).toThrow(/no \.sas-core-proof/);
    expect(fs.existsSync(path.join(s, 'home'))).toBe(true);
    fs.writeFileSync(path.join(s, safety.MARKER), 'm');
    fs.writeFileSync(path.join(s, 'home', 'old.txt'), 'old');
    fs.writeFileSync(path.join(s, 'keep.json'), 'results');
    safety.prepareScratch(s, fs);
    expect(fs.existsSync(path.join(s, 'home', 'old.txt'))).toBe(false);
    expect(fs.existsSync(path.join(s, 'keep.json'))).toBe(true);
    for (const d of ['home', 'tmp', 'render-cache']) expect(fs.statSync(path.join(s, d)).isDirectory()).toBe(true);
    // S-553: the core's own render cache under the fresh home
    expect(fs.statSync(path.join(s, 'home', 'Library', 'Application Support', 'sas-core', 'render-cache-core')).isDirectory()).toBe(true);
  });

  it('stageAppRoot puts the core only under <scratch>/approot, clones dist and sqlite, links the rest, never .env*', () => {
    const app = path.join(tmp, 'app');
    for (const d of ['dist/main', 'node_modules/better-sqlite3', 'node_modules/bindings', 'resources/audio-engine', 'resources/sas-core', 'src']) fs.mkdirSync(path.join(app, d), { recursive: true });
    fs.writeFileSync(path.join(app, 'package.json'), '{}');
    fs.writeFileSync(path.join(app, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(app, '.env.development'), 'X=1');
    const s = path.join(tmp, 'scratch');
    fs.mkdirSync(s);
    const clones: Array<[string, string]> = [];
    const clone = (src: string, dst: string): void => {
      clones.push([src, dst]);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (src.endsWith('sas-core-bin')) fs.writeFileSync(dst, 'core');
      else fs.mkdirSync(dst, { recursive: true });
    };
    expect(() => safety.stageAppRoot(s, app, '/bin/sas-core-bin', '/x/sqlite', { fs, clone, arch: 'arm64' })).toThrow(/no \.sas-core-proof/);
    fs.writeFileSync(path.join(s, safety.MARKER), 'm');
    const r = safety.stageAppRoot(s, app, '/bin/sas-core-bin', '/x/sqlite', { fs, clone, arch: 'arm64' });
    expect(r.root).toBe(path.join(s, 'approot'));
    expect(r.staged).toBe(path.join(s, 'approot', 'resources', 'sas-core', 'arm64', 'sas-core'));
    expect(fs.lstatSync(r.staged).isSymbolicLink()).toBe(false);
    expect(clones.map(([, d]) => d).every((d) => d.startsWith(path.join(s, 'approot') + path.sep))).toBe(true);
    expect(fs.lstatSync(path.join(r.root, 'node_modules', 'better-sqlite3')).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(path.join(r.root, 'node_modules', 'bindings')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(r.root, 'resources', 'audio-engine')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(r.root, '.env'))).toBe(false);
    expect(fs.existsSync(path.join(r.root, '.env.development'))).toBe(false);
    expect(fs.readdirSync(path.join(app, 'resources', 'sas-core'))).toEqual([]); // nothing written into the tree
  });

  it('the fingerprint is metadata only (size + mtime ns + inode): it sees a -wal write, a new sas-core file and the plist, and opens no file (S-r3-2)', () => {
    const home = path.join(tmp, 'real-home');
    const ss = path.join(home, 'Library', 'Application Support', 'signals-and-sorcery');
    fs.mkdirSync(ss, { recursive: true });
    fs.writeFileSync(path.join(ss, 'sas-music-engine.db'), 'db');
    fs.writeFileSync(path.join(ss, 'sas-music-engine.db-wal'), 'w1');
    fs.mkdirSync(path.join(home, 'Library', 'Application Support', 'sas-core', 'scan'), { recursive: true });
    // Only stat and readdir exist on this fs: any read or open of a live file throws, so the test fails if one happens.
    const opened: string[] = [];
    const deny = (name: string) => (p: unknown): never => {
      opened.push(`${name} ${String(p)}`);
      throw new Error(`the fingerprint ${name}ed ${String(p)}`);
    };
    const metaOnly = { statSync: fs.statSync, readdirSync: fs.readdirSync, readFileSync: deny('read'), openSync: deny('open'), createReadStream: deny('stream') } as unknown as typeof fs;
    const a = safety.realProfileFingerprint(home, { fs: metaOnly });
    expect(a['Library/Application Support/signals-and-sorcery/sas-music-engine.db']).toMatch(/^file size:2 mtimeNs:\d+ ino:\d+$/);
    expect(a['Library/Preferences/com.github.Electron.plist']).toBe('absent');
    const later = new Date(Date.now() + 5_000);
    fs.writeFileSync(path.join(ss, 'sas-music-engine.db-wal'), 'w2'); // same size: only the metadata moves
    fs.utimesSync(path.join(ss, 'sas-music-engine.db-wal'), later, later);
    const b = safety.realProfileFingerprint(home, { fs: metaOnly });
    expect(b).not.toEqual(a);
    fs.writeFileSync(path.join(home, 'Library', 'Application Support', 'sas-core', 'scan', 'record.json'), '{}');
    const c = safety.realProfileFingerprint(home, { fs: metaOnly });
    expect(Object.keys(c).some((k) => k.endsWith('record.json'))).toBe(true);
    fs.mkdirSync(path.join(home, 'Library', 'Preferences'), { recursive: true });
    fs.writeFileSync(path.join(home, 'Library', 'Preferences', 'com.github.Electron.plist'), 'p');
    expect(safety.realProfileFingerprint(home, { fs: metaOnly })).not.toEqual(c);
    expect(opened).toEqual([]);
    for (const f of ['sas-music-engine.db-wal', 'sas-music-engine.db-shm', 'com.github.Electron.plist']) expect(safety.FINGERPRINT_FILES.some((x) => x.endsWith(f))).toBe(true);
    expect(safety.FINGERPRINT_NOT_COVERED.join(' ')).toMatch(/keychain/);
  });
});

describe('runPreflight: every guard before any spawn (S1)', () => {
  const lab = { status: 0, stdout: 'sas-core: flags allowed (...); sas-guard build: lab (D-229)', stderr: '' };
  const version = { status: 0, stdout: 'sas-core 0.1.0', stderr: '' };
  const make = (over: Partial<Parameters<typeof safety.runPreflight>[1]> = {}) => {
    const spawns: string[][] = [];
    let claims = 0;
    const deps = {
      guards: (): string[] => [],
      portsToCheck: { engine: 12480 },
      listeners: (): number[] => [],
      fingerprint: (): string => 'fp',
      claim: (): string => {
        claims++;
        return '';
      },
      checkArgs: (b: string): string[] => ['--port', '12480', b === 'lab' ? '--lab-root' : '--crash-log', '/s', '--check-only'],
      spawn: (_bin: string, args: string[]) => {
        spawns.push(args);
        return args[0] === '--version' ? version : lab;
      },
      ...over,
    };
    return { deps, spawns, claims: () => claims };
  };

  it('a failing guard (a live port, a bad scratch, the C++ engine) stops it before any spawn or claim', () => {
    const m = make({ guards: () => ['engine port 9998 is one of the live app\'s ports'] });
    const r = safety.runPreflight({ dryRun: false, coreBin: '/b/sas-audio-engine' }, m.deps);
    expect(r.problems).toHaveLength(1);
    expect(m.spawns).toEqual([]);
    expect(m.claims()).toBe(0);
    expect(r.before).toBe('fp');
  });

  it('a busy port stops it before any spawn', () => {
    const m = make({ listeners: () => [123] });
    expect(safety.runPreflight({ dryRun: false, coreBin: '/b/sas-core' }, m.deps).problems.join()).toMatch(/already in use/);
    expect(m.spawns).toEqual([]);
  });

  it('a dry run spawns nothing and claims (creates) nothing, even when every guard passes', () => {
    const m = make();
    const r = safety.runPreflight({ dryRun: true, coreBin: '/b/sas-core' }, m.deps);
    expect(r.problems).toEqual([]);
    expect(m.spawns).toEqual([]);
    expect(m.claims()).toBe(0);
  });

  it('a live run claims, then identifies the binary by --version BEFORE --check-only', () => {
    const m = make();
    const r = safety.runPreflight({ dryRun: false, coreBin: '/b/sas-core' }, m.deps);
    expect(r).toMatchObject({ problems: [], coreBuild: 'lab' });
    expect(m.claims()).toBe(1);
    expect(m.spawns[0]).toEqual(['--version']);
    expect(m.spawns[1]).toContain('--check-only');
  });

  it('a binary that is not sas-core (by its own --version) never gets --check-only', () => {
    const m = make({ spawn: (_b: string, args: string[]) => ((m.spawns.push(args), args[0] === '--version') ? { status: 0, stdout: '5.1.0', stderr: '' } : lab) });
    const r = safety.runPreflight({ dryRun: false, coreBin: '/b/sas-core-odd' }, m.deps);
    expect(r.problems.join()).toMatch(/is not sas-core/);
    expect(m.spawns).toEqual([['--version']]);
  });
});

describe('compareFingerprints and stevesAppRunning (S-r3-2)', () => {
  const wal = 'Library/Application Support/signals-and-sorcery/sas-music-engine.db-wal';
  const plist = 'Library/Preferences/com.github.Electron.plist';
  const db = 'Library/Application Support/signals-and-sorcery/sas-music-engine.db';
  const cfg = 'Library/Application Support/signals-and-sorcery/config.json';
  const base = { [wal]: 'file size:1 mtimeNs:1 ino:1', [plist]: 'file size:1 mtimeNs:1 ino:2', [db]: 'file size:9 mtimeNs:1 ino:3', [cfg]: 'file size:4 mtimeNs:1 ino:4' };

  it('unchanged is same', () => {
    expect(safety.compareFingerprints(base, { ...base }, false)).toEqual({ verdict: 'same', moved: [], info: [] });
  });

  it('a -wal or plist move is INFO while Steve\'s app runs, FAIL when it does not', () => {
    const after = { ...base, [wal]: 'file size:2 mtimeNs:2 ino:1', [plist]: 'file size:1 mtimeNs:3 ino:2' };
    expect(safety.compareFingerprints(base, after, true)).toEqual({ verdict: 'info', moved: [], info: [plist, wal].sort() });
    expect(safety.compareFingerprints(base, after, false).verdict).toBe('fail');
  });

  it('the DB itself, a config or a new sas-core file moving is always FAIL', () => {
    for (const after of [{ ...base, [db]: 'file size:10 mtimeNs:2 ino:3' }, { ...base, [cfg]: 'file size:4 mtimeNs:9 ino:4' }, { ...base, 'Library/Application Support/sas-core/x.json': 'file size:1 mtimeNs:1 ino:9' }]) {
      expect(safety.compareFingerprints(base, after, true).verdict).toBe('fail');
    }
    expect(safety.MOVES_WHILE_STEVES_APP_RUNS).not.toContain(db);
  });

  itOnMac("detects Steve's dev Electron or the packaged app, and excludes the harness's own processes BY PID (r5)", () => {
    const home = '/Users/s';
    const dev = '/Users/s/sas-platform/sas-app/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
    expect(safety.stevesAppRunning([{ pid: 700, comm: dev }], home, new Set())).toBe(true);
    expect(safety.stevesAppRunning([{ pid: 701, comm: '/Applications/Signals & Sorcery.app/Contents/MacOS/Signals & Sorcery' }], home, new Set())).toBe(true);
    // The r4 false INFO: the harness's own Electron resolved to the shared tree's path. Excluded by its pid, not its path.
    expect(safety.stevesAppRunning([{ pid: 98328, comm: dev }, { pid: 2, comm: '/bin/zsh' }], home, new Set([98328]))).toBe(false);
    expect(safety.stevesAppRunning([], home, new Set())).toBe(false);
    expect(safety.parsePsList('  98328 /a/Electron\n 1 /sbin/launchd\n')).toEqual([{ pid: 98328, comm: '/a/Electron' }, { pid: 1, comm: '/sbin/launchd' }]);
  });

  it("with no Steve process (only the harness's own Electron), a move of com.github.Electron.plist is FAIL (r5)", () => {
    const dev = '/Users/s/sas-platform/sas-app/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron';
    const running = safety.stevesAppRunning([{ pid: 98328, comm: dev }], '/Users/s', new Set([98328]));
    expect(safety.compareFingerprints(base, { ...base, [plist]: 'file size:1332 mtimeNs:9 ino:2' }, running).verdict).toBe('fail');
  });

  it('ownPidsNow: every record plus the live tree under each verified root', () => {
    const f = fakeProcs({ 500: { lstart: 'L', comm: ELECTRON, ppid: 4242 }, 510: { lstart: 'C', comm: 'helper', ppid: 500 }, 520: { lstart: 'K', comm: 'sas-core', ppid: 500 } });
    const t = safety.makeProcessTracker(f.deps);
    t.adoptRoot(500, /Electron/);
    t.adopt(520, 'core');
    expect([...safety.ownPidsNow(t)].sort()).toEqual([500, 510, 520]);
  });
});

describe('adoptRoot (S-r3-1) and the teardown walk', () => {
  const ELECTRON_RE = /Electron/;

  it('adopts an Electron whose parent is the harness, or a launcher child of the harness', () => {
    const f = fakeProcs({ 500: { lstart: 'L', comm: ELECTRON, ppid: 4242 }, 600: { lstart: 'M', comm: '/bin/sh', ppid: 4242 }, 610: { lstart: 'N', comm: ELECTRON, ppid: 600 } });
    const t = safety.makeProcessTracker(f.deps);
    expect(t.adoptRoot(500, ELECTRON_RE).rec?.pid).toBe(500);
    expect(t.adoptRoot(610, ELECTRON_RE).rec?.pid).toBe(610);
  });

  it('a non-Electron launch or a foreign parent is NOT recorded, so teardown never signals it', () => {
    const f = fakeProcs({ 500: { lstart: 'L', comm: '/bin/zsh', ppid: 4242 }, 700: { lstart: 'L', comm: ELECTRON, ppid: 1 }, 710: { lstart: 'L', comm: ELECTRON, ppid: 720 }, 720: { lstart: 'L', comm: 'x', ppid: 1 } });
    const t = safety.makeProcessTracker(f.deps);
    expect(t.adoptRoot(500, ELECTRON_RE)).toEqual({ rec: null, why: expect.stringMatching(/^NOT_ELECTRON/) });
    expect(t.adoptRoot(700, ELECTRON_RE)).toEqual({ rec: null, why: expect.stringMatching(/^NOT_OURS/) });
    expect(t.adoptRoot(710, ELECTRON_RE)).toEqual({ rec: null, why: expect.stringMatching(/^NOT_OURS/) });
    expect(t.owned.size).toBe(0);
    expect(t.killAll('test')).toEqual([]);
    expect(f.signals).toEqual([]);
  });

  it('a failed SIGSTOP of the root stops the walk: nothing more is signalled under it', () => {
    const f = fakeProcs({ 500: { lstart: 'L', comm: ELECTRON, ppid: 4242 }, 510: { lstart: 'C', comm: 'child', ppid: 500 } });
    const kill = f.deps.kill;
    const deps = { ...f.deps, kill: (pid: number, sig: string): void => { if (sig === 'SIGSTOP') throw new Error('EPERM'); kill(pid, sig); } };
    const t = safety.makeProcessTracker(deps);
    t.adoptRoot(500, ELECTRON_RE);
    expect(t.killAll('test')).toEqual([]);
    expect(f.signals).toEqual([]);
    expect(f.table[510]).toBeDefined();
  });
});

describe('a failed lsof fails closed', () => {
  it('in the preflight port check and before signalling the core', () => {
    const r = safety.runPreflight({ dryRun: false, coreBin: '/b/sas-core' }, {
      guards: () => [], portsToCheck: { engine: 12480 }, listeners: () => null, fingerprint: () => ({}), claim: () => '',
      checkArgs: () => ['--check-only'], spawn: () => { throw new Error('must not spawn'); },
    });
    expect(r.problems.join()).toMatch(/lsof failed/);
    const f = fakeProcs({ 520: { lstart: 'L', comm: '/s/sas-core', ppid: 1 } });
    const t = safety.makeProcessTracker(f.deps);
    const rec = t.adopt(520, 'core') as Rec;
    expect(safety.coreSignalViolation(rec, '/s/sas-core', 12480, t, { exeOf: () => '/s/sas-core', realpath: (p: string) => p, listeners: () => null })).toMatch(/failing closed/);
  });
});

describe("r5 (1): the harness's own Electron with its own bundle id", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's509-r5-')));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  /** A fake Electron.app: main Info.plist, two helpers, the executable. */
  function fakeElectron(root: string): string {
    const app = path.join(root, 'tree', 'node_modules', 'electron', 'dist', 'Electron.app');
    for (const h of ['Electron Helper.app', 'Electron Helper (GPU).app']) fs.mkdirSync(path.join(app, 'Contents', 'Frameworks', h, 'Contents'), { recursive: true });
    fs.mkdirSync(path.join(app, 'Contents', 'Frameworks', 'Electron Framework.framework'), { recursive: true });
    fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
    fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), 'com.github.Electron');
    fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'Electron'), 'bin');
    for (const h of ['Electron Helper.app', 'Electron Helper (GPU).app']) fs.writeFileSync(path.join(app, 'Contents', 'Frameworks', h, 'Contents', 'Info.plist'), 'com.github.Electron.helper');
    return app;
  }
  const cpR = (src: string, dst: string): void => fs.cpSync(src, dst, { recursive: true });

  it('clones Electron.app into the scratch root, rewrites every bundle id ON THE CLONE, re-signs the clone, and returns its exe', () => {
    const src = fakeElectron(tmp);
    const scratch = path.join(tmp, 'scratch');
    fs.mkdirSync(scratch);
    fs.writeFileSync(path.join(scratch, safety.MARKER), 'm');
    const calls: string[][] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (cmd === 'plutil' && args[1] === 'CFBundleIdentifier') fs.writeFileSync(args[4] as string, args[3] as string); // the fake writes the new id
      return { status: 0 };
    };
    const r = safety.stageElectronApp(scratch, src, { fs, clone: cpR, run, realpath: fs.realpathSync });
    expect(r.exe).toBe(path.join(scratch, 'approot', 'CoreProof Electron', 'Electron.app', 'Contents', 'MacOS', 'Electron'));
    expect(safety.launchExecutableViolation(r.exe, scratch, fs.realpathSync)).toBe('');
    expect(fs.readFileSync(path.join(r.app, 'Contents', 'Info.plist'), 'utf8')).toBe(safety.PROOF_BUNDLE_ID);
    expect(fs.readFileSync(path.join(r.app, 'Contents', 'Frameworks', 'Electron Helper (GPU).app', 'Contents', 'Info.plist'), 'utf8')).toBe(safety.PROOF_HELPER_BUNDLE_ID);
    // The tree's Electron is untouched.
    expect(fs.readFileSync(path.join(src, 'Contents', 'Info.plist'), 'utf8')).toBe('com.github.Electron');
    expect(fs.readFileSync(path.join(src, 'Contents', 'Frameworks', 'Electron Helper.app', 'Contents', 'Info.plist'), 'utf8')).toBe('com.github.Electron.helper');
    // Every tool call targets the clone; codesign signs the clone only.
    const sign = calls.find((c) => c[0] === 'codesign');
    expect(sign).toEqual(['codesign', '--force', '--deep', '-s', '-', r.app]);
    expect(calls.every((c) => (c[c.length - 1] as string).startsWith(scratch + path.sep))).toBe(true);
    expect(safety.PROOF_BUNDLE_ID).toBe('com.signalsandsorcery.coreproof');
  });

  it('a failed plutil or codesign stops the run (throws; no fallback to the shared Electron)', () => {
    const src = fakeElectron(tmp);
    const scratch = path.join(tmp, 'scratch');
    fs.mkdirSync(scratch);
    fs.writeFileSync(path.join(scratch, safety.MARKER), 'm');
    const failing = (tool: string) => (cmd: string) => ({ status: cmd === tool ? 1 : 0, stderr: `${cmd} broke` });
    expect(() => safety.stageElectronApp(scratch, src, { fs, clone: cpR, run: failing('codesign'), realpath: fs.realpathSync })).toThrow(/codesign failed/);
    fs.rmSync(path.join(scratch, 'approot'), { recursive: true, force: true });
    expect(() => safety.stageElectronApp(scratch, src, { fs, clone: cpR, run: failing('plutil'), realpath: fs.realpathSync })).toThrow(/plutil .* failed/);
  });

  it("MUTANT GUARD: launching the shared tree's Electron is refused", () => {
    const src = fakeElectron(tmp);
    const scratch = path.join(tmp, 'scratch');
    fs.mkdirSync(scratch);
    expect(safety.launchExecutableViolation(path.join(src, 'Contents', 'MacOS', 'Electron'), scratch, fs.realpathSync)).toMatch(/not the clone inside the scratch dir/);
    expect(safety.launchExecutableViolation('', scratch, fs.realpathSync)).toMatch(/no staged Electron/);
  });

  it('the driver launches THAT executable, after the check, and cleans our plists (source pin)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'live-electron', 'core-proof.mjs'), 'utf8');
    const launch = src.indexOf('electron.launch({');
    expect(launch).toBeGreaterThan(0);
    expect(src.slice(launch, launch + 120)).toContain('executablePath: ctx.electronExe');
    expect(src.lastIndexOf('safety.launchExecutableViolation(ctx.electronExe', launch)).toBeGreaterThan(0);
    expect(src.match(/electron\.launch\(/g)).toHaveLength(1);
    expect(src).toContain('safety.removeProofPreferences(REAL_HOME, fs)');
  });

  it("removeProofPreferences deletes only the harness's own plists, never Steve's com.github.Electron ones", () => {
    const home = path.join(tmp, 'home');
    const prefs = path.join(home, 'Library', 'Preferences');
    fs.mkdirSync(prefs, { recursive: true });
    for (const f of ['com.signalsandsorcery.coreproof.plist', 'com.signalsandsorcery.coreproof.helper.plist', 'com.github.Electron.plist', 'com.github.Electron.helper.plist']) fs.writeFileSync(path.join(prefs, f), 'x');
    expect(safety.removeProofPreferences(home, fs)).toEqual([...safety.PROOF_PREFERENCE_FILES]);
    expect(fs.readdirSync(prefs).sort()).toEqual(['com.github.Electron.helper.plist', 'com.github.Electron.plist']);
  });
});
