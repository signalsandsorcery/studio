// S-179 repro (isolated profile, the virtual device — see launch.mjs). yapyap: a soloed arranger row
// "displays a waveform but I hear nothing" (frozen drum rows, a Serum bass). A synthetic project of
// the same SHAPE, no user data:
//   - drums (Kick / Snare / Hat, Surge-backed) on the drum panel's bus, Snare + Hat FROZEN;
//   - a Bass on the bass panel's bus with a Duck (kick → bass sidechain);
//   - a sandboxed FX on both buses (Surge XT Effects, the default sandbox);
//   - an arrangement of four sections where the Snare ENTERS at bar 3 of section 2 (an exact-edge
//     companion), and a Pad (unbussed control).
// Then, while the arrangement plays: plain playback (every row audible?), and S on each row in turn
// (the soloed row audible, every other silent?), composer solo too. Every arranger track's level is
// read from the engine (arrangement.getLevels, companions folded into their row), and the app's
// S-179 "M/S live" / "M/S check" lines are collected from the main log.
// `node scripts/live-electron/s179-solo-repro.mjs` after a build (+ an Electron better-sqlite3).
import { execSync } from 'child_process';
import * as fs from 'fs';
import { HOME, S, api, engineCall, log, realProfileFingerprint, sleep, teardown, waitJob } from './launch.mjs';
import { seeded } from './seed.mjs';

const FX_NAME = process.env.LIVE_BUS_FX ?? 'Surge XT Effects';
const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const inner = (r) => r?.data ?? r;
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
const SILENT_DB = -80;
const AUDIBLE_DB = -60;
const ROWS = ['Kick', 'Snare', 'Hat', 'Bass', 'Pad'];

const realBefore = realProfileFingerprint().split('\n');
let app;
const mainLog = `${S}/s179-main.log`;
fs.writeFileSync(mainLog, '');
try {
  const s = await seeded({ tracks: [['Kick', 'kicks'], ['Snare', 'snares'], ['Hat', 'hats'], ['Bass', 'bass'], ['Pad', 'pads']], arrangement: false });
  app = s.app;
  const page = s.page;
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', (d) => fs.appendFileSync(mainLog, d));
  const sceneId = s.scene.name; // the DB uuid (scene_get_all's `name`)

  // ── Content ──────────────────────────────────────────────────────────────
  const beats = (every, from = 0) => Array.from({ length: Math.floor((16 - from) / every) }, (_, i) => from + i * every);
  const parts = {
    Kick: beats(1).map((b) => ({ pitch: 36, startBeat: b, durationBeats: 0.25, velocity: 110 })),
    Snare: beats(2, 1).map((b) => ({ pitch: 38, startBeat: b, durationBeats: 0.25, velocity: 110 })),
    Hat: beats(0.5).map((b) => ({ pitch: 42, startBeat: b, durationBeats: 0.125, velocity: 90 })),
    Bass: [0, 4, 8, 12].map((b) => ({ pitch: 36, startBeat: b, durationBeats: 4, velocity: 110 })),
    Pad: [0, 4, 8, 12].map((b) => ({ pitch: 60, startBeat: b, durationBeats: 4, velocity: 90 })),
  };
  for (const [track, notes] of Object.entries(parts)) {
    let wrote = null;
    for (let i = 0; i < 30 && !wrote; i++) {
      const r = await api('midi_write_notes', { track, notes, bars: 4 });
      if (r?.success && inner(r)?.success !== false) wrote = inner(r)?.message ?? 'ok';
      else await sleep(1000);
    }
    check(`setup: notes on ${track}`, !!wrote, String(wrote));
  }

  // ── Buses, FX, Duck ──────────────────────────────────────────────────────
  const scratchDb = `${HOME}/Library/Application Support/signals-and-sorcery/sas-music-engine.db`;
  const sql = (q) => execSync(`sqlite3 "file:${scratchDb}?mode=ro" "${q}"`, { encoding: 'utf8' }).trim();
  const panelOf = (name) => sql(`SELECT plugin_id FROM tracks WHERE scene_id = '${sceneId}' AND display_name = '${name}' LIMIT 1`);
  const drumPanel = panelOf('Kick');
  const bassPanel = panelOf('Bass');
  log(`panels: drums=${drumPanel} bass=${bassPanel} pad=${panelOf('Pad')}`);
  for (const panel of [...new Set([drumPanel, bassPanel])].filter(Boolean)) {
    const added = await api('dsl_bus_set_fx', { panel, action: 'add', fx: FX_NAME }, 900_000);
    check(`setup: "${FX_NAME}" on the ${panel} bus`, added?.success === true && inner(added)?.success !== false, JSON.stringify(added).slice(0, 200));
  }
  const duck = await api('dsl_bus_sidechain', { panel: bassPanel, amount: 0.6 });
  check('setup: a Duck on the bass bus', duck?.success === true && inner(duck)?.success !== false, JSON.stringify(inner(duck)?.changes ?? duck).slice(0, 200));

  // ── Freeze two drums (yapyap's drum rows are frozen) ─────────────────────
  for (const track of ['Snare', 'Hat']) {
    const frozen = await waitJob(await api('track_freeze', { track }, 300_000), 300_000);
    check(`setup: ${track} frozen`, frozen?.success === true, JSON.stringify(frozen).slice(0, 200));
  }

  // ── Arrangement: four sections; the Snare enters at bar 3 of section 2 (an entry edge) ──
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  if (!entered?.ok) throw new Error(`enterMode failed: ${JSON.stringify(entered).slice(0, 300)}`);
  for (let i = 0; i < 3; i++) log('duplicate:', inner(await api('arrangement_duplicate_instance', { index: 0, linked: false }))?.message ?? '');
  const entry = await api('arrangement_set_layer', { index: 1, track: 'Snare', fromBar: 3 });
  log('snare entry:', inner(entry)?.message ?? JSON.stringify(entry).slice(0, 200));
  const view = async () => unwrap(await page.evaluate(() => window.electronAPI.arrangement.getView()));
  let v = null;
  for (let i = 0; i < 900; i++) {
    v = await view();
    if (v?.built && v?.stemCounts?.upToDate && !v?.stemCounts?.busy) break;
    await sleep(1000);
  }
  check('setup: built, stems fresh', !!(v?.built && v?.stemCounts?.upToDate), JSON.stringify(v?.stemCounts ?? null));
  const idOf = Object.fromEntries((v?.catalog?.tracks ?? []).map((t) => [t.name, String(t.id)]));
  const state = unwrap(await engineCall(app, 'arrangement.getState', {}));
  const keys = (state?.tracks ?? []).map((t) => t.trackKey);
  log('engine tracks:', JSON.stringify((state?.tracks ?? []).map((t) => `${t.trackKey}${t.busKey ? ` → ${t.busKey}` : ''} clips=${t.clips}${t.missingStem ? ' MISSING' : ''}`)));
  log('engine buses:', JSON.stringify((state?.buses ?? []).map((b) => `${b.busKey} fx=[${(b.fx ?? []).map((f) => `${f.name}:${f.hosting}`).join(',')}] duck=${b.duck}`)));
  // Exact edges ride the layer's own track (edge renders); only treatments add a "#treatments" companion.
  log('companions:', keys.filter((k) => k.includes('#')).join(', ') || 'none');
  const sandboxed = (state?.buses ?? []).flatMap((b) => b.fx ?? []).filter((f) => f.hosting === 'sandbox').length;
  log(`bus FX sandboxed: ${sandboxed}`);
  const keysOf = (name) => keys.filter((k) => k.split('|')[1]?.split('#')[0] === idOf[name]);

  const levels = async () => {
    const l = unwrap(await engineCall(app, 'arrangement.getLevels', {}));
    const out = {};
    for (const name of ROWS) {
      let max = -120;
      for (const key of keysOf(name)) {
        const t = l?.tracks?.[key];
        if (t) max = Math.max(max, t.leftDb ?? -120, t.rightDb ?? -120);
      }
      out[name] = max;
    }
    out.master = l?.master ? Math.max(l.master.leftDb ?? -120, l.master.rightDb ?? -120) : -120;
    return out;
  };
  const peak = async (ms) => {
    const max = {};
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const l = await levels();
      for (const [k, db] of Object.entries(l)) max[k] = Math.max(max[k] ?? -120, db);
      await sleep(25);
    }
    return max;
  };
  const fmt = (m) => Object.entries(m).map(([k, db]) => `${k} ${db.toFixed(1)}`).join(', ');
  const logAt = () => fs.statSync(mainLog).size;
  const logSince = (at) => fs.readFileSync(mainLog, 'utf8').slice(at).split('\n').filter((l) => /M\/S (live|check)|setTrackMix .* muted=/.test(l));

  // ── Play: all rows ───────────────────────────────────────────────────────
  const played = await page.evaluate(() => window.electronAPI.arrangement.play());
  check('play: the arrangement plays', played?.ok !== false, JSON.stringify(played).slice(0, 200));
  await sleep(2000);
  const all = await peak(4000); // across the snare's entry too
  check('(1) plain playback: every row audible (no solo)', ROWS.every((n) => all[n] > AUDIBLE_DB), fmt(all));

  // ── (2) S on each row (the arranger's own button) ───────────────────────
  for (const name of ['Snare', 'Hat', 'Kick', 'Bass']) {
    const at = logAt();
    await page.getByRole('button', { name: `Solo ${name}` }).click();
    await sleep(800);
    const m = await peak(3000);
    const others = ROWS.filter((n) => n !== name);
    check(`(2) S ${name}: ${name} audible, the others silent`, m[name] > AUDIBLE_DB && others.every((n) => m[n] <= SILENT_DB), fmt(m));
    for (const line of logSince(at)) log(`   log: ${line.slice(0, 400)}`);
    await page.getByRole('button', { name: `Solo ${name}` }).click();
    await sleep(800);
  }
  const after = await peak(2500);
  check('(2) …all S off: every row audible again', ROWS.every((n) => after[n] > AUDIBLE_DB), fmt(after));

  // ── (3) composer solo on a frozen drum ───────────────────────────────────
  const at3 = logAt();
  const solo = await page.evaluate((id) => window.electronAPI.trackControl.setSolo({ trackId: id, solo: true }), idOf.Snare);
  log('composer solo:', JSON.stringify(solo));
  await sleep(1200);
  const m3 = await peak(3000);
  check('(3) composer S Snare (frozen): Snare audible, the scene\'s others silent', m3.Snare > AUDIBLE_DB && ['Kick', 'Hat', 'Bass', 'Pad'].every((n) => m3[n] <= SILENT_DB), fmt(m3));
  for (const line of logSince(at3)) log(`   log: ${line.slice(0, 400)}`);
  await page.evaluate((id) => window.electronAPI.trackControl.setSolo({ trackId: id, solo: false }), idOf.Snare);
  await page.evaluate(() => window.electronAPI.arrangement.stop());

  // ── (4) S-184 evidence: does a stop / clear reopen the composition gate? ─────────────────────
  const gate = async () => unwrap(await engineCall(app, 'arrangement.getState', {}))?.compositionGate ?? null;
  await sleep(500);
  const afterStop = await gate();
  log('compositionGate after arrangement.stop:', JSON.stringify(afterStop));
  await engineCall(app, 'arrangement.clear', {});
  const afterClear = await gate();
  log('compositionGate after arrangement.clear:', JSON.stringify(afterClear));
  await engineCall(app, 'transport.play', {});
  await sleep(300);
  await engineCall(app, 'transport.stop', {});
  const afterCompPlay = await gate();
  log('compositionGate after a composition transport.play + stop:', JSON.stringify(afterCompPlay));
  check('(4) S-184 evidence recorded (gate after stop / clear / composition play)', afterStop !== null, `stop ${JSON.stringify(afterStop)} · clear ${JSON.stringify(afterClear)} · comp play ${JSON.stringify(afterCompPlay)}`);
} catch (err) {
  check('the run completed', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint().split('\n');
  const changed = realAfter.filter((line, i) => line !== realBefore[i]).map((line) => line.split(' ').slice(2).join(' ') || line);
  const ours = changed.filter((f) => !/sas-music-engine\.db$|renderer-logs\.ndjson$/.test(f));
  check('the real profile is untouched (settings, configs, MCP file)', ours.length === 0, changed.length ? `changed: ${changed.join(', ')}` : 'nothing changed');
  fs.writeFileSync(`${S}/s179-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}
