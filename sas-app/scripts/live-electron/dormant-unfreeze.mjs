// S-150 live check (isolated profile, the virtual device — see launch.mjs): after a DORMANT load
// (engine L1: a frozen track's plugins load only when needed; S-140 sends `dormantTracks`), the
// user unfreezes a frozen Kontakt track and presses Play at once. Is the first audio complete?
//
// Three runs on ONE frozen Kontakt track, each from a fresh reopen of the saved project
// (binding.launchProject — the app's real load path):
//   dormant      — unfreeze, then Play at once; meter the track for 30 s.
//   full         — the same with dormant loads OFF (SAS_DORMANT_FROZEN=0 in the main process).
//   play-during  — dormant; Play pressed ~300 ms INTO the unfreeze: refused, queued or fine?
// References: the live Kontakt track's steady level (before freezing) and the frozen stem's.
// Every toast the main process sends is captured (none may be an error).
//
//   LIVE_ENGINE_BINARY=<engine build>   run an unstaged engine (see launch.mjs)
//   S150_KONTAKT_STATE=<json>           the Kontakt node: { identifier?, state (base64), host? } — scratch only
// `node scripts/live-electron/dormant-unfreeze.mjs` after a build (+ `npm run rebuild:electron`).
import { execSync } from 'child_process';
import * as fs from 'fs';
import { HOME, S, api, engineBinaries, engineCall, engineEvents, jobCompleted, log, realProfileFingerprint, sleep, teardown, waitJob } from './launch.mjs';
import { seeded } from './seed.mjs';

const STATE_FILE = process.env.S150_KONTAKT_STATE;
if (!STATE_FILE) throw new Error('S150_KONTAKT_STATE=<json> is required (the Kontakt node: identifier, state base64, host)');
const kontaktNode = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
const kontaktState = kontaktNode.state ?? kontaktNode.rawState ?? kontaktNode.raw;
if (typeof kontaktState !== 'string' || !kontaktState) throw new Error(`${STATE_FILE}: no base64 "state"`);
const KONTAKT = process.env.S150_KONTAKT_NAME ?? 'Kontakt 8';
const TRACK = 'Keys';

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
const db = () => `${HOME}/Library/Application Support/signals-and-sorcery/sas-music-engine.db`;
const sql = (q) => execSync(`sqlite3 "file:${db()}?mode=ro" "${q}"`, { encoding: 'utf8' }).trim();
const engineTrackId = () => sql(`SELECT engine_track_id FROM tracks WHERE display_name = '${TRACK}' ORDER BY created_at DESC LIMIT 1`);
const pluginsOf = async (app, trackId) => {
  const r = unwrap(await engineCall(app, 'plugin.list', { trackId }));
  return Array.isArray(r) ? r : r?.plugins ?? [];
};

/** The track's meter every `everyMs` for `ms`: [{ t (ms from t0), db (max of L/R RMS), peak, replyMs }]. */
async function meter(app, trackId, t0, ms, everyMs = 25) {
  const out = [];
  while (Date.now() - t0 < ms) {
    const asked = Date.now();
    const r = unwrap(await engineCall(app, 'audio.getMeterLevel', { trackId }, 10_000));
    const at = Date.now();
    if (r && typeof r.rmsLeft === 'number') {
      out.push({ t: at - t0, db: Math.max(r.rmsLeft, r.rmsRight), peak: Math.max(r.peakLeft, r.peakRight), replyMs: at - asked });
    } else {
      out.push({ t: at - t0, db: null, peak: null, replyMs: at - asked, error: r?.error ?? 'no reply' });
    }
    await sleep(Math.max(0, everyMs - (Date.now() - asked)));
  }
  return out;
}
/** The loudest RMS per bucket: [{ from, to, db }]; a bucket with no reading is null (the engine didn't answer). */
function buckets(samples, from, to, size) {
  const out = [];
  for (let a = from; a < to; a += size) {
    const inB = samples.filter((s) => s.t >= a && s.t < a + size && typeof s.db === 'number');
    out.push({ from: a, to: a + size, db: inB.length ? Math.max(...inB.map((s) => s.db)) : null });
  }
  return out;
}
const fmt = (b) => b.map((x) => `${(x.from / 1000).toFixed(1)}s:${x.db === null ? '—' : x.db.toFixed(1)}`).join(' ');
/** Median RMS over a steady stretch (dB). */
const steady = (samples, from, to) => {
  const v = samples.filter((s) => s.t >= from && s.t < to && typeof s.db === 'number').map((s) => s.db).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
};

async function playFor(app, trackId, ms) {
  await api('dsl_play', {});
  const t0 = Date.now();
  const m = await meter(app, trackId, t0, ms);
  await api('deck_stop', { deckId: 'loop-a' });
  await sleep(800);
  return m;
}

/** Install a recorder of every toast the main process sends (and anything named like an error). */
async function captureToasts(app) {
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w || globalThis.__s150Toasts) return;
    globalThis.__s150Toasts = [];
    const send = w.webContents.send.bind(w.webContents);
    w.webContents.send = (channel, ...args) => {
      if (/toast|error|busy/i.test(channel)) globalThis.__s150Toasts.push({ t: Date.now(), channel, payload: args[0] });
      return send(channel, ...args);
    };
  });
}
const toastsSince = async (app, t) => (await app.evaluate(() => globalThis.__s150Toasts ?? [])).filter((x) => x.t >= t);

/** Freeze (or re-freeze) the track, save, and reopen through the app's load path. `dormant` sets the kill switch. */
async function frozenReopen(app, page, dormant) {
  const frozen = await waitJob(await api('track_freeze', { track: TRACK }, 600_000), 600_000);
  if (!jobCompleted(frozen)) throw new Error(`track_freeze: ${JSON.stringify(frozen).slice(0, 300)}`);
  const before = await pluginsOf(app, engineTrackId());
  log(`frozen: ${before.map((p) => `${p.index}:${p.name}${p.enabled === false ? ' (off)' : ''}`).join(', ')} · active freeze rows ${sql('SELECT COUNT(*) FROM track_freezes WHERE is_active = 1')}`);
  if (before.find((p) => p.name === KONTAKT)?.enabled !== false) throw new Error('the freeze did not disable the Kontakt chain');
  // The ENGINE edit (the bound .sasproj that launchProject loads) — written by the app's debounced
  // auto-save; save it now, as that save does. (project_save writes the .sas DOCUMENT, not this.)
  const editFile = `${HOME}/fixture.sasproj`;
  const mtime = fs.existsSync(editFile) ? fs.statSync(editFile).mtimeMs : 0;
  const saved = await engineCall(app, 'project.save', {}, 120_000);
  if (saved?.ok === false) throw new Error(`project.save: ${saved.error}`);
  if (!(fs.existsSync(editFile) && fs.statSync(editFile).mtimeMs > mtime)) throw new Error(`project.save did not rewrite ${editFile}`);
  await app.evaluate((_e, on) => {
    if (on) delete process.env.SAS_DORMANT_FROZEN;
    else process.env.SAS_DORMANT_FROZEN = '0';
  }, dormant);
  const t = Date.now();
  const opened = await page.evaluate(() => window.electronAPI.binding.launchProject());
  if (!opened?.success) throw new Error(`launchProject: ${JSON.stringify(opened).slice(0, 300)}`);
  log(`reopened (${dormant ? 'dormant' : 'full'}) in ${Date.now() - t} ms`);
  await sleep(3000);
  const trackId = engineTrackId();
  const chain = await pluginsOf(app, trackId);
  const k = chain.find((p) => p.name === KONTAKT);
  log(`after reopen: ${chain.map((p) => `${p.index}:${p.name}${p.dormant ? ' (dormant)' : ''}${p.enabled === false ? ' (off)' : ''}`).join(', ')}`);
  return { trackId, kontaktDormant: k?.dormant === true };
}

/** Unfreeze, then Play `playAfterMs` later (0 = at once); meter 30 s from the unfreeze. */
async function unfreezeAndPlay(app, trackId, playAfterMs, label) {
  const ev = engineEvents();
  const t0 = Date.now();
  const unfreezeStarted = api('track_unfreeze', { track: TRACK }, 600_000).then((r) => ({ r, t: Date.now() - t0 }));
  const meterRun = meter(app, trackId, t0, 30_000);
  if (playAfterMs > 0) await sleep(playAfterMs);
  const playAsked = Date.now() - t0;
  const play = await api('dsl_play', {}, 60_000);
  const playAnswered = Date.now() - t0;
  const started = await unfreezeStarted;
  const done = await waitJob(started.r, 600_000);
  const doneAt = Date.now() - t0;
  const samples = await meterRun;
  ev.close();
  await api('deck_stop', { deckId: 'loop-a' });
  await sleep(800);
  const materialized = ev.events.filter((e) => e.name === 'trackChainMaterialized').map((e) => e.t - t0);
  log(`[${label}] unfreeze job answered at ${started.t} ms, completed at ${doneAt} ms (${done?.data?.changes?.status}); trackChainMaterialized at ${JSON.stringify(materialized)} ms`);
  log(`[${label}] Play asked at ${playAsked} ms, answered at ${playAnswered} ms: ${JSON.stringify(play).slice(0, 240)}`);
  const slow = samples.filter((s) => s.replyMs > 250);
  log(`[${label}] meter replies: ${samples.length}, slower than 250 ms: ${slow.length}${slow.length ? ` (worst ${Math.max(...slow.map((s) => s.replyMs))} ms at ${slow[0].t} ms)` : ''}`);
  log(`[${label}] 0–5 s (100 ms buckets, dB RMS): ${fmt(buckets(samples, 0, 5000, 100))}`);
  log(`[${label}] 5–30 s (1 s buckets): ${fmt(buckets(samples, 5000, 30_000, 1000))}`);
  return { samples, play, playAsked, playAnswered, done, doneAt, materialized, unfreezeAnsweredAt: started.t };
}

/**
 * The audible story of one run (readings the engine didn't answer are skipped): the LONGEST silent
 * stretch (≤ −60 dB) after Play was asked — the time the user hears nothing with the deck running —
 * and the first reading at the live level (−1 dB) after it.
 */
function gapOf(samples, refDb, fromMs) {
  const read = samples.filter((x) => typeof x.db === 'number' && x.t >= fromMs);
  let best = { silentAt: null, onsetAt: null, gapMs: 0 };
  let runStart = null;
  for (const x of read) {
    if (x.db <= -60) {
      if (runStart === null) runStart = x.t;
    } else if (runStart !== null) {
      if (x.t - runStart > best.gapMs) best = { silentAt: runStart, onsetAt: x.t, gapMs: x.t - runStart };
      runStart = null;
    }
  }
  const after = best.onsetAt ?? fromMs;
  const fullAt = read.find((x) => x.t >= after && x.db >= refDb - 1)?.t ?? null;
  return { ...best, fullAt };
}

const realBefore = realProfileFingerprint();
let app;
try {
  const s = await seeded({ tracks: [], arrangement: false });
  app = s.app;
  const page = s.page;
  const engines = engineBinaries(app);
  log('engine build(s):', JSON.stringify(engines));
  await captureToasts(app);

  // Kontakt as the track's RECORDED instrument — the way a panel does it (the synth panel's host:
  // createTrack with instrumentPluginId), so the app's DB knows it (tracks.instrument_plugin_id).
  // A raw engine swap behind the app's back does not survive its freeze / load paths.
  const scanned = unwrap(await engineCall(app, 'plugin.scan', {}, 900_000));
  const list = Array.isArray(scanned) ? scanned : scanned?.plugins ?? [];
  // By the node's identifier first (the seed computes it), else by name.
  const byId = kontaktNode.identifier ? list.find((p) => p.identifier === kontaktNode.identifier || p.pluginId === kontaktNode.identifier) : undefined;
  const k = byId ?? list.find((p) => String(p.name ?? '') === KONTAKT);
  if (!k) throw new Error(`"${KONTAKT}" not in the scan`);
  log(`Kontakt in the scan: pluginId ${k.pluginId} identifier ${k.identifier} · the seed's identifier ${kontaktNode.identifier} → ${byId ? 'MATCHED' : 'matched by name only'}`);
  const sceneDbId = sql('SELECT id FROM loop_sections ORDER BY created_at LIMIT 1');
  const created = await page.evaluate(
    ([pid, opts, scene]) => window.electronAPI.pluginHost.invoke(pid, 'createTrack', [opts], scene),
    ['@signalsandsorcery/synth-generator', { name: TRACK, role: 'keys', loadSynth: true, instrumentPluginId: k.pluginId }, sceneDbId]
  );
  log('createTrack (synth panel):', JSON.stringify(created).slice(0, 240));
  await sleep(1500);
  const recorded = sql(`SELECT instrument_plugin_id FROM tracks WHERE display_name = '${TRACK}' ORDER BY created_at DESC LIMIT 1`);
  check('setup: the app records Kontakt as the track\'s instrument', recorded === k.pluginId, recorded);
  let trackId = engineTrackId();

  // A chord on every bar, held 3.5 of 4 beats: the level is near-steady wherever it is read.
  const notes = [0, 1, 2, 3].flatMap((bar) => [60, 64, 67].map((pitch) => ({ pitch, startBeat: bar * 4, durationBeats: 3.5, velocity: 100 })));
  log('notes:', unwrap(await api('midi_write_notes', { track: TRACK, notes, bars: 4 }))?.message ?? '');

  // The cleared state on the Kontakt instance (the app re-captures it into the DB on save).
  const kIndex = (await pluginsOf(app, trackId)).find((p) => p.name === KONTAKT)?.index ?? 0;
  const set = await engineCall(app, 'plugin.setRawState', { trackId, pluginIndex: kIndex, state: kontaktState, ...(kontaktNode.host ? { host: kontaktNode.host } : {}) }, 120_000);
  check('setup: Kontakt takes the cleared state', set?.ok !== false, JSON.stringify(set).slice(0, 160));
  log('chain:', (await pluginsOf(app, trackId)).map((p) => `${p.index}:${p.name}`).join(', '));
  await sleep(15_000); // Kontakt loads its library samples in the background

  // References: the LIVE Kontakt track (well settled), then its frozen stem.
  const live = await playFor(app, trackId, 12_000);
  const liveDb = steady(live, 4000, 12_000);
  log(`live Kontakt (settled): ${fmt(buckets(live, 0, 12_000, 1000))} → steady ${liveDb?.toFixed(1)} dB`);
  check('setup: the live Kontakt track sounds', liveDb !== null && liveDb > -60, `${liveDb?.toFixed(1)} dB`);

  // ── run 1: dormant reopen → unfreeze → Play at once ──────────────────────────
  let reopened = await frozenReopen(app, page, true);
  trackId = reopened.trackId;
  const stem = await playFor(app, trackId, 6000);
  const stemDb = steady(stem, 1000, 6000);
  log(`frozen stem: ${fmt(buckets(stem, 0, 6000, 1000))} → steady ${stemDb?.toFixed(1)} dB`);
  check('dormant: Kontakt is dormant after the reopen (S-140 sent dormantTracks)', reopened.kontaktDormant);
  let t = Date.now();
  const dormant = await unfreezeAndPlay(app, trackId, 0, 'dormant');
  const dormantGap = gapOf(dormant.samples, liveDb, dormant.playAsked);
  check('dormant: the unfreeze completes', jobCompleted(dormant.done), JSON.stringify(dormant.done).slice(0, 160));
  check('dormant: Play at once is answered without an error', dormant.play?.success === true, JSON.stringify(dormant.play).slice(0, 160));
  log(`[dormant] longest silence ${dormantGap.silentAt}–${dormantGap.onsetAt} ms (${dormantGap.gapMs} ms), live level (−1 dB) at ${dormantGap.fullAt} ms`);
  check('dormant: no error toasts', (await toastsSince(app, t)).every((x) => x.payload?.type !== 'error'), JSON.stringify(await toastsSince(app, t)).slice(0, 300));

  // ── run 2: the same, loaded in FULL (SAS_DORMANT_FROZEN=0) ───────────────────
  reopened = await frozenReopen(app, page, false);
  trackId = reopened.trackId;
  check('full: Kontakt is NOT dormant with the kill switch on', !reopened.kontaktDormant);
  t = Date.now();
  const full = await unfreezeAndPlay(app, trackId, 0, 'full');
  const fullGap = gapOf(full.samples, liveDb, full.playAsked);
  check('full: the unfreeze completes', jobCompleted(full.done), JSON.stringify(full.done).slice(0, 160));
  log(`[full] longest silence ${fullGap.silentAt}–${fullGap.onsetAt} ms (${fullGap.gapMs} ms), live level (−1 dB) at ${fullGap.fullAt} ms`);
  check('full: no error toasts', (await toastsSince(app, t)).every((x) => x.payload?.type !== 'error'), JSON.stringify(await toastsSince(app, t)).slice(0, 300));

  // ── run 3: dormant; Play pressed DURING the unfreeze ─────────────────────────
  reopened = await frozenReopen(app, page, true);
  trackId = reopened.trackId;
  t = Date.now();
  const during = await unfreezeAndPlay(app, trackId, 300, 'play-during');
  const duringGap = gapOf(during.samples, liveDb, during.playAsked);
  log(`[play-during] longest silence ${duringGap.silentAt}–${duringGap.onsetAt} ms (${duringGap.gapMs} ms), live level (−1 dB) at ${duringGap.fullAt} ms`);
  check('play-during: Play is not refused (answered, success)', during.play?.success === true, JSON.stringify(during.play).slice(0, 200));
  const duringToasts = await toastsSince(app, t);
  log('[play-during] toasts:', JSON.stringify(duringToasts).slice(0, 500));
  check('play-during: no error toasts', duringToasts.every((x) => x.payload?.type !== 'error'), JSON.stringify(duringToasts).slice(0, 300));

  fs.writeFileSync(`${S}/dormant-unfreeze-meters.json`, JSON.stringify({ liveDb, stemDb, live, stem, dormant, full, during }, null, 1));
} catch (err) {
  check('the run finished', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint();
  check('the real profile was not touched', JSON.stringify(realBefore) === JSON.stringify(realAfter));
  fs.writeFileSync(`${S}/dormant-unfreeze-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length > 0 ? 1 : 0);
}
