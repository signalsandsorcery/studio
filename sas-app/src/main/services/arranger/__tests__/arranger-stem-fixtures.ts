/**
 * Shared fixtures for the S-054 arranger-stem tests (cyclic stems, the
 * arrangement workspace and tools). Not a test file itself (no `.test.ts`).
 *
 * - `reverbLoop`: a deterministic LTI "reverb" (two feedback combs + an
 *   allpass) over a sparse hit pattern — cheap, exact, and linear, so a
 *   literal two-pass render can be computed for comparison.
 * - `writeWavFile`: writes interleaved samples as int16/24/32 PCM or
 *   float32/64, optionally WAVE_FORMAT_EXTENSIBLE.
 * - `seedArrangerProject`: a real SQLite DB (frozen v1 schema) with one project, two
 *   scenes and engine-bound synth + sample tracks.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Database from 'better-sqlite3';

import { decodeWav as decodeFixtureWav } from '../../cyclic-stem';
import { removeTempDir } from '../../../../test/helpers/remove-temp-dir';
import { applyV1Schema } from '../../convert/__tests__/helpers/v1-schema/apply-v1-schema';

export const FIXTURE_SAMPLE_RATE = 8000;

export interface HitPattern {
  /** Hit positions in quarter notes from the loop start. */
  beats: number[];
  amplitude: number;
}

/** Dry hit train for one loop pass: short decaying bursts at `beats`. */
export function dryPass(
  pattern: HitPattern,
  loopFrames: number,
  sampleRate: number,
  bpm: number
): Float64Array {
  const out = new Float64Array(loopFrames);
  const framesPerBeat = (sampleRate * 60) / bpm;
  const burst = Math.round(sampleRate * 0.02);
  for (const beat of pattern.beats) {
    const start = Math.round(beat * framesPerBeat);
    for (let i = 0; i < burst && start + i < loopFrames; i++) {
      out[start + i] += pattern.amplitude * Math.exp(-i / (burst / 4)) * (i % 2 === 0 ? 1 : -1);
    }
  }
  return out;
}

/**
 * LTI reverb: two parallel feedback combs into a Schroeder allpass. Output
 * length = input length (callers pad the input with silence for tails).
 */
export function reverb(input: Float64Array, sampleRate: number): Float64Array {
  const combs = [
    // RT60 ≈ 1.3 s: a clearly audible tail that is still far below 24-bit
    // resolution one 4-second loop later (so pass 2 == pass 3 == steady state).
    { delay: Math.round(sampleRate * 0.0297), gain: 0.85 },
    { delay: Math.round(sampleRate * 0.0371), gain: 0.83 },
  ];
  const wet = new Float64Array(input.length);
  for (const comb of combs) {
    const y = new Float64Array(input.length);
    for (let n = 0; n < input.length; n++) {
      y[n] = input[n] + (n >= comb.delay ? comb.gain * y[n - comb.delay] : 0);
    }
    for (let n = 0; n < input.length; n++) wet[n] += y[n] * 0.5;
  }
  const apDelay = Math.round(sampleRate * 0.005);
  const g = 0.5;
  const out = new Float64Array(input.length);
  for (let n = 0; n < input.length; n++) {
    const xd = n >= apDelay ? wet[n - apDelay] : 0;
    const yd = n >= apDelay ? out[n - apDelay] : 0;
    out[n] = -g * wet[n] + xd + g * yd;
  }
  return out;
}

/** Interleave a mono signal to stereo (L = R). */
export function toStereo(mono: Float64Array): Float64Array {
  const out = new Float64Array(mono.length * 2);
  for (let i = 0; i < mono.length; i++) {
    out[i * 2] = mono[i];
    out[i * 2 + 1] = mono[i];
  }
  return out;
}

/**
 * Render `passes` back-to-back passes of the dry loop through the reverb,
 * followed by `tailFrames` of silence — what the engine produces for the
 * given duration when the content repeats `passes` times.
 */
export function wetRender(
  pattern: HitPattern,
  loopFrames: number,
  passes: number,
  totalFrames: number,
  sampleRate: number,
  bpm: number
): Float64Array {
  const dry = dryPass(pattern, loopFrames, sampleRate, bpm);
  const input = new Float64Array(totalFrames);
  for (let p = 0; p < passes; p++) {
    for (let i = 0; i < loopFrames && p * loopFrames + i < totalFrames; i++) {
      input[p * loopFrames + i] = dry[i];
    }
  }
  return reverb(input, sampleRate);
}

export type WavEncoding = 'int16' | 'int24' | 'int32' | 'float32' | 'float64';

/** Write interleaved samples as a RIFF/WAVE file. */
export function writeWavFile(
  filePath: string,
  samples: Float64Array,
  channels: number,
  sampleRate: number,
  encoding: WavEncoding,
  extensible = false
): void {
  const isFloat = encoding === 'float32' || encoding === 'float64';
  const bits = { int16: 16, int24: 24, int32: 32, float32: 32, float64: 64 }[encoding];
  const bytes = bits / 8;
  const data = Buffer.alloc(samples.length * bytes);
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    const off = i * bytes;
    if (encoding === 'float32') data.writeFloatLE(v, off);
    else if (encoding === 'float64') data.writeDoubleLE(v, off);
    else if (encoding === 'int16') data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32768))), off);
    else if (encoding === 'int32') {
      data.writeInt32LE(Math.max(-2147483648, Math.min(2147483647, Math.round(v * 2147483648))), off);
    } else {
      const s = Math.max(-0x800000, Math.min(0x7fffff, Math.round(v * 0x800000)));
      const u = s < 0 ? s + 0x1000000 : s;
      data[off] = u & 0xff;
      data[off + 1] = (u >> 8) & 0xff;
      data[off + 2] = (u >> 16) & 0xff;
    }
  }
  const fmtSize = extensible ? 40 : 16;
  const fmt = Buffer.alloc(8 + fmtSize);
  fmt.write('fmt ', 0, 'ascii');
  fmt.writeUInt32LE(fmtSize, 4);
  fmt.writeUInt16LE(extensible ? 0xfffe : isFloat ? 3 : 1, 8);
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * channels * bytes, 16);
  fmt.writeUInt16LE(channels * bytes, 20);
  fmt.writeUInt16LE(bits, 22);
  if (extensible) {
    fmt.writeUInt16LE(22, 24); // cbSize
    fmt.writeUInt16LE(bits, 26); // valid bits
    fmt.writeUInt32LE(channels === 2 ? 3 : 4, 28); // channel mask
    // SubFormat GUID: first two bytes carry the format code.
    fmt.writeUInt16LE(isFloat ? 3 : 1, 32);
    Buffer.from([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71]).copy(fmt, 34);
  }
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + fmt.length + 8 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(data.length, 4);
  fs.writeFileSync(filePath, Buffer.concat([header, fmt, dataHeader, data]));
}

/** Frames of one loop: bars × qnPerBar quarter notes at `bpm`. */
export function loopFramesOf(bars: number, qnPerBar: number, bpm: number, sampleRate: number): number {
  return Math.round(((bars * qnPerBar * 60) / bpm) * sampleRate);
}

/**
 * A fake sas-audio-tool for placed-treatment jobs (S-063b): trim-range exactly
 * (J15 frames, wrapping, --reverse), concat, and the effects as fixed gains —
 * at the input's own rate. Records every argv.
 */
export function fakeTreatmentTool(calls: string[][]): (argv: string[]) => Promise<void> {
  const arg = (argv: string[], flag: string): string => argv[argv.indexOf(flag) + 1];
  const read = (file: string): { samples: Float64Array; frames: number; sr: number } => {
    const d = decodeFixtureWav(fs.readFileSync(file));
    return { samples: d.samples, frames: d.samples.length / 2, sr: d.sampleRate };
  };
  return async (argv: string[]): Promise<void> => {
    calls.push(argv);
    const out = arg(argv, '--output');
    if (argv[0] === 'concat') {
      const parts = argv.flatMap((a: string, i: number) => (a === '--input' ? [read(argv[i + 1])] : []));
      const all = new Float64Array(parts.reduce((n: number, p) => n + p.samples.length, 0));
      let at = 0;
      for (const p of parts) {
        all.set(p.samples, at);
        at += p.samples.length;
      }
      writeWavFile(out, all, 2, parts[0]?.sr ?? FIXTURE_SAMPLE_RATE, 'float32');
      return;
    }
    const src = read(arg(argv, '--input'));
    if (argv[0] === 'trim-range') {
      const fpb = (60 * src.sr) / Number(arg(argv, '--bpm'));
      const start = Math.round(Number(arg(argv, '--start-beat')) * fpb);
      const len = Math.round(Number(arg(argv, '--duration-beats')) * fpb);
      const s = new Float64Array(len * 2);
      for (let i = 0; i < len; i++) {
        const f = (start + i) % src.frames;
        s[i * 2] = src.samples[f * 2];
        s[i * 2 + 1] = src.samples[f * 2 + 1];
      }
      if (argv.includes('--reverse')) {
        for (let i = 0; i < len / 2; i++) {
          for (const c of [0, 1]) {
            const a = s[i * 2 + c];
            s[i * 2 + c] = s[(len - 1 - i) * 2 + c];
            s[(len - 1 - i) * 2 + c] = a;
          }
        }
      }
      writeWavFile(out, s, 2, src.sr, 'float32');
      return;
    }
    const gain = ({ reverb: 0.5, 'filter-sweep': 0.7, 'tape-stop': 0.9 } as Record<string, number>)[argv[0]] ?? 1;
    writeWavFile(out, Float64Array.from(src.samples, (x: number): number => x * gain), 2, src.sr, 'float32');
  };
}

export interface SeededArrangerProject {
  db: Database.Database;
  tmpDir: string;
  stemsDir: string;
  projectId: string;
  otherProjectId: string;
  sceneA: string;
  sceneB: string;
  /** synth tracks: a1 (Kick), a2 (Pad) in scene A; b1 (Lead) in scene B. */
  tracks: { a1: string; a2: string; b1: string; loop: string };
  engineIds: { a1: string; a2: string; b1: string; loop: string };
  destroy(): void;
}

/**
 * The frozen v1 schema (applyV1Schema) on a temp-file DB, seeded with:
 *  - project P (120 BPM): scene A (4 bars, 4/4) with synth tracks a1 + a2 and
 *    sample track `loop`; scene B (2 bars, 6/8) with synth track b1;
 *  - an OTHER project that reuses scene A's id-shaped content (to prove the
 *    project scoping) — its track rows must never leak into P's results.
 */
export async function seedArrangerProject(tag: string): Promise<SeededArrangerProject> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `sas-arr-stems-${tag}-`));
  const db = new Database(path.join(tmpDir, 'test.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  applyV1Schema(db);

  const projectId = `proj-${tag}`;
  const otherProjectId = `proj-other-${tag}`;
  const insertProject = db.prepare(
    `INSERT INTO projects (id, engine_project_id, project_path, name, tempo, binding_status)
     VALUES (?, ?, ?, ?, ?, 'bound')`
  );
  insertProject.run(projectId, `{E-${tag}}`, path.join(tmpDir, 'p.sasproj'), 'Arranger P', 120);
  insertProject.run(otherProjectId, `{E-other-${tag}}`, path.join(tmpDir, 'o.sasproj'), 'Other', 90);

  const sceneA = `scene-a-${tag}`;
  const sceneB = `scene-b-${tag}`;
  const insertScene = db.prepare(
    `INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, time_signature)
     VALUES (?, ?, ?, ?, 0, ?, '#9333EA', ?)`
  );
  insertScene.run(sceneA, projectId, 'Verse', 0, 4, '4/4');
  insertScene.run(sceneB, projectId, 'Hook', 1, 2, '6/8');

  const insertTrack = db.prepare(
    `INSERT INTO tracks (id, project_id, scene_id, display_name, engine_track_id, track_index,
       volume, pan, muted, midi_hash, preset_state, instrument_plugin_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0.75, 0, 0, ?, ?, 'surge-xt', datetime('now'), datetime('now'))`
  );
  const tracks = { a1: `trk-a1-${tag}`, a2: `trk-a2-${tag}`, b1: `trk-b1-${tag}`, loop: `trk-loop-${tag}` };
  const engineIds = { a1: `{ENG-A1-${tag}}`, a2: `{ENG-A2-${tag}}`, b1: `{ENG-B1-${tag}}`, loop: `{ENG-LOOP-${tag}}` };
  insertTrack.run(tracks.a1, projectId, sceneA, 'Kick', engineIds.a1, 0, 'midi-kick', 'preset-kick');
  insertTrack.run(tracks.a2, projectId, sceneA, 'Pad', engineIds.a2, 1, 'midi-pad', 'preset-pad');
  insertTrack.run(tracks.b1, projectId, sceneB, 'Lead', engineIds.b1, 0, 'midi-lead', 'preset-lead');

  const sampleId = `sample-${tag}`;
  db.prepare(
    `INSERT INTO samples (id, filename, file_path, md5_hash, category)
     VALUES (?, 'loop.wav', ?, ?, 'drums')`
  ).run(sampleId, path.join(tmpDir, 'loop.wav'), `md5-${tag}`);
  db.prepare(
    `INSERT INTO sample_tracks (id, project_id, scene_id, sample_id, display_name, engine_track_id,
       volume, pan, muted, binding_status, created_at)
     VALUES (?, ?, ?, ?, 'Drum Loop', ?, 0.75, 0, 0, 'bound', datetime('now'))`
  ).run(tracks.loop, projectId, sceneA, sampleId, engineIds.loop);

  // The OTHER project: same scene NAME and track display names, its own ids.
  // Nothing of it may ever appear in project P's resolution.
  insertScene.run(`scene-x-${tag}`, otherProjectId, 'Verse', 0, 8, '4/4');
  insertTrack.run(`trk-x1-${tag}`, otherProjectId, `scene-x-${tag}`, 'Kick', `{ENG-X1-${tag}}`, 0,
    'midi-x', 'preset-x');

  const stemsDir = path.join(tmpDir, 'layer-stems');
  return {
    db,
    tmpDir,
    stemsDir,
    projectId,
    otherProjectId,
    sceneA,
    sceneB,
    tracks,
    engineIds,
    destroy: () => {
      try { db.close(); } catch { /* already closed */ }
      removeTempDir(tmpDir);
    },
  };
}

/** Mean-square energy of interleaved samples over frames [start, end). */
export function energy(samples: Float64Array, channels: number, start: number, end: number): number {
  let sum = 0;
  for (let f = start; f < end; f++) {
    for (let c = 0; c < channels; c++) sum += samples[f * channels + c] ** 2;
  }
  return sum / Math.max(1, (end - start) * channels);
}
