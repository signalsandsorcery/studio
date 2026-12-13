// S-182 live check (isolated profile, the virtual device — see launch.mjs). yapyap: a health-check
// auto-restart brought the engine back EMPTY and every arrangement Play said "Nothing is built".
// Here, while the arrangement plays in arrange mode, OUR scratch engine is frozen (SIGSTOP — this
// run's own engine PID on port 10200, nothing else): the app's health checks fail for real, it
// auto-restarts the engine, and then it must
//   - reopen the bound project by itself ("[EngineRecovery] … reopened"),
//   - bring arrange mode back and rebuild the arrangement,
//   - play again on the user's next Play (no "Nothing is built"),
//   - and say so calmly (the "Audio engine restarted" toast).
// `node scripts/live-electron/s182-restart-recovery.mjs` after a build (+ an Electron better-sqlite3).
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
const mainLog = `${S}/s182-main.log`;
fs.writeFileSync(mainLog, '');
const logText = () => fs.readFileSync(mainLog, 'utf8');
const waitLog = async (re, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const m = logText().match(re);
    if (m) return m[0];
    await sleep(500);
  }
  return null;
};
try {
  const s = await seeded({ tracks: [['Lead', 'lead'], ['Pad', 'pads']], arrangement: false });
  app = s.app;
  const page = s.page;
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', (d) => fs.appendFileSync(mainLog, d));
  for (const [track, pitch] of [['Lead', 72], ['Pad', 60]]) {
    const notes = [0, 4, 8, 12].map((b) => ({ pitch, startBeat: b, durationBeats: 4, velocity: 100 }));
    for (let i = 0; i < 30; i++) {
      const r = await api('midi_write_notes', { track, notes, bars: 4 });
      if (r?.success && inner(r)?.success !== false) break;
      await sleep(1000);
    }
  }
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  if (!entered?.ok) throw new Error(`enterMode failed: ${JSON.stringify(entered).slice(0, 300)}`);
  for (let i = 0; i < 3; i++) await api('arrangement_duplicate_instance', { index: 0 });
  const view = async () => unwrap(await page.evaluate(() => window.electronAPI.arrangement.getView()));
  const untilBuilt = async (ms) => {
    const t0 = Date.now();
    let v = null;
    while (Date.now() - t0 < ms) {
      v = await view();
      if (v?.built && v?.arrangeMode && v?.stemCounts?.upToDate && !v?.stemCounts?.busy) return v;
      await sleep(1000);
    }
    return v;
  };
  const v0 = await untilBuilt(600_000);
  check('setup: arrange mode, built, stems fresh', !!(v0?.built && v0?.arrangeMode), JSON.stringify(v0?.stemCounts ?? null));
  const played = await page.evaluate(() => window.electronAPI.arrangement.play());
  check('setup: the arrangement plays', played?.ok !== false, JSON.stringify(played).slice(0, 160));
  await sleep(1500);

  // ── Freeze OUR engine: the health checks fail for real ──────────────────────────────────
  // Not during a render: the health check deliberately doesn't count misses while a render holds
  // the lock (a background arrangement prep can start right after Play). Wait for 5 quiet seconds.
  let quietSince = null;
  for (let i = 0; i < 240; i++) {
    const held = unwrap(await engineCall(app, 'arrangement.getState', {}))?.renderLock?.held === true;
    if (held) quietSince = null;
    else quietSince ??= Date.now();
    if (quietSince && Date.now() - quietSince >= 5000) break;
    await sleep(500);
  }
  log(`render lock free for 5 s: ${quietSince ? 'yes' : 'NO (froze anyway)'}`);
  frozenPid = enginePid();
  if (!frozenPid) throw new Error('no engine listening on our port');
  log(`SIGSTOP our scratch engine pid ${frozenPid} (port ${ENGINE_PORT})`);
  process.kill(frozenPid, 'SIGSTOP');
  const restarting = await waitLog(/Auto-restarting after \d+ consecutive health check failures[^\n]*/, 90_000);
  check('the app auto-restarts the engine after the failed health checks', !!restarting, restarting ?? 'no restart line in 90 s');
  // Let the frozen process take its SIGTERM (a stopped process holds the port until it can die).
  try {
    process.kill(frozenPid, 'SIGCONT');
  } catch {
    /* already gone */
  }
  const reopened = await waitLog(/\[EngineRecovery\][^\n]*reopened[^\n]*/, 240_000);
  check('the bound project reopens by itself', !!reopened, reopened ?? 'no "[EngineRecovery] … reopened" in 240 s');
  check('…and it said so calmly first (the "Audio engine restarted" toast path ran)', /\[EngineRecovery\] The audio engine restarted — reopening/.test(logText()));
  const newPid = enginePid();
  check('a NEW engine process serves our port', !!newPid && newPid !== frozenPid, `old ${frozenPid} → new ${newPid}`);

  // ── Arrange mode back, the arrangement rebuilt, Play works ───────────────────────────────
  const v1 = await untilBuilt(300_000);
  check('arrange mode is back and the arrangement rebuilt', !!(v1?.arrangeMode && v1?.built), JSON.stringify({ arrangeMode: v1?.arrangeMode, built: v1?.built, stems: v1?.stemCounts }));
  const again = await page.evaluate(() => window.electronAPI.arrangement.play());
  check('Play works again (no "Nothing is built")', again?.ok !== false, JSON.stringify(again).slice(0, 200));
  await sleep(1500);
  const st = unwrap(await engineCall(app, 'arrangement.getState', {}));
  check('…the engine plays the arrangement', st?.playing === true && (st?.tracks ?? []).length > 0, JSON.stringify({ playing: st?.playing, tracks: st?.tracks?.length }));
  const empties = (logText().match(/ARRANGEMENT_EMPTY[^\n]*/g) ?? []).length;
  check('no ARRANGEMENT_EMPTY refusals along the way', empties === 0, `${empties}`);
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
  fs.writeFileSync(`${S}/s182-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}
