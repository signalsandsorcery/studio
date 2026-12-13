// Live checks (isolated profile, the virtual device — see launch.mjs):
//   S-111 — agent play goes through the Play button's path: starting one deck stops the other
//           (dsl_play = LOOP-A, render_to_performance = LOOP-B), both ways.
//   S-130 — a stop sent while the engine's message thread is HELD (our own scene render, the
//           holder seen in boomfap) is never refused: answered at once {deferred, silenced}, and
//           the app's own deck_stop succeeds too.
// `node scripts/live-electron/play-stop.mjs` after a build (+ `npm run rebuild:electron`).
import * as fs from 'fs';
import { S, api, engineCall, log, realProfileFingerprint, sleep, teardown, waitJob } from './launch.mjs';
import { seeded } from './seed.mjs';

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
/** A render that HOLDS the engine's message thread for its whole length (no message-loop pumping). */
const holdingRender = (app, sceneDbId) =>
  engineCall(app, 'scene.renderOnly', { sceneId: sceneDbId, options: { loopBars: 16, bpm: 120, restorePluginState: true, initDelayMs: 500, pumpMessageLoop: false } }, 120_000);

/** Which decks play now (the engine's own view). */
async function playing(app) {
  const list = unwrap(await engineCall(app, 'deck.list'));
  const decks = Array.isArray(list?.decks) ? list.decks : [];
  const a = decks.find((d) => (d.deckId ?? d.id) === 'loop-a');
  const perf = unwrap(await engineCall(app, 'performanceDeck.getState'));
  return { loopA: a?.state?.isPlaying === true, loopB: perf?.isPlaying === true || perf?.playing === true, raw: { a: a?.state, perf } };
}

const realBefore = realProfileFingerprint();
let app;
try {
  const s = await seeded({ tracks: [['Lead', 'lead']], arrangement: false });
  app = s.app;
  const notes = [0, 4, 8, 12].map((b) => ({ pitch: 60 + b, startBeat: b, durationBeats: 3, velocity: 1 })); // near-silent
  log('notes:', (await api('midi_write_notes', { track: 'Lead', notes, bars: 4 }))?.data?.message ?? '');

  // ── S-111 ──────────────────────────────────────────────────────────────────
  const a1 = await api('dsl_play', {});
  log('dsl_play:', JSON.stringify(a1).slice(0, 200));
  await sleep(1500);
  const p1 = await playing(app);
  check('S-111 agent dsl_play starts LOOP-A', p1.loopA, JSON.stringify(p1.raw).slice(0, 200));

  const b1 = await waitJob(await api('render_to_performance', {}, 240_000), 240_000);
  log('render_to_performance:', JSON.stringify(b1).slice(0, 240));
  await sleep(1500);
  const p2 = await playing(app);
  check('S-111 agent render_to_performance plays LOOP-B', p2.loopB, JSON.stringify(p2.raw).slice(0, 200));
  check('S-111 …and LOOP-A stopped (one output: the other deck stops)', !p2.loopA, JSON.stringify(p2.raw).slice(0, 200));

  await api('dsl_play', {});
  await sleep(1500);
  const p3 = await playing(app);
  check('S-111 agent dsl_play again: LOOP-A plays, LOOP-B stopped', p3.loopA && !p3.loopB, JSON.stringify(p3.raw).slice(0, 200));

  // ── S-130 ──────────────────────────────────────────────────────────────────
  // Hold the message thread with a real render of the scene (16 bars: long enough to hold ≥ 200 ms),
  // then stop LOOP-A while it renders.
  // The scene by its DB uuid (the engine names scene folders by it — export_audio renders the same way).
  const sceneDbId = String(s.scene.name);
  const rendering = holdingRender(app, sceneDbId);
  await sleep(300);
  const t0 = Date.now();
  const stopRaw = await engineCall(app, 'deck.stop', { deckId: 'loop-a' }, 10_000);
  const stopMs = Date.now() - t0;
  log('raw deck.stop during the render:', JSON.stringify(stopRaw).slice(0, 300), `${stopMs} ms`);
  const sd = unwrap(stopRaw);
  check('S-130 a stop during a held message thread is answered (never refused)', stopRaw?.ok !== false && sd?.success !== false, JSON.stringify(stopRaw).slice(0, 200));
  check('S-130 …answered DEFERRED at once, the output silenced', sd?.deferred === true && sd?.silenced === true && stopMs < 2000, `deferred=${sd?.deferred} silenced=${sd?.silenced} heldBy=${sd?.heldBy} stall=${sd?.messageThreadStallMs} in ${stopMs} ms`);
  const rendered = await rendering;
  log('render:', JSON.stringify(rendered).slice(0, 200));
  check('S-130 setup: the holding render really ran', rendered?.ok !== false && !rendered?.errorMessage && Number(rendered?.durationSeconds) > 0, JSON.stringify(rendered).slice(0, 160));
  await sleep(800);
  const p4 = await playing(app);
  check('S-130 …and once the render released the thread, LOOP-A is stopped', !p4.loopA, JSON.stringify(p4.raw).slice(0, 200));

  // The app's own stop path during a hold (S-130 app half: retried while busy, never an error).
  await api('dsl_play', {});
  await sleep(1200);
  const rendering2 = holdingRender(app, sceneDbId);
  await sleep(300);
  const appStop = await api('deck_stop', { deckId: 'loop-a' }, 60_000);
  log('app deck_stop during the render:', JSON.stringify(appStop).slice(0, 240));
  check('S-130 the app\'s deck_stop during a hold succeeds (no "Engine busy" error)', appStop?.success === true && (appStop?.data?.success ?? true) !== false, JSON.stringify(appStop).slice(0, 200));
  await rendering2;
  await sleep(800);
  check('S-130 …and LOOP-A ends stopped', !(await playing(app)).loopA);
} catch (err) {
  check('the run finished', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint();
  check('the real profile was not touched', JSON.stringify(realBefore) === JSON.stringify(realAfter));
  fs.writeFileSync(`${S}/play-stop-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length > 0 ? 1 : 0);
}
