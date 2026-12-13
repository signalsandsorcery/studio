// S-178 live check (isolated profile, the virtual device — see launch.mjs). Steve (D-074): "looping
// markers on the ruler. let just have it loop by default". On a real engine:
//   (1) the arrangement loops by DEFAULT — the whole arrangement (the engine's loop range = all of
//       it), the ruler's loop toggle on;
//   (2) playback started near the end WRAPS to the start and keeps playing;
//   (3) a section loop via the agent tool → the engine loops exactly that section;
//   (4) the ruler toggle (the user's click) turns looping off → playback runs out at the end;
//   (5) it is saved (the desktop view state, migration 094);
//   (6) a Mix export with the loop on still renders the WHOLE arrangement.
// `node scripts/live-electron/s178-ruler-loop.mjs` after a build (+ an Electron better-sqlite3).
import { execSync } from 'child_process';
import * as fs from 'fs';
import { HOME, S, api, engineCall, jobCompleted, log, realProfileFingerprint, sleep, teardown, waitJob } from './launch.mjs';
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
try {
  const s = await seeded({ tracks: [['Lead', 'lead'], ['Pad', 'pads']], arrangement: false });
  app = s.app;
  const page = s.page;
  for (const [track, pitch] of [['Lead', 72], ['Pad', 60]]) {
    const notes = [0, 4, 8, 12].map((b) => ({ pitch, startBeat: b, durationBeats: 4, velocity: 90 }));
    for (let i = 0; i < 30; i++) {
      const r = await api('midi_write_notes', { track, notes, bars: 4 });
      if (r?.success && inner(r)?.success !== false) break;
      await sleep(1000);
    }
  }
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  if (!entered?.ok) throw new Error(`enterMode failed: ${JSON.stringify(entered).slice(0, 300)}`);
  for (let i = 0; i < 3; i++) await api('arrangement_duplicate_instance', { index: 0, linked: false });
  const view = async () => unwrap(await page.evaluate(() => window.electronAPI.arrangement.getView()));
  let v = null;
  for (let i = 0; i < 600; i++) {
    v = await view();
    if (v?.built && v?.stemCounts?.upToDate && !v?.stemCounts?.busy) break;
    await sleep(1000);
  }
  check('setup: built, stems fresh', !!(v?.built && v?.stemCounts?.upToDate), JSON.stringify(v?.stemCounts ?? null));
  const state = async () => unwrap(await engineCall(app, 'arrangement.getState', {}));
  const position = async () => unwrap(await engineCall(app, 'arrangement.getPosition', {}));

  // (1) The default: the whole arrangement, looping.
  let st = await state();
  check('(1) the view: a ruler loop over the whole arrangement, on', !!v?.loop && v.loop.startBeat === 0 && v.loop.enabled === true && v.loop.endBeat > 0, JSON.stringify(v?.loop));
  check('(1) the engine loops all of it', !!st?.loopRange && st.loopRange.startFrame === 0 && st.loopRange.endFrame === st.lengthFrames, JSON.stringify({ loopRange: st?.loopRange, lengthFrames: st?.lengthFrames }));
  // No page reload: it re-creates the composition's clips → stale stems → a background prep, whose
  // render lock stops arrangement playback. The pane is already in arrange mode (mode-changed).
  const toggle = page.locator('[data-sas-part="loop-toggle"]');
  await toggle.waitFor({ timeout: 20_000 }).catch(() => undefined);
  check('(1) the ruler shows the loop toggle, pressed', (await toggle.getAttribute('aria-pressed').catch(() => null)) === 'true');

  // (2) Played from near the end, it wraps and keeps playing.
  const length = st?.lengthSeconds ?? 0;
  await page.evaluate((from) => window.electronAPI.arrangement.play(from), Math.max(0, length - 1.5));
  await sleep(4000);
  const p2 = await position();
  st = await state();
  check('(2) near the end → wrapped to the start, still playing', st?.playing === true && (p2?.positionSeconds ?? 99) < 3, `position ${p2?.positionSeconds?.toFixed?.(2)} s of ${length.toFixed(2)}`);

  // (3) A section loop via the agent tool.
  const set = await api('arrangement_set_loop', { index: 1 });
  const loop3 = inner(set)?.changes?.loop;
  st = await state();
  const fpb = (st?.lengthFrames ?? 0) / (v?.loop?.endBeat || 1);
  const expected = loop3 ? { startFrame: Math.round(loop3.startBeat * fpb), endFrame: Math.round(loop3.endBeat * fpb) } : null;
  check('(3) arrangement_set_loop index=1 → the engine loops that section', !!expected && Math.abs(st?.loopRange?.startFrame - expected.startFrame) <= 2 && Math.abs(st?.loopRange?.endFrame - expected.endFrame) <= 2, JSON.stringify({ tool: loop3, engine: st?.loopRange }));
  await sleep(1000); // the engine moves a playhead that sat outside the new range into it
  const samples = [];
  for (let i = 0; i < 12; i++) {
    samples.push((await position())?.positionSeconds ?? -1);
    await sleep(500);
  }
  const lo = (st?.loopRange?.startFrame ?? 0) / (st?.lengthFrames || 1) * length - 0.05;
  const hi = (st?.loopRange?.endFrame ?? 0) / (st?.lengthFrames || 1) * length + 0.05;
  check('(3) …and playback stays inside it', samples.every((t) => t >= lo && t <= hi), `${samples.map((t) => t.toFixed(1)).join(' ')} within [${lo.toFixed(1)}, ${hi.toFixed(1)}]`);

  // (4) The ruler toggle (the user's click) → off; the end is the end again.
  await page.locator('[data-sas-part="loop-toggle"]').click();
  await sleep(800);
  st = await state();
  check('(4) the toggle turns looping off (the engine has no loop range)', !st?.loopRange, JSON.stringify(st?.loopRange));
  await page.evaluate(() => window.electronAPI.arrangement.stop());
  await page.evaluate((from) => window.electronAPI.arrangement.play(from), Math.max(0, length - 1.5));
  await sleep(4000);
  st = await state();
  check('(4) …played from near the end, it runs out and stops', st?.playing === false, JSON.stringify({ playing: st?.playing, position: st?.positionSeconds }));

  // (5) Saved: the desktop view state (migration 094), off, the section kept.
  const db = `${HOME}/Library/Application Support/signals-and-sorcery/sas-music-engine.db`;
  const row = execSync(`sqlite3 "file:${db}?mode=ro" "SELECT loop_json FROM arrangement_view_state"`, { encoding: 'utf8' }).trim();
  const saved = row ? JSON.parse(row) : null;
  check('(5) saved per arrangement: the section, looping off', !!saved && saved.enabled === false && loop3 && Math.abs(saved.startBeat - loop3.startBeat) < 1e-6, row);

  // (6) A Mix export with a SECTION loop on renders exactly what an export with looping off does.
  const exportDir = `${S}/export`;
  fs.mkdirSync(exportDir, { recursive: true });
  const filesIn = (o) => (!o || typeof o !== 'object' ? null : Array.isArray(o.files) ? o.files : Object.values(o).reduce((hit, x) => hit ?? filesIn(x), null));
  const exportSeconds = async () => {
    const reply = await page.evaluate((p) => window.electronAPI.arrangement.export(p), { outputs: ['mix'], path: exportDir, renderStale: true });
    const done = await waitJob({ success: reply?.success === true, data: reply }, 900_000);
    const mix = (filesIn(done) ?? []).find((f) => f.kind === 'mix')?.path;
    return jobCompleted(done) && mix ? wavSeconds(mix) : null;
  };
  const offSeconds = await exportSeconds(); // looping is off here (step 4)
  await api('arrangement_set_loop', { index: 1, enabled: true });
  const onSeconds = await exportSeconds();
  // The Mix ends where the release tail fades under −90 dBFS: a few ms of render-to-render variance.
  // One loop pass would be ~a quarter of the arrangement.
  check('(6) a section loop on doesn\'t change the Mix export (the whole arrangement either way)', offSeconds !== null && onSeconds !== null && Math.abs(onSeconds - offSeconds) < 0.25 && onSeconds > length * 0.9, `loop off ${offSeconds?.toFixed?.(3)} s · loop on ${onSeconds?.toFixed?.(3)} s · arrangement ${length.toFixed(2)} s`);
} catch (err) {
  check('the run completed', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint().split('\n');
  const changed = realAfter.filter((line, i) => line !== realBefore[i]).map((line) => line.split(' ').slice(2).join(' ') || line);
  const ours = changed.filter((f) => !/sas-music-engine\.db$|renderer-logs\.ndjson$/.test(f));
  check('the real profile is untouched (settings, configs, MCP file)', ours.length === 0, changed.length ? `changed: ${changed.join(', ')}` : 'nothing changed');
  fs.writeFileSync(`${S}/s178-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}

/** A WAV's length in seconds. */
function wavSeconds(file) {
  const b = fs.readFileSync(file);
  let off = 12;
  let rate = 0;
  let blockAlign = 0;
  let dataSize = 0;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      rate = b.readUInt32LE(off + 12);
      blockAlign = b.readUInt16LE(off + 20);
    } else if (id === 'data') dataSize = Math.min(size, b.length - off - 8);
    off += 8 + size + (size % 2);
  }
  return blockAlign && rate ? dataSize / blockAlign / rate : null;
}
