// S-509 (L5 slice S8, doc 12 §5.2 "the proof harness", P5): the app on the engine CORE, end to end, in an isolated
// worktree app on a scratch home and scratch ports. It launches the BUILT app with Playwright's _electron under
// SAS_ENGINE_IMPL=core-only against the sas-core you name, then drives the S1-S7 paths through the app's own HTTP
// API (the surface the `sas` CLI uses). Every step is judged PASS / GAP / FAIL / SKIP / TIMEOUT and written to
// <scratch>/core-proof-results.json.
//
//   node scripts/live-electron/core-proof.mjs --core-bin <sas-core> --scratch <dir> --sqlite-electron <pkg> [--dry-run]
//
// Halves: core-proof-plan.js (pure decisions), core-proof-safety.js (processes, scratch, staging, fingerprint,
// preflight order; effects injected and unit-tested), this file (the wiring and the steps). The red-team list is
// S8-RED-TEAM-CHECKLIST.md. NOT part of `npm test`.
//
// Safety (r3, after the S8 red team; do not weaken):
//   - every guard (scratch, ports incl. the engine fallback range, binary path, app built, stall, timeouts) and the
//     real-profile fingerprint run BEFORE any spawn; `--dry-run` spawns nothing and creates nothing;
//   - a process is ours only while its {pid, lstart, comm} record matches `ps`; every signal re-checks it; kill trees
//     are read live from the verified Electron root at kill time; pid <= 1 and our own pid are never signalled;
//   - SIGSTOP/SIGCONT of the core re-check its record, its exe (the staged clone) and its listen on the proof port;
//   - the env is built from nothing (a fixed PATH plus node's folder); HOME + CFFIXED_USER_HOME = <scratch>/home;
//   - every step and the launch have hard timeouts (launch < step), plus a total watchdog; SIGINT/SIGTERM/SIGHUP and
//     an uncaught throw all tear down.
import { createRequire } from 'module';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const plan = require('./core-proof-plan.js');
const safety = require('./core-proof-safety.js');

const DEFAULT_APP = path.resolve(HERE, '../..');
const REAL_HOME = fs.realpathSync(os.userInfo().homedir);

function log(...a) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolve within `ms`, or `{ timedOut: true }`. The work itself is not cancelled: teardown ends it. */
function within(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((r) => (t = setTimeout(() => r({ timedOut: true }), ms)))]).finally(() => clearTimeout(t));
}

// ---------------------------------------------------------------------------------------------------------------
// Process facts (read-only) and the tracker (B1)
// ---------------------------------------------------------------------------------------------------------------

function psRecord(pid) {
  try {
    return safety.parsePsLine(execFileSync('ps', ['-o', 'lstart=,ppid=,comm=', '-p', String(pid)], { encoding: 'utf8' }));
  } catch {
    return null;
  }
}
function childrenOf(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return [];
  try {
    return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
function exeOf(pid) {
  try {
    return execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}
/** The pids listening on `port`, [] when none, or null when lsof itself failed (callers fail closed). */
function listenerPids(port) {
  try {
    return execFileSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  } catch (err) {
    // lsof exits 1 with no output when nothing listens; anything else (not found, a crash) is a failed check.
    return err && err.status === 1 && !String(err.stdout ?? '').trim() ? [] : null;
  }
}
/** Every process's {pid, comm} (read-only `ps -A -o pid=,comm=`), to tell whether Steve's own app runs (S-r3-2, r5). */
function allProcs() {
  try {
    return safety.parsePsList(execFileSync('ps', ['-A', '-o', 'pid=,comm='], { encoding: 'utf8' }));
  } catch {
    return null;
  }
}
/** plutil / codesign for staging the harness's own Electron (bounded; a failure stops the run). */
const runTool = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 180_000 });
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const tracker = safety.makeProcessTracker({
  ps: psRecord,
  children: childrenOf,
  kill: (pid, sig) => process.kill(pid, sig),
  selfPid: process.pid,
  log,
});

// S-r3-2: metadata only (size + mtime ns + inode); no live file of Steve's is ever opened.
const fingerprint = () => safety.realProfileFingerprint(REAL_HOME, { fs });
/** The tree's Electron.app: CLONED into the scratch dir (r5), never modified, never launched. */
const treeElectronApp = (appRoot) => fs.realpathSync(path.join(appRoot, 'node_modules', 'electron', 'dist', 'Electron.app'));
/** Electron >= 42 does not download its binary at npm install: null when the tree has it, else what to run. */
function electronMissing(appRoot) {
  const ensure = require('../ensure-electron.js');
  const dir = path.join(appRoot, 'node_modules', 'electron');
  if (!fs.existsSync(path.join(dir, 'package.json'))) return `the app root ${appRoot} has no node_modules/electron: run npm ci first`;
  const st = ensure.electronStatus(dir);
  return st.installed ? null : ensure.missingElectronMessage(dir, st.version);
}
const clone = (src, dst) => execFileSync('cp', ['-cR', src, dst]);

// ---------------------------------------------------------------------------------------------------------------
// The app's HTTP API and the core's wire (our own core only)
// ---------------------------------------------------------------------------------------------------------------

function makeApi(port) {
  const api = async (action, params = {}, timeoutMs = 60_000) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.json();
  };
  /** `refusals` counts the wait_for_job calls refused PROJECT_CHANGED_WHILE_WAITING (the job itself opened a project). */
  const waitJob = async (result, timeoutMs = 60_000, refusals = { n: 0 }) => {
    const jobId = result?.data?.changes?.jobId ?? result?.data?.jobId ?? result?.jobId;
    if (!jobId) return result;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const left = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      const reply = await api('wait_for_job', { jobId, timeoutSeconds: Math.min(60, left) }, 90_000);
      const code = String(reply?.data?.error ?? reply?.data?.errorCode ?? reply?.error ?? '');
      if (code === 'PROJECT_CHANGED_WHILE_WAITING' && Date.now() < deadline) {
        refusals.n++;
        await sleep(500);
        continue;
      }
      if (reply?.data?.changes?.stillWaiting !== true || Date.now() >= deadline) return reply;
    }
  };
  return { api, waitJob };
}

/** The tool envelope: `{success, data: {success, changes, error, ...}}` (api-server) → the OperationResult. */
const opOf = (r) => (r && typeof r === 'object' && r.data && typeof r.data === 'object' ? r.data : r);
const okOf = (r) => r?.success === true && opOf(r)?.success !== false;
const codeOf = (r) => {
  const o = opOf(r);
  return String(o?.error ?? o?.errorCode ?? r?.error ?? '');
};
const brief = (r) => {
  const o = opOf(r);
  return String(o?.message ?? o?.error ?? JSON.stringify(r)).slice(0, 240);
};

/** The first value under `key` anywhere in a reply (a job's result nests its tool's changes). */
function findKey(v, key, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 6) return undefined;
  if (Object.prototype.hasOwnProperty.call(v, key) && v[key] !== null && v[key] !== '') return v[key];
  for (const x of Object.values(v)) {
    const f = findKey(x, key, depth + 1);
    if (f !== undefined) return f;
  }
  return undefined;
}

let rpcId = 5_000_000;
function coreCall(port, method, params = {}, timeoutMs = 15_000) {
  if (plan.isForbiddenPort(port)) return Promise.resolve({ ok: false, error: `refused: ${port} is a live port` });
  return new Promise((resolve) => {
    const id = rpcId++;
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let buffer = '';
    const done = (v) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => done({ ok: false, error: `timeout: ${method}` }), timeoutMs);
    socket.on('connect', () => socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'));
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== id) continue;
        done(msg.error ? { ok: false, error: msg.error.message ?? JSON.stringify(msg.error), data: msg.error.data } : { ok: true, result: msg.result });
      }
    });
    socket.on('error', (err) => done({ ok: false, error: String(err.message ?? err) }));
  });
}


const USAGE = `usage: node scripts/live-electron/core-proof.mjs --core-bin <sas-core> --scratch <dir> --sqlite-electron <better-sqlite3 dir>
  [--app-root <sas-app tree with dist/>] [--dry-run] [--only a,b] [--skip a,b] [--panel-plugin <id>]
  [--engine-port 12480] [--api-port 27681] [--mcp-port 29181] [--step-timeout-ms 90000] [--total-timeout-ms 900000] [--stall-ms 18000]
--dry-run checks every guard and prints the plan; it spawns nothing and creates nothing.`;

/** S7: the codes arrangement_undo may answer on a project with no arrangement or nothing to step. */
const ARRANGEMENT_UNDO_TYPED = ['no_arrangement', 'no_change'];

async function main() {
  const parsed = plan.parseProofArgs(process.argv.slice(2), process.env, { appRoot: DEFAULT_APP });
  if (!parsed.ok) {
    console.error(parsed.error === 'help' ? USAGE : `${parsed.error}\n${USAGE}`);
    process.exit(parsed.error === 'help' ? 0 : 2);
  }
  const opts = parsed.opts;
  opts.scratch = safety.resolveScratch(opts.scratch, fs); // N1: realpath (or the nearest existing parent's)
  opts.appRoot = path.resolve(opts.appRoot || DEFAULT_APP);
  if (opts.coreBin) opts.coreBin = path.resolve(opts.coreBin);
  if (opts.sqliteElectron) opts.sqliteElectron = path.resolve(opts.sqliteElectron);

  const stat = (p) => {
    try {
      return fs.statSync(p);
    } catch {
      return null;
    }
  };
  const binStat = opts.coreBin ? stat(opts.coreBin) : null;
  const facts = {
    realHome: REAL_HOME,
    coreBinExecutable: !!binStat && binStat.isFile() && (binStat.mode & 0o111) !== 0,
    appBuilt: fs.existsSync(path.join(opts.appRoot, 'dist', 'main', 'index.js')),
    electronMissing: electronMissing(opts.appRoot),
    coreBuild: null,
    checkExit: null,
  };
  const nodeDir = path.dirname(process.execPath);
  const envFor = (build) => plan.buildProofEnv({ scratch: opts.scratch, ports: opts.ports, coreBuild: build, nodeDir });

  // S1: every guard, then (only if they pass, and never in a dry run) the claim and the binary's own checks.
  const pre = safety.runPreflight(opts, {
    guards: () => plan.preflightViolations(opts, facts),
    portsToCheck: plan.portsToCheck(opts.ports),
    listeners: listenerPids,
    fingerprint,
    claim: () => {
      const c = safety.claimScratch(opts.scratch, fs);
      if (!c) fs.mkdirSync(path.join(opts.scratch, 'home', 'Library', 'Logs'), { recursive: true });
      return c;
    },
    checkArgs: (build) => plan.coreCheckArgs({ scratch: opts.scratch, ports: opts.ports, coreBuild: build }),
    spawn: (bin, args) => spawnSync(bin, args, { env: envFor(args.includes('--lab-root') ? 'lab' : 'production'), encoding: 'utf8', timeout: 10_000 }),
  });
  facts.coreBuild = pre.coreBuild;
  facts.checkExit = pre.coreBuild ? 0 : null;
  const env = envFor(facts.coreBuild ?? 'lab');

  if (opts.dryRun) {
    console.log(plan.describePlan(opts, facts, env));
    console.log(`not covered by the fingerprint: ${safety.FINGERPRINT_NOT_COVERED.join('; ')}`);
    console.log(pre.problems.length === 0 ? '\nDRY RUN: ready (nothing spawned, nothing created)' : `\nDRY RUN: NOT READY\n  - ${pre.problems.join('\n  - ')}`);
    process.exit(pre.problems.length === 0 ? 0 : 1);
  }
  if (pre.problems.length > 0) {
    console.error(`NOT STARTED:\n  - ${pre.problems.join('\n  - ')}`);
    process.exit(1);
  }

  const results = [];
  const steps = plan.selectSteps(opts.only, opts.skip);
  const ctx = { app: null, launching: null, root: null, page: null, core: null, staged: null, projectA: null, tracks: {}, before: pre.before };
  const { api, waitJob } = makeApi(opts.ports.api);
  const resultsFile = path.join(opts.scratch, 'core-proof-results.json');

  /** S4: a launch still pending when we tear down: wait for it (bounded) and adopt its pid so it is killed too. */
  const adoptPendingLaunch = async () => {
    if (ctx.app || !ctx.launching) return;
    const app = await within(ctx.launching.catch(() => null), 15_000);
    if (app && !app.timedOut) {
      ctx.app = app;
      const { why } = tracker.adoptRoot(app.process().pid, new RegExp(`^${escapeRe(ctx.electronExe ?? '\u0000')}$`));
      if (why) log(`the late launch is not adopted (${why}); it is not signalled`);
    }
  };

  let finished = false;
  const finish = async (code, why) => {
    if (finished) return;
    finished = true;
    await adoptPendingLaunch();
    tracker.killAll(why);
    // r5: our own preference plists go on every ending (a watchdog, a signal), not only the teardown step.
    for (const id of [safety.PROOF_BUNDLE_ID, safety.PROOF_HELPER_BUNDLE_ID]) spawnSync('defaults', ['delete', id], { encoding: 'utf8', timeout: 10_000 });
    safety.removeProofPreferences(REAL_HOME, fs);
    fs.writeFileSync(resultsFile, JSON.stringify({ when: new Date().toISOString(), core: opts.coreBin, build: facts.coreBuild, results, why, notCovered: safety.FINGERPRINT_NOT_COVERED }, null, 2));
    console.log(`\n${plan.formatResults(results)}`);
    const v = plan.verdictOf(results);
    console.log(`\nS8 PROOF ${v.green ? 'GREEN' : 'RED'}${v.failed.length ? `: ${v.failed.join(', ')}` : ''} (${why}); results: ${resultsFile}`);
    process.exit(code ?? (v.green ? 0 : 1));
  };
  const watchdog = setTimeout(() => void finish(3, `total timeout ${opts.totalTimeoutMs} ms`), opts.totalTimeoutMs);
  process.on('SIGINT', () => void finish(130, 'SIGINT'));
  process.on('SIGTERM', () => void finish(143, 'SIGTERM'));
  process.on('SIGHUP', () => void finish(129, 'SIGHUP'));
  process.on('uncaughtException', (err) => {
    log('uncaught:', err);
    void finish(1, `uncaught: ${err.message}`);
  });

  const under = (p, root) => {
    try {
      return plan.isWithin(fs.realpathSync(p), root);
    } catch {
      return false;
    }
  };
  const tracksNow = async () => (opOf(await api('dsl_list_tracks', {}))?.changes?.tracks ?? []).map((t) => ({ name: t?.name ?? t?.trackName, muted: t?.muted, volume: t?.volume }));
  const inspect = async (sel) => opOf(await api('sas_inspect_track', { trackId: sel }))?.changes?.track ?? null;
  const context = async () => opOf(await api('get_musical_context', {}))?.changes ?? {};
  const panelGet = () =>
    ctx.page.evaluate(async (pluginId) => {
      const host = window.electronAPI?.pluginHost;
      if (!host) return { error: 'no window.electronAPI.pluginHost' };
      try {
        return { value: await host.invoke(pluginId, 'getProjectData', ['s8-proof'], null) };
      } catch (e) {
        return { error: String(e?.message ?? e) };
      }
    }, opts.panelPlugin);

  // The scratch music DB (never Steve's: the app runs under the scratch home).
  const scratchDb = () => path.join(opts.scratch, 'home', 'Library', 'Application Support', 'signals-and-sorcery', 'sas-music-engine.db');

  // ---- the step bodies: each answers { ok, code?, detail?, skipped? } ----
  const S = {
    async preflight() {
      safety.prepareScratch(opts.scratch, fs);
      fs.mkdirSync(path.join(opts.scratch, 'home', 'Library', 'Logs'), { recursive: true });
      const arch = process.arch === 'arm64' ? 'arm64' : process.arch;
      const { root, staged } = safety.stageAppRoot(opts.scratch, opts.appRoot, opts.coreBin, opts.sqliteElectron, { fs, clone, arch });
      ctx.root = root;
      ctx.staged = fs.realpathSync(staged);
      // r5 (1): the harness's own Electron (a clone with its own bundle id, ad-hoc re-signed); no fallback.
      const { exe } = safety.stageElectronApp(opts.scratch, treeElectronApp(opts.appRoot), { fs, clone, run: runTool, realpath: fs.realpathSync });
      ctx.electronExe = exe;
      return { ok: true, detail: `${facts.coreBuild} core staged as ${ctx.staged}; Electron (${safety.PROOF_BUNDLE_ID}) staged as ${exe}` };
    },
    async launch() {
      const { _electron: electron } = createRequire(path.join(opts.appRoot, 'package.json'))('playwright');
      const bad = safety.launchExecutableViolation(ctx.electronExe, opts.scratch, fs.realpathSync);
      if (bad) return { ok: false, code: 'NOT_OUR_ELECTRON', detail: bad };
      ctx.launching = electron.launch({ executablePath: ctx.electronExe, args: [path.join(ctx.root, 'dist/main/index.js')], cwd: ctx.root, env, timeout: plan.LAUNCH_TIMEOUT_MS });
      const app = await ctx.launching;
      ctx.app = app;
      // S-r3-1: recorded the moment the launch answers, and only when it is Electron AND our child (or our launcher's).
      // r5: the root's comm must be exactly the staged clone's executable.
      const { rec: root, why } = tracker.adoptRoot(app.process().pid, new RegExp(`^${escapeRe(ctx.electronExe)}$`));
      if (!root) return { ok: false, code: why.startsWith('NOT_ELECTRON') ? 'NOT_ELECTRON' : 'NOT_OURS', detail: `${why}; not recorded, so never signalled` };
      const paths = await app.evaluate(({ app: a }) => ({ home: a.getPath('home'), appData: a.getPath('appData'), userData: a.getPath('userData'), appPath: a.getAppPath() }));
      const notIsolated = Object.entries(paths).filter(([k, v]) => !under(v, k === 'appPath' ? ctx.root : opts.scratch));
      if (notIsolated.length > 0) return { ok: false, code: 'NOT_ISOLATED', detail: JSON.stringify(notIsolated) };
      ctx.page = await app.firstWindow({ timeout: 30_000 });
      for (let i = 0; i < 60; i++) {
        try {
          const h = await fetch(`http://127.0.0.1:${opts.ports.api}/api/v1/health`, { signal: AbortSignal.timeout(2_000) });
          if (h.ok) return { ok: true, detail: `electron pid ${root.pid} (${root.lstart}); ${JSON.stringify(paths)}` };
        } catch {
          /* not up yet */
        }
        await sleep(500);
      }
      return { ok: false, code: 'API_DOWN', detail: `no /api/v1/health on ${opts.ports.api}` };
    },
    async identity() {
      const root = tracker.owned.get(ctx.app.process().pid);
      for (let i = 0; i < 60 && !ctx.core; i++) {
        const node = tracker.liveTree(root).find((r) => path.basename(r.comm) === 'sas-core');
        if (node) ctx.core = tracker.adopt(node.pid, 'core');
        if (!ctx.core) await sleep(500);
      }
      if (!ctx.core) return { ok: false, code: 'NO_CORE', detail: 'no sas-core under the app after 30 s' };
      const why = safety.coreSignalViolation(ctx.core, ctx.staged, opts.ports.engine, tracker, { exeOf, realpath: fs.realpathSync, listeners: listenerPids });
      if (why) return { ok: false, code: 'WRONG_CORE', detail: why };
      const v = await coreCall(opts.ports.engine, 'system.version');
      if (!v.ok || !/^sas-core /.test(String(v.result?.version))) return { ok: false, code: 'IDENTITY', detail: JSON.stringify(v) };
      return { ok: true, detail: `core pid ${ctx.core.pid} (${ctx.core.lstart}), ${v.result.version} (${v.result.build})` };
    },
    async 'project-new'() {
      const refusals = { n: 0 };
      const r = await waitJob(await api('create_project', { name: 'S8 Proof' }), 60_000, refusals);
      const projectId = String(findKey(r, 'projectId') ?? '');
      const pkgPath = String(findKey(r, 'path') ?? '');
      ctx.projectA = { id: projectId, path: pkgPath };
      if (!projectId) return { ok: false, code: codeOf(r) || 'NO_PROJECT_ID', detail: brief(r) };
      if (!pkgPath) return { ok: false, code: 'NO_PATH', detail: 'the job named no package path' };
      if (!under(path.dirname(pkgPath), opts.scratch)) return { ok: false, code: 'NOT_ISOLATED', detail: `the package ${pkgPath} is outside the scratch dir` };
      if (refusals.n > 0) return { ok: false, code: 'PROJECT_CHANGED_WHILE_WAITING', detail: `wait_for_job was refused ${refusals.n}x (F3)` };
      // S-731 (#74, the live proof): the scratch music DB's intent rows once the core song is open (read from a copy;
      // the create call itself ran with no project open, so its own row is before this). Every later intent of the
      // session is the song's, never the DB's.
      ctx.intentRowsBefore = safety.sessionIntentRows(scratchDb(), { fs, spawnSync, tmpDir: path.join(opts.scratch, 'tmp', 'intent-rows') });
      return { ok: true, detail: `${projectId} at ${pkgPath}; session_intents ${JSON.stringify(ctx.intentRowsBefore)}` };
    },
    async 'scene-create'() {
      const r = await api('scene_create', { name: 'Verse', barLength: 4 });
      ctx.sceneId = opOf(r)?.changes?.sceneId;
      return okOf(r) && ctx.sceneId ? { ok: true, detail: `scene ${ctx.sceneId}` } : { ok: false, code: codeOf(r), detail: brief(r) };
    },
    async 'app-data'() {
      const s = await api('set_musical_context', { bpm: 96, key: 'A minor', chords: 'Am - F - C - G', genre: 'house' });
      if (!okOf(s)) return { ok: false, code: codeOf(s), detail: `set: ${brief(s)}` };
      const c = await context();
      if (c.bpm !== 96 || c.genre !== 'house' || !String(c.key ?? '').toLowerCase().includes('a')) return { ok: false, code: 'READBACK', detail: `get: ${JSON.stringify(c).slice(0, 240)}` };
      const nw = await api('sas_project_notes_write', { body: 'S8 proof note', mode: 'replace' });
      if (!okOf(nw)) return { ok: false, code: codeOf(nw), detail: `notes write: ${brief(nw)}` };
      const nr = await api('sas_project_notes_read', {});
      return okOf(nr) && JSON.stringify(opOf(nr)).includes('S8 proof note')
        ? { ok: true, detail: `bpm ${c.bpm}, key ${c.key}, genre ${c.genre} (read back); notes round-trip` }
        : { ok: false, code: codeOf(nr) || 'READBACK', detail: `notes read: ${brief(nr)}` };
    },
    async 'batch-retry'() {
      const deps = { exeOf, realpath: fs.realpathSync, listeners: listenerPids };
      const before = safety.coreSignalViolation(ctx.core, ctx.staged, opts.ports.engine, tracker, deps);
      if (before) return { skipped: `not stopping the core: ${before}` };
      const logBefore = opOf(await api('project_intent_log', {}))?.changes?.lastSeq ?? 0;
      if (!tracker.signal(ctx.core, 'SIGSTOP')) return { skipped: 'the core record no longer matched at SIGSTOP' };
      log(`batch-retry: core ${ctx.core.pid} stopped for ${opts.stallMs} ms`);
      const write = api('set_musical_context', { bpm: 101, key: 'C major', chords: 'C - G - Am - F', genre: 'techno' }, opts.stepTimeoutMs);
      await sleep(opts.stallMs);
      // B1: the same three checks again before SIGCONT (record, staged exe, listen on the proof port).
      const again = safety.coreSignalViolation(ctx.core, ctx.staged, opts.ports.engine, tracker, deps);
      if (again || !tracker.signal(ctx.core, 'SIGCONT')) return { ok: false, code: 'CORE_RECORD_CHANGED', detail: `not continued: ${again || 'the record no longer matched'}` };
      const w = await within(write, opts.stepTimeoutMs);
      if (w?.timedOut) return { ok: false, code: 'NO_REPLY', detail: 'the write never answered after the core resumed' };
      let c = {};
      for (let i = 0; i < 40; i++) {
        c = await context();
        if (c.genre === 'techno') break;
        await sleep(500);
      }
      if (c.genre !== 'techno' || c.bpm !== 101) return { ok: false, code: 'NOT_LANDED', detail: `after the stall: ${JSON.stringify(c).slice(0, 200)}` };
      const after = await api('project_intent_log', { fromSeq: Number(logBefore) + 1, limit: 100 });
      const batches = (opOf(after)?.changes?.entries ?? []).filter((e) => e.command === 'intent.batch');
      const first = `first reply: ${okOf(w) ? 'ok' : codeOf(w)}`;
      return batches.length === 1 ? { ok: true, detail: `${first}; one intent.batch landed (seq ${batches[0].seq})` } : { ok: false, code: 'NOT_ONCE', detail: `${first}; ${batches.length} intent.batch entries after the stall` };
    },
    async 'track-add-app'() {
      const r = await api('dsl_track_create', { name: 'Pad', role: 'pads' });
      return okOf(r) ? { ok: true, detail: brief(r) } : { ok: false, code: codeOf(r), detail: brief(r) };
    },
    async 'track-seed'() {
      if (!ctx.sceneId) return { skipped: 'no scene (scene-create failed)' };
      const { randomUUID } = await import('crypto');
      for (const name of ['Kick', 'Snare']) {
        const id = randomUUID();
        const clipId = randomUUID();
        const track = { busId: null, chain: [], clipId, id, kind: 'midi', levelDb: 0, muted: false, name, pan: 0, role: null, soloed: false, audioClips: [], meta: {}, data: {} };
        const r = await coreCall(opts.ports.engine, 'intent.submit', { command: 'track.insert', params: { sceneId: ctx.sceneId, index: 0, track, clip: { id: clipId, notes: [] } }, actor: 'cli' });
        if (!r.ok) return { ok: false, code: 'SEED_REFUSED', detail: `track.insert ${name}: ${r.error}` };
        ctx.tracks[name] = id;
      }
      for (let i = 0; i < 20; i++) {
        const names = (await tracksNow()).map((t) => t.name);
        if (names.includes('Kick') && names.includes('Snare')) return { ok: true, detail: `the app lists ${names.join(', ')}` };
        await sleep(250);
      }
      return { ok: false, code: 'STORE_STALE', detail: 'dsl_list_tracks never listed the seeded tracks (the store did not follow intentApplied)' };
    },
    async 'midi-write'() {
      if (!ctx.tracks.Kick) return { skipped: 'no seeded track' };
      const notes = [
        { pitch: 36, startBeat: 0, durationBeats: 0.5, velocity: 100 },
        { pitch: 36, startBeat: 2, durationBeats: 0.5, velocity: 90 },
      ];
      const w = await api('midi_write_notes', { track: 'Kick', notes });
      if (!okOf(w)) return { ok: false, code: codeOf(w), detail: brief(w) };
      const r = await api('midi_read_notes', { track: 'Kick' });
      const n = opOf(r)?.changes?.noteCount;
      return n === 2 ? { ok: true, detail: '2 notes written and read back' } : { ok: false, code: 'READBACK', detail: `noteCount ${String(n)}: ${brief(r)}` };
    },
    async mix() {
      if (!ctx.tracks.Snare) return { skipped: 'no seeded track' };
      const v = await api('dsl_track_volume', { trackId: 'Kick', volume: 0.5 });
      if (!okOf(v)) return { ok: false, code: codeOf(v), detail: `volume: ${brief(v)}` };
      const m = await api('dsl_track_mute', { trackId: 'Snare', mute: true });
      if (!okOf(m)) return { ok: false, code: codeOf(m), detail: `mute: ${brief(m)}` };
      const kick = await inspect('Kick');
      const snare = await inspect('Snare');
      const volOk = typeof kick?.volume === 'number' && Math.abs(kick.volume - 0.5) < 0.01;
      return volOk && snare?.muted === true
        ? { ok: true, detail: `Kick volume ${kick.volume.toFixed(3)} (${String(kick.volumeDb)} dB), Snare muted (read back by sas_inspect_track)` }
        : { ok: false, code: 'READBACK', detail: `Kick volume ${String(kick?.volume)}, Snare muted ${String(snare?.muted)}` };
    },
    async 'undo-redo'() {
      if (!ctx.tracks.Snare) return { skipped: 'no seeded track' };
      const u = await api('user_undo', {});
      if (!okOf(u)) return { ok: false, code: codeOf(u), detail: `undo: ${brief(u)}` };
      const afterUndo = (await inspect('Snare'))?.muted;
      const r = await api('user_redo', {});
      if (!okOf(r)) return { ok: false, code: codeOf(r), detail: `redo: ${brief(r)}` };
      const afterRedo = (await inspect('Snare'))?.muted;
      return afterUndo === false && afterRedo === true
        ? { ok: true, detail: 'mute undone, then redone' }
        : { ok: false, code: 'READBACK', detail: `after undo muted=${String(afterUndo)}, after redo muted=${String(afterRedo)}` };
    },
    async 'track-reorder'() {
      if (!ctx.tracks.Snare) return { skipped: 'no seeded track' };
      const before = (await tracksNow()).map((t) => t.name);
      const want = before[0] === 'Kick' ? ['Snare', 'Kick'] : ['Kick', 'Snare'];
      const r = await api('track_reorder', { tracks: want });
      if (!okOf(r)) return { ok: false, code: codeOf(r), detail: brief(r) };
      const after = (await tracksNow()).map((t) => t.name);
      ctx.order = after;
      return after[0] === want[0] && after[1] === want[1]
        ? { ok: true, detail: `${before.join(', ')} → ${after.join(', ')} (read back by dsl_list_tracks)` }
        : { ok: false, code: 'READBACK', detail: `asked ${want.join(', ')}, the app lists ${after.join(', ')}` };
    },
    async 'panel-data'() {
      const out = await ctx.page.evaluate(async (pluginId) => {
        const host = window.electronAPI?.pluginHost;
        if (!host) return { error: 'no window.electronAPI.pluginHost' };
        try {
          await host.invoke(pluginId, 'setProjectData', ['s8-proof', { n: 1 }], null);
          return { ok: true };
        } catch (e) {
          return { error: String(e?.message ?? e) };
        }
      }, opts.panelPlugin);
      if (out.error) return { ok: false, code: 'PANEL_DATA', detail: `${opts.panelPlugin}: ${out.error}` };
      const got = await panelGet();
      return JSON.stringify(got.value) === '{"n":1}' ? { ok: true, detail: `${opts.panelPlugin}: setProjectData → getProjectData round-trip` } : { ok: false, code: 'READBACK', detail: JSON.stringify(got) };
    },
    async lyrics() {
      const s = await api('lyrics_set_description', { description: 'a song about a proof' });
      if (!okOf(s)) return { ok: false, code: codeOf(s), detail: `set: ${brief(s)}` };
      const g = await api('lyrics_get', {});
      return okOf(g) && JSON.stringify(opOf(g)).includes('a song about a proof') ? { ok: true, detail: 'description round-trip' } : { ok: false, code: codeOf(g) || 'READBACK', detail: brief(g) };
    },
    async 'arrangement-undo'() {
      const r = await api('arrangement_undo', {});
      if (okOf(r)) return { ok: true, detail: brief(r) };
      const code = codeOf(r);
      return ARRANGEMENT_UNDO_TYPED.includes(code) ? { ok: true, detail: `typed refusal: ${code}` } : { ok: false, code: code || 'UNTYPED', detail: brief(r) };
    },
    async 'close-reopen'() {
      if (!ctx.projectA?.id) return { skipped: 'no first project' };
      if (!ctx.tracks.Kick || !ctx.tracks.Snare) return { skipped: 'no seeded tracks to check after the reopen' };
      const b = await waitJob(await api('create_project', { name: 'S8 Other' }), 60_000);
      if (!okOf(b)) return { ok: false, code: codeOf(b), detail: `second project: ${brief(b)}` };
      const s = await api('project_switch', { projectId: ctx.projectA.id }, 90_000);
      if (!okOf(s)) return { ok: false, code: codeOf(s), detail: `switch back: ${brief(s)}` };
      const lost = [];
      const names = (await tracksNow()).map((t) => t.name);
      if (!names.includes('Kick') || !names.includes('Snare')) lost.push(`tracks ${JSON.stringify(names)}`);
      if (ctx.order && (names[0] !== ctx.order[0] || names[1] !== ctx.order[1])) lost.push(`order ${names.join(',')} (was ${ctx.order.join(',')})`);
      const notes = opOf(await api('midi_read_notes', { track: 'Kick' }))?.changes?.noteCount;
      if (notes !== 2) lost.push(`Kick notes ${String(notes)}`);
      const kick = await inspect('Kick');
      if (!(typeof kick?.volume === 'number' && Math.abs(kick.volume - 0.5) < 0.01)) lost.push(`Kick volume ${String(kick?.volume)}`);
      if ((await inspect('Snare'))?.muted !== true) lost.push('Snare mute');
      const c = await context();
      if (c.bpm !== 101 || c.genre !== 'techno') lost.push(`context ${JSON.stringify({ bpm: c.bpm, genre: c.genre })}`);
      const nr = await api('sas_project_notes_read', {});
      if (!JSON.stringify(opOf(nr)).includes('S8 proof note')) lost.push('project notes');
      const pd = await panelGet();
      if (JSON.stringify(pd.value) !== '{"n":1}') lost.push(`panel data ${JSON.stringify(pd)}`);
      return lost.length === 0
        ? { ok: true, detail: `reopened ${ctx.projectA.id}: tracks + order, 2 notes, volume, mute, context, notes, panel data all kept` }
        : { ok: false, code: 'LOST', detail: lost.join('; ') };
    },
    async isolation() {
      if (!ctx.app) return { skipped: 'the app never launched' };
      const db = scratchDb();
      const after = fingerprint();
      if (!fs.existsSync(db)) return { ok: false, code: 'NO_SCRATCH_DB', detail: `no DB at ${db}` };
      // S-731 (#74, the live proof): a core session leaves the music DB's session_intents rows unchanged.
      const rows =
        ctx.intentRowsBefore === undefined
          ? { ok: true, detail: 'session_intents rows not compared (project-new did not run)' }
          : safety.intentRowsVerdict(ctx.intentRowsBefore, safety.sessionIntentRows(db, { fs, spawnSync, tmpDir: path.join(opts.scratch, 'tmp', 'intent-rows') }));
      if (!rows.ok) return rows;
      const procs = allProcs();
      if (procs === null) return { ok: false, code: 'PS_FAILED', detail: 'could not list processes to tell whether Steve\'s app runs: failing closed' };
      // r5 (2): the harness's own processes are excluded BY PID (its records and the live tree under its root).
      const running = safety.stevesAppRunning(procs, REAL_HOME, safety.ownPidsNow(tracker));
      const cmp = safety.compareFingerprints(ctx.before, after, running);
      const notCovered = `not covered: ${safety.FINGERPRINT_NOT_COVERED.join('; ')}`;
      if (cmp.verdict === 'fail') {
        return { ok: false, code: 'REAL_PROFILE_MOVED', detail: `moved: ${cmp.moved.map((k) => `${k} (${ctx.before[k]} -> ${after[k]})`).join('; ')}${running ? '' : " (Steve's app is not running)"}` };
      }
      if (cmp.verdict === 'info') return { ok: true, detail: `INFO: Steve's app is running and moved only ${cmp.info.join(', ')}; ${notCovered}` };
      return { ok: true, detail: `scratch DB present; ${rows.detail}; the real profile metadata is unchanged; ${notCovered}` };
    },
    async teardown() {
      await adoptPendingLaunch();
      const recs = [...tracker.owned.values()];
      const killed = tracker.killAll('end of run');
      await sleep(1_000);
      // r5 (1): our own preference domains (never Steve's): flushed from cfprefsd, then their files removed.
      for (const id of [safety.PROOF_BUNDLE_ID, safety.PROOF_HELPER_BUNDLE_ID]) spawnSync('defaults', ['delete', id], { encoding: 'utf8', timeout: 10_000 });
      const removed = safety.removeProofPreferences(REAL_HOME, fs);
      const left = recs.filter((r) => tracker.matches(r)).map((r) => r.pid);
      const per = Object.values(plan.portsToCheck(opts.ports)).map(listenerPids);
      if (per.some((l) => l === null)) return { ok: false, code: 'LSOF_FAILED', detail: 'could not read the proof ports\' listeners: failing closed' };
      const listeners = per.flat();
      return left.length === 0 && listeners.length === 0
        ? { ok: true, detail: `${killed.length} process(es) killed by verified pid (${killed.join(' ')}); no listener left on the proof ports or the engine fallback range; removed our prefs: ${removed.join(', ') || 'none'}` }
        : { ok: false, code: 'LEFT_RUNNING', detail: `still alive ${left.join(' ')}; listeners ${listeners.join(' ')}` };
    },
  };

  for (const step of steps) {
    const t0 = Date.now();
    let outcome;
    try {
      const r = await within(S[step.id](), opts.stepTimeoutMs);
      outcome = r?.timedOut ? { timedOut: true, detail: `no answer in ${opts.stepTimeoutMs} ms` } : r;
    } catch (err) {
      outcome = { ok: false, code: 'THREW', detail: err instanceof Error ? err.message : String(err) };
    }
    const verdict = plan.judgeStep(step, outcome);
    const detail = outcome.skipped ?? outcome.detail ?? (outcome.code ? `code ${outcome.code}` : '');
    results.push({ id: step.id, slice: step.slice, verdict, ms: Date.now() - t0, code: outcome.code ?? null, detail });
    log(`${verdict} ${step.id}: ${detail}`);
    if ((step.id === 'preflight' || step.id === 'launch' || step.id === 'identity') && verdict !== 'PASS') {
      results.push(...steps.slice(steps.indexOf(step) + 1).filter((s) => s.id !== 'teardown').map((s) => ({ id: s.id, slice: s.slice, verdict: 'SKIP', ms: 0, code: null, detail: `${step.id} failed` })));
      const td = await S.teardown();
      results.push({ id: 'teardown', slice: 'P5', verdict: td.ok ? 'PASS' : 'FAIL', ms: 0, code: td.code ?? null, detail: td.detail });
      break;
    }
  }
  clearTimeout(watchdog);
  await finish(undefined, 'done');
}

main().catch((err) => {
  console.error(err);
  tracker.killAll('main threw');
  process.exit(1);
});
