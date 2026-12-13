// S-189 live check (isolated profile, the virtual device — see launch.mjs). Before S-189 the health
// check excused EVERY missed ping while a render held the lock: an engine that hung during an
// arrangement prep was never restarted while the prep held on (each layer's render RPC times out
// after 60 s and the prep moves on to the next, so a frozen engine kept it held for minutes).
// On a real engine:
//   (1) busy but talking: a prep renders the stale layers — no restart, the prep finishes;
//   (2) hung: OUR scratch engine is frozen (SIGSTOP — this run's own pid, never Steve's) the moment
//       the next prep takes the lock → the app restarts it about a minute after its last word, while
//       the lock is still held (the S-189 line, not the 3-miss one), the project reopens, and the
//       arrangement rebuilds and plays.
// `node scripts/live-electron/s189-render-hang.mjs` after a build (+ an Electron better-sqlite3).
import { execSync } from 'child_process';
import * as fs from 'fs';
import { S, api, engineCall, log, realProfileFingerprint, sleep, teardown } from './launch.mjs';
import { seeded } from './seed.mjs';

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const inner = (r) => r?.data ?? r;
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
const ENGINE_PORT = 10200;
const enginePid = () => {
  try {
    return Number(execSync(`lsof -nP -iTCP:${ENGINE_PORT} -sTCP:LISTEN -t`, { encoding: 'utf8' }).trim().split('\n')[0]) || null;
  } catch {
    return null;
  }
};

const realBefore = realProfileFingerprint().split('\n');
let app;
let frozenPid = null;
const mainLog = `${S}/s189-main.log`;
fs.writeFileSync(mainLog, '');
const logBytes = () => fs.statSync(mainLog).size;
// Slice by bytes (statSync sizes): — and … in the log are multi-byte.
const logSince = (at) => fs.readFileSync(mainLog).subarray(at).toString('utf8');
const waitLog = async (re, ms, at = 0) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const m = logSince(at).match(re);
    if (m) return { line: m[0], ms: Date.now() - t0 };
    await sleep(250);
  }
  return null;
};
const TRACKS = [['Lead', 'lead', 72], ['Pad', 'pads', 60], ['Keys', 'keys', 67], ['Bass', 'bass', 36]];
try {
  const s = await seeded({ tracks: TRACKS.map(([n, r]) => [n, r]), arrangement: false });
  app = s.app;
  const page = s.page;
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', (d) => fs.appendFileSync(mainLog, d));
  const write = async (track, pitch) => {
    const notes = [0, 4, 8, 12].map((b) => ({ pitch, startBeat: b, durationBeats: 4, velocity: 90 }));
    for (let i = 0; i < 30; i++) {
      const r = await api('midi_write_notes', { track, notes, bars: 4 });
      if (r?.success && inner(r)?.success !== false) return true;
      await sleep(1000);
    }
    return false;
  };
  for (const [t, , pitch] of TRACKS) await write(t, pitch);
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  if (!entered?.ok) throw new Error(`enterMode failed: ${JSON.stringify(entered).slice(0, 300)}`);
  const view = async () => unwrap(await page.evaluate(() => window.electronAPI.arrangement.getView()));
  const untilFresh = async (ms) => {
    const t0 = Date.now();
    let v = null;
    while (Date.now() - t0 < ms) {
      v = await view();
      if (v?.built && v?.arrangeMode && v?.stemCounts?.upToDate && !v?.stemCounts?.busy) return v;
      await sleep(1000);
    }
    return v;
  };
  const v0 = await untilFresh(600_000);
  check('setup: arrange mode, built, stems fresh', !!(v0?.built && v0?.arrangeMode && v0?.stemCounts?.upToDate), JSON.stringify(v0?.stemCounts ?? null));
  const lockHeld = async () => unwrap(await engineCall(app, 'arrangement.getState', {}))?.renderLock?.held === true;
  const waitHeld = async (ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await lockHeld()) return true;
      await sleep(50);
    }
    return false;
  };
  const RESTART = /hung, not busy: restarting[^\n]*|Auto-restarting after \d+ consecutive health check failures[^\n]*/;

  // ── (1) Busy but talking: a real prep, no restart ─────────────────────────────────────────
  const at1 = logBytes();
  for (const [t, , pitch] of TRACKS) await write(t, pitch + 2);
  check('(1) the composition edit starts a prep (the lock is held)', await waitHeld(60_000));
  const v1 = await untilFresh(300_000);
  check('(1) the prep finishes — stems fresh again', !!v1?.stemCounts?.upToDate, JSON.stringify(v1?.stemCounts ?? null));
  check('(1) …with no restart (a rendering engine is busy, not hung)', !RESTART.test(logSince(at1)), (logSince(at1).match(RESTART) ?? [''])[0]);

  // ── (2) Hung during a prep render ─────────────────────────────────────────────────────────
  const pidBefore = enginePid();
  if (!pidBefore) throw new Error('no engine listening on our port');
  for (const [t, , pitch] of TRACKS) await write(t, pitch + 4);
  if (!(await waitHeld(60_000))) throw new Error('no prep took the lock for the hang case');
  frozenPid = pidBefore;
  const at2 = logBytes();
  log(`SIGSTOP our scratch engine pid ${frozenPid} (port ${ENGINE_PORT}) — the prep holds the lock`);
  const frozeAt = Date.now();
  process.kill(frozenPid, 'SIGSTOP');
  const restart = await waitLog(RESTART, 180_000, at2);
  const tookS = restart ? Math.round((Date.now() - frozeAt) / 100) / 10 : null;
  check('(2) the app restarts the hung engine about a minute after it froze', !!restart && tookS >= 50 && tookS <= 80, restart ? `${tookS} s: ${restart.line}` : 'no restart line in 180 s');
  check('(2) …by the S-189 rule (the render lock still held), not after the lock let go', !!restart && /hung, not busy/.test(restart.line), restart?.line ?? '');
  const excused = (logSince(at2).match(/Health check missed during transition render — skipping restart counter[^\n]*/g) ?? []).length;
  check('(2) …and the misses before the minute were excused as a busy render', excused >= 3, `${excused} excused misses`);
  // Let the frozen process take its SIGTERM (a stopped process holds the port until it can die).
  try {
    process.kill(frozenPid, 'SIGCONT');
  } catch {
    /* already gone */
  }
  const reopened = await waitLog(/\[EngineRecovery\][^\n]*reopened[^\n]*/, 240_000, at2);
  check('(2) the bound project reopens by itself', !!reopened, reopened?.line ?? 'no "[EngineRecovery] … reopened" in 240 s');
  const newPid = enginePid();
  check('(2) a NEW engine process serves our port', !!newPid && newPid !== frozenPid, `old ${frozenPid} → new ${newPid}`);
  const v2 = await untilFresh(600_000);
  check('(2) arrange mode back, rebuilt, the interrupted prep re-ran (stems fresh)', !!(v2?.arrangeMode && v2?.built && v2?.stemCounts?.upToDate), JSON.stringify({ arrangeMode: v2?.arrangeMode, built: v2?.built, stems: v2?.stemCounts }));
  const played = await page.evaluate(() => window.electronAPI.arrangement.play());
  await sleep(1500);
  const st = unwrap(await engineCall(app, 'arrangement.getState', {}));
  check('(2) Play works on the new engine', played?.ok !== false && st?.playing === true, JSON.stringify({ reply: played, playing: st?.playing }).slice(0, 200));
  await page.evaluate(() => window.electronAPI.arrangement.stop());
} catch (err) {
  check('the run completed', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (frozenPid) {
    try {
      process.kill(frozenPid, 'SIGCONT');
    } catch {
      /* gone */
    }
  }
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint().split('\n');
  const changed = realAfter.filter((line, i) => line !== realBefore[i]).map((line) => line.split(' ').slice(2).join(' ') || line);
  const ours = changed.filter((f) => !/sas-music-engine\.db$|renderer-logs\.ndjson$/.test(f));
  check('the real profile is untouched (settings, configs, MCP file)', ours.length === 0, changed.length ? `changed: ${changed.join(', ')}` : 'nothing changed');
  fs.writeFileSync(`${S}/s189-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}
