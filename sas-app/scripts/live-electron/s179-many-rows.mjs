// S-179 live check, the yapyap SIZE (isolated profile, the virtual device — see launch.mjs). A solo
// on a 40-row arrangement is 39 serial mute pushes; on yapyap a replan landing while they drained
// dropped the rest (the soloed row stayed muted, the others on). Here, with latency induced on
// purpose — OUR scratch engine paused (SIGSTOP of this run's own engine PID) right after the S
// click, an arrangement edit (a replan) sent while it is paused, then resumed — the engine must
// end with EXACTLY the plan's mutes: the soloed row audible, every other row silent, un-S restores.
// `node scripts/live-electron/s179-many-rows.mjs` after a build (+ an Electron better-sqlite3).
import { execSync } from 'child_process';
import * as fs from 'fs';
import { S, api, engineCall, log, realProfileFingerprint, sleep, teardown } from './launch.mjs';
import { seeded } from './seed.mjs';

const ROW_COUNT = Number(process.env.S179_ROWS ?? 40);
const ROLES = ['lead', 'pads', 'keys', 'bass', 'bells', 'plucked', 'strings', 'brass'];
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const inner = (r) => r?.data ?? r;
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
const enginePid = () => {
  try {
    return Number(execSync('lsof -nP -iTCP:10200 -sTCP:LISTEN -t', { encoding: 'utf8' }).trim().split('\n')[0]) || null;
  } catch {
    return null;
  }
};

const realBefore = realProfileFingerprint().split('\n');
let app;
let paused = null;
const mainLog = `${S}/s179-many-main.log`;
fs.writeFileSync(mainLog, '');
try {
  const rows = Array.from({ length: ROW_COUNT }, (_, i) => [`R${String(i + 1).padStart(2, '0')}`, ROLES[i % ROLES.length]]);
  const s = await seeded({ tracks: rows, arrangement: false });
  app = s.app;
  const page = s.page;
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', (d) => fs.appendFileSync(mainLog, d));
  for (const [i, [track]] of rows.entries()) {
    const pitch = 48 + (i % 24);
    const notes = [0, 4, 8, 12].map((b) => ({ pitch, startBeat: b, durationBeats: 4, velocity: 90 }));
    let wrote = false;
    for (let k = 0; k < 30 && !wrote; k++) {
      const r = await api('midi_write_notes', { track, notes, bars: 4 });
      wrote = r?.success === true && inner(r)?.success !== false;
      if (!wrote) await sleep(1000);
    }
    if (!wrote) log(`notes on ${track} FAILED`);
  }
  log(`${ROW_COUNT} rows written`);
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  if (!entered?.ok) throw new Error(`enterMode failed: ${JSON.stringify(entered).slice(0, 300)}`);
  for (let i = 0; i < 3; i++) await api('arrangement_duplicate_instance', { index: 0 });
  const view = async () => unwrap(await page.evaluate(() => window.electronAPI.arrangement.getView()));
  let v = null;
  for (let i = 0; i < 1500; i++) {
    v = await view();
    if (v?.built && v?.stemCounts?.upToDate && !v?.stemCounts?.busy) break;
    await sleep(1000);
  }
  check(`setup: ${ROW_COUNT} rows built, stems fresh`, !!(v?.built && v?.stemCounts?.upToDate) && (v?.stemCounts?.total ?? 0) >= ROW_COUNT, JSON.stringify(v?.stemCounts ?? null));
  const idOf = Object.fromEntries((v?.catalog?.tracks ?? []).map((t) => [t.name, String(t.id)]));
  const state = async () => unwrap(await engineCall(app, 'arrangement.getState', {}, 30_000));
  const keyRow = (key) => rows.find(([name]) => key.split('|')[1]?.split('#')[0] === idOf[name])?.[0] ?? null;
  const mutedRows = (st) => {
    const out = {};
    for (const t of st?.tracks ?? []) {
      const row = keyRow(t.trackKey);
      if (row) out[row] = (out[row] ?? false) || t.muted;
    }
    return out;
  };
  const levelsOf = async () => {
    const l = unwrap(await engineCall(app, 'arrangement.getLevels', {}));
    const out = {};
    for (const [key, t] of Object.entries(l?.tracks ?? {})) {
      const row = keyRow(key);
      if (row) out[row] = Math.max(out[row] ?? -120, t.leftDb ?? -120, t.rightDb ?? -120);
    }
    return out;
  };
  const peak = async (ms) => {
    const max = {};
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      for (const [k, db] of Object.entries(await levelsOf())) max[k] = Math.max(max[k] ?? -120, db);
      await sleep(40);
    }
    return max;
  };

  const played = await page.evaluate(() => window.electronAPI.arrangement.play());
  check('play: the arrangement plays', played?.ok !== false, JSON.stringify(played).slice(0, 160));
  await sleep(2000);
  const all = await peak(3000);
  const silentRows = rows.map(([name]) => name).filter((name) => (all[name] ?? -120) <= -60);
  check('play: every row sounds before any solo', silentRows.length === 0, silentRows.length ? `silent: ${silentRows.join(', ')}` : `${ROW_COUNT} audible`);
  /** The app's own M/S check line for this round (it runs once the push queue drained), or null. */
  const waitCheck = async (from, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const lines = fs.readFileSync(mainLog, 'utf8').slice(from).split('\n').filter((l) => /M\/S check/.test(l));
      if (lines.length > 0 && !/re-sent/.test(lines[lines.length - 1])) return { line: lines[lines.length - 1], ms: Date.now() - t0 };
      await sleep(100);
    }
    return null;
  };

  for (const [round, soloRow, editRow] of [[1, 'R07', 'R20'], [2, 'R33', 'R02'], [3, 'R01', 'R40']]) {
    if (!idOf[soloRow] || !idOf[editRow]) continue;
    const logAt = fs.statSync(mainLog).size;
    // S on the row (its own button), then latency: our engine paused, a replan sent meanwhile.
    await page.getByRole('button', { name: `Solo ${soloRow}` }).click();
    await sleep(150); // a few pushes land; most are queued
    paused = enginePid();
    if (paused) process.kill(paused, 'SIGSTOP');
    const edit = api('arrangement_set_layer', { index: 0, track: editRow, gainDb: -0.5 * round }); // a replan mid-push
    await sleep(700);
    if (paused) process.kill(paused, 'SIGCONT');
    paused = null;
    await edit;
    // The queue drains (39 serial pushes, one paused stretch), then the app checks the engine: wait for it.
    const checked = await waitCheck(logAt, 60_000);
    log(`   round ${round}: the push queue drained and was checked ${checked ? `${((checked.ms + 850) / 1000).toFixed(1)} s after the click` : 'NEVER (60 s)'}`);
    const st = await state();
    const muted = mutedRows(st);
    const wrong = rows.map(([name]) => name).filter((name) => (name === soloRow ? muted[name] !== false : muted[name] !== true));
    check(`round ${round}: S ${soloRow} with a replan mid-push → the engine holds EXACTLY the plan (only ${soloRow} on)`, wrong.length === 0, wrong.length ? `wrong: ${wrong.join(', ')}` : `${Object.values(muted).filter(Boolean).length}/${ROW_COUNT} muted`);
    const m = await peak(2500);
    const loud = Object.entries(m).filter(([name, db]) => name !== soloRow && db > -80).map(([name]) => name);
    check(`round ${round}: ${soloRow} audible, the other ${ROW_COUNT - 1} silent`, (m[soloRow] ?? -120) > -60 && loud.length === 0, `${soloRow} ${(m[soloRow] ?? -120).toFixed(1)} dB; still audible: ${loud.join(', ') || 'none'}`);
    const trail = fs.readFileSync(mainLog, 'utf8').slice(logAt).split('\n').filter((l) => /M\/S check|re-sent|STILL disagrees/.test(l));
    for (const line of trail) log(`   log: ${line.slice(0, 300)}`);
    check(`round ${round}: the app's own M/S check ends clean (plan ≠ engine: none)`, trail.length > 0 && /plan ≠ engine: none/.test(trail[trail.length - 1]) && !trail.some((l) => l.includes('STILL disagrees')), `${trail.length} check line(s); re-sent: ${trail.filter((l) => l.includes('re-sent')).length}`);
    await page.getByRole('button', { name: `Solo ${soloRow}` }).click();
    await sleep(5000);
    const after = mutedRows(await state());
    const stillMuted = Object.entries(after).filter(([, mu]) => mu).map(([name]) => name);
    check(`round ${round}: un-S → every row on again`, stillMuted.length === 0, stillMuted.join(', ') || 'all on');
  }
  await page.evaluate(() => window.electronAPI.arrangement.stop());
} catch (err) {
  check('the run completed', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (paused) {
    try {
      process.kill(paused, 'SIGCONT');
    } catch {
      /* gone */
    }
  }
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint().split('\n');
  const changed = realAfter.filter((line, i) => line !== realBefore[i]).map((line) => line.split(' ').slice(2).join(' ') || line);
  const ours = changed.filter((f) => !/sas-music-engine\.db$|renderer-logs\.ndjson$/.test(f));
  check('the real profile is untouched (settings, configs, MCP file)', ours.length === 0, changed.length ? `changed: ${changed.join(', ')}` : 'nothing changed');
  fs.writeFileSync(`${S}/s179-many-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}
