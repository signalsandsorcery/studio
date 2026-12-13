// S-176 + S-190 live check (isolated profile, the virtual device — see launch.mjs). Steve: a Play
// during the arrangement's own prep showed "A render lock is held; arrangement play is refused"
// ("that reason is vague"). On a real engine:
//   (A) a composition edit makes stems stale → the background prep renders; Play pressed WHILE it
//       holds the engine → the editor says what's happening in plain words (no error), and playback
//       STARTS BY ITSELF once the prep releases;
//   (B) Stop while a Play waits cancels it — nothing starts;
//   (C) S-190: while the arrangement plays, a new composition edit (stale stems) does NOT stop it —
//       the prep waits; after Stop it runs.
// `node scripts/live-electron/s176-queued-play.mjs` after a build (+ an Electron better-sqlite3).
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

const realBefore = realProfileFingerprint().split('\n');
let app;
const mainLog = `${S}/s176-main.log`;
fs.writeFileSync(mainLog, '');
try {
  const s = await seeded({ tracks: [['Lead', 'lead'], ['Pad', 'pads'], ['Keys', 'keys']], arrangement: false });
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
  for (const [t, pitch] of [['Lead', 72], ['Pad', 60], ['Keys', 67]]) await write(t, pitch);
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  if (!entered?.ok) throw new Error(`enterMode failed: ${JSON.stringify(entered).slice(0, 300)}`);
  const view = async () => unwrap(await page.evaluate(() => window.electronAPI.arrangement.getView()));
  const settle = async (ms) => {
    const t0 = Date.now();
    let v = null;
    while (Date.now() - t0 < ms) {
      v = await view();
      if (v?.built && v?.stemCounts?.upToDate && !v?.stemCounts?.busy) return v;
      await sleep(1000);
    }
    return v;
  };
  const v0 = await settle(600_000);
  check('setup: built, stems fresh', !!(v0?.built && v0?.stemCounts?.upToDate), JSON.stringify(v0?.stemCounts ?? null));
  const state = async () => unwrap(await engineCall(app, 'arrangement.getState', {}));
  const lockHeld = async () => (await state())?.renderLock?.held === true;
  const waitFor = async (pred, ms, step = 100) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (await pred()) return Date.now() - t0;
      await sleep(step);
    }
    return null;
  };
  const noticeText = () => page.evaluate(() => document.querySelector('[data-testid="arrangement-notice"]')?.textContent ?? null);
  const errorText = () => page.evaluate(() => document.querySelector('[data-testid="arrangement-error"]')?.textContent ?? null);
  // `at` is a byte size (statSync): slice the bytes, not the decoded string (— and … are multi-byte).
  const logSince = (at) => fs.readFileSync(mainLog).subarray(at).toString('utf8');

  // ── (A) Play during the background prep ────────────────────────────────────────────────
  await write('Keys', 64); // stale → the composition watcher → the idle prep
  const prepStarted = await waitFor(lockHeld, 60_000);
  check('(A) a composition edit starts the background prep (it holds the engine)', prepStarted !== null, `${prepStarted} ms`);
  const atA = fs.statSync(mainLog).size;
  await page.evaluate(() => window.electronAPI.arrangement.play());
  const said = await waitFor(async () => /playback starts automatically/.test((await noticeText()) ?? ''), 5000);
  const notice = await noticeText();
  check('(A) the editor says what is happening, in plain words, at once', said !== null && /Preparing the arrangement's audio/.test(notice ?? ''), `${said} ms: ${notice}`);
  check('(A) …no error banner, never the raw refusal', (await errorText()) === null && !/render lock is held/.test(logSince(atA).split('\n').filter((l) => /Renderer|toast/i.test(l)).join('\n')), String(await errorText()));
  const started = await waitFor(async () => (await state())?.playing === true, 120_000, 250);
  check('(A) playback starts BY ITSELF once the prep releases', started !== null, `${started} ms after Play`);
  const cleared = await waitFor(async () => !/playback starts automatically/.test((await noticeText()) ?? ''), 5000);
  check('(A) …and the "Preparing…" sentence goes away', cleared !== null, String(await noticeText()));
  check('(A) the app log: queued, never "play failed"', /Play queued/.test(logSince(atA)) && !/play failed/.test(logSince(atA)), '');

  // ── (C) S-190: a prep never stops the playing arrangement ─────────────────────────────
  const atC = fs.statSync(mainLog).size;
  await write('Pad', 62); // stale stems while it plays
  const t0 = Date.now();
  let stillPlaying = true;
  while (Date.now() - t0 < 15_000) {
    const st = await state();
    if (st?.playing !== true) {
      stillPlaying = false;
      break;
    }
    await sleep(250);
  }
  check('(C) S-190: a composition edit while it plays does NOT stop the arrangement (15 s)', stillPlaying, stillPlaying ? 'kept playing' : 'STOPPED');
  check('(C) …the prep waited (no render lock taken while playing)', !/TransitionRenderLock\] ACQUIRE[^\n]*arrangement-prep/.test(logSince(atC)), '');
  await page.evaluate(() => window.electronAPI.arrangement.stop());
  const ranAfter = await waitFor(async () => /TransitionRenderLock\] ACQUIRE[^\n]*arrangement-prep/.test(logSince(atC)), 60_000, 500);
  check('(C) …and it runs after the stop', ranAfter !== null, `${ranAfter} ms after Stop`);
  await settle(300_000);

  // ── (B) Stop while a Play waits cancels it ─────────────────────────────────────────────
  await write('Lead', 70);
  const prep2 = await waitFor(lockHeld, 60_000);
  if (prep2 !== null) {
    await page.evaluate(() => window.electronAPI.arrangement.play());
    await waitFor(async () => /playback starts automatically/.test((await noticeText()) ?? ''), 5000);
    await page.evaluate(() => window.electronAPI.arrangement.stop());
    await waitFor(async () => !(await lockHeld()), 120_000, 250);
    await sleep(2000);
    const st = await state();
    check('(B) Stop while it waited: nothing starts after the prep releases', st?.playing === false, JSON.stringify({ playing: st?.playing }));
    check('(B) …and the sentence is gone', !/playback starts automatically/.test((await noticeText()) ?? ''), String(await noticeText()));
  } else {
    check('(B) a second prep started (for the cancel case)', false, 'no prep in 60 s');
  }
} catch (err) {
  check('the run completed', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint().split('\n');
  const changed = realAfter.filter((line, i) => line !== realBefore[i]).map((line) => line.split(' ').slice(2).join(' ') || line);
  const ours = changed.filter((f) => !/sas-music-engine\.db$|renderer-logs\.ndjson$/.test(f));
  check('the real profile is untouched (settings, configs, MCP file)', ours.length === 0, changed.length ? `changed: ${changed.join(', ')}` : 'nothing changed');
  fs.writeFileSync(`${S}/s176-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}
