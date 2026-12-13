/**
 * S-509 (L5 slice S8, doc 12 §5.2 "the proof harness"): the PURE half of `core-proof.mjs`. Everything here decides,
 * nothing here acts: the arguments, the safety checks on every path and port, the app's environment, the step list
 * and how a step's reply is judged. The driver (`core-proof.mjs`) does the launching, the HTTP calls and the kills;
 * `scripts/__tests__/core-proof-plan.s509.test.ts` pins this module.
 *
 * The rules it encodes (sas-app CLAUDE.md, the shared memory's isolation notes, the core's own guard):
 *   - the scratch dir is never the real home, an ancestor of it, under ~/Library, the live platform tree
 *     (~/sas-platform) or the lab (~/sas-lab); the app's HOME and CFFIXED_USER_HOME are `<scratch>/home`;
 *   - the ports are never the live app's (engine 9998-10010, API 7655, MCP 19100) nor the jest API test port 17655;
 *   - the environment is built from nothing (no inherited variable reaches the app but PATH and LANG);
 *   - a lab core is told its lab root (`SAS_CORE_LAB_ROOT` → `--lab-root <scratch>`), so its own isolated-home guard
 *     holds with the home in the scratch dir; the dummy device is always on.
 */
'use strict';

const os = require('os');
const path = require('path');

/** The live app's ports (sas-guard port.rs FORBIDDEN_PORTS) plus the fixed api-server.test.ts port. */
const FORBIDDEN_PORT_RANGES = [
  [9998, 10010],
  [7655, 7655],
  [19100, 19100],
  [17655, 17655],
];

/** The proof's own ports: the core in the lab's 12xxx range, the API and MCP clear of the other harnesses. */
const DEFAULT_PORTS = Object.freeze({ engine: 12480, api: 27681, mcp: 29181 });

const DEFAULT_STEP_TIMEOUT_MS = 90_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 15 * 60_000;
/** S4: Electron's own launch bound, shorter than a step, so the step never times out before the launch answers. */
const LAUNCH_TIMEOUT_MS = 60_000;
/** The app's engine port fallback (findAvailablePort scans base..base+12): every port in it must be free (N6). */
const ENGINE_FALLBACK_SPAN = 12;
/** The core intent timeout (CORE_INTENT_TIMEOUT_MS, scene-project-midi.ts) and the health monitor's ping interval. */
const CORE_INTENT_TIMEOUT_MS = 15_000;
const HEALTH_CHECK_INTERVAL_MS = 10_000;
/** S3: the batch-retry stall must be ABOVE the intent timeout (to reach the re-send window) and BELOW two ping
 *  intervals (three failed pings, 2 s budget each, fit in ~22 s; the app would restart the stopped core). */
const STALL_MIN_EXCLUSIVE_MS = CORE_INTENT_TIMEOUT_MS;
const STALL_MAX_EXCLUSIVE_MS = 2 * HEALTH_CHECK_INTERVAL_MS;
const DEFAULT_STALL_MS = 18_000;
/** N7: the fixed PATH the app gets (plus node's own folder): never the caller's. */
const FIXED_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

function isForbiddenPort(port) {
  return FORBIDDEN_PORT_RANGES.some(([lo, hi]) => port >= lo && port <= hi);
}

/** "" when the port may be used, else why not. */
function portViolation(name, port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return `${name} port ${String(port)} is not a port in 1024-65535`;
  if (isForbiddenPort(port)) return `${name} port ${port} is one of the live app's ports (or the jest API port 17655)`;
  return '';
}

/** `inner` is `outer` or inside it (both absolute; case folded: APFS is case-insensitive). */
function isWithin(inner, outer) {
  const a = path.resolve(inner).toLowerCase();
  const b = path.resolve(outer).toLowerCase();
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/**
 * "" when `scratch` may hold the proof's home, app root and logs; else why not. `realHome` comes from the account
 * database (os.userInfo().homedir), never from the environment.
 */
function scratchViolation(scratch, realHome) {
  if (!scratch || !path.isAbsolute(scratch)) return `the scratch dir must be an absolute path (got ${JSON.stringify(scratch)})`;
  const s = path.resolve(scratch);
  if (s === path.parse(s).root) return 'the scratch dir may not be the filesystem root';
  if (isWithin(realHome, s)) return `the scratch dir ${s} is the real home or one of its ancestors`;
  const refused = [
    [path.join(realHome, 'Library'), 'the real ~/Library (the live app data, the engine settings)'],
    [path.join(realHome, 'sas-platform'), 'the live platform tree (~/sas-platform; the core refuses it too)'],
    [path.join(realHome, 'sas-lab'), "the lab (~/sas-lab belongs to the engine session and the lab workers)"],
    [path.join(realHome, 'Desktop'), "Steve's Desktop (the masters and the album folders)"],
  ];
  for (const [root, why] of refused) {
    if (isWithin(s, root)) return `the scratch dir ${s} is inside ${why}`;
  }
  return '';
}

/**
 * Parse `core-proof.mjs`'s arguments. `env` supplies the defaults (`SAS_CORE_BIN`, `CORE_PROOF_SCRATCH`).
 * @returns {{ ok: true, opts: object } | { ok: false, error: string }}
 */
function parseProofArgs(argv, env, defaults = {}) {
  const opts = {
    coreBin: env.SAS_CORE_BIN || '',
    scratch: env.CORE_PROOF_SCRATCH || defaults.scratch || path.join(os.tmpdir(), 'sas-core-proof'),
    appRoot: defaults.appRoot || '',
    sqliteElectron: env.LIVE_SQLITE_ELECTRON || '',
    dryRun: false,
    ports: { ...DEFAULT_PORTS },
    stepTimeoutMs: DEFAULT_STEP_TIMEOUT_MS,
    totalTimeoutMs: DEFAULT_TOTAL_TIMEOUT_MS,
    stallMs: DEFAULT_STALL_MS,
    only: null,
    skip: [],
    keepScratch: false,
    panelPlugin: '@signalsandsorcery/drum-generator',
  };
  const num = (flag, v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${flag} needs a positive number (got ${JSON.stringify(v)})`);
    return n;
  };
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      const next = () => {
        const v = argv[++i];
        if (v === undefined) throw new Error(`${a} needs a value`);
        return v;
      };
      if (a === '--core-bin') opts.coreBin = next();
      else if (a === '--scratch') opts.scratch = next();
      else if (a === '--app-root') opts.appRoot = next();
      else if (a === '--sqlite-electron') opts.sqliteElectron = next();
      else if (a === '--dry-run') opts.dryRun = true;
      else if (a === '--keep-scratch') opts.keepScratch = true;
      else if (a === '--panel-plugin') opts.panelPlugin = next();
      else if (a === '--engine-port') opts.ports.engine = num(a, next());
      else if (a === '--api-port') opts.ports.api = num(a, next());
      else if (a === '--mcp-port') opts.ports.mcp = num(a, next());
      else if (a === '--step-timeout-ms') opts.stepTimeoutMs = num(a, next());
      else if (a === '--total-timeout-ms') opts.totalTimeoutMs = num(a, next());
      else if (a === '--stall-ms') opts.stallMs = num(a, next());
      else if (a === '--only') opts.only = next().split(',').map((s) => s.trim()).filter(Boolean);
      else if (a === '--skip') opts.skip = next().split(',').map((s) => s.trim()).filter(Boolean);
      else if (a === '--help' || a === '-h') return { ok: false, error: 'help' };
      else throw new Error(`unknown argument ${a}`);
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true, opts };
}

/** S1: the binary's path may name a core (`sas-core*`) and never the C++ engine or its resources folder. Pre-spawn. */
function coreBinPathViolation(coreBin) {
  if (!coreBin) return '';
  const base = path.basename(coreBin);
  if (/sas-audio-engine/i.test(base) || /[\\/]resources[\\/]audio-engine[\\/]/.test(coreBin)) return `--core-bin ${coreBin} names the C++ engine, not sas-core`;
  if (!/^sas-core/.test(base)) return `--core-bin ${coreBin}: the file name must start with sas-core`;
  return '';
}

/** Every port the run may touch: the three proof ports plus the app's engine fallback range (N6). */
function portsToCheck(ports) {
  const out = { api: ports.api, mcp: ports.mcp };
  for (let i = 0; i <= ENGINE_FALLBACK_SPAN; i++) out[i === 0 ? 'engine' : `engine fallback +${i}`] = ports.engine + i;
  return out;
}

/** Every reason the run may not start (empty = it may). Pure: the caller supplies the filesystem facts. */
function preflightViolations(opts, facts) {
  const out = [];
  if (!opts.dryRun && !opts.coreBin) out.push('no sas-core binary: pass --core-bin <path> or set SAS_CORE_BIN');
  if (opts.coreBin && !facts.coreBinExecutable) out.push(`the core binary ${opts.coreBin} is not an executable file`);
  const bv = coreBinPathViolation(opts.coreBin);
  if (bv) out.push(bv);
  const sv = scratchViolation(opts.scratch, facts.realHome);
  if (sv) out.push(sv);
  for (const [name, port] of Object.entries(portsToCheck(opts.ports))) {
    const pv = portViolation(name, port);
    if (pv) out.push(pv);
  }
  const ports = Object.values(opts.ports);
  if (new Set(ports).size !== ports.length) out.push(`the proof's ports must differ (${ports.join(', ')})`);
  if (opts.ports.api >= opts.ports.engine && opts.ports.api <= opts.ports.engine + ENGINE_FALLBACK_SPAN) out.push('the API port sits in the engine fallback range');
  if (opts.ports.mcp >= opts.ports.engine && opts.ports.mcp <= opts.ports.engine + ENGINE_FALLBACK_SPAN) out.push('the MCP port sits in the engine fallback range');
  if (!facts.appBuilt) out.push(`the app root ${opts.appRoot} has no built main process (dist/main/index.js): build it first`);
  if (!opts.dryRun && facts.electronMissing) out.push(facts.electronMissing);
  if (!opts.dryRun && !opts.sqliteElectron) {
    out.push('no better-sqlite3 copy: pass --sqlite-electron <package dir> (a clone of the tree\'s better-sqlite3; it is N-API since 13, so the same copy loads in Electron and Node; never rebuild the shared tree)');
  }
  if (!(opts.stallMs > STALL_MIN_EXCLUSIVE_MS)) out.push(`--stall-ms ${opts.stallMs} is not above the core intent timeout (${CORE_INTENT_TIMEOUT_MS} ms): the step would never reach the re-send window`);
  if (!(opts.stallMs < STALL_MAX_EXCLUSIVE_MS)) out.push(`--stall-ms ${opts.stallMs} would let the health monitor restart the core (it must stay under ${STALL_MAX_EXCLUSIVE_MS} ms)`);
  if (!(LAUNCH_TIMEOUT_MS < opts.stepTimeoutMs)) out.push(`--step-timeout-ms ${opts.stepTimeoutMs} must exceed the launch timeout (${LAUNCH_TIMEOUT_MS} ms)`);
  return out;
}

/**
 * The app's environment, from nothing. `coreBuild` is the build the core's `--check-only` named.
 * @returns {Record<string, string>}
 */
/** S-553: `<home>/Library/Application Support/sas-core/render-cache-core` (core-render-cache.ts's layout). */
function coreRenderCacheDirUnder(home) {
  return path.join(home, 'Library', 'Application Support', 'sas-core', 'render-cache-core');
}

function buildProofEnv({ scratch, ports, coreBuild, nodeDir }) {
  const s = path.resolve(scratch);
  const home = path.join(s, 'home');
  return {
    PATH: nodeDir ? `${nodeDir}:${FIXED_PATH}` : FIXED_PATH,
    LANG: 'en_US.UTF-8',
    HOME: home,
    CFFIXED_USER_HOME: home,
    TMPDIR: `${path.join(s, 'tmp')}/`,
    // N8: load-bearing. NODE_ENV=production keeps the app's isDev false, which keeps the fixed-port (7654)
    // SimpleTestServer off and loads dist/renderer (index.ts).
    NODE_ENV: 'production',
    E2E_TEST_MODE: 'true',
    DISABLE_ANALYTICS: 'true',
    SAS_GATEWAY_URL: 'http://127.0.0.1:9',
    // S-553: a core-only run: the core's own cache under the scratch home (the production path's layout), never the C++
    // engine's SAS_RENDER_CACHE_DIR (the app strips it from the core's environment anyway).
    SAS_CORE_RENDER_CACHE_DIR: coreRenderCacheDirUnder(home),
    SAS_AUDIO_ENGINE_PORT: String(ports.engine),
    SAS_API_PORT: String(ports.api),
    SAS_NATIVE_MCP_PORT: String(ports.mcp),
    SAS_ENGINE_DUMMY_DEVICE: '1',
    SAS_TEST_DUMMY_DEVICE: '1',
    SAS_REQUIRE_ISOLATED_HOME: '1',
    SAS_ENGINE_IMPL: 'core-only',
    ...(coreBuild === 'lab' ? { SAS_CORE_LAB: '1', SAS_CORE_LAB_ROOT: s } : {}),
  };
}

/** The core's `--check-only` argv for this run (the flags the app will launch it with, minus the app's own). */
function coreCheckArgs({ scratch, ports, coreBuild }) {
  const args = ['--port', String(ports.engine), '--use-dummy-device'];
  if (coreBuild === 'lab') args.push('--lab-root', path.resolve(scratch));
  // N3: a production core gets the folder the app passes (<home>/Library/Logs, prepared by the driver).
  else args.push('--crash-log', path.join(path.resolve(scratch), 'home', 'Library', 'Logs'));
  args.push('--check-only');
  return args;
}

/**
 * The proof's steps, in order. `slice` is the L5 slice the step proves; `expect` is what a correct app does today:
 * `pass`, or `gap` (a typed refusal the design expects until a later slice or a core feature lands; the step passes
 * when the refusal is the named one). `needs` names the steps whose outcome it depends on.
 */
const PROOF_STEPS = Object.freeze([
  { id: 'preflight', slice: 'P5', title: 'ports free, scratch guarded, the core binary passes --check-only', expect: 'pass' },
  { id: 'launch', slice: 'S1', title: 'the app launches on the core (core-only) with an isolated profile', expect: 'pass' },
  { id: 'identity', slice: 'S1', title: 'the engine the app runs is OUR core (pid, binary, system.version)', expect: 'pass' },
  { id: 'project-new', slice: 'S2', title: 'create_project makes and opens a .sasproject in the scratch home', expect: 'pass' },
  { id: 'scene-create', slice: 'S4', title: 'scene_create writes scene.insert', expect: 'pass' },
  // The scene contract (key, chords, genre) locks once a scene has tracks, so the app-data batch and its retry run
  // on the empty scene, before any track exists.
  { id: 'app-data', slice: 'S6', title: 'set_musical_context (one intent.batch) / get_musical_context, and the project notes', expect: 'pass' },
  { id: 'batch-retry', slice: 'S-504', title: 'a batch write while the core is stalled past the intent timeout lands exactly once', expect: 'pass' },
  {
    id: 'track-add-app',
    slice: 'S4',
    title: 'dsl_track_create on a core project',
    expect: 'gap',
    gap: 'unsupported_in_core_project',
    why: 'track creation needs instrument hosting (core B4); doc 12 §4 classifies dsl_track_create unsupported',
  },
  { id: 'track-seed', slice: 'S3', title: 'two tracks seeded over the core wire (track.insert); the app store follows intentApplied', expect: 'pass' },
  { id: 'midi-write', slice: 'S4', title: 'midi_write_notes then midi_read_notes', expect: 'pass' },
  { id: 'mix', slice: 'S4', title: 'dsl_track_volume, dsl_track_mute, read back', expect: 'pass' },
  { id: 'undo-redo', slice: 'S4', title: 'user_undo reverts the mute, user_redo re-applies it', expect: 'pass' },
  { id: 'track-reorder', slice: 'S4', title: 'track_reorder (one intent.batch of track.move)', expect: 'pass' },
  { id: 'panel-data', slice: 'S5', title: "a panel's data through pluginHost:invoke (entity.putData)", expect: 'pass' },
  {
    id: 'lyrics',
    slice: 'S7',
    title: 'lyrics_set_description / lyrics_get',
    expect: 'gap',
    gap: 'no-arrangement',
    why: 'the lyrics live on the arrangement, and the core cannot start an arrangement yet (S7: existing arrangements only)',
  },
  { id: 'arrangement-undo', slice: 'S7', title: 'arrangement_undo answers typed (no crash, no hang)', expect: 'pass' },
  { id: 'close-reopen', slice: 'S2', title: 'switch away (a second project) and back: every change is still there', expect: 'pass' },
  { id: 'isolation', slice: 'P5', title: "the app's paths and DB sit in the scratch home; the real profile is unchanged", expect: 'pass' },
  { id: 'teardown', slice: 'P5', title: 'every process the proof started is gone (killed by pid)', expect: 'pass' },
]);

/** The steps to run under `--only` / `--skip` (preflight, launch, isolation and teardown always run). */
function selectSteps(only, skip) {
  const always = new Set(['preflight', 'launch', 'isolation', 'teardown']);
  return PROOF_STEPS.filter((s) => always.has(s.id) || ((!only || only.includes(s.id)) && !(skip || []).includes(s.id)));
}

/**
 * Judge one step. `outcome` is `{ ok: boolean, code?: string, detail?: string, skipped?: string, timedOut?: boolean }`.
 * @returns {'PASS' | 'GAP' | 'FAIL' | 'SKIP' | 'TIMEOUT'}
 */
function judgeStep(step, outcome) {
  if (outcome.timedOut) return 'TIMEOUT';
  if (outcome.skipped) return 'SKIP';
  if (step.expect === 'gap') {
    if (outcome.ok) return 'PASS';
    return outcome.code === step.gap ? 'GAP' : 'FAIL';
  }
  return outcome.ok ? 'PASS' : 'FAIL';
}

/** The run's verdict: green when no step FAILed or timed out (a GAP is the expected typed refusal). */
function verdictOf(results) {
  const bad = results.filter((r) => r.verdict === 'FAIL' || r.verdict === 'TIMEOUT');
  return { green: bad.length === 0, failed: bad.map((r) => r.id) };
}

/** One line per step, for the console and the results file. */
function formatResults(results) {
  const pad = (s, n) => (s + ' '.repeat(n)).slice(0, n);
  return results.map((r) => `${pad(r.verdict, 7)} ${pad(r.id, 17)} ${pad(r.slice, 6)} ${r.ms} ms  ${r.detail ?? ''}`.trimEnd()).join('\n');
}

/** What `--dry-run` prints: the plan, nothing launched. */
function describePlan(opts, facts, env) {
  const lines = [];
  lines.push(`core binary : ${opts.coreBin || '(none: pass --core-bin)'}${facts.coreBuild ? ` (${facts.coreBuild} build, --check-only exit ${facts.checkExit})` : opts.dryRun ? ' (not run: a dry run spawns nothing)' : ''}`);
  lines.push(`app root    : ${opts.appRoot}${facts.appBuilt ? '' : ' (NOT BUILT: dist/main/index.js missing)'}`);
  lines.push(`scratch     : ${opts.scratch} (home ${path.join(path.resolve(opts.scratch), 'home')})`);
  lines.push(`ports       : engine ${opts.ports.engine}, api ${opts.ports.api}, mcp ${opts.ports.mcp}`);
  lines.push(`sqlite      : ${opts.sqliteElectron || '(none: pass --sqlite-electron)'}`);
  lines.push(`timeouts    : ${opts.stepTimeoutMs} ms a step, ${opts.totalTimeoutMs} ms in all; batch stall ${opts.stallMs} ms`);
  lines.push('env         :');
  for (const [k, v] of Object.entries(env)) lines.push(`  ${k}=${v}`);
  lines.push('steps       :');
  for (const s of selectSteps(opts.only, opts.skip)) {
    lines.push(`  ${s.id} [${s.slice}] ${s.title}${s.expect === 'gap' ? ` (expected gap: ${s.gap})` : ''}`);
  }
  return lines.join('\n');
}

module.exports = {
  coreRenderCacheDirUnder,
  CORE_INTENT_TIMEOUT_MS,
  ENGINE_FALLBACK_SPAN,
  FIXED_PATH,
  HEALTH_CHECK_INTERVAL_MS,
  LAUNCH_TIMEOUT_MS,
  STALL_MAX_EXCLUSIVE_MS,
  STALL_MIN_EXCLUSIVE_MS,
  coreBinPathViolation,
  portsToCheck,
  DEFAULT_PORTS,
  DEFAULT_STALL_MS,
  DEFAULT_STEP_TIMEOUT_MS,
  DEFAULT_TOTAL_TIMEOUT_MS,
  FORBIDDEN_PORT_RANGES,
  PROOF_STEPS,
  buildProofEnv,
  coreCheckArgs,
  describePlan,
  formatResults,
  isForbiddenPort,
  isWithin,
  judgeStep,
  parseProofArgs,
  portViolation,
  preflightViolations,
  scratchViolation,
  selectSteps,
  verdictOf,
};
