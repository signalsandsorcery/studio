/**
 * S-509 r3 (the S8 red team, 2026-11-06: B1, S1, S2, S8, N1, N5, N7): the SAFETY half of `core-proof.mjs`.
 *
 * Everything here acts on processes or the filesystem, so everything takes its effects as injected `deps`.
 * `scripts/__tests__/core-proof-safety.s509.test.ts` drives it with fakes: a fake `ps` with a reused pid, a fake fs.
 *
 *   - Processes (B1). A process is OURS only while its record `{pid, lstart, comm}` still matches `ps`. Every signal
 *     re-reads the record first, and a pid that no longer matches is skipped and dropped, never signalled. A kill
 *     tree is read LIVE from a verified root at the moment of the kill; a stored list of children is never trusted.
 *     A child counts only while `ps` says its parent is that root (or a verified child of it). pid <= 1 and our own
 *     pid are never signalled. The root is stopped first so it cannot respawn a child in between (N5).
 *   - The core (B1). Before SIGSTOP or SIGCONT, the core's record, its exe (the staged clone, by realpath) and its
 *     listen on the proof port are all re-checked.
 *   - The scratch dir (S8, N1). It is claimed only when empty or carrying our marker. It is wiped only with the marker,
 *     and only the four subdirs this harness makes. Its path is realpath'd (or its parent's, when it does not exist yet).
 *   - Staging (S8, N7). The core is cloned only under `<scratch>/approot`. `.env*` files are never linked in, because
 *     the app's dotenv would load them.
 *   - The real profile (S2, S-r3-2). It is fingerprinted by METADATA only (size + mtime in ns + inode; no file of
 *     Steve's is ever opened): the DB with its -wal and -shm, the engine settings, the configs, every file of
 *     `sas-core`, and Electron's preferences plist. A -wal/-shm/plist move is INFO while his app runs, else FAIL.
 *   - The preflight (S1). Every guard runs before any spawn. A dry run spawns nothing and creates nothing.
 */
'use strict';

const path = require('path');

const MARKER = '.sas-core-proof';
const SCRATCH_SUBDIRS = Object.freeze(['home', 'tmp', 'render-cache', 'approot']);

// ---------------------------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------------------------

/**
 * deps:
 *   ps(pid) → { lstart, comm, ppid } | null      (`ps -o lstart=,ppid=,comm= -p <pid>`; null = gone)
 *   children(pid) → number[]                      (`pgrep -P <pid>`; read live)
 *   kill(pid, signal) → void                      (throws when gone)
 *   selfPid → number
 *   log(...)
 */
function makeProcessTracker(deps) {
  /** pid → record; only processes this run started (the Electron root) or verified live under it (the core). */
  const owned = new Map();

  const signallable = (pid) => Number.isInteger(pid) && pid > 1 && pid !== deps.selfPid;

  /** Record `pid` now. Returns the record, or null when it may not be ours (pid <= 1, ourselves, already gone). */
  function adopt(pid, role) {
    if (!signallable(pid)) return null;
    const p = deps.ps(pid);
    if (!p) return null;
    const rec = { pid, lstart: p.lstart, comm: p.comm, role };
    owned.set(pid, rec);
    return rec;
  }

  /**
   * S-r3-1: adopt the launched app as a ROOT only when it is provably ours: its comm matches `commPattern` (Electron)
   * AND its parent is this harness, or a launcher child of this harness that `ps` shows directly under us. Otherwise
   * nothing is recorded (so teardown can never signal it) and the reason is returned.
   * @returns {{ rec: object | null, why: string }}
   */
  function adoptRoot(pid, commPattern) {
    if (!signallable(pid)) return { rec: null, why: `pid ${String(pid)} may never be signalled` };
    const p = deps.ps(pid);
    if (!p) return { rec: null, why: `pid ${pid} is gone` };
    if (!commPattern.test(p.comm)) return { rec: null, why: `NOT_ELECTRON: pid ${pid} runs ${p.comm}` };
    let parentOk = p.ppid === deps.selfPid;
    if (!parentOk && signallable(p.ppid)) {
      const launcher = deps.ps(p.ppid);
      parentOk = !!launcher && launcher.ppid === deps.selfPid;
    }
    if (!parentOk) return { rec: null, why: `NOT_OURS: pid ${pid}'s parent ${p.ppid} is neither this harness (${deps.selfPid}) nor a launcher child of it` };
    const rec = { pid, lstart: p.lstart, comm: p.comm, role: 'root' };
    owned.set(pid, rec);
    return { rec, why: '' };
  }

  /** The record still names the same process: same pid, same start time, same command. */
  function matches(rec) {
    if (!rec || !signallable(rec.pid)) return false;
    const p = deps.ps(rec.pid);
    return !!p && p.lstart === rec.lstart && p.comm === rec.comm;
  }

  /** Signal one recorded process, only if its record still matches. A mismatch drops the record. */
  function signal(rec, sig) {
    if (!matches(rec)) {
      owned.delete(rec?.pid);
      deps.log?.(`skip ${sig} to pid ${String(rec?.pid)}: not the process we recorded (gone or reused)`);
      return false;
    }
    try {
      deps.kill(rec.pid, sig);
      return true;
    } catch {
      owned.delete(rec.pid);
      return false;
    }
  }

  /**
   * The live tree under a verified root, read now. A child is included only while `ps` reports its parent as the
   * node it was found under. Each node is recorded on the spot, so the kill re-checks that exact record.
   */
  function liveTree(root) {
    const out = [];
    const walk = (parent, depth) => {
      if (depth > 8) return;
      for (const kid of deps.children(parent.pid)) {
        if (!signallable(kid) || out.some((r) => r.pid === kid)) continue;
        const p = deps.ps(kid);
        if (!p || p.ppid !== parent.pid) continue;
        const rec = { pid: kid, lstart: p.lstart, comm: p.comm, role: 'child' };
        out.push(rec);
        walk(rec, depth + 1);
      }
    };
    walk(root, 0);
    return out;
  }

  /**
   * Kill everything that is provably ours. For each recorded root that still matches: SIGSTOP the root (so it cannot
   * respawn), read its live tree, SIGCONT + SIGKILL each node (deepest first), then SIGKILL the root. A recorded
   * non-root (the core) is killed only if it still matches. Confirmed-dead records are dropped, so a second call is a
   * no-op. Returns the pids actually signalled.
   */
  function killAll(reason) {
    const killed = [];
    const roots = [...owned.values()].filter((r) => r.role === 'root');
    for (const root of roots) {
      if (!matches(root)) {
        owned.delete(root.pid);
        deps.log?.(`teardown (${reason}): root pid ${root.pid} is gone or reused; not signalled`);
        continue;
      }
      // A root we cannot stop is not walked: nothing more is signalled under it (and it is reported).
      if (!signal(root, 'SIGSTOP')) {
        deps.log?.(`teardown (${reason}): SIGSTOP of root pid ${root.pid} failed; its tree is NOT signalled (check it by hand)`);
        continue;
      }
      const tree = liveTree(root).reverse();
      for (const node of tree) {
        signal(node, 'SIGCONT');
        if (signal(node, 'SIGKILL')) killed.push(node.pid);
      }
      if (signal(root, 'SIGKILL')) killed.push(root.pid);
    }
    for (const rec of [...owned.values()]) {
      if (rec.role === 'root') continue;
      signal(rec, 'SIGCONT');
      if (signal(rec, 'SIGKILL')) killed.push(rec.pid);
    }
    for (const rec of [...owned.values()]) if (!deps.ps(rec.pid) || !matches(rec)) owned.delete(rec.pid);
    if (killed.length > 0) deps.log?.(`teardown (${reason}): SIGKILL ${killed.join(' ')}`);
    return killed;
  }

  return { adopt, adoptRoot, matches, signal, liveTree, killAll, owned };
}

/**
 * B1: may the core be stopped or continued? Its record must still match, its exe must be the staged clone (by
 * realpath), and it must listen on the proof's engine port. deps: exeOf(pid) → path | '', realpath(p) → p,
 * listeners(port) → pid[].
 */
function coreSignalViolation(rec, staged, port, tracker, deps) {
  if (!rec) return 'no core recorded';
  if (!tracker.matches(rec)) return `core pid ${rec.pid} is gone or reused`;
  let exe = deps.exeOf(rec.pid);
  try {
    exe = deps.realpath(exe);
  } catch {
    /* as given */
  }
  if (exe !== staged) return `core pid ${rec.pid} runs ${exe}, not the staged ${staged}`;
  const l = deps.listeners(port);
  if (l === null) return `could not read the listeners of port ${port} (lsof failed): failing closed`;
  if (!l.includes(rec.pid)) return `core pid ${rec.pid} does not listen on ${port}`;
  return '';
}

/** `ps -o lstart=,ppid=,comm= -p <pid>` output → the record, or null. */
function parsePsLine(out) {
  const line = String(out ?? '').split('\n').find((l) => l.trim() !== '');
  if (!line) return null;
  // lstart is "Fri Nov  6 17:31:16 2026" (5 fields), then ppid, then comm (may hold spaces).
  const m = /^\s*(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
  if (!m) return null;
  return { lstart: m[1].replace(/\s+/g, ' '), ppid: Number(m[2]), comm: m[3] };
}

// ---------------------------------------------------------------------------------------------------------------
// The scratch dir
// ---------------------------------------------------------------------------------------------------------------

/** N1: the path as the filesystem will see it: realpath, or the realpath of its nearest existing parent plus the rest. */
function resolveScratch(p, fs) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...rest);
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

/** "" once the scratch dir is ours (made here, or carrying our marker); never adopts a foreign non-empty folder. */
function claimScratch(scratch, fs) {
  fs.mkdirSync(scratch, { recursive: true });
  const marker = path.join(scratch, MARKER);
  const entries = fs.readdirSync(scratch).filter((e) => e !== MARKER);
  if (!fs.existsSync(marker) && entries.length > 0) {
    return `the scratch dir ${scratch} is not empty and was not made by this harness (no ${MARKER})`;
  }
  fs.writeFileSync(marker, 'Created by sas-app/scripts/live-electron/core-proof.mjs; safe to delete.\n');
  return '';
}

/** A fresh home, tmp and render cache in a CLAIMED scratch dir. Wipes only our four subdirs, never anything else. */
function prepareScratch(scratch, fs) {
  if (!fs.existsSync(path.join(scratch, MARKER))) throw new Error(`refusing to wipe ${scratch}: no ${MARKER}`);
  for (const d of SCRATCH_SUBDIRS) fs.rmSync(path.join(scratch, d), { recursive: true, force: true });
  for (const d of ['home', 'tmp', 'render-cache']) fs.mkdirSync(path.join(scratch, d), { recursive: true });
  // S-553: the core's own render cache, under the fresh home (SAS_CORE_RENDER_CACHE_DIR names it).
  fs.mkdirSync(path.join(scratch, 'home', 'Library', 'Application Support', 'sas-core', 'render-cache-core'), { recursive: true });
}

/**
 * The scratch app root: dist and the better-sqlite3 copy (N-API since 13: any copy loads in Electron) are CLONED, the core is cloned to
 * `approot/resources/sas-core/<arch>/sas-core`, every other entry is a symlink to the tree's. `.env*` is never
 * linked (N7). deps: fs, clone(src, dst) (`cp -c` / `cp -cR`), arch.
 */
function stageAppRoot(scratch, appRoot, coreBin, sqliteElectron, deps) {
  const { fs, clone, arch } = deps;
  if (!fs.existsSync(path.join(scratch, MARKER))) throw new Error(`refusing to stage into ${scratch}: no ${MARKER}`);
  const root = path.join(scratch, 'approot');
  const coreDir = path.join(root, 'resources', 'sas-core', arch);
  fs.mkdirSync(coreDir, { recursive: true });
  clone(path.join(appRoot, 'dist'), path.join(root, 'dist'));
  const nm = path.join(root, 'node_modules');
  fs.mkdirSync(nm);
  for (const m of fs.readdirSync(path.join(appRoot, 'node_modules'))) {
    if (m === 'better-sqlite3') clone(sqliteElectron, path.join(nm, m));
    else fs.symlinkSync(path.join(appRoot, 'node_modules', m), path.join(nm, m));
  }
  for (const entry of fs.readdirSync(appRoot)) {
    if (['dist', 'resources', 'node_modules'].includes(entry) || /^\.env/.test(entry)) continue;
    fs.symlinkSync(path.join(appRoot, entry), path.join(root, entry));
  }
  for (const entry of fs.readdirSync(path.join(appRoot, 'resources'))) {
    if (entry !== 'sas-core') fs.symlinkSync(path.join(appRoot, 'resources', entry), path.join(root, 'resources', entry));
  }
  const staged = path.join(coreDir, 'sas-core');
  clone(coreBin, staged);
  fs.chmodSync(staged, 0o755);
  return { root, staged };
}

// ---------------------------------------------------------------------------------------------------------------
// The real profile
// ---------------------------------------------------------------------------------------------------------------

/** What the fingerprint covers (S2). Paths are relative to the real home. */
const FINGERPRINT_FILES = Object.freeze([
  'Library/Application Support/signals-and-sorcery/sas-music-engine.db',
  'Library/Application Support/signals-and-sorcery/sas-music-engine.db-wal',
  'Library/Application Support/signals-and-sorcery/sas-music-engine.db-shm',
  'Library/Application Support/signals-and-sorcery/config.json',
  'Library/Application Support/Electron/config.json',
  'Library/SAS Audio Engine/Settings.xml',
  'Library/Preferences/com.github.Electron.plist',
  'Library/Preferences/com.github.Electron.helper.plist',
]);
const FINGERPRINT_TREES = Object.freeze(['Library/Application Support/sas-core']);
/** Not covered, and said so (the checklist): the login keychain's "Electron Safe Storage" item (it cannot be redirected). */
const FINGERPRINT_NOT_COVERED = Object.freeze(['the login keychain item "Electron Safe Storage" (shared with electron:dev; the harness writes no token)']);
/**
 * S-r3-2: files Steve's own running app legitimately touches (SQLite's WAL and shared memory, Electron's preferences
 * plist through cfprefsd): a move of one of these is INFO while his app runs, FAIL when it does not. Anything else that
 * moves is always FAIL.
 */
const MOVES_WHILE_STEVES_APP_RUNS = Object.freeze([
  'Library/Application Support/signals-and-sorcery/sas-music-engine.db-wal',
  'Library/Application Support/signals-and-sorcery/sas-music-engine.db-shm',
  'Library/Preferences/com.github.Electron.plist',
  'Library/Preferences/com.github.Electron.helper.plist',
]);

/**
 * S-r3-2 (mgmt ruling: the harness never reads the CONTENTS of Steve's live files): every live file is fingerprinted by
 * metadata only, `size + mtime (ns) + inode` from `stat`; nothing is opened or hashed. deps: fs (statSync with bigint,
 * readdirSync for the sas-core tree's names). Returns `{ [relPath]: "absent" | "<kind> size:.. mtimeNs:.. ino:.." }`.
 */
function realProfileFingerprint(realHome, deps) {
  const { fs } = deps;
  const out = {};
  const one = (rel) => {
    let st;
    try {
      st = fs.statSync(path.join(realHome, rel), { bigint: true });
    } catch {
      out[rel] = 'absent';
      return;
    }
    const kind = st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other';
    out[rel] = `${kind} size:${String(st.size)} mtimeNs:${String(st.mtimeNs)} ino:${String(st.ino)}`;
  };
  for (const rel of FINGERPRINT_FILES) one(rel);
  for (const tree of FINGERPRINT_TREES) {
    const walk = (rel, depth) => {
      if (depth > 6) return;
      let entries;
      try {
        entries = fs.readdirSync(path.join(realHome, rel), { withFileTypes: true });
      } catch {
        out[rel] = 'absent';
        return;
      }
      one(rel);
      for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const r = path.join(rel, e.name);
        if (e.isDirectory()) walk(r, depth + 1);
        else one(r);
      }
    };
    walk(tree, 0);
  }
  return out;
}

/**
 * S-r3-2: judge two fingerprints. `stevesAppRunning`: a process with his app's exe path was seen (read-only, `ps`).
 * @returns {{ verdict: 'same' | 'info' | 'fail', moved: string[], info: string[] }}
 */
function compareFingerprints(before, after, stevesAppRunning) {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const moved = keys.filter((k) => before[k] !== after[k]);
  if (moved.length === 0) return { verdict: 'same', moved, info: [] };
  const tolerated = (k) => stevesAppRunning && MOVES_WHILE_STEVES_APP_RUNS.includes(k);
  const info = moved.filter(tolerated);
  const hard = moved.filter((k) => !tolerated(k));
  return { verdict: hard.length > 0 ? 'fail' : 'info', moved: hard, info };
}

/**
 * S-r3-2 + r5 (2): is Steve's own app running? From a read-only `ps -A -o pid=,comm=` listing ({pid, comm}[]): his dev
 * Electron under `<home>/sas-platform/sas-app/` or the packaged "Signals & Sorcery.app". The harness's OWN processes
 * are excluded BY PID (`ownPids`: every recorded pid and the live tree under its roots), never by path: the r4 live
 * run proved a path test wrong (the harness's Electron resolved through node_modules symlinks to the shared tree).
 */
function stevesAppRunning(procs, realHome, ownPids) {
  const dev = path.join(realHome, 'sas-platform', 'sas-app') + path.sep;
  const own = ownPids instanceof Set ? ownPids : new Set(ownPids ?? []);
  return procs.some(({ pid, comm }) => {
    if (own.has(pid)) return false;
    const exe = String(comm ?? '').trim();
    return (exe.startsWith(dev) && /Electron/.test(exe)) || exe.includes('/Signals & Sorcery.app/');
  });
}

/** `ps -A -o pid=,comm=` output → {pid, comm}[]. */
function parsePsList(out) {
  return String(out ?? '')
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(.+?)\s*$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), comm: m[2] }));
}

/** Every pid the harness owns right now: its records and the live tree under each verified root. */
function ownPidsNow(tracker) {
  const own = new Set();
  for (const rec of tracker.owned.values()) {
    own.add(rec.pid);
    if (rec.role === 'root' && tracker.matches(rec)) for (const n of tracker.liveTree(rec)) own.add(n.pid);
  }
  return own;
}

// ---------------------------------------------------------------------------------------------------------------
// r5 (1): the harness's own Electron, with its own bundle id
// ---------------------------------------------------------------------------------------------------------------

/**
 * mgmt ruling (r5): the harness never writes Steve's `com.github.Electron(.helper).plist`. cfprefsd keys preferences
 * by bundle id and ignores CFFIXED_USER_HOME, so the harness launches its own CLONE of Electron.app whose bundle ids
 * are rewritten to these; cfprefsd then writes only these two plists, which the harness deletes at teardown.
 */
const PROOF_BUNDLE_ID = 'com.signalsandsorcery.coreproof';
const PROOF_HELPER_BUNDLE_ID = `${PROOF_BUNDLE_ID}.helper`;
const PROOF_PREFERENCE_FILES = Object.freeze([
  `Library/Preferences/${PROOF_BUNDLE_ID}.plist`,
  `Library/Preferences/${PROOF_HELPER_BUNDLE_ID}.plist`,
]);

/**
 * Clone `electronApp` (the tree's Electron.app; never modified) to `<scratch>/approot/CoreProof Electron/Electron.app`,
 * rewrite the clone's bundle ids (main + every helper) and name, ad-hoc re-sign the CLONE only, and return its
 * executable. Any failure throws: there is no fallback to the shared Electron.
 * deps: fs, clone(src, dst), run(cmd, args) → { status, stderr } (plutil / codesign), realpath(p).
 */
function stageElectronApp(scratch, electronApp, deps) {
  const { fs, clone, run, realpath } = deps;
  if (!fs.existsSync(path.join(scratch, MARKER))) throw new Error(`refusing to stage into ${scratch}: no ${MARKER}`);
  const dir = path.join(scratch, 'approot', 'CoreProof Electron');
  const app = path.join(dir, 'Electron.app');
  fs.mkdirSync(dir, { recursive: true });
  clone(electronApp, app);
  const must = (what, r) => {
    if (!r || r.status !== 0) throw new Error(`${what} failed (exit ${String(r?.status)}): ${String(r?.stderr ?? '').trim()}`);
  };
  const setId = (plist, id, name) => {
    must(`plutil ${plist}`, run('plutil', ['-replace', 'CFBundleIdentifier', '-string', id, plist]));
    if (name) must(`plutil ${plist}`, run('plutil', ['-replace', 'CFBundleName', '-string', name, plist]));
  };
  setId(path.join(app, 'Contents', 'Info.plist'), PROOF_BUNDLE_ID, 'CoreProof');
  const fw = path.join(app, 'Contents', 'Frameworks');
  for (const h of fs.readdirSync(fw).filter((e) => e.endsWith('.app'))) setId(path.join(fw, h, 'Contents', 'Info.plist'), PROOF_HELPER_BUNDLE_ID, null);
  must('codesign', run('codesign', ['--force', '--deep', '-s', '-', app]));
  const exe = path.join(app, 'Contents', 'MacOS', 'Electron');
  const real = realpath(exe);
  if (!real.startsWith(realpath(scratch) + path.sep)) throw new Error(`the staged Electron ${real} is not inside the scratch dir`);
  return { app, exe: real };
}

/** The launch executable must be the staged clone inside the scratch dir (never the tree's Electron). */
function launchExecutableViolation(exe, scratch, realpath) {
  if (!exe) return 'no staged Electron to launch';
  let real;
  try {
    real = realpath(exe);
  } catch {
    return `the staged Electron ${exe} does not exist`;
  }
  return real.startsWith(realpath(scratch) + path.sep) ? '' : `refusing to launch ${real}: it is not the clone inside the scratch dir`;
}

/** Teardown: delete the harness's own preference plists (and nothing else) from the real ~/Library/Preferences. */
function removeProofPreferences(realHome, fs) {
  const removed = [];
  for (const rel of PROOF_PREFERENCE_FILES) {
    const full = path.join(realHome, rel);
    if (fs.existsSync(full)) {
      fs.rmSync(full, { force: true });
      removed.push(rel);
    }
  }
  return removed;
}

// ---------------------------------------------------------------------------------------------------------------
// The preflight: every guard before any spawn (S1)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Run the guards, then (only when they all pass, and never in a dry run) identify the binary by `--version` and
 * run its `--check-only`. deps: guards() → string[] (the pure checks: scratch, ports, binary path kind, app built,
 * sqlite, stall), listeners(port) → pid[], fingerprint() → string, spawn(bin, args) → {status, stdout, stderr},
 * checkArgs(build) → string[], claim() → string ("" = claimed).
 * Returns { problems, spawned: string[][], coreBuild, before }.
 */
function runPreflight(opts, deps) {
  const spawned = [];
  const problems = [...deps.guards()];
  for (const [name, port] of Object.entries(deps.portsToCheck)) {
    const l = deps.listeners(port);
    if (l === null) problems.push(`could not check the ${name} port ${port} (lsof failed): failing closed`);
    else if (l.length > 0) problems.push(`the ${name} port ${port} is already in use`);
  }
  // The real profile is read BEFORE anything of ours runs, so the after-run check compares against untouched state.
  const before = deps.fingerprint();
  if (problems.length > 0 || opts.dryRun) return { problems, spawned, coreBuild: null, before };

  const claimed = deps.claim();
  if (claimed) return { problems: [claimed], spawned, coreBuild: null, before };

  const run = (args) => {
    spawned.push(args);
    return deps.spawn(opts.coreBin, args);
  };
  const v = run(['--version']);
  if (v.status !== 0 || !/^sas-core \d+\.\d+\.\d+/.test(String(v.stdout ?? '').trim())) {
    return { problems: [`${opts.coreBin} is not sas-core (--version said ${JSON.stringify(String(v.stdout ?? '').trim().slice(0, 80))})`], spawned, coreBuild: null, before };
  }
  for (const build of ['lab', 'production']) {
    const r = run(deps.checkArgs(build));
    const out = String(r.stdout ?? '');
    const named = out.includes('sas-guard build: production') ? 'production' : out.includes('sas-guard build: lab') ? 'lab' : null;
    if (r.status === 0 && named === build) return { problems: [], spawned, coreBuild: build, before };
    if (named !== null && named !== build) continue;
    if (r.status !== 0 && build === 'production') {
      return { problems: [`the core refused this run's flags (--check-only exit ${String(r.status)}): ${String(r.stderr ?? '').trim()}`], spawned, coreBuild: null, before };
    }
  }
  return { problems: ['the core named no build in its --check-only line'], spawned, coreBuild: null, before };
}

/**
 * S-731 (#74, the live proof; AMEND 4): the scratch music DB's `session_intents` fingerprint, read from a COPY (the DB,
 * its -wal and -shm, copied into `tmpDir`) with the system sqlite3 in read-only mode: `count(*)`, `coalesce(max(seq),0)`
 * and a checksum (FNV-1a, 32-bit, with the length) over every row's `seq|status|ended_at` in seq order (so an UPDATE of an existing row is seen too); null
 * when it cannot be read. A core session must leave it unchanged: a core song's intents go into the song's own action
 * log, never the music DB.
 */
function sessionIntentRows(dbPath, deps) {
  const { fs: fsx, spawnSync: spawn, tmpDir } = deps;
  if (!fsx.existsSync(dbPath)) return null;
  fsx.mkdirSync(tmpDir, { recursive: true });
  const copy = path.join(tmpDir, `intent-rows-${Date.now()}-${Math.random().toString(16).slice(2)}.db`);
  try {
    fsx.copyFileSync(dbPath, copy);
    for (const ext of ['-wal', '-shm']) if (fsx.existsSync(dbPath + ext)) fsx.copyFileSync(dbPath + ext, copy + ext);
    const sql =
      'SELECT count(*), coalesce(max(seq),0) FROM session_intents; ' +
      "SELECT seq, status, coalesce(ended_at,'') FROM session_intents ORDER BY seq;";
    const r = spawn('/usr/bin/sqlite3', ['-readonly', '-separator', '|', copy, sql], { encoding: 'utf8', timeout: 30_000 });
    if (r.status !== 0) return /no such table/.test(String(r.stderr)) ? { count: 0, maxSeq: 0, digest: null } : null;
    const lines = String(r.stdout).split('\n').filter((l) => l !== '');
    const [count, maxSeq] = (lines.shift() ?? '').split('|').map(Number);
    if (!Number.isInteger(count) || !Number.isInteger(maxSeq)) return null;
    const digest = checksum(lines.join('\n'));
    return { count, maxSeq, digest };
  } catch {
    return null;
  } finally {
    for (const ext of ['', '-wal', '-shm']) {
      try {
        fsx.rmSync(copy + ext, { force: true });
      } catch {
        /* a leftover copy in the scratch tmp dir is harmless */
      }
    }
  }
}

/** FNV-1a (32-bit) of `text`, with its length: enough to see a changed row; not a security hash. */
function checksum(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${text.length}:${h.toString(16).padStart(8, '0')}`;
}

/** S-731: the live proof's verdict on the fingerprints read once the song is open and after the session. */
function intentRowsVerdict(before, after) {
  if (before === null || after === null) return { ok: false, code: 'INTENT_ROWS_UNREADABLE', detail: `session_intents before ${JSON.stringify(before)}, after ${JSON.stringify(after)}: failing closed` };
  const same = before.count === after.count && before.maxSeq === after.maxSeq && before.digest === after.digest;
  return same
    ? { ok: true, detail: `session_intents unchanged across the core session (${before.count} rows, max seq ${before.maxSeq})` }
    : { ok: false, code: 'INTENT_ROWS_MOVED', detail: `session_intents ${JSON.stringify(before)} -> ${JSON.stringify(after)}: a core song's intent reached the music DB` };
}

module.exports = {
  sessionIntentRows,
  intentRowsVerdict,
  PROOF_BUNDLE_ID,
  PROOF_HELPER_BUNDLE_ID,
  PROOF_PREFERENCE_FILES,
  launchExecutableViolation,
  ownPidsNow,
  parsePsList,
  removeProofPreferences,
  stageElectronApp,
  MOVES_WHILE_STEVES_APP_RUNS,
  compareFingerprints,
  stevesAppRunning,
  FINGERPRINT_FILES,
  FINGERPRINT_NOT_COVERED,
  FINGERPRINT_TREES,
  MARKER,
  SCRATCH_SUBDIRS,
  claimScratch,
  coreSignalViolation,
  makeProcessTracker,
  parsePsLine,
  prepareScratch,
  realProfileFingerprint,
  resolveScratch,
  runPreflight,
  stageAppRoot,
};
