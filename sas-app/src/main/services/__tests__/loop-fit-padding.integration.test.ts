/**
 * End-to-end tests for ARBITRARY-LENGTH loop imports (2026-09-20).
 *
 * Steve: "if a 3.25 bar loop is imported and the bpm matches, splice 0.75 bar
 * of silence such that it's a perfect 4 bar loop … loops up to 16 bars". Same
 * harness as loop-fit-pipeline.integration.test.ts (real SQLite library, real
 * WAVs, real sas-audio-tool for the stretch case). Kept as its own file so the
 * original suite is untouched.
 *
 * Original header of the harness this copies:
 *
 * Drives the REAL `fitSampleToBars` against a REAL in-memory SQLite library
 * (full migration schema) with real WAV files. The time-stretch cases invoke
 * the REAL `sas-audio-tool` binary (gated on its presence in resources/, so the
 * suite stays green on machines without it). Asserts OUTPUT LENGTH and on-grid
 * behaviour for every case:
 *   - fit operations (no stretch): passthrough, stitch short→long, chop long→short, chop in half
 *   - trimming a trailing silence tail and a quiet DECAY tail to whole bars
 *   - time-stretching (basic, stretch+stitch, stretch+chop) with correct length
 *   - re-fitting from the master (no 120→105→110 double-stretch)
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getNativeBinaryArchDir, withExecutableExtension } from '../../../shared/paths';
import * as crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';

import { makeWavBuffer } from './wav-fixture';
import { probeWavDurationSec, parseWavHeader, decodeSamples, type WavFmt } from '../wav-loop-trim';
import type { DbSample } from '../../../shared/types/sample-library.types';

const mockBinary = path.resolve(__dirname, '../../../../resources/audio-tool', getNativeBinaryArchDir(), withExecutableExtension('sas-audio-tool'));
const HAS_BINARY = fs.existsSync(mockBinary);

const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-looppad-'));
const mockLib = path.join(mockRoot, 'lib');
fs.mkdirSync(mockLib, { recursive: true });

let testDb: Database.Database;

jest.mock('electron-store', () =>
  jest.fn().mockImplementation(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() })),
);
jest.mock('electron', () => ({
  app: { getPath: () => mockRoot, get isPackaged() { return false; } },
}));
jest.mock('../audio-tool-installer', () => ({
  AudioToolInstallerService: { getBinaryPath: () => mockBinary },
}));
jest.mock('../sample-ingestion-service', () => ({
  getSamplesDirectory: () => mockLib,
  getSamplesCategoryDirectory: (c: string) => require('path').join(mockLib, c),
  computeMD5: async (p: string) =>
    require('crypto').createHash('md5').update(require('fs').readFileSync(p)).digest('hex'),
}));

import { fitSampleToBars } from '../sample-bars-fit-service';
import { sampleRecord } from '../../../test/helpers/sample-record';
import { resetSampleLibraryService } from '../sample-library-service';
import { runWithFitScratch } from '../sample-fit-scratch';
import { applyV1Schema } from '../convert/__tests__/helpers/v1-schema/apply-v1-schema';

// S-131: every test decodes, pads / chops and writes a loop — real sample-level audio work and WAV file I/O, in-process. Measured alone (--runInBand,
// 2026-09-30, load 12–15) the slowest test took 1.8 s; the full parallel suite on a loaded machine
// (load 20–29) ran these 2–5× slower and blew jest's 5 s default — slow, not stuck. The budget is ~5×
// the solo worst case, so a real hang still fails.
jest.setTimeout(15_000);

const SR = 44100;
const barsToSec = (bars: number, bpm: number): number => (bars * 240) / bpm;

/** Build a clean N-bar groove at `bpm` (+ optional trailing segment). */
function loopSegments(bars: number, bpm: number, tail?: { durationSec: number; amp: number }) {
  const segs: { durationSec: number; amp: number; freq?: number }[] = [
    { durationSec: barsToSec(bars, bpm), amp: 0.5, freq: 220 },
  ];
  if (tail) segs.push({ ...tail, freq: 220 });
  return segs;
}

function seedMaster(opts: {
  filename: string;
  bpm: number;
  segments: { durationSec: number; amp: number; freq?: number }[];
}): DbSample {
  const cat = path.join(mockLib, 'drums');
  fs.mkdirSync(cat, { recursive: true });
  const storage = `${uuidv4()}.wav`;
  const fp = path.join(cat, storage);
  fs.writeFileSync(fp, makeWavBuffer({ sampleRate: SR, channels: 2, bits: 16, segments: opts.segments }));
  const md5 = crypto.createHash('md5').update(fs.readFileSync(fp)).digest('hex');
  const durationSeconds = opts.segments.reduce((s, x) => s + x.durationSec, 0);
  return sampleRecord({
    filename: opts.filename,
    storageFilename: storage,
    filePath: fp,
    originalPath: `/Volumes/ext-master/${opts.filename}`, // external → the root master
    fileSizeBytes: fs.statSync(fp).size,
    durationSeconds,
    bpm: opts.bpm,
    category: 'drums',
    md5Hash: md5,
  });
}

/** 20ms RMS at time `t` seconds in a WAV. */
function rmsAt(filePath: string, t: number): number {
  const buf = fs.readFileSync(filePath);
  const fmt: WavFmt = parseWavHeader(buf);
  const s = decodeSamples(buf.slice(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  const ch = fmt.channels;
  const win = Math.round(0.02 * fmt.sampleRate);
  const start = Math.round(t * fmt.sampleRate);
  let sum = 0;
  let n = 0;
  for (let f = start; f < start + win && f * ch < s.length; f++) {
    let m = 0;
    for (let c = 0; c < ch; c++) m += s[f * ch + c];
    m /= ch;
    sum += m * m;
    n++;
  }
  return n ? Math.sqrt(sum / n) : 0;
}

async function fitOut(sample: DbSample, bpm: number, bars: 2 | 4 | 8 | 16): Promise<{ path: string; filename: string; dur: number }> {
  const res = await coreFit(sample, bpm, bars);
  expect(res.success).toBe(true);
  expect(res.sample).toBeTruthy();
  const out = res.sample!.filePath;
  return { path: out, filename: res.sample!.filename, dur: probeWavDurationSec(out) ?? -1 };
}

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

const SILENT = 0.001;

// ---------------------------------------------------------------------------
// Padding: fractional and odd-length loops become the next musical length.
// ---------------------------------------------------------------------------
describe('loop fit — arbitrary-length loops are silence-padded to a musical length', () => {
  it('3.25 bars @120 into a 4-bar @120 scene → 4 bars: content, then 0.75 bar of silence', async () => {
    const m = seedMaster({ filename: 'three-and-a-quarter.wav', bpm: 120, segments: loopSegments(3.25, 120) });
    const res = await coreFit(m, 120, 4);
    expect(res.success).toBe(true);
    expect(res.loopBars).toBe(4);
    const out = res.sample!.filePath;
    expect(probeWavDurationSec(out)).toBeCloseTo(barsToSec(4, 120), 2);
    expect(rmsAt(out, barsToSec(3.0, 120))).toBeGreaterThan(0.1); // still content at bar 3
    expect(rmsAt(out, barsToSec(3.5, 120))).toBeLessThan(SILENT); // padded
    expect(rmsAt(out, barsToSec(3.9, 120))).toBeLessThan(SILENT);
  });

  it('3.25 bars @120 into an 8-bar scene → tiled with a 4-bar period (content restarts at bar 4)', async () => {
    const m = seedMaster({ filename: 'three-and-a-quarter-b.wav', bpm: 120, segments: loopSegments(3.25, 120) });
    const { path: out, dur } = await fitOut(m, 120, 8);
    expect(dur).toBeCloseTo(barsToSec(8, 120), 2);
    expect(rmsAt(out, barsToSec(3.6, 120))).toBeLessThan(SILENT);
    expect(rmsAt(out, barsToSec(4.1, 120))).toBeGreaterThan(0.1); // second copy on the downbeat
    expect(rmsAt(out, barsToSec(7.1, 120))).toBeGreaterThan(0.1);
    expect(rmsAt(out, barsToSec(7.6, 120))).toBeLessThan(SILENT);
  });

  it('an exact 3-bar loop is padded to 4 (never tiled at a 3-bar period)', async () => {
    const m = seedMaster({ filename: 'three.wav', bpm: 120, segments: loopSegments(3, 120) });
    const res = await coreFit(m, 120, 8);
    expect(res.success).toBe(true);
    expect(res.loopBars).toBe(4);
    const out = res.sample!.filePath;
    expect(rmsAt(out, barsToSec(3.5, 120))).toBeLessThan(SILENT); // bar 3–4 silent
    expect(rmsAt(out, barsToSec(4.1, 120))).toBeGreaterThan(0.1); // restarts at 4, not 3
    expect(rmsAt(out, barsToSec(7.5, 120))).toBeLessThan(SILENT);
  });

  it('a 6-bar loop is padded to 8 and tiles a 16-bar scene twice', async () => {
    const m = seedMaster({ filename: 'six.wav', bpm: 120, segments: loopSegments(6, 120) });
    const res = await coreFit(m, 120, 16);
    expect(res.success).toBe(true);
    expect(res.loopBars).toBe(8);
    const out = res.sample!.filePath;
    expect(probeWavDurationSec(out)).toBeCloseTo(barsToSec(16, 120), 2);
    expect(rmsAt(out, barsToSec(5.9, 120))).toBeGreaterThan(0.1);
    expect(rmsAt(out, barsToSec(6.5, 120))).toBeLessThan(SILENT);
    expect(rmsAt(out, barsToSec(8.1, 120))).toBeGreaterThan(0.1);
    expect(rmsAt(out, barsToSec(14.5, 120))).toBeLessThan(SILENT);
  });

  it('a 12-bar loop is padded to 16 (the longest supported musical length)', async () => {
    const m = seedMaster({ filename: 'twelve.wav', bpm: 140, segments: loopSegments(12, 140) });
    const res = await coreFit(m, 140, 16);
    expect(res.success).toBe(true);
    expect(res.loopBars).toBe(16);
    const out = res.sample!.filePath;
    expect(probeWavDurationSec(out)).toBeCloseTo(barsToSec(16, 140), 2);
    expect(rmsAt(out, barsToSec(11.9, 140))).toBeGreaterThan(0.1);
    expect(rmsAt(out, barsToSec(13, 140))).toBeLessThan(SILENT);
  });

  it('a 16-bar loop into a 4-bar scene is chopped to its first 4 bars (no padding)', async () => {
    const m = seedMaster({ filename: 'sixteen.wav', bpm: 120, segments: loopSegments(16, 120) });
    const res = await coreFit(m, 120, 4);
    expect(res.success).toBe(true);
    expect(res.loopBars).toBe(16);
    expect(probeWavDurationSec(res.sample!.filePath)).toBeCloseTo(barsToSec(4, 120), 2);
  });

  it('a whole 4-bar loop is untouched by the padding rule (still 4 bars, no silence)', async () => {
    const m = seedMaster({ filename: 'four-clean.wav', bpm: 120, segments: loopSegments(4, 120) });
    const res = await coreFit(m, 120, 4);
    expect(res.success).toBe(true);
    expect(res.loopBars).toBe(4);
    expect(rmsAt(res.sample!.filePath, barsToSec(3.9, 120))).toBeGreaterThan(0.1);
  });
});

// ---------------------------------------------------------------------------
// Tempo labels: a Splice-style filename token beats a wrong MIR bpm column.
// ---------------------------------------------------------------------------
describe('loop fit — filename tempo label is the source tempo', () => {
  it('a `_120_` filename token with a half-time bpm column fits without a stretch', async () => {
    // seedMaster files it under /Volumes/ext-master/<filename>, so only the
    // filename can carry the label. The column says 60 (an exact half-time MIR
    // error); the scene is 120 → no stretch, just the 3.25 → 4 pad.
    const m = seedMaster({ filename: 'PACK_120_drum_loop_grit.wav', bpm: 60, segments: loopSegments(3.25, 120) });
    const res = await coreFit(m, 120, 4);
    expect(res.success).toBe(true);
    expect(res.loopBars).toBe(4);
    expect(res.operation).not.toMatch(/stretch/);
    expect(probeWavDurationSec(res.sample!.filePath)).toBeCloseTo(barsToSec(4, 120), 2);
    expect(rmsAt(res.sample!.filePath, barsToSec(3.5, 120))).toBeLessThan(SILENT);
  });
});

// ---------------------------------------------------------------------------
// Stretch + pad (REAL binary) — gated on the tool being present.
// ---------------------------------------------------------------------------
/**
 * The core project's fit (S-871 P3a): a no-library scratch scope, as core-sample-tracks runs it. The stretch reads no
 * library cache and writes its result to the scratch folder (the library's cache lived in the retired music DB, D-672).
 */
async function coreFit(sample: DbSample, bpm: number, bars: 2 | 4 | 8 | 16): Promise<Awaited<ReturnType<typeof fitSampleToBars>>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-corefit-'));
  return runWithFitScratch({ dir, made: new Map(), noLibrary: true }, () => fitSampleToBars(sample, bpm, bars));
}

(HAS_BINARY ? describe : describe.skip)('loop fit — stretch then pad (real sas-audio-tool, the core fit)', () => {
  it('3.25 bars @120 into a 4-bar @90 scene → stretched content, then silence to bar 4 @90', async () => {
    const m = seedMaster({ filename: 'three-and-a-quarter-120.wav', bpm: 120, segments: loopSegments(3.25, 120) });
    const res = await coreFit(m, 90, 4);
    expect(res.success).toBe(true);
    expect(res.loopBars).toBe(4);
    expect(res.operation).toMatch(/stretch/);
    const out = res.sample!.filePath;
    expect(probeWavDurationSec(out)).toBeCloseTo(barsToSec(4, 90), 1); // 10.667s
    expect(rmsAt(out, barsToSec(3.0, 90))).toBeGreaterThan(0.1); // content spans 3.25 bars @90
    expect(rmsAt(out, barsToSec(3.6, 90))).toBeLessThan(SILENT);
  });
});
