// S-167 live check (isolated profile, the virtual device — see launch.mjs): the arranger rows' M / S
// and the composer union, on a real engine, through the user's own paths.
//   (1) M on one row (the row's own button) → that row goes silent within a beat while the
//       arrangement plays, with NO build / patch (the engine's planId is unchanged);
//   (2) S on another → the others go silent; un-S restores them;
//   (3) a composer mute on a third row (the track row's mute IPC) → silent in the arrangement too, and
//       the arranger row shows "muted in Compose";
//   (4) export → the Export dialog names the silenced rows, the stems leave them out, and the Mix
//       holds only the audible row (quieter than an all-audible Mix, ≈ the audible row's own stem).
// `node scripts/live-electron/row-mute.mjs` after a build (+ an Electron better-sqlite3; see README).
import * as fs from 'fs';
import { S, api, engineCall, jobCompleted, log, realProfileFingerprint, sleep, teardown, waitJob } from './launch.mjs';
import { seeded } from './seed.mjs';

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const inner = (r) => r?.data ?? r;
const unwrap = (r) => (r?.ok === false ? null : r?.data ?? r);
const SILENT_DB = -80;
const AUDIBLE_DB = -60;

/** A WAV as per-frame mono samples (the channel mean) + its rate. PCM 16/24/32 + float32. */
function readWav(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${file}: not a WAV`);
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      let format = b.readUInt16LE(off + 8);
      if (format === 0xfffe) format = b.readUInt16LE(off + 8 + 24);
      fmt = { format, channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
    } else if (id === 'data') {
      data = { start: off + 8, size: Math.min(size, b.length - off - 8) };
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error(`${file}: no fmt/data chunk`);
  const bytes = fmt.bits / 8;
  const frames = Math.floor(data.size / (bytes * fmt.channels));
  const mono = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) {
      const at = data.start + (f * fmt.channels + c) * bytes;
      if (fmt.format === 3) sum += b.readFloatLE(at);
      else if (fmt.bits === 16) sum += b.readInt16LE(at) / 32768;
      else if (fmt.bits === 24) sum += b.readIntLE(at, 3) / 8388608;
      else sum += b.readInt32LE(at) / 2147483648;
    }
    mono[f] = sum / fmt.channels;
  }
  return { rate: fmt.rate, frames, mono };
}
const rmsOf = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
const dB = (a, b) => 20 * Math.log10(Math.max(a, 1e-12) / Math.max(b, 1e-12));

const realBefore = realProfileFingerprint().split('\n');
let app;
const mainLog = `${S}/row-mute-main.log`;
fs.writeFileSync(mainLog, '');
try {
  const s = await seeded({ tracks: [['Lead', 'lead'], ['Pad', 'pads'], ['Keys', 'keys']], arrangement: false });
  app = s.app;
  const page = s.page;
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on('data', (d) => fs.appendFileSync(mainLog, d));
  // Steady, overlapping notes: every row sounds through the whole loop.
  const pitches = { Lead: 72, Pad: 60, Keys: 67 };
  for (const [track, pitch] of Object.entries(pitches)) {
    const notes = [0, 4, 8, 12].map((b) => ({ pitch, startBeat: b, durationBeats: 4, velocity: 100 }));
    // The page reload in seeded() can still be re-creating a track ("Track not found"): retry.
    let wrote = null;
    for (let i = 0; i < 30 && !wrote; i++) {
      const r = await api('midi_write_notes', { track, notes, bars: 4 });
      if (r?.success && inner(r)?.success !== false) wrote = inner(r)?.message ?? 'ok';
      else await sleep(1000);
    }
    check(`setup: notes written to ${track}`, !!wrote, String(wrote));
  }

  // Arrange: the first Arrange seeds the project's arrangement and prepares (renders) its stems.
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  if (!entered?.ok) throw new Error(`enterMode failed: ${JSON.stringify(entered).slice(0, 300)}`);
  // Four linked copies (16 bars, 32 s at 120 bpm): the checks run well inside the arrangement.
  for (let i = 0; i < 3; i++) log('duplicate:', inner(await api('arrangement_duplicate_instance', { index: 0 }))?.message ?? '');
  const view = async () => unwrap(await page.evaluate(() => window.electronAPI.arrangement.getView()));
  let v = null;
  for (let i = 0; i < 600; i++) { // up to 10 min (a fresh profile renders every stem)
    v = await view();
    if (v?.built && v?.stemCounts?.upToDate && !v?.stemCounts?.busy) break;
    await sleep(1000);
  }
  check('setup: the arrangement is built with fresh stems', !!(v?.built && v?.stemCounts?.upToDate), JSON.stringify(v?.stemCounts ?? null));
  check('setup: this main applies the rows\' M / S live (rowMuteLive)', v?.rowMuteLive === true);
  log('view sampleRate:', v?.sampleRate, '· bpm', v?.bpm);
  const keyOf = Object.fromEntries((v?.catalog?.tracks ?? []).map((t) => [t.name, `${t.homeSceneId}|${t.id}`]));
  const dbIdOf = Object.fromEntries((v?.catalog?.tracks ?? []).map((t) => [t.name, String(t.id)]));
  log('track keys:', JSON.stringify(keyOf));
  const beatMs = 60_000 / (v?.bpm || 120);

  const levels = async () => {
    const l = unwrap(await engineCall(app, 'arrangement.getLevels', {}));
    const out = {};
    for (const [name, key] of Object.entries(keyOf)) {
      const t = l?.tracks?.[key];
      out[name] = t ? Math.max(t.leftDb ?? -120, t.rightDb ?? -120) : null;
    }
    out.master = l?.master ? Math.max(l.master.leftDb ?? -120, l.master.rightDb ?? -120) : null;
    return out;
  };
  /** Max level per row over `ms` (the meters are consumed on read; poll fast). */
  const peak = async (ms) => {
    const max = {};
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const l = await levels();
      for (const [k, db] of Object.entries(l)) if (db !== null) max[k] = Math.max(max[k] ?? -120, db);
      await sleep(25);
    }
    return max;
  };
  /** ms until `name` reads silent (every read for a beat after), or null. */
  const untilSilent = async (name, t0, timeoutMs = 4000) => {
    let firstSilent = null;
    while (Date.now() - t0 < timeoutMs) {
      const db = (await levels())[name];
      if (db !== null && db <= SILENT_DB) {
        firstSilent ??= Date.now();
        if (Date.now() - firstSilent >= beatMs) return firstSilent - t0;
      } else firstSilent = null;
      await sleep(15);
    }
    return null;
  };
  const engineState = async () => unwrap(await engineCall(app, 'arrangement.getState', {}));
  const fmt = (m) => Object.entries(m).map(([k, db]) => `${k} ${db.toFixed(1)}`).join(', ');

  // Baseline Mix (everything audible), through the Export dialog's own IPC (the user's Export click
  // is the approval; over HTTP the agent call would wait on the modal).
  const exportDir = `${S}/export`;
  fs.mkdirSync(exportDir, { recursive: true });
  const filesIn = (o) => (!o || typeof o !== 'object' ? null : Array.isArray(o.files) ? o.files : Object.values(o).reduce((hit, x) => hit ?? filesIn(x), null));
  const runExport = async (label, outputs) => {
    const reply = await page.evaluate((p) => window.electronAPI.arrangement.export(p), { outputs, path: exportDir, renderStale: true });
    const done = await waitJob({ success: reply?.success === true, data: reply }, 900_000);
    check(`export ${label}: the job completed`, jobCompleted(done), JSON.stringify(done).slice(0, 240));
    return filesIn(done) ?? [];
  };
  const baseFiles = await runExport('A (all audible)', ['mix']);
  const baseMix = baseFiles.find((f) => f.kind === 'mix')?.path;

  // ── Play ─────────────────────────────────────────────────────────────────
  const played = await page.evaluate(() => window.electronAPI.arrangement.play());
  check('play: the arrangement plays', played?.ok !== false, JSON.stringify(played).slice(0, 200));
  await sleep(1500);
  const before = await peak(1500);
  check('play: every row is audible', ['Lead', 'Pad', 'Keys'].every((n) => (before[n] ?? -120) > AUDIBLE_DB), fmt(before));
  const plan0 = (await engineState())?.planId;

  // ── (1) M on Lead, its own button ─────────────────────────────────────────
  const logAt1 = fs.statSync(mainLog).size;
  const t1 = Date.now();
  await page.getByRole('button', { name: 'Mute Lead' }).click();
  const leadMs = await untilSilent('Lead', t1);
  const after1 = await peak(1200);
  const st1 = await engineState();
  check('(1) M Lead → Lead silent within a beat', leadMs !== null && leadMs <= beatMs, `${leadMs} ms (a beat = ${beatMs.toFixed(0)} ms)`);
  check('(1) …the others keep playing', (after1.Pad ?? -120) > AUDIBLE_DB && (after1.Keys ?? -120) > AUDIBLE_DB, fmt(after1));
  check('(1) …no build / patch: the engine\'s planId is unchanged, its Lead track muted live', st1?.planId === plan0 && st1?.tracks?.find((t) => t.trackKey === keyOf.Lead)?.muted === true, `planId ${plan0} → ${st1?.planId}`);
  const log1 = fs.readFileSync(mainLog, 'utf8').slice(logAt1);
  const rebuilt1 = log1.split('\n').filter((l) => /arrangement\.(build|patch)\b|\[ArrangementPlayback\].*(build|patch)/.test(l));
  check('(1) …and the main log shows no build / patch', rebuilt1.length === 0, rebuilt1.slice(0, 3).join(' | '));
  check('(1) …the button reads pressed', (await page.getByRole('button', { name: 'Mute Lead' }).getAttribute('aria-pressed')) === 'true');

  // ── (2) S on Pad, then un-S ───────────────────────────────────────────────
  const t2 = Date.now();
  await page.getByRole('button', { name: 'Solo Pad' }).click();
  const keysMs = await untilSilent('Keys', t2);
  const after2 = await peak(1200);
  check('(2) S Pad → Keys silent within a beat; Lead still silent; Pad plays', keysMs !== null && keysMs <= beatMs && (after2.Lead ?? 0) <= SILENT_DB && (after2.Pad ?? -120) > AUDIBLE_DB, `${keysMs} ms · ${fmt(after2)}`);
  await page.getByRole('button', { name: 'Solo Pad' }).click();
  await sleep(beatMs * 2);
  const after2b = await peak(1200);
  check('(2) un-S → Keys back; Lead still muted (its own M)', (after2b.Keys ?? -120) > AUDIBLE_DB && (after2b.Lead ?? 0) <= SILENT_DB, fmt(after2b));
  check('(2) …still no build / patch', (await engineState())?.planId === plan0);

  // ── (3) a composer mute on Keys (the track row's own mute IPC: DB intent + engine) ──────────
  const t3 = Date.now();
  const muted = await page.evaluate((id) => window.electronAPI.trackControl.setMute({ trackId: id, muted: true }), dbIdOf.Keys);
  check('(3) the composer mute call succeeds', muted?.success === true, JSON.stringify(muted).slice(0, 200));
  const keys3Ms = await untilSilent('Keys', t3, 6000);
  const after3 = await peak(1200);
  check('(3) composer mute Keys → silent in the arrangement too', keys3Ms !== null && (after3.Keys ?? 0) <= SILENT_DB, `${keys3Ms} ms · ${fmt(after3)}`);
  let hint = null;
  for (let i = 0; i < 40 && !hint; i++) {
    hint = await page.evaluate(() => [...document.querySelectorAll('[data-sas-part="external-mute"]')].map((e) => e.textContent).join(' | ') || null);
    if (!hint) await sleep(250);
  }
  check('(3) …the arranger row says "muted in Compose", its own M unlit', hint === 'muted in Compose' && (await page.getByRole('button', { name: 'Mute Keys' }).getAttribute('aria-pressed')) === 'false', String(hint));
  await page.evaluate(() => window.electronAPI.arrangement.stop());
  await sleep(1000);

  // ── (4) export: the notice, the stems, the Mix ─────────────────────────────
  await page.locator('[data-testid="arrangement-export"]').click();
  const notice = await page.locator('[data-testid="export-silenced"]').textContent({ timeout: 20_000 }).catch(() => null);
  check('(4) the Export dialog names the silenced rows (why, each)', !!notice && /Lead \(muted \/ soloed out here\)/.test(notice) && /Keys \(muted in Compose\)/.test(notice) && !/Pad/.test(notice), String(notice));
  await page.screenshot({ path: `${S}/shots/row-mute-export-dialog.png` }).catch(() => undefined);
  await page.getByRole('button', { name: 'Close' }).click().catch(() => undefined);
  const files = await runExport('B (Lead + Keys silenced)', ['mix', 'stems']);
  const stems = files.filter((f) => f.kind === 'stem');
  check('(4) the stems leave the silenced rows out', stems.length > 0 && !stems.some((f) => /Lead|Keys/.test(f.label ?? f.path)), stems.map((f) => f.label ?? f.path).join(', '));
  const mixB = files.find((f) => f.kind === 'mix')?.path;
  if (baseMix && mixB) {
    const a = readWav(baseMix);
    const b = readWav(mixB);
    const stemWavs = stems.map((f) => readWav(f.path));
    const n = Math.min(b.frames, ...stemWavs.map((w) => w.frames));
    const residual = new Float64Array(n);
    for (let i = 0; i < n; i++) residual[i] = b.mono[i] - stemWavs.reduce((s, w) => s + w.mono[i], 0);
    const rA = rmsOf(a.mono);
    const rB = rmsOf(b.mono);
    check('(4) the Mix holds only the audible row: quieter than the all-audible Mix', rB < rA && dB(rB, rA) < -1, `B vs A ${dB(rB, rA).toFixed(2)} dB (A ${rA.toExponential(3)}, B ${rB.toExponential(3)})`);
    check('(4) …and ≈ the sum of its stems (Pad only): residual ≤ −40 dB', dB(rmsOf(residual), rB) <= -40, `${dB(rmsOf(residual), rB).toFixed(1)} dB`);
  } else {
    check('(4) both Mix files exist', false, `${baseMix} / ${mixB}`);
  }
} catch (err) {
  check('the run completed', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (app) await teardown(app);
  // Per file. A running S&S (the user's own) writes its DB and renderer log by itself: those two can
  // move without us — launch() already proved the app ran in the scratch home.
  const realAfter = realProfileFingerprint().split('\n');
  const changed = realAfter.filter((line, i) => line !== realBefore[i]).map((line) => line.split(' ').slice(2).join(' ') || line);
  const ours = changed.filter((f) => !/sas-music-engine\.db$|renderer-logs\.ndjson$/.test(f));
  check('the real profile is untouched (settings, configs, MCP file)', ours.length === 0, changed.length ? `changed: ${changed.join(', ')}` : 'nothing changed');
  fs.writeFileSync(`${S}/row-mute-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length === 0 ? 0 : 1);
}
