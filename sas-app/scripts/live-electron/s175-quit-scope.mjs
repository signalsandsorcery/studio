// S-175 live check (isolated profile, the virtual device — see launch.mjs). The app's quit used to
// end with a `pkill -f` of the engine's name: every process whose command line merely contained it.
// Here a DECOY whose command line contains "sas-core" (the engine core's name) runs next to the isolated app, and
// the app quits for real (before-quit runs). Then:
//   - our engine (port 10200) is gone;
//   - the decoy is still alive (the old quit killed it);
//   - any OTHER S&S engine on this machine is still alive (observed only — never touched here).
// `node scripts/live-electron/s175-quit-scope.mjs` after a build (+ an Electron better-sqlite3).
import { execSync, spawn } from 'child_process';
import * as fs from 'fs';
import { S, log, realProfileFingerprint, sleep, teardown } from './launch.mjs';
import { seeded } from './seed.mjs';

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const ENGINE_PORT = 10200;
const enginePid = () => {
  try {
    return Number(execSync(`lsof -nP -iTCP:${ENGINE_PORT} -sTCP:LISTEN -t`, { encoding: 'utf8' }).trim().split('\n')[0]) || null;
  } catch {
    return null;
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const table = () =>
  execSync('ps -A -o pid=,ppid=,command=', { encoding: 'utf8' })
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }));
/** Every process whose command line contains the name (observation only). */
const ENGINE_NAME = 'sas-core';
const nameMatches = () => table().filter((p) => p.command.includes(ENGINE_NAME) && !p.command.includes('ps -A'));
/** Our engine and its descendants (what the quit SHOULD end). */
const treeOf = (root) => {
  const rows = table();
  const tree = new Set(root ? [root] : []);
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of rows) if (tree.has(r.ppid) && !tree.has(r.pid)) (tree.add(r.pid), (grew = true));
  }
  return tree;
};

const realBefore = realProfileFingerprint().split('\n');
let app;
let decoy;
const mainLog = `${S}/s175-main.log`;
fs.writeFileSync(mainLog, '');
try {
  const s = await seeded({ tracks: [['Lead', 'lead']], arrangement: false });
  app = s.app;
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', (d) => fs.appendFileSync(mainLog, d));
  const ours = enginePid();
  check('setup: our engine listens on our port', !!ours, `pid ${ours}`);
  // The decoy: argv0 carries the name, as a watcher / test binary / script would.
  decoy = spawn('/bin/sleep', ['600'], { argv0: `${ENGINE_NAME}-decoy`, stdio: 'ignore', detached: true });
  await sleep(500);
  const ourTree = treeOf(ours);
  const others = nameMatches().filter((p) => !ourTree.has(p.pid) && p.pid !== decoy.pid);
  log(`our engine tree: ${[...ourTree].join(', ')}`);
  check(`setup: the decoy runs with "${ENGINE_NAME}" in its command line`, nameMatches().some((p) => p.pid === decoy.pid), `pid ${decoy.pid}`);
  log(`other processes naming ${ENGINE_NAME} (observed, never touched): ${others.map((p) => p.pid).join(', ') || 'none'}`);

  // Quit for real: before-quit runs (save, stop the engine, the cleanup). The seeded project is
  // unsaved, so the quit asks first — answer "Don't Save" as a user would (a native dialog would
  // otherwise hold the quit forever).
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
  });
  const appPid = app.process().pid;
  await Promise.race([app.close().catch(() => undefined), sleep(90_000)]);
  for (let i = 0; i < 60 && alive(appPid); i++) await sleep(500);
  const quit = !alive(appPid);
  check('the app quit (before-quit ran)', quit, `app pid ${appPid}`);
  if (quit) app = null; // else teardown() below ends our tree
  check('our engine is gone, our port free', !!ours && !alive(ours) && enginePid() === null, `engine ${ours}: ${ours && alive(ours) ? 'ALIVE' : 'gone'}`);
  const treeLeft = [...ourTree].filter((pid) => alive(pid));
  check('…and its whole tree (sandboxes, scan children)', treeLeft.length === 0, treeLeft.length ? `ALIVE: ${treeLeft.join(', ')}` : `${ourTree.size} gone`);
  check('the decoy survived (the old quit\'s pkill -f killed it)', alive(decoy.pid), `decoy ${decoy.pid}`);
  const lost = others.filter((p) => !alive(p.pid));
  check(`every other process naming ${ENGINE_NAME} survived`, lost.length === 0, lost.length ? `LOST: ${lost.map((p) => `${p.pid} ${p.command.slice(0, 80)}`).join('; ')}` : `${others.length} still alive`);
  const text = fs.readFileSync(mainLog, 'utf8');
  check('the quit log has no pattern kill', !/Killed any orphaned audio engine processes/.test(text), (text.match(/\[Main\] (Killed|Audio engine stopped)[^\n]*/g) ?? []).join(' · '));
} catch (err) {
  check('the run completed', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (decoy?.pid && alive(decoy.pid)) process.kill(decoy.pid, 'SIGKILL'); // ours: spawned above
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint().split('\n');
  const changed = realAfter.filter((line, i) => line !== realBefore[i]).map((line) => line.split(' ').slice(2).join(' ') || line);
  const notOurs = changed.filter((f) => !/sas-music-engine\.db$|renderer-logs\.ndjson$/.test(f));
  check('the real profile is untouched (settings, configs, MCP file)', notOurs.length === 0, changed.length ? `changed: ${changed.join(', ')}` : 'nothing changed');
  fs.writeFileSync(`${S}/s175-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}
