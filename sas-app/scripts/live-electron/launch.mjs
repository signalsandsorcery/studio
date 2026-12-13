// Live Electron harness (S-099 / S-106): launch the BUILT app with Playwright's _electron in a
// fully ISOLATED profile, so a live run can never read, migrate or write Steve's real data.
//
// Isolation (probed in S-099):
//  - HOME + CFFIXED_USER_HOME both → <scratch>/home. The DB path uses os.homedir() (not userData),
//    and Electron's appData/userData resolve through NSHomeDirectory — only CFFIXED_USER_HOME moves those.
//    The engine core's own files (its render cache, crash logs) follow the scratch HOME too.
//  - Scratch ports clear of the real app: engine 10200 (startup killProcessOnPort would kill the
//    real app's Electron/engine on 9998-10010), API 27655, MCP 29100.
//  - No cloud: the gateway points nowhere. The env is built from scratch (nothing inherited).
// Guards:
//  - launch() ABORTS unless app home / appData / userData all sit inside the scratch dir;
//  - teardown() SIGKILLs OUR process tree only — never app.close() / SIGTERM (a quit waits on the
//    save prompt; s175-quit-scope.mjs shows how to quit for real).
// Excluded from `npm test` (jest only matches __tests__/**/*.test.ts). See README.md.
import { createRequire } from 'module';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

export const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(path.join(APP, 'package.json'));
const { _electron: electron } = require('playwright');
const { coreBinaryViolation, stageCoreAppRoot, stagedCorePath } = require('./scripts/live-electron/live-core-stage.js');

const scratchRoot = process.env.LIVE_ELECTRON_SCRATCH || path.join(os.tmpdir(), 'sas-live-electron');
fs.mkdirSync(scratchRoot, { recursive: true });
/** The scratch dir: everything the app and engine write lands under it. */
export const S = fs.realpathSync(scratchRoot);
const realHome = fs.realpathSync(os.homedir());
// Never the real home, anything in ~/Library, or an ancestor of home (e.g. "/").
if (S === realHome || S.startsWith(path.join(realHome, 'Library') + path.sep) || realHome.startsWith(S + path.sep)) {
  throw new Error(`refusing scratch dir ${S}`);
}
// Before anything is ever deleted in it, the scratch dir must be under the system temp dir OR carry
// the marker this harness writes when IT created the dir — never an arbitrary existing folder.
const MARKER = path.join(S, '.sas-live-electron');
const underTmp = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
  .map((d) => (fs.existsSync(d) ? fs.realpathSync(d) : d))
  .some((d) => S.startsWith(d + path.sep));
if (!fs.existsSync(MARKER)) {
  const entries = fs.readdirSync(S).filter((e) => !['home', 'tmp', 'render-cache', 'shots'].includes(e) && !e.endsWith('-results.json'));
  if (!underTmp && entries.length > 0) {
    throw new Error(`refusing scratch dir ${S}: not under the temp dir, not created by this harness (no ${path.basename(MARKER)}), and not empty`);
  }
  fs.writeFileSync(MARKER, 'Created by sas-app/scripts/live-electron — safe to delete.\n');
}
export const HOME = path.join(S, 'home');
export const SHOTS = path.join(S, 'shots');
/**
 * S-591: LIVE_ENGINE_PORT / LIVE_API_PORT / LIVE_MCP_PORT move the scratch ports (a lab Mac keeps every run on 12xxx).
 * The real app's ports (engine 9998-10010, API 7655, MCP 19100) are refused, whatever the variable says.
 */
function scratchPort(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`${name}=${raw}: not a port in 1024-65535`);
  if ((port >= 9998 && port <= 10010) || port === 7655 || port === 19100) throw new Error(`${name}=${raw}: the real app's port — refused`);
  return port;
}
// Not 17655: api-server.test.ts binds that fixed port, and a running harness turned a gate red (10-02).
export const API_PORT = scratchPort('LIVE_API_PORT', 27655);
/** The real output device (LIVE_ELECTRON_REAL_DEVICE=1); the silent virtual device otherwise. */
export const REAL_DEVICE = process.env.LIVE_ELECTRON_REAL_DEVICE === '1';
/**
 * LIVE_ENGINE_BINARY=<path>: run THAT engine core build (a `sas-core*` file, e.g. an unstaged core
 * branch) without ever copying it into resources/. A dev launch finds its core at <app root>/
 * resources/sas-core/<arch>/sas-core, where the app root is dist/main's grandparent — so the harness
 * launches from a scratch app root (live-core-stage.js): a clone of dist, symlinks for every other
 * root entry and resources/* entry and for the tree's plugin-host child, and a CLONE of the given
 * core. launch() checks the app path, and engineBinaries() that the core process really runs that
 * clone. A lab core also needs SAS_CORE_LAB=1 (LIVE_APP_ENV) and must pass its own home and port guards.
 */
const namedBinary = process.env.LIVE_ENGINE_BINARY
  ? fs.realpathSync(process.env.LIVE_ENGINE_BINARY)
  : // LIVE_CLONE_DIST=1: the STAGED core, but from a cloned dist — immune to a dev build (Steve's
    // electron:dev) rebuilding dist/ under a running harness.
    process.env.LIVE_CLONE_DIST === '1'
    ? fs.realpathSync(stagedCorePath(APP))
    : null;
if (namedBinary) {
  const why = coreBinaryViolation(namedBinary);
  if (why) throw new Error(`LIVE_ENGINE_BINARY: ${why}`);
}
export const ENGINE_BINARY = namedBinary;
/** The clone the scratch app root runs (set by launch() when ENGINE_BINARY is). */
let stagedEngine = null;

function appRootFor(binary) {
  // LIVE_DIST_DIR=<dir>: clone THAT build instead of the tree's dist (an A/B of two builds, or a
  // build made in scratch while the user's own app runs from the tree).
  const distSource = process.env.LIVE_DIST_DIR ? fs.realpathSync(process.env.LIVE_DIST_DIR) : path.join(APP, 'dist');
  // LIVE_SQLITE_ELECTRON=<a better-sqlite3 package copy>: node_modules becomes a dir of symlinks with that
  // one package swapped in. Since better-sqlite3 13 (N-API) the tree's own copy loads in Electron too, so
  // this is optional; it never rebuilds the shared tree.
  const sqliteOverride = process.env.LIVE_SQLITE_ELECTRON ? fs.realpathSync(process.env.LIVE_SQLITE_ELECTRON) : null;
  const clone = (src, dst) => execSync(`cp -cR "${src}" "${dst}"`, { stdio: 'pipe' });
  const { root, staged } = stageCoreAppRoot(path.join(S, 'approot'), { app: APP, binary, arch: process.arch, distSource, sqliteOverride, clone });
  stagedEngine = fs.realpathSync(staged);
  return root;
}
export const ENGINE_PORT = scratchPort('LIVE_ENGINE_PORT', 10200);
export const MCP_PORT = scratchPort('LIVE_MCP_PORT', 29100);

export function log(...a) {
  console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The app's door discovery file for a home and environment (shared/paths runtimeDirUnder's rule): `~/.signals-and-sorcery/
 * api.json` on macOS and Windows; on Linux `$XDG_RUNTIME_DIR/signals-and-sorcery/api.json` (an absolute value only), else
 * `$XDG_STATE_HOME/signals-and-sorcery/run/api.json` (default below the home).
 */
export function discoveryFileFor(home, env) {
  if (process.platform !== 'linux') return path.join(home, '.signals-and-sorcery', 'api.json');
  const run = env.XDG_RUNTIME_DIR;
  if (run && path.isAbsolute(run)) return path.join(run, 'signals-and-sorcery', 'api.json');
  const state = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME) ? env.XDG_STATE_HOME : path.join(home, '.local', 'state');
  return path.join(state, 'signals-and-sorcery', 'run', 'api.json');
}

/** The scratch app's door file: its launch environment names no XDG folder, so on Linux it is under the scratch home. */
export const DOOR_FILE = discoveryFileFor(HOME, {});

/** S-553: the core's own render cache under the scratch home (core-render-cache.ts's production layout). */
export const CORE_RENDER_CACHE = path.join(HOME, 'Library', 'Application Support', 'sas-core', 'render-cache-core');

/** S-553: the core's render cache for one launch's env (mutates and returns env). */
export function applyRenderCacheEnv(env) {
  env.SAS_CORE_RENDER_CACHE_DIR = CORE_RENDER_CACHE;
  return env;
}

/** A fresh scratch profile for each run (the scratch dir only — guarded: temp dir or the harness's own marker). */
export function freshProfile() {
  const underTmpNow = [os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
    .map((d) => (fs.existsSync(d) ? fs.realpathSync(d) : d))
    .some((d) => S.startsWith(d + path.sep));
  if (!underTmpNow && !fs.existsSync(MARKER)) throw new Error(`refusing to wipe ${S}: no ${path.basename(MARKER)} marker`);
  for (const d of ['home', 'tmp', 'render-cache', 'shots']) {
    fs.rmSync(path.join(S, d), { recursive: true, force: true });
    fs.mkdirSync(path.join(S, d), { recursive: true });
  }
  // S-553: the core's own render cache under the fresh home (used only by core runs).
  fs.mkdirSync(CORE_RENDER_CACHE, { recursive: true });
}

function descendants(pid) {
  let kids = [];
  try {
    kids = execSync(`pgrep -P ${pid}`, { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  } catch {
    kids = [];
  }
  return kids.flatMap((k) => [k, ...descendants(k)]);
}

let launchedRoot = APP;
/** The app root the running app was launched from (APP, or the scratch clone) — its modules live there. */
export const appRoot = () => launchedRoot;

/** opts.extraEnv (S-393): variables added to the scratch env (e.g. ERRANTRY_TEST=1); the isolation keys cannot be overridden. */
export async function launch(opts = {}) {
  for (const p of [ENGINE_PORT, API_PORT, MCP_PORT]) {
    let busy = false;
    try {
      execSync(`lsof -nP -iTCP:${p} -sTCP:LISTEN`, { stdio: 'pipe' });
      busy = true;
    } catch {
      busy = false;
    }
    if (busy) throw new Error(`port ${p} is busy — refusing to launch`);
  }
  const env = {
    PATH: process.env.PATH,
    LANG: 'en_US.UTF-8',
    HOME,
    CFFIXED_USER_HOME: HOME,
    TMPDIR: `${path.join(S, 'tmp')}/`,
    NODE_ENV: 'production',
    E2E_TEST_MODE: 'true',
    SAS_AUDIO_ENGINE_PORT: String(ENGINE_PORT),
    SAS_API_PORT: String(API_PORT),
    SAS_NATIVE_MCP_PORT: String(MCP_PORT),
    DISABLE_ANALYTICS: 'true',
    SAS_GATEWAY_URL: 'http://127.0.0.1:9', // no cloud: nothing syncs anywhere
    // The engine's virtual audio device by default: fully silent, never the user's speakers or
    // interface (it runs at 44.1 kHz — the arranger follows the engine's real rate, S-101).
    // LIVE_ELECTRON_REAL_DEVICE=1 opts into the real output device.
    ...(REAL_DEVICE ? {} : { SAS_ENGINE_DUMMY_DEVICE: '1' }),
    // LIVE_PLUGIN_SANDBOX=0: plugins in-process (their own parameters are then automatable) —
    // the out-of-process sandbox is the default, as on Steve's machine.
    ...(process.env.LIVE_PLUGIN_SANDBOX === '0' ? { SAS_PLUGIN_SANDBOX: '0' } : {}),
    // LIVE_APP_ENV='{"KEY":"value"}': extra app env for one run (M0 gate: SAS_INTENT_INVERSE). SAS_* keys only.
    ...Object.fromEntries(
      Object.entries(process.env.LIVE_APP_ENV ? JSON.parse(process.env.LIVE_APP_ENV) : {}).filter(([k]) => /^SAS_[A-Z0-9_]+$/.test(k))
    ),
  };
  const ISOLATION_KEYS = ['HOME', 'CFFIXED_USER_HOME', 'TMPDIR', 'SAS_AUDIO_ENGINE_PORT', 'SAS_API_PORT', 'SAS_NATIVE_MCP_PORT', 'SAS_GATEWAY_URL'];
  for (const [k, v] of Object.entries(opts.extraEnv ?? {})) {
    if (ISOLATION_KEYS.includes(k)) throw new Error(`launch: extraEnv may not override ${k} (the isolation)`);
    env[k] = String(v);
  }
  // S-553: the core's own render cache, SAS_CORE_RENDER_CACHE_DIR, under the scratch home.
  applyRenderCacheEnv(env);
  const root = ENGINE_BINARY ? appRootFor(ENGINE_BINARY) : APP;
  launchedRoot = root;
  const app = await electron.launch({ args: [path.join(root, 'dist/main/index.js')], cwd: root, env, timeout: 90_000 });
  log('electron pid', app.process().pid);
  if (ENGINE_BINARY) {
    const appPath = await app.evaluate(({ app: a }) => a.getAppPath());
    log('alternate engine:', ENGINE_BINARY, '· app path', appPath);
    if (!appPath.startsWith(root)) {
      await teardown(app);
      throw new Error(`LIVE_ENGINE_BINARY: the app path ${appPath} is not the scratch app root ${root} — it would run the STAGED core`);
    }
  }
  const paths = await app.evaluate(({ app: a }) => ({
    home: a.getPath('home'),
    appData: a.getPath('appData'),
    userData: a.getPath('userData'),
    documents: a.getPath('documents'),
    envHome: process.env.HOME,
  }));
  const bad = Object.entries(paths).filter(([, v]) => !fs.realpathSync(v).startsWith(S));
  if (bad.length > 0) {
    await teardown(app);
    throw new Error(`NOT ISOLATED: ${JSON.stringify(bad)}`);
  }
  log('isolated profile OK:', JSON.stringify(paths));
  return app;
}

/**
 * The executable(s) of the engine core process(es) the app spawned (real paths). With
 * LIVE_ENGINE_BINARY set, throws unless every one is its staged clone — call it once the core is up.
 */
export function engineBinaries(app) {
  const pids = descendants(app.process().pid);
  const exes = new Set();
  for (const pid of pids) {
    let exe = '';
    try {
      exe = execSync(`ps -o comm= -p ${pid}`, { encoding: 'utf8' }).trim();
    } catch {
      continue; // gone
    }
    if (path.basename(exe) !== 'sas-core') continue;
    try {
      exes.add(fs.realpathSync(exe));
    } catch {
      exes.add(exe);
    }
  }
  const found = [...exes];
  if (ENGINE_BINARY && (found.length === 0 || found.some((e) => e !== stagedEngine))) {
    throw new Error(`LIVE_ENGINE_BINARY: the app runs ${JSON.stringify(found)}, not ${stagedEngine} (the clone of ${ENGINE_BINARY})`);
  }
  return found;
}

export async function teardown(app) {
  const pid = app.process().pid;
  const tree = descendants(pid);
  for (const p of [...tree.reverse(), pid]) {
    try {
      process.kill(p, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  try {
    const left = execSync(`lsof -nP -t -iTCP:${ENGINE_PORT} -sTCP:LISTEN`, { encoding: 'utf8' }).split('\n').filter(Boolean);
    for (const p of left) {
      const comm = execSync(`ps -p ${p} -o comm=`, { encoding: 'utf8' }).trim();
      if (path.basename(comm) === 'sas-core') process.kill(Number(p), 'SIGKILL');
    }
  } catch {
    /* none left */
  }
  log('teardown: killed', [pid, ...tree].join(' '));
}

/** An agent tool through the scratch app's HTTP API. */
export async function api(action, params = {}, timeoutMs = 120_000) {
  const res = await fetch(`http://127.0.0.1:${API_PORT}/api/v1/execute`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return res.json();
}

/**
 * An async tool's end: its job id (async tools answer {data: {changes: {jobId}}}), then wait_for_job
 * in ≤ 60 s slices (its cap — it takes timeoutSeconds, never timeoutMs) until the job is terminal
 * or timeoutMs runs out. Short slices also keep each request under fetch's 300 s headers limit.
 */
export async function waitJob(result, timeoutMs = 60_000) {
  const jobId = result?.data?.changes?.jobId ?? result?.data?.jobId ?? result?.jobId ?? result?.result?.jobId;
  if (!jobId) return result;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const left = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    const reply = await api('wait_for_job', { jobId, timeoutSeconds: Math.min(60, left) }, 90_000);
    if (reply?.data?.changes?.stillWaiting !== true || Date.now() >= deadline) return reply;
  }
}
/** A waitJob reply that really completed (not failed, cancelled or still running). */
export const jobCompleted = (r) => r?.success === true && r?.data?.success !== false && r?.data?.changes?.status === 'completed';

/**
 * A raw JSON-RPC call to the SCRATCH engine (port 10200) — straight to the engine, bypassing the
 * app (like a plugin's own window). Newline-delimited JSON-RPC 2.0; event notifications skipped.
 * Returns the result, or { ok: false, error }.
 */
let rpcId = 1_000_000;
/**
 * Wait until the scratch engine answers message-thread RPCs promptly. A fresh profile scans every
 * installed plugin at startup, which can block the engine's message thread for minutes on a
 * loaded machine (project.new then times out and the bound project gets no scene).
 */
/** LIVE_ENGINE_WAIT_MS overrides the bound (a fresh profile's first scan of every installed plugin can be slow). */
export async function waitEngineReady(timeoutMs = Number(process.env.LIVE_ENGINE_WAIT_MS) || 300_000) {
  const start = Date.now();
  let quick = 0;
  while (Date.now() - start < timeoutMs) {
    const t = Date.now();
    const r = await engineCall(null, 'deck.list', {}, 5_000);
    quick = r?.ok === false || Date.now() - t > 2_000 ? 0 : quick + 1;
    if (quick >= 3) {
      log(`engine ready after ${Math.round((Date.now() - start) / 1000)} s`);
      return true;
    }
    await sleep(1_000);
  }
  log('engine still busy after the wait — seeding anyway');
  return false;
}

export function engineCall(_app, method, params = {}, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    const id = rpcId++;
    const socket = net.createConnection({ host: '127.0.0.1', port: ENGINE_PORT });
    let buffer = '';
    const done = (value) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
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
        done(msg.error ? { ok: false, error: msg.error.message ?? JSON.stringify(msg.error) } : msg.result);
      }
    });
    socket.on('error', (err) => done({ ok: false, error: String(err.message ?? err) }));
  });
}

/**
 * Listen to the SCRATCH engine's event broadcasts (every client gets them as `event.<name>`
 * notifications): `{ events: [{ t, name, params }], close() }`, `t` = Date.now() on arrival.
 */
export function engineEvents() {
  const events = [];
  const socket = net.createConnection({ host: '127.0.0.1', port: ENGINE_PORT });
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg.method === 'string' && msg.method.startsWith('event.') && msg.id === undefined) {
        events.push({ t: Date.now(), name: msg.method.slice('event.'.length), params: msg.params ?? {} });
      }
    }
  });
  socket.on('error', () => undefined);
  return { events, close: () => socket.destroy() };
}

/**
 * The isolation assertion (while the app runs): Electron's home / appData / userData and the core's
 * data folder all resolve under the scratch HOME — a positive proof that this run reads and writes
 * its own profile only (the real-profile fingerprint can't prove that while the user's own app is
 * running and legitimately changing it). The legacy music DB is never opened any more, so it is no
 * evidence either way.
 */
export async function isolationAssertion(app) {
  const paths = await app.evaluate(({ app: a }) => ({ home: a.getPath('home'), appData: a.getPath('appData'), userData: a.getPath('userData') }));
  const coreData = path.join(HOME, 'Library/Application Support/sas-core');
  const under = (p) => fs.existsSync(p) && fs.realpathSync(p).startsWith(S);
  const report = { paths, coreData: under(coreData) };
  return { ok: Object.values(paths).every(under) && report.coreData, report };
}

/** Fingerprints of the real profile's files a run must never touch (compare before / after). */
export function realProfileFingerprint() {
  const home = os.homedir();
  const files = [
    'Library/SAS Audio Engine/Settings.xml',
    'Library/Application Support/signals-and-sorcery/sas-music-engine.db',
    'Library/Application Support/Electron/config.json',
    'Library/Application Support/signals-and-sorcery/config.json',
    'Library/Application Support/signals-and-sorcery/renderer-logs.ndjson',
    '.signals-and-sorcery/mcp.json',
  ];
  return files
    .map((f) => {
      const full = path.join(home, f);
      if (!fs.existsSync(full)) return `absent ${f}`;
      const sha = execSync(`shasum -a 256 "${full}"`, { encoding: 'utf8' }).slice(0, 16);
      return `${sha} ${fs.statSync(full).mtimeMs} ${f}`;
    })
    .join('\n');
}
