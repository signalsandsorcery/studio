/* eslint-disable */
// Inspect specific loop files: total duration, content span, leading/trailing
// silence, and ALL internal silence GAPS (≥0.2s) with positions — to locate the
// "pause before it loops" symptom. Also traces a project's sample tracks.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const HOME = os.homedir();
const DB = path.join(HOME, 'Library/Application Support/signals-and-sorcery/sas-music-engine.db');
const FLOOR_LINEAR = Math.pow(10, -60 / 20);
const WIN_MS = 20;
const GAP_MIN_SEC = 0.2;

function parseWavHeader(buf) {
  const fmtIdx = buf.indexOf(Buffer.from('fmt ', 'ascii'), 12);
  const dataIdx = buf.indexOf(Buffer.from('data', 'ascii'), 12);
  return {
    audioFormat: buf.readUInt16LE(fmtIdx + 8), channels: buf.readUInt16LE(fmtIdx + 10),
    sampleRate: buf.readUInt32LE(fmtIdx + 12), bitsPerSample: buf.readUInt16LE(fmtIdx + 22),
    dataStart: dataIdx + 8, dataSize: buf.readUInt32LE(dataIdx + 4),
  };
}
function sampleAt(audio, fmt, i) {
  const bps = fmt.bitsPerSample;
  if (fmt.audioFormat === 3 && bps === 32) return audio.readFloatLE(i * 4);
  if (bps === 16) return audio.readInt16LE(i * 2) / 32768;
  if (bps === 24) { const o = i * 3; let s = audio[o] | (audio[o + 1] << 8) | (audio[o + 2] << 16); if (s & 0x800000) s |= ~0xffffff; return s / 8388608; }
  if (bps === 8) return (audio.readUInt8(i) - 128) / 128;
  return 0;
}
// Returns per-window silent/loud map + summary.
function analyze(filePath) {
  const buf = fs.readFileSync(filePath);
  const fmt = parseWavHeader(buf);
  const audio = buf.slice(fmt.dataStart, fmt.dataStart + fmt.dataSize);
  const ch = Math.max(1, fmt.channels), sr = fmt.sampleRate;
  const frames = Math.floor(audio.length / (fmt.bitsPerSample / 8) / ch);
  const win = Math.max(1, Math.round((WIN_MS / 1000) * sr));
  const dur = frames / sr;
  const silent = []; // per-window boolean
  for (let start = 0; start < frames; start += win) {
    const end = Math.min(frames, start + win);
    let sum = 0;
    for (let f = start; f < end; f++) { let m = 0; for (let c = 0; c < ch; c++) m += sampleAt(audio, fmt, f * ch + c); m /= ch; sum += m * m; }
    silent.push(Math.sqrt(sum / (end - start)) <= FLOOR_LINEAR);
  }
  const wsec = win / sr;
  // gaps = runs of silent windows
  const gaps = [];
  let i = 0;
  while (i < silent.length) {
    if (silent[i]) { let j = i; while (j < silent.length && silent[j]) j++; gaps.push([i * wsec, j * wsec]); i = j; }
    else i++;
  }
  const lead = gaps.length && gaps[0][0] === 0 ? gaps[0][1] : 0;
  const tail = gaps.length && Math.abs(gaps[gaps.length - 1][1] - dur) < wsec * 1.5 ? (dur - gaps[gaps.length - 1][0]) : 0;
  const internal = gaps.filter(g => g[0] > wsec && Math.abs(g[1] - dur) >= wsec * 1.5 && (g[1] - g[0]) >= GAP_MIN_SEC);
  return { dur, lead, tail, internal, sr, ch, bits: fmt.bitsPerSample };
}

function fmtSec(s) { return s.toFixed(3) + 's'; }
function inspectFile(label, fp, bpm) {
  if (!fs.existsSync(fp)) { console.log(`\n${label}: MISSING ${fp}`); return; }
  const a = analyze(fp);
  const barSec = bpm ? 240 / bpm : null;
  const bars = barSec ? (a.dur / barSec) : null;
  const contentSpan = a.dur - a.lead - a.tail;
  console.log(`\n${label}  [${a.sr}Hz ${a.ch}ch ${a.bits}bit]`);
  console.log(`  total=${fmtSec(a.dur)}${bpm ? ` (${bars.toFixed(3)} bars @ ${bpm})` : ''}  lead=${fmtSec(a.lead)} tail=${fmtSec(a.tail)} content=${fmtSec(contentSpan)}${barSec ? ` (${(contentSpan / barSec).toFixed(3)} bars)` : ''}`);
  if (a.internal.length) {
    console.log(`  *** INTERNAL SILENCE GAPS: ${a.internal.map(g => `[${g[0].toFixed(2)}→${g[1].toFixed(2)}s = ${(g[1] - g[0]).toFixed(2)}s${barSec ? ` @bar ${(g[0] / barSec).toFixed(2)}` : ''}]`).join('  ')}`);
  } else {
    console.log(`  no internal gaps ≥${GAP_MIN_SEC}s`);
  }
}

// --- lineage files (from DB query) ---
const lineage = [
  ['BASE (original 120)', 'ba038b4b-b9c5-454c-84be-56d33282a4d1.wav', 120],
  ['stretched_105bpm', '6a864bca-dfe2-4a21-a13e-7f7570b791e8.wav', 105],
  ['stretched_105_fit_4b_105 (old)', '35c40226-d56f-4330-a2a7-508444f698ac.wav', 105],
  ['stretched_105_stretched_v2_110 (NEW pipe)', '9a912fe4-ab39-4977-afd8-0bb1b65056e4.wav', 110],
  ['FINAL fit_v3_8b_110 (what plays)', 'd6b3b789-747f-4af9-8216-9dd2a27288ce.wav', 110],
];
const dir = path.join(HOME, 'Library/Application Support/signals-and-sorcery/samples/drums');
console.log('============ LINEAGE: 99321b30 (4.5-bar base) ============');
for (const [label, file, bpm] of lineage) inspectFile(label, path.join(dir, file), bpm);

// --- project sample tracks (history-test-2) ---
console.log('\n\n============ PROJECT history-test-2: loops on its scenes ============');
try {
  const proj = execFileSync('sqlite3', ['-json', DB,
    "SELECT id, name FROM projects WHERE name LIKE '%history-test-2%';"], { encoding: 'utf8' });
  const projects = JSON.parse(proj || '[]');
  if (!projects.length) { console.log('no project named history-test-2'); }
  for (const p of projects) {
    console.log(`project ${p.name} (${p.id})`);
    const sql = `SELECT st.id st_id, st.scene_id, s.filename, s.file_path, s.bpm, round(s.duration_bars,3) bars
      FROM sample_tracks st JOIN samples s ON s.id = st.sample_id
      WHERE st.project_id = '${p.id}';`;
    const trks = JSON.parse(execFileSync('sqlite3', ['-json', DB, sql], { encoding: 'utf8' }) || '[]');
    for (const t of trks) {
      console.log(`\n  scene=${t.scene_id} bpm=${t.bpm} bars=${t.bars}`);
      console.log(`  ${t.filename}`);
      if (fs.existsSync(t.file_path)) {
        const a = analyze(t.file_path);
        const barSec = t.bpm ? 240 / t.bpm : null;
        console.log(`    total=${fmtSec(a.dur)}${barSec ? ` (${(a.dur / barSec).toFixed(3)} bars)` : ''} lead=${fmtSec(a.lead)} tail=${fmtSec(a.tail)}` +
          (a.internal.length ? `  *** GAPS: ${a.internal.map(g => `[${g[0].toFixed(2)}→${g[1].toFixed(2)}s]`).join(' ')}` : '  (no internal gaps)'));
      } else console.log('    file missing on disk');
    }
  }
} catch (e) { console.log('project query failed:', e.message); }
