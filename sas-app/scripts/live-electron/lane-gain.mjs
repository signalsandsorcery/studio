// S-104 live check (isolated profile, the virtual device — see launch.mjs): an arrangement with a
// fade and a gain envelope builds on the S-114 engine, and the envelope plays through the EXACT
// per-sample lane stage (sasLaneGain) — not the old V&P lane curve, which capped at +6 dB.
// Proof by measurement (A/B): two independent instances of one scene; the first gets a fade-in, and
// a Mix export is taken (A). Then the first gets a flat +12 dB gain envelope and a second export (B).
// The first instance's steady middle must measure +12 dB in B over A (×3.98 in RMS); the old curve
// would give +6 dB (×2.0). Comparing the instance with ITSELF keeps other signal out (the first
// instance's release tail, boosted too, rings into the second). KEEP_DIR=<dir> keeps both WAVs.
// `node scripts/live-electron/lane-gain.mjs` after a build (+ `npm run rebuild:electron`).
import * as fs from 'fs';
import { S, api, jobCompleted, log, realProfileFingerprint, teardown, waitJob } from './launch.mjs';
import { seeded } from './seed.mjs';

const results = [];
const check = (name, pass, detail = '') => {
  results.push({ name, pass, detail });
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
};
const inner = (r) => r?.data ?? r;

/** A WAV's samples (all channels interleaved → per-frame mean of squares) and its rate. PCM 16/24/32 + float32. */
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
      if (format === 0xfffe) format = b.readUInt16LE(off + 8 + 24); // WAVE_FORMAT_EXTENSIBLE sub-format
      fmt = { format, channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
    } else if (id === 'data') {
      data = { start: off + 8, size: Math.min(size, b.length - off - 8) };
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || !data) throw new Error(`${file}: no fmt/data chunk`);
  const bytes = fmt.bits / 8;
  const frames = Math.floor(data.size / (bytes * fmt.channels));
  const power = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) {
      const at = data.start + (f * fmt.channels + c) * bytes;
      let v;
      if (fmt.format === 3) v = b.readFloatLE(at);
      else if (fmt.bits === 16) v = b.readInt16LE(at) / 32768;
      else if (fmt.bits === 24) v = b.readIntLE(at, 3) / 8388608;
      else v = b.readInt32LE(at) / 2147483648;
      sum += v * v;
    }
    power[f] = sum / fmt.channels;
  }
  return { rate: fmt.rate, frames, power };
}
const rms = (power, from, to) => {
  let s = 0;
  for (let f = from; f < to; f++) s += power[f];
  return Math.sqrt(s / Math.max(1, to - from));
};

const realBefore = realProfileFingerprint();
let app;
try {
  const s = await seeded({ tracks: [['Pad', 'pads']], arrangement: false });
  app = s.app;
  const page = s.page;
  // One long, steady note: the level is the same wherever the stem is read.
  log('notes:', inner(await api('midi_write_notes', { track: 'Pad', notes: [{ pitch: 60, startBeat: 0, durationBeats: 16, velocity: 100 }], bars: 4 }))?.message ?? '');

  // The project's arrangement (S-105: the first Arrange seeds it — one instance) + an INDEPENDENT copy.
  const entered = await page.evaluate(() => window.electronAPI.arrangement.enterMode());
  if (!entered?.ok) throw new Error(`enterMode failed: ${JSON.stringify(entered).slice(0, 300)}`);
  await page.evaluate(() => window.electronAPI.arrangement.leaveMode());
  const dup = await api('arrangement_duplicate_instance', { index: 0, linked: false });
  log('duplicate:', inner(dup)?.message ?? JSON.stringify(dup).slice(0, 200));

  // Bars + tempo → the instance length in frames.
  const scenes = inner(await api('scene_get_all', {}));
  const scene = (scenes?.changes?.scenes ?? scenes?.scenes ?? [])[0] ?? {};
  const bars = Number(scene.lengthBars ?? scene.length_bars ?? scene.bars ?? 4);
  const tempo = inner(await api('dsl_get_tempo_info', {}));
  const bpm = Number(tempo?.changes?.bpm ?? tempo?.bpm ?? 120);
  log(`scene: ${bars} bars at ${bpm} bpm`);

  // An offline Mix export through the Export dialog's own IPC (S-133: the user's Export click is the
  // approval). Over HTTP the agent call waits on the approval modal, which no one answers here.
  // Each export writes a NEW folder; the WAV is copied out to KEEP_DIR (if set) for a later look.
  const exportDir = `${S}/export`;
  fs.mkdirSync(exportDir, { recursive: true });
  const filesIn = (o) => (!o || typeof o !== 'object' ? null : Array.isArray(o.files) ? o.files : Object.values(o).reduce((hit, v) => hit ?? filesIn(v), null));
  const exportMix = async (label) => {
    const reply = await page.evaluate((p) => window.electronAPI.arrangement.export(p), { outputs: ['mix'], path: exportDir, renderStale: true });
    log(`arrangement:export (${label}):`, JSON.stringify(reply).slice(0, 200));
    const done = await waitJob({ success: reply?.success === true, data: reply }, 900_000);
    const mixFile = (filesIn(done) ?? []).find((f) => f.kind === 'mix')?.path;
    check(`S-104 export ${label}: the job completed with a Mix (no INVALID_PLAN)`, jobCompleted(done) && !!mixFile && fs.existsSync(mixFile), mixFile ?? JSON.stringify(done).slice(0, 200));
    if (mixFile && process.env.KEEP_DIR) fs.copyFileSync(mixFile, `${process.env.KEEP_DIR}/lane-gain-${label}.wav`);
    return mixFile ? readWav(mixFile) : null;
  };
  /** RMS of each instance's middle (30–70 %): the steady note, away from the fade-in and the ends. */
  const instanceRms = (wav) => {
    const L = Math.round(bars * 4 * (60 / bpm) * wav.rate); // 4/4
    const at = (i) => rms(wav.power, i * L + Math.round(L * 0.3), Math.min(i * L + Math.round(L * 0.7), wav.frames));
    return [at(0), at(1)];
  };
  const dB = (a, b) => 20 * Math.log10(a / Math.max(b, 1e-12));

  // A — the first instance with a fade-in only (no envelope).
  const fade = await api('arrangement_set_layer', { index: 0, track: 'Pad', fadeInBeats: 1, fadeInCurve: 'linear' });
  check('S-104 arrangement_set_layer takes the fade shape', fade?.success === true && inner(fade)?.success !== false, JSON.stringify(fade).slice(0, 200));
  const wavA = await exportMix('A-no-envelope');

  // B — the same instance + a flat +12 dB gain envelope (contract 0.6.0).
  const set = await api('arrangement_set_layer', { index: 0, track: 'Pad', gainEnvelope: [{ beat: 0, db: 12 }] });
  check('S-104 arrangement_set_layer takes the gain envelope', set?.success === true && inner(set)?.success !== false, JSON.stringify(set).slice(0, 200));
  const got = inner(await api('arrangement_get', {}));
  const variants = got?.changes?.variants ?? [];
  const padLayers = variants.flatMap((v) => (v.layers ?? []).filter((l) => l.name === 'Pad' || String(l.trackId).length > 0)).filter((l) => l.gainEnvelope);
  check('S-104 arrangement_get shows the envelope back (the fade kept)', padLayers.length === 1 && padLayers[0].gainEnvelope?.[0]?.db === 12 && padLayers[0].fadeInBeats === 1, JSON.stringify(padLayers).slice(0, 200));
  const wavB = await exportMix('B-plus-12dB');

  if (wavA && wavB) {
    const [a0, a1] = instanceRms(wavA);
    const [b0, b1] = instanceRms(wavB);
    log(`instance RMS — A: #1 ${a0.toExponential(3)} #2 ${a1.toExponential(3)} · B: #1 ${b0.toExponential(3)} #2 ${b1.toExponential(3)} (frames A ${wavA.frames} B ${wavB.frames}, rate ${wavB.rate})`);
    log(`diagnostics — B #1 vs B #2: ${dB(b0, b1).toFixed(2)} dB · #2 B vs A (what instance 1's tail adds to instance 2): ${dB(b1, a1).toFixed(2)} dB · A #1 vs A #2: ${dB(a0, a1).toFixed(2)} dB`);
    check('S-104 a real measurement (instance 1 carries signal in A)', a0 > 1e-5, a0.toExponential(3));
    // The same instance, the same window, envelope off vs on: the lane stage's gain, no other signal involved.
    const gain = dB(b0, a0);
    check('S-104 +12 dB plays as +12 dB — the exact lane stage, NOT clamped at +6 dB', Math.abs(gain - 12) < 0.5, `${gain.toFixed(2)} dB (the old curve: ≈ +6)`);
    // …and HOLDS to the instance's end (the seam fix): the last stretch, where a ramp toward the
    // next instance's unity would read only a few dB.
    const L = Math.round(bars * 4 * (60 / bpm) * wavB.rate);
    const late = (wav) => rms(wav.power, Math.round(L * 0.8), Math.min(Math.round(L * 0.95), wav.frames));
    const lateGain = dB(late(wavB), late(wavA));
    check('S-104 …held to the instance\'s end: +12 dB over its last 80–95 % too (no ramp toward the next instance)', Math.abs(lateGain - 12) < 0.5, `${lateGain.toFixed(2)} dB`);
  }
} catch (err) {
  check('the run finished', false, err instanceof Error ? err.stack ?? err.message : String(err));
} finally {
  if (app) await teardown(app);
  const realAfter = realProfileFingerprint();
  check('the real profile was not touched', JSON.stringify(realBefore) === JSON.stringify(realAfter));
  fs.writeFileSync(`${S}/lane-gain-results.json`, JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.pass);
  log(`${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length > 0 ? 1 : 0);
}
