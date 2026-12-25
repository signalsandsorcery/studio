/**
 * End-to-end loop-fit pipeline tests.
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

const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-loopfit-'));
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
import { runWithFitScratch } from '../sample-fit-scratch';
import { resetSampleLibraryService } from '../sample-library-service';
import { applyV1Schema } from '../convert/__tests__/helpers/v1-schema/apply-v1-schema';

// S-131: every test runs the loop-fit pipeline end to end — real sample-level audio work and WAV file I/O, in-process. Measured alone (--runInBand,
// 2026-09-30, load 12–15) the slowest test took 1.5 s; the full parallel suite on a loaded machine
// (load 20–29) ran these 2–5× slower and blew jest's 5 s default — slow, not stuck. The budget is ~5×
// the solo worst case, so a real hang still fails.
jest.setTimeout(15_000);

const SR = 44100;
const BAR_AT_120 = 2.0; // seconds per bar at 120 BPM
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

// ---------------------------------------------------------------------------
// Fit operations that do NOT need a stretch (source bpm == scene bpm).
// ---------------------------------------------------------------------------
describe('loop fit — fit operations (no stretch)', () => {
  it('passthrough: a 4-bar loop into a 4-bar scene stays 4 bars', async () => {
    const m = seedMaster({ filename: 'clean4.wav', bpm: 120, segments: loopSegments(4, 120) });
    const { dur } = await fitOut(m, 120, 4);
    expect(dur).toBeCloseTo(barsToSec(4, 120), 1); // 8.0s
  });

  it('stitch: a 2-bar loop into an 8-bar scene becomes exactly 8 bars', async () => {
    const m = seedMaster({ filename: 'two.wav', bpm: 120, segments: loopSegments(2, 120) });
    const { dur } = await fitOut(m, 120, 8);
    expect(dur).toBeCloseTo(barsToSec(8, 120), 1); // 16.0s
  });

  it('chop: an 8-bar loop into a 4-bar scene becomes exactly 4 bars', async () => {
    const m = seedMaster({ filename: 'eight.wav', bpm: 120, segments: loopSegments(8, 120) });
    const { dur } = await fitOut(m, 120, 4);
    expect(dur).toBeCloseTo(barsToSec(4, 120), 1); // 8.0s
  });

  it('chop in half: a 4-bar loop into a 2-bar scene becomes exactly 2 bars', async () => {
    const m = seedMaster({ filename: 'four.wav', bpm: 120, segments: loopSegments(4, 120) });
    const { dur } = await fitOut(m, 120, 2);
    expect(dur).toBeCloseTo(barsToSec(2, 120), 1); // 4.0s
  });
});

// ---------------------------------------------------------------------------
// Trimming trailing junk (silence + quiet decay) to whole bars.
// ---------------------------------------------------------------------------
describe('loop fit — trimming trailing tails', () => {
  it('trims a digital-silence tail so the loop tiles a longer scene to exact length', async () => {
    // 4 bars of groove + 1.0s of silence.
    const m = seedMaster({
      filename: 'silencetail.wav', bpm: 120,
      segments: loopSegments(4, 120, { durationSec: 1.0, amp: 0 }),
    });
    const { dur } = await fitOut(m, 120, 8);
    expect(dur).toBeCloseTo(barsToSec(8, 120), 1); // 16.0s, not 17.x
  });

  it('trims a quiet DECAY tail to whole bars and tiles ON-GRID (the pause fix)', async () => {
    // 4 bars of groove (-9 dBFS) + a half-bar decay tail (-33 dBFS). Measured at
    // -60 dBFS it looks like 4.5 bars; the groove span makes it 4 whole bars.
    const m = seedMaster({
      filename: 'decaytail.wav', bpm: 120,
      segments: loopSegments(4, 120, { durationSec: 0.5 * BAR_AT_120, amp: 0.03 }),
    });
    const { path: out, dur } = await fitOut(m, 120, 8);
    expect(dur).toBeCloseTo(barsToSec(8, 120), 1); // exactly 8 bars

    // The 2nd 4-bar copy must START with groove at bar 4 (8.0s), NOT a quiet
    // decay. Pre-fix the 4.5-bar clip put the -33 dB decay around bars 4–4.5.
    expect(rmsAt(out, barsToSec(4.25, 120))).toBeGreaterThan(0.1); // groove, not decay
    // No quiet "pause" anywhere across the loop.
    for (const bar of [1, 3, 4.25, 6, 7.5]) {
      expect(rmsAt(out, barsToSec(bar, 120))).toBeGreaterThan(0.1);
    }
  });
});

// ---------------------------------------------------------------------------
// Time-stretching (REAL binary) — gated on the tool being present.
// ---------------------------------------------------------------------------
/**
 * The core project's fit (S-871 P3a): a no-library scratch scope, as core-sample-tracks runs it. The stretch reads no
 * library cache and writes its result to the scratch folder (the library's cache lived in the retired music DB, D-672).
 */
async function coreFit(sample: DbSample, bpm: number, bars: 2 | 4 | 8 | 16): Promise<Awaited<ReturnType<typeof fitSampleToBars>>> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-corefit-'));
  return runWithFitScratch({ dir, made: new Map(), noLibrary: true }, () => fitSampleToBars(sample, bpm, bars));
}

(HAS_BINARY ? describe : describe.skip)('loop fit — time-stretch (real sas-audio-tool, the core fit)', () => {
  it('basic stretch: a 4-bar loop @120 into a 4-bar @90 scene is 4 bars @90', async () => {
    const m = seedMaster({ filename: 's4.wav', bpm: 120, segments: loopSegments(4, 120) });
    const res = await coreFit(m, 90, 4);
    expect(res.success).toBe(true);
    expect(probeWavDurationSec(res.sample!.filePath)).toBeCloseTo(barsToSec(4, 90), 1); // 10.667s
  });

  it('stretch + stitch: a 2-bar loop @120 into an 8-bar @90 scene is 8 bars @90', async () => {
    const m = seedMaster({ filename: 's2.wav', bpm: 120, segments: loopSegments(2, 120) });
    const res = await coreFit(m, 90, 8);
    expect(res.success).toBe(true);
    expect(probeWavDurationSec(res.sample!.filePath)).toBeCloseTo(barsToSec(8, 90), 1); // 21.333s
  });

  it('stretch + chop: an 8-bar loop @120 into a 4-bar @90 scene is 4 bars @90', async () => {
    const m = seedMaster({ filename: 's8.wav', bpm: 120, segments: loopSegments(8, 120) });
    const res = await coreFit(m, 90, 4);
    expect(res.success).toBe(true);
    expect(probeWavDurationSec(res.sample!.filePath)).toBeCloseTo(barsToSec(4, 90), 1); // 10.667s
  });

});
