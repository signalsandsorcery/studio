/* eslint-disable */
/**
 * Loop time-stretch DIAGNOSTIC harness (disposable; temp_* is build/lint exempt).
 *
 * Proves how accurately the loop pipeline stretches real library loops, and
 * pre-validates the proposed "content-length-driven" stretch — without touching
 * the app, the DB (read-only), or the fit cache.
 *
 * For each real loop (read from sas-music-engine.db) it measures:
 *   - leading silence, trailing silence (the endAllowance tail), content span
 *   - stored (MIR, integer-rounded) BPM vs folder BPM (ground truth from
 *     original_path `/SAS Sample Library/<bpm>/`) vs content-implied BPM
 * Then, for a set of target BPMs, it runs the REAL sas-audio-tool stretch two ways:
 *   - CURRENT:  --source-bpm = stored (rounded) BPM
 *   - PROPOSED: --source-bpm = content-implied effective BPM (impliedBars*240/contentSpan)
 * and measures the post-stretch content span vs the on-grid expectation, the
 * residual tail silence, and the grid error (fraction of a bar the content is off).
 *
 * Output: results.csv (raw rows) + ../docs/loop-stretch-diagnosis.md is written
 * by report.js from the JSON dump this writes (results.json).
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const HOME = os.homedir();
const DB = path.join(HOME, 'Library/Application Support/signals-and-sorcery/sas-music-engine.db');
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x86_64';
const TOOL = path.resolve(__dirname, `..`, 'resources', 'audio-tool', ARCH, 'sas-audio-tool');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-diag-'));
const OUT_DIR = __dirname;

const TARGETS = [91, 110, 128, 140];

// ---- constants mirrored from src/main/services/wav-loop-trim.ts ----
const FLOOR_DBFS = -60;
const WIN_MS = 20;
const FLOOR_LINEAR = Math.pow(10, FLOOR_DBFS / 20); // 0.001

// ---------------------------------------------------------------------------
// WAV parse + decode-to-mono (faithful to wav-loop-trim.ts decodeSamples)
// ---------------------------------------------------------------------------
function parseWavHeader(buf) {
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('not RIFF');
  if (buf.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not WAVE');
  const fmtIdx = buf.indexOf(Buffer.from('fmt ', 'ascii'), 12);
  if (fmtIdx < 0) throw new Error('no fmt');
  const dataIdx = buf.indexOf(Buffer.from('data', 'ascii'), 12);
  if (dataIdx < 0) throw new Error('no data');
  return {
    audioFormat: buf.readUInt16LE(fmtIdx + 8),
    channels: buf.readUInt16LE(fmtIdx + 10),
    sampleRate: buf.readUInt32LE(fmtIdx + 12),
    byteRate: buf.readUInt32LE(fmtIdx + 16),
    blockAlign: buf.readUInt16LE(fmtIdx + 20),
    bitsPerSample: buf.readUInt16LE(fmtIdx + 22),
    dataStart: dataIdx + 8,
    dataSize: buf.readUInt32LE(dataIdx + 4),
  };
}

function sampleAt(audio, fmt, i) {
  const bps = fmt.bitsPerSample;
  if (fmt.audioFormat === 3 && bps === 32) return audio.readFloatLE(i * 4);
  if (bps === 16) return audio.readInt16LE(i * 2) / 32768;
  if (bps === 24) {
    const off = i * 3;
    let s = audio[off] | (audio[off + 1] << 8) | (audio[off + 2] << 16);
    if (s & 0x800000) s |= ~0xffffff;
    return s / 8388608;
  }
  if (bps === 8) return (audio.readUInt8(i) - 128) / 128;
  throw new Error('unsupported bps ' + bps);
}

/** Measure leading/trailing silence + content span via -60 dBFS / 20ms RMS scan. */
function measureContent(filePath) {
  const buf = fs.readFileSync(filePath);
  const fmt = parseWavHeader(buf);
  const audio = buf.slice(fmt.dataStart, fmt.dataStart + fmt.dataSize);
  const ch = Math.max(1, fmt.channels);
  const sr = fmt.sampleRate;
  const totalSamples = Math.floor(audio.length / (fmt.bitsPerSample / 8));
  const frameCount = Math.floor(totalSamples / ch);
  const fileDur = frameCount / sr;
  const winFrames = Math.max(1, Math.round((WIN_MS / 1000) * sr));

  const monoRms = (start, end) => {
    let sum = 0;
    for (let f = start; f < end; f++) {
      let mono = 0;
      for (let c = 0; c < ch; c++) mono += sampleAt(audio, fmt, f * ch + c);
      mono /= ch;
      sum += mono * mono;
    }
    return Math.sqrt(sum / Math.max(1, end - start));
  };

  // backward: last window above floor = content end
  let contentEndFrame = 0;
  for (let end = frameCount; end > 0; end -= winFrames) {
    const start = Math.max(0, end - winFrames);
    if (monoRms(start, end) > FLOOR_LINEAR) { contentEndFrame = end; break; }
  }
  // forward: first window above floor = content start
  let contentStartFrame = frameCount;
  for (let start = 0; start < frameCount; start += winFrames) {
    const end = Math.min(frameCount, start + winFrames);
    if (monoRms(start, end) > FLOOR_LINEAR) { contentStartFrame = start; break; }
  }
  if (contentEndFrame === 0) { // fully silent
    return { fileDur, sampleRate: sr, channels: ch, contentStartSec: 0, contentEndSec: 0, contentSpanSec: 0, leadSilenceSec: 0, tailSilenceSec: fileDur, silent: true };
  }
  const contentStartSec = contentStartFrame / sr;
  const contentEndSec = contentEndFrame / sr;
  return {
    fileDur,
    sampleRate: sr,
    channels: ch,
    contentStartSec,
    contentEndSec,
    contentSpanSec: contentEndSec - contentStartSec,
    leadSilenceSec: contentStartSec,
    tailSilenceSec: fileDur - contentEndSec,
    silent: false,
  };
}

// ---------------------------------------------------------------------------
function folderBpm(originalPath) {
  if (!originalPath) return null;
  const m = originalPath.match(/Sample Library\/(\d{2,3})\//i);
  return m ? Number(m[1]) : null;
}

function runStretch(input, output, srcBpm, tgtBpm) {
  const r = spawnSync(
    TOOL,
    ['time-stretch', '--input', input, '--output', output, '--source-bpm', String(srcBpm), '--target-bpm', String(tgtBpm)],
    { encoding: 'utf8', timeout: 60000 }
  );
  if (r.status === 0) {
    try {
      const lines = (r.stdout || '').trim().split('\n');
      return { ok: true, resp: JSON.parse(lines[lines.length - 1]) };
    } catch (e) { return { ok: false, error: 'parse: ' + e.message }; }
  }
  // error path — extract code/message
  let msg = (r.stderr || r.stdout || '').trim();
  let code = '';
  try { const j = JSON.parse(msg.split('\n').pop()); code = j.code || ''; msg = j.message || msg; } catch {}
  return { ok: false, error: msg, code };
}

function round(v, n = 3) { const p = Math.pow(10, n); return Math.round(v * p) / p; }
function gridError(spanSec, barSec) {
  const bars = spanSec / barSec;
  return bars - Math.round(bars); // signed fraction of a bar off-grid
}

// Faithful replica of planContentStretch() in sample-bars-fit-service.ts:
// confidence gate (0.25 bar) + musical-set snap (1/16 bar) + octave-fold to
// keep the rate within [0.5, 2.0]. Returns null when it falls back to legacy.
function planContentStretch(contentSpanSec, storedBpm, targetBpm) {
  if (!(contentSpanSec > 0) || !(storedBpm > 0) || !(targetBpm > 0)) return null;
  const barSecStored = 240 / storedBpm;
  const rawBars = contentSpanSec / barSecStored;
  let impliedBars = Math.max(1, Math.round(rawBars));
  for (const m of [1, 2, 4, 8, 16]) { if (Math.abs(rawBars - m) <= 0.0625) { impliedBars = m; break; } }
  if (Math.abs(rawBars - impliedBars) > 0.25) return null; // confidence gate
  let bars = impliedBars, eff = (bars * 240) / contentSpanSec, rate = targetBpm / eff, guard = 0;
  while (rate > 2.0 && guard < 8) { bars *= 2; eff = (bars * 240) / contentSpanSec; rate = targetBpm / eff; guard++; }
  while (rate < 0.5 && bars % 2 === 0 && bars >= 2 && guard < 8) { bars /= 2; eff = (bars * 240) / contentSpanSec; rate = targetBpm / eff; guard++; }
  if (rate < 0.5 || rate > 2.0) return null;
  return { impliedBars: bars, effectiveSourceBpm: eff, rate };
}

// ---------------------------------------------------------------------------
// Select a diverse set of real loops: one loop per chosen source BPM.
// ---------------------------------------------------------------------------
function getLoops() {
  const sql =
    "SELECT id, filename, file_path, original_path, bpm, duration_bars, duration_seconds " +
    "FROM samples WHERE bpm IS NOT NULL AND duration_bars >= 2 AND file_path LIKE '%.wav'";
  const json = execFileSync('sqlite3', ['-json', DB, sql], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(json || '[]');
}

const WANT_BPMS = [60, 70, 80, 85, 90, 100, 103, 110, 113, 120, 130, 140, 150, 160, 170, 200];

function main() {
  console.log('[diag] tool:', TOOL, fs.existsSync(TOOL) ? '(ok)' : '(MISSING)');
  console.log('[diag] tmp :', TMP);
  const all = getLoops();
  console.log('[diag] total multi-bar loops in library:', all.length);

  // pick first loop for each wanted bpm that exists on disk
  const picked = [];
  for (const want of WANT_BPMS) {
    const cand = all.find(l => l.bpm === want && fs.existsSync(l.file_path) && !picked.includes(l));
    if (cand) picked.push(cand);
  }
  console.log('[diag] picked loops:', picked.length);

  const rows = [];
  for (const loop of picked) {
    let src;
    try { src = measureContent(loop.file_path); }
    catch (e) { console.log('  skip (measure failed)', loop.id, e.message); continue; }
    if (src.silent) { console.log('  skip (silent)', loop.id); continue; }

    const storedBpm = loop.bpm;
    const fBpm = folderBpm(loop.original_path);
    const barSecStored = (4 * 60) / storedBpm;
    // implied bars at the STORED bpm (production-faithful — no folder access at runtime)
    const impliedBars = Math.max(1, Math.round(src.contentSpanSec / barSecStored));
    const effSourceBpm = (impliedBars * 240) / src.contentSpanSec; // content-implied true tempo
    const storedFullBars = loop.duration_bars; // what the DB recorded (includes tail)

    const base = {
      id: loop.id.slice(0, 8),
      storedBpm,
      folderBpm: fBpm ?? '',
      effSourceBpm: round(effSourceBpm, 2),
      bpmErrVsStored: round(effSourceBpm - storedBpm, 2),
      storedFullBars: round(storedFullBars, 3),
      impliedBars,
      fileDur: round(src.fileDur),
      leadSilence: round(src.leadSilenceSec),
      tailSilence: round(src.tailSilenceSec),
      contentSpan: round(src.contentSpanSec),
      srcGridErr: round(gridError(src.contentSpanSec, barSecStored), 4),
    };

    for (const tgt of TARGETS) {
      const barSecTgt = (4 * 60) / tgt;
      const expSpan = impliedBars * barSecTgt; // on-grid content length at target
      const row = { ...base, target: tgt, expContentSpan: round(expSpan) };

      // CURRENT method: source = stored (rounded) bpm
      const rateCur = tgt / storedBpm;
      if (rateCur >= 0.5 && rateCur <= 2.0) {
        const out = path.join(TMP, `cur_${loop.id.slice(0, 8)}_${tgt}.wav`);
        const r = runStretch(loop.file_path, out, storedBpm, tgt);
        if (r.ok) {
          const m = measureContent(out);
          row.cur_outDur = round(m.fileDur);
          row.cur_contentSpan = round(m.contentSpanSec);
          row.cur_tailSilence = round(m.tailSilenceSec);
          row.cur_gridErr = round(gridError(m.contentSpanSec, barSecTgt), 4);
          row.cur_spanErrVsExp = round(m.contentSpanSec - expSpan, 4);
          fs.unlinkSync(out);
        } else { row.cur_err = r.code || r.error; }
      } else { row.cur_err = `RATE_OOB(${round(rateCur, 3)})`; }

      // PROPOSED method: gated content-length plan (mirrors the shipped fix).
      const plan = planContentStretch(src.contentSpanSec, storedBpm, tgt);
      if (plan) {
        const expSpanProp = plan.impliedBars * barSecTgt;
        const out = path.join(TMP, `prop_${loop.id.slice(0, 8)}_${tgt}.wav`);
        const r = runStretch(loop.file_path, out, plan.effectiveSourceBpm, tgt);
        if (r.ok) {
          const m = measureContent(out);
          row.prop_impliedBars = plan.impliedBars;
          row.prop_outDur = round(m.fileDur);
          row.prop_contentSpan = round(m.contentSpanSec);
          row.prop_tailSilence = round(m.tailSilenceSec);
          row.prop_gridErr = round(gridError(m.contentSpanSec, barSecTgt), 4);
          row.prop_spanErrVsExp = round(m.contentSpanSec - expSpanProp, 4);
          fs.unlinkSync(out);
        } else { row.prop_err = r.code || r.error; }
      } else { row.prop_err = 'FALLBACK(legacy)'; }

      rows.push(row);
      console.log(`  ${base.id} ${storedBpm}->${tgt}  curGE=${row.cur_gridErr ?? row.cur_err}  propGE=${row.prop_gridErr ?? row.prop_err}  tail=${base.tailSilence}s`);
    }
  }

  // write raw json + csv
  fs.writeFileSync(path.join(OUT_DIR, 'results.json'), JSON.stringify(rows, null, 2));
  const cols = Object.keys(rows[0] || { note: 'no rows' });
  const csv = [cols.join(',')].concat(rows.map(r => cols.map(c => r[c] ?? '').join(','))).join('\n');
  fs.writeFileSync(path.join(OUT_DIR, 'results.csv'), csv);
  console.log('[diag] wrote results.json + results.csv (', rows.length, 'rows )');

  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

main();
