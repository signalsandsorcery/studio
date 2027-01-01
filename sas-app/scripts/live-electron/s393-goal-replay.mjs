// S-393 apply gate: the goal runner's LLM-LESS replay against a REAL app, in an isolated profile (see launch.mjs).
//
//   npm run build:utils && npm run build:renderer && npm run build:main && npm run rebuild:electron
//   node scripts/live-electron/s393-goal-replay.mjs [goal ids…]        (no ids = every goal)
//
// It launches the built app in the scratch home with the Errantry bridge (ERRANTRY_TEST=1 on port 27656, so a
// running S&S and its bridge are never touched), waits for the door's discovery file in the SCRATCH home, runs
// `errantry-tests-pi/goal-runner/cli.ts --driver replay` against it (each goal mounts a blank project through the
// bridge, works through the door, is re-verified with a fresh honest render), hands the session back
// (--restore), then kills only its own process tree and checks the real profile was not touched.
// The replay driver spends no LLM tokens; the app's own tools here (explicit notes, no generation) call no LLM.
// Reports: <scratch>/goal-reports/<goal id>/goal-report.json and the scratch home's runs/<runId>/goal-report.json.
import { execSync, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { APP, DOOR_FILE, HOME, S, discoveryFileFor, freshProfile, isolationAssertion, launch, log, realProfileFingerprint, sleep, teardown, waitEngineReady } from './launch.mjs';

const BRIDGE_PORT = 27656;
const DISCOVERY = DOOR_FILE;
const REPORTS = path.join(S, 'goal-reports');
const goals = process.argv.slice(2);
/** Every goal has its own time limit; this one is for a runner that hangs. */
const RUNNER_DEADLINE_MS = Number(process.env.GOAL_REPLAY_DEADLINE_MS) || 60 * 60_000;
let endRunner = () => {};

/** The real door file must not change (the scratch app writes its own under the scratch home). */
function realDoorFingerprint() {
  const f = discoveryFileFor(os.homedir(), process.env);
  return fs.existsSync(f) ? `${execSync(`shasum -a 256 "${f}"`, { encoding: 'utf8' }).slice(0, 16)} ${fs.statSync(f).mtimeMs}` : 'absent';
}

async function waitFor(file, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(file)) return true;
    await sleep(500);
  }
  return false;
}

/**
 * The replay fixture's stock drum pack (mgmt ruling on the live replay: test provenance, not an empty library). A
 * generated 4-bar drum loop (120 bpm, kick on the beats, hat on the 8ths; 44.1 kHz mono 16-bit) is put where only
 * the app's pack installers ingest from — `<userData>/sample-packs/` — and ingested by the app's OWN library path
 * (`import_samples_by_criteria`), so `samples.origin` = 'pack' and the category ('drums', from the file name) come
 * from the real code, not from a hand-written row. Harness setup, before any goal's run is opened.
 */
function writeDrumLoopWav(file) {
  const sr = 44100;
  const seconds = 8; // 4 bars of 4/4 at 120 bpm
  const n = sr * seconds;
  const pcm = Buffer.alloc(n * 2);
  const beat = sr / 2;
  let noise = 12345;
  for (let i = 0; i < n; i++) {
    const inBeat = i % beat;
    const kick = inBeat < sr * 0.25 ? Math.sin((2 * Math.PI * 55 * inBeat) / sr) * Math.exp(-inBeat / (sr * 0.06)) : 0;
    const inEighth = i % (beat / 2);
    noise = (noise * 1103515245 + 12345) & 0x7fffffff;
    const hat = inEighth < sr * 0.03 ? ((noise / 0x7fffffff) * 2 - 1) * 0.25 * Math.exp(-inEighth / (sr * 0.008)) : 0;
    pcm.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round((kick * 0.8 + hat) * 32767))), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(sr, 24);
  h.writeUInt32LE(sr * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([h, pcm]));
}

/** The fixture's pack file (the goal's setup seed ingests it once a project is mounted). */
function placeStockDrumPack() {
  const file = path.join(HOME, 'Library', 'Application Support', 'signals-and-sorcery', 'sample-packs', 'stock-drums', 'stock_drum_loop_120bpm.wav');
  writeDrumLoopWav(file);
  log('stock pack file placed:', file);
}

function runGoalRunner() {
  const args = [
    'ts-node', '--transpile-only', '-P', 'tsconfig.scripts.json', 'errantry-tests-pi/goal-runner/cli.ts',
    '--driver', 'replay', '--bridge', `http://127.0.0.1:${BRIDGE_PORT}`, '--restore', '--out', REPORTS, ...goals,
  ];
  // Built from scratch: the runner reads the SCRATCH door file only, never ~/.signals-and-sorcery/api.json.
  const env = { PATH: process.env.PATH, USER: os.userInfo().username, LOGNAME: os.userInfo().username, HOME, CFFIXED_USER_HOME: HOME, TMPDIR: `${path.join(S, 'tmp')}/`, SAS_API_DISCOVERY_FILE: DISCOVERY };
  return new Promise((resolve) => {
    // A group of its own: npx starts ts-node, which starts node, and ending npx alone leaves those running.
    const child = spawn('npx', args, { cwd: APP, env, stdio: 'inherit', detached: true });
    endRunner = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* all of it is gone */ }
    };
    const deadline = setTimeout(() => {
      log(`the goal runner was not done after ${RUNNER_DEADLINE_MS / 60_000} minutes: ended`);
      endRunner();
    }, RUNNER_DEADLINE_MS);
    const done = (code) => {
      clearTimeout(deadline);
      endRunner();
      resolve(code ?? 3);
    };
    child.on('error', () => done(3));
    child.on('exit', done);
  });
}

const realBefore = realProfileFingerprint();
const doorBefore = realDoorFingerprint();
let app;
let code = 3;
// Ended from outside (Ctrl-C, a closed terminal, a time limit): the runner and the scratch app go too.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(signal, async () => {
    endRunner();
    if (app) await teardown(app).catch(() => {});
    process.exit(130);
  });
}
try {
  freshProfile();
  app = await launch({ extraEnv: {
      ERRANTRY_TEST: '1',
      ERRANTRY_BRIDGE_PORT: String(BRIDGE_PORT),
      // The fixture's library ingest reads a folder outside the project (`read_local`): allowed headless for this
      // eval run, the S-392 ledger's sanctioned path. Nothing else is pre-granted.
      SAS_HEADLESS_CONSENT: 'allow:read_local',
    } });
  // launch() already refused a non-scratch home/appData/userData. The full assertion also wants the scratch DB and the
  // engine's Settings.xml to exist, which only happens once the engine is up — so it runs after the waits.
  await waitEngineReady();
  if (!(await waitFor(DISCOVERY, 60_000))) throw new Error(`the scratch app wrote no door file at ${DISCOVERY}`);
  const iso = await isolationAssertion(app);
  if (!iso.ok) throw new Error(`NOT ISOLATED: ${JSON.stringify(iso.report)}`);
  log('door file', DISCOVERY);
  placeStockDrumPack();
  code = await runGoalRunner();
  log('goal-runner exit', code);
} finally {
  if (app) await teardown(app);
}
const realAfter = realProfileFingerprint();
const doorAfter = realDoorFingerprint();
if (realBefore !== realAfter || doorBefore !== doorAfter) {
  log('FAIL the real profile changed during the run');
  process.exitCode = 5;
} else {
  log('the real profile was not touched');
  process.exitCode = code;
}
