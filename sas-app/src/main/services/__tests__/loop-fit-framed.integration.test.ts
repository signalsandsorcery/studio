/**
 * S-009 — framed fit of arbitrary user loops (D-006), end to end on REAL WAVs.
 *
 * Real in-memory SQLite library + real 24-bit WAVE_FORMAT_EXTENSIBLE fixtures
 * (the layout Ableton / Splice export: JUNK + 40-byte fmt + data). No stretch
 * happens in these cases, so the sas-audio-tool binary is not needed.
 *
 * Steve: "if we are confident of the BPM and its the 80% of 2 bars it would make
 * sense to append 20% silence ... if its 110% of two bars ... we need to trim".
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';

import { makeWavBuffer, type WavSegment } from './wav-fixture';
import { parseWavHeader, decodeSamples } from '../wav-loop-trim';
import type { DbSample } from '../../../shared/types/sample-library.types';

const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-loopframe-'));
const mockLib = path.join(mockRoot, 'lib');
fs.mkdirSync(mockLib, { recursive: true });
let testDb: Database.Database;

jest.mock('electron-store', () =>
  jest.fn().mockImplementation(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() })),
);
jest.mock('electron', () => ({ app: { getPath: () => mockRoot, get isPackaged() { return false; } } }));
jest.mock('../sample-ingestion-service', () => ({
  getSamplesDirectory: () => mockLib,
  getSamplesCategoryDirectory: (c: string) => require('path').join(mockLib, c),
  computeMD5: async (p: string) =>
    require('crypto').createHash('md5').update(require('fs').readFileSync(p)).digest('hex'),
}));

import { fitSampleToBars } from '../sample-bars-fit-service';
import { sampleRecord } from '../../../test/helpers/sample-record';
import { runWithFitScratch } from '../sample-fit-scratch';
import { resetSampleLibraryService } from '../sample-library-service';
import { applyV1Schema } from '../convert/__tests__/helpers/v1-schema/apply-v1-schema';

// S-131: every test decodes, frames and writes a loop — real sample-level audio work and WAV file I/O, in-process. Measured alone (--runInBand,
// 2026-09-30, load 12–15) the slowest test took 4.1 s; the full parallel suite on a loaded machine
// (load 20–29) ran these 2–5× slower and blew jest's 5 s default — slow, not stuck. The budget is ~5×
// the solo worst case, so a real hang still fails.
jest.setTimeout(30_000);

const SR = 44100;
const sec = (bars: number, bpm: number): number => (bars * 240) / bpm;

/** Re-wrap a plain PCM fixture as Ableton-style WAVE_FORMAT_EXTENSIBLE (JUNK + 40-byte fmt). */
function toExtensible(pcm: Buffer): Buffer {
  const ch = pcm.readUInt16LE(22);
  const sr = pcm.readUInt32LE(24);
  const bits = pcm.readUInt16LE(34);
  const data = pcm.subarray(44);
  const junk = Buffer.alloc(8 + 28);
  junk.write('JUNK', 0);
  junk.writeUInt32LE(28, 4);
  const fmt = Buffer.alloc(8 + 40);
  fmt.write('fmt ', 0);
  fmt.writeUInt32LE(40, 4);
  fmt.writeUInt16LE(0xfffe, 8);
  fmt.writeUInt16LE(ch, 10);
  fmt.writeUInt32LE(sr, 12);
  fmt.writeUInt32LE(sr * ch * (bits / 8), 16);
  fmt.writeUInt16LE(ch * (bits / 8), 20);
  fmt.writeUInt16LE(bits, 22);
  fmt.writeUInt16LE(22, 24); // cbSize
  fmt.writeUInt16LE(bits, 26); // valid bits
  fmt.writeUInt32LE(3, 28); // channel mask FL|FR
  // SubFormat GUID 00000001-0000-0010-8000-00AA00389B71 (PCM)
  Buffer.from([1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71]).copy(fmt, 32);
  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0);
  dataHdr.writeUInt32LE(data.length, 4);
  const body = Buffer.concat([Buffer.from('WAVE'), junk, fmt, dataHdr, data]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0);
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function seed(opts: { filename: string; bpm: number | null; segments: WavSegment[] }): DbSample {
  const dir = path.join(mockLib, 'drums');
  fs.mkdirSync(dir, { recursive: true });
  const storage = `${uuidv4()}.wav`;
  const fp = path.join(dir, storage);
  fs.writeFileSync(fp, toExtensible(makeWavBuffer({ sampleRate: SR, channels: 2, bits: 24, segments: opts.segments })));
  return sampleRecord({
    filename: opts.filename,
    storageFilename: storage,
    filePath: fp,
    originalPath: `/Users/me/Splice/${opts.filename}`, // external → the root master
    fileSizeBytes: fs.statSync(fp).size,
    durationSeconds: opts.segments.reduce((s, x) => s + x.durationSec, 0),
    bpm: opts.bpm ?? undefined,
    category: 'drums',
    md5Hash: crypto.createHash('md5').update(fs.readFileSync(fp)).digest('hex'),
  });
}

/** The fit as a core project runs it: in a scratch scope, writing no library row (D-672 retired the library). */
async function coreFit(sample: DbSample, bpm: number, bars: 2 | 4 | 8 | 16): Promise<Awaited<ReturnType<typeof fitSampleToBars>>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-corefit-'));
  return runWithFitScratch({ dir, made: new Map(), noLibrary: true }, () => fitSampleToBars(sample, bpm, bars));
}

interface Out { fmt: ReturnType<typeof parseWavHeader>; mono: Float64Array; sec: number; raw: Buffer }
function readOut(p: string): Out {
  const raw = fs.readFileSync(p);
  const fmt = parseWavHeader(raw);
  const s = decodeSamples(raw.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  const mono = new Float64Array(s.length / fmt.channels);
  for (let f = 0; f < mono.length; f++) mono[f] = s[f * fmt.channels];
  return { fmt, mono, sec: mono.length / fmt.sampleRate, raw };
}
function rmsAt(o: Out, t: number, winSec = 0.02): number {
  const a = Math.round(t * o.fmt.sampleRate);
  const b = Math.min(o.mono.length, a + Math.round(winSec * o.fmt.sampleRate));
  let s = 0;
  for (let i = a; i < b; i++) s += o.mono[i] * o.mono[i];
  return b > a ? Math.sqrt(s / (b - a)) : 0;
}
const rawTag = (o: Out): number => o.raw.readUInt16LE(o.raw.indexOf('fmt ') + 8);

beforeEach(async () => {
  testDb = new Database(':memory:');
  applyV1Schema(testDb);
  resetSampleLibraryService();
  fs.rmSync(mockLib, { recursive: true, force: true });
  fs.mkdirSync(mockLib, { recursive: true });
});
afterEach(() => {
  testDb?.close();
});

describe('framed fit — WAVE_FORMAT_EXTENSIBLE sources (Ableton / Splice 24-bit)', () => {
  it('an exact 2-bar loop tiles an 8-bar scene as readable 24-bit PCM', async () => {
    const m = seed({ filename: 'perc_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(2, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 8);
    expect(res.success).toBe(true);
    const o = readOut(res.sample!.filePath);
    expect(rawTag(o)).toBe(1); // never re-emit a 0xFFFE tag with a 16-byte fmt (some readers read 0 frames)
    expect(o.fmt.bitsPerSample).toBe(24);
    expect(o.sec).toBeCloseTo(sec(8, 120), 3);
    expect(res.loopBars).toBe(2);
  });
  it('a 16-bar loop chopped into an 8-bar scene stays readable', async () => {
    const m = seed({ filename: 'long_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(16, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 8);
    const o = readOut(res.sample!.filePath);
    expect(rawTag(o)).toBe(1);
    expect(o.sec).toBeCloseTo(sec(8, 120), 3);
  });
});

describe('framed fit — pad / trim from FILE frame 0 (D-006)', () => {
  it('80% of 2 bars → padded with 20% silence to exactly 2 bars', async () => {
    const m = seed({ filename: 'short_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(1.6, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 2);
    expect(res.lengthPlan).toMatchObject({ action: 'pad', loopBars: 2 });
    const o = readOut(res.sample!.filePath);
    expect(o.sec).toBeCloseTo(sec(2, 120), 3);
    expect(rmsAt(o, sec(1.5, 120))).toBeGreaterThan(0.1); // content
    expect(rmsAt(o, sec(1.8, 120))).toBeLessThan(1e-6); // appended silence
  });
  it('110% of 2 bars → trimmed to exactly 2 bars with a short fade at the cut', async () => {
    const m = seed({ filename: 'long_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(2.2, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 8);
    expect(res.lengthPlan).toMatchObject({ action: 'trim', loopBars: 2 });
    const o = readOut(res.sample!.filePath);
    expect(o.sec).toBeCloseTo(sec(8, 120), 3);
    expect(rmsAt(o, sec(2, 120) - 0.0005, 0.0005)).toBeLessThan(0.02); // faded into the wrap
    expect(rmsAt(o, sec(2, 120) + 0.05)).toBeGreaterThan(0.1); // 2nd copy starts on bar 3
  });
  it('a loop that starts on a REST keeps its leading silence (downbeat stays on the grid)', async () => {
    const m = seed({
      filename: 'upbeat_loop_120bpm.wav',
      bpm: 120,
      segments: [{ durationSec: 0.25, amp: 0 }, { durationSec: sec(2, 120) - 0.25, amp: 0.5 }],
    });
    const res = await coreFit(m, 120, 4);
    const o = readOut(res.sample!.filePath);
    expect(rmsAt(o, 0.05)).toBeLessThan(1e-6);
    expect(rmsAt(o, 0.3)).toBeGreaterThan(0.1);
    expect(rmsAt(o, sec(2, 120) + 0.05)).toBeLessThan(1e-6); // copy 2: the rest again, on bar 3
    expect(rmsAt(o, sec(2, 120) + 0.3)).toBeGreaterThan(0.1);
  });
  it.each([
    [3, 4],
    [6, 8],
    [12, 16],
  ])('a whole %p-bar loop pads up to %p bars', async (bars, loopBars) => {
    const m = seed({ filename: `odd_${bars}_loop_120bpm.wav`, bpm: 120, segments: [{ durationSec: sec(bars, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 16);
    expect(res.lengthPlan).toMatchObject({ action: 'pad', loopBars });
    const o = readOut(res.sample!.filePath);
    expect(o.sec).toBeCloseTo(sec(16, 120), 3);
    expect(rmsAt(o, sec(bars, 120) + 0.1)).toBeLessThan(1e-6); // the pad
    if (loopBars < 16) expect(rmsAt(o, sec(loopBars, 120) + 0.1)).toBeGreaterThan(0.1); // next copy on the grid
  });
  it('a render with a silent tail (2 bars + 0.5 s) tiles at 2 bars, no gap', async () => {
    const m = seed({ filename: 'perc_render.wav', bpm: 120, segments: [{ durationSec: 4, amp: 0.5 }, { durationSec: 0.5, amp: 0 }] });
    const res = await coreFit(m, 120, 8);
    expect(res.lengthPlan).toMatchObject({ loopBars: 2 });
    const o = readOut(res.sample!.filePath);
    expect(rmsAt(o, 4.1)).toBeGreaterThan(0.1); // copy 2 starts on bar 3, not after the tail
  });
  it('a sparse 8-bar pattern (hit in bar 1, bars 2–8 silent) stays an 8-bar loop', async () => {
    const m = seed({
      filename: 'sparse_hit_120bpm.wav',
      bpm: 120,
      segments: [{ durationSec: 0.5, amp: 0.5 }, { durationSec: sec(8, 120) - 0.5, amp: 0 }],
    });
    const res = await coreFit(m, 120, 16);
    expect(res.lengthPlan).toMatchObject({ action: 'exact', loopBars: 8 });
    const o = readOut(res.sample!.filePath);
    expect(rmsAt(o, sec(1, 120) + 0.1)).toBeLessThan(1e-6); // NOT re-hit every bar
    expect(rmsAt(o, sec(8, 120) + 0.1)).toBeGreaterThan(0.1); // re-hit on bar 9
  });
  it('a 32-bar loop is chopped to its first 16 bars', async () => {
    const m = seed({ filename: 'huge_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(32, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 16);
    expect(res.lengthPlan).toMatchObject({ action: 'chop', loopBars: 16 });
    expect(readOut(res.sample!.filePath).sec).toBeCloseTo(sec(16, 120), 3);
    // A real 32-bar decode + chop (~64 s of audio): ~2.8 s alone on a loaded machine (the file budget covers it).
  });
});

describe('framed fit — tempo confidence', () => {
  it('a Splice decimal label at the project tempo fits WITHOUT a stretch', async () => {
    const m = seed({ filename: 'FPV3_Kit2_Percussion_90bpm_94_000bpm.wav', bpm: 90, segments: [{ durationSec: sec(4, 94), amp: 0.5 }] });
    const res = await coreFit(m, 94, 8);
    expect(res.tempo).toMatchObject({ bpm: 94, confidence: 'high' });
    expect(res.sample!.filename).not.toContain('_stretched_');
  });
  it('no label + a half-time MIR column: the file length refines the tempo (no stretch)', async () => {
    const m = seed({ filename: 'perc_loop.wav', bpm: 60, segments: [{ durationSec: sec(2, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 8);
    expect(res.tempo).toMatchObject({ bpm: 120, source: 'mir' });
    expect(res.sample!.filename).not.toContain('_stretched_');
  });
  it('no label + a non-musical length: placed UNFITTED with a warning', async () => {
    const m = seed({ filename: 'mystery_loop.wav', bpm: 97, segments: [{ durationSec: 3.1, amp: 0.5 }] });
    const res = await coreFit(m, 120, 8);
    expect(res.success).toBe(true);
    expect(res.sample!.id).toBe(m.id);
    expect(res.warning).toMatch(/tempo/i);
  });
});

describe('framed fit — D-007: ⅛ trim, sub-bar tiling, 1 ms exact', () => {
  it('a ½-bar loop repeats to fill an 8-bar scene with NO silence ("Repeat it to fill")', async () => {
    const m = seed({ filename: 'shaker_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(0.5, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 8);
    expect(res.lengthPlan).toMatchObject({ action: 'exact', loopBars: 0.5 });
    expect(res.loopBars).toBe(0.5);
    const o = readOut(res.sample!.filePath);
    expect(o.sec).toBeCloseTo(sec(8, 120), 3);
    for (let t = 0; t < sec(8, 120) - 0.03; t += sec(0.25, 120)) {
      expect(rmsAt(o, t)).toBeGreaterThan(0.1); // no gap anywhere
    }
    // every copy is the source cycle, starting on the ½-bar grid
    const period = Math.round(sec(0.5, 120) * SR);
    for (const k of [0, 1, 7, 15]) {
      for (const i of [0, 1, 100, period - 1]) expect(o.mono[k * period + i]).toBe(o.mono[i]);
    }
  });

  it('a ¼-bar loop tiles on the beat grid', async () => {
    const m = seed({ filename: 'tick_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(0.25, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 4);
    expect(res.lengthPlan).toMatchObject({ action: 'exact', loopBars: 0.25 });
    const o = readOut(res.sample!.filePath);
    expect(o.sec).toBeCloseTo(sec(4, 120), 3);
    expect(rmsAt(o, sec(3.75, 120) + 0.1)).toBeGreaterThan(0.1);
  });

  it('2.5 bars → padded to 4 (over ½ bar > ⅛·2): silence from bar 2.5, next copy on bar 5', async () => {
    const m = seed({ filename: 'odd_len_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(2.5, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 8);
    expect(res.lengthPlan).toMatchObject({ action: 'pad', loopBars: 4 });
    const o = readOut(res.sample!.filePath);
    expect(rmsAt(o, sec(2.4, 120))).toBeGreaterThan(0.1);
    expect(rmsAt(o, sec(3, 120))).toBeLessThan(1e-6);
    expect(rmsAt(o, sec(4, 120) + 0.05)).toBeGreaterThan(0.1);
  });

  it('4.5 bars (exactly ⅛ over 4) → trimmed to 4 with the fade', async () => {
    const m = seed({ filename: 'tail_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(4.5, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 8);
    expect(res.lengthPlan).toMatchObject({ action: 'trim', loopBars: 4 });
    const o = readOut(res.sample!.filePath);
    expect(rmsAt(o, sec(4, 120) - 0.0005, 0.0005)).toBeLessThan(0.02); // faded into the wrap
    expect(rmsAt(o, sec(4, 120) + 0.05)).toBeGreaterThan(0.1); // copy 2 on bar 5
  });

  it('4.9 bars → padded to 8 (over 0.9 > ⅛·4)', async () => {
    const m = seed({ filename: 'long_odd_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(4.9, 120), amp: 0.5 }] });
    const res = await coreFit(m, 120, 16);
    expect(res.lengthPlan).toMatchObject({ action: 'pad', loopBars: 8 });
    const o = readOut(res.sample!.filePath);
    expect(rmsAt(o, sec(6, 120))).toBeLessThan(1e-6);
    expect(rmsAt(o, sec(8, 120) + 0.05)).toBeGreaterThan(0.1);
  });

  it('a sample-exact loop is windowed BIT-EXACT (no fade, same 24-bit bytes)', async () => {
    const m = seed({ filename: 'exact_loop_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(2, 120), amp: 0.5, freq: 331 }] });
    const res = await coreFit(m, 120, 2);
    expect(res.lengthPlan).toMatchObject({ action: 'exact', loopBars: 2 });
    const src = fs.readFileSync(m.filePath);
    const sf = parseWavHeader(src);
    const o = readOut(res.sample!.filePath);
    expect(rawTag(o)).toBe(1);
    expect(o.raw.subarray(o.fmt.dataStart, o.fmt.dataStart + o.fmt.dataSize).equals(src.subarray(sf.dataStart, sf.dataStart + sf.dataSize))).toBe(true);
  });

  it('inside the whole band but 3 ms over → `trim`: cut at bar 2 with the 5 ms fade', async () => {
    const m = seed({ filename: 'late_render_120bpm.wav', bpm: 120, segments: [{ durationSec: sec(2, 120) + 0.003, amp: 0.5 }] });
    const res = await coreFit(m, 120, 4);
    expect(res.lengthPlan).toMatchObject({ action: 'trim', loopBars: 2 });
    const o = readOut(res.sample!.filePath);
    const cut = Math.round(sec(2, 120) * SR);
    expect(Math.abs(o.mono[cut - 1])).toBeLessThan(0.01); // faded to ~0 at the cut
    expect(rmsAt(o, sec(2, 120) - 0.02, 0.01)).toBeGreaterThan(0.1); // untouched before the fade
    expect(rmsAt(o, sec(2, 120) + 0.05)).toBeGreaterThan(0.1); // copy 2 on bar 3
  });
});
