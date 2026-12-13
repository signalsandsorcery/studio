/**
 * Unit tests for the lane gain-envelope applier (`applyLaneProcessors`).
 *
 * Strategy: write a constant-amplitude WAV, apply a processor, read it back
 * via the same wav-internals decode used in production, and assert the
 * per-frame gain matches the curve math exactly. A constant input makes the
 * applied gain directly observable (decoded[f] === origNorm * gain(f)).
 *
 * bpm/sampleRate are chosen so `samplesPerBeat = round((60/bpm)*sr)` is a
 * clean integer (240) and lanes are small: 4 slots = 960 frames.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { applyLaneProcessors } from '../lane-gain-envelope';
import { decodePcm, readWavInfo } from '../wav-internals';
import type { LaneProcessor } from '../../../shared/types/transition-plan.types';

const BPM = 120;
const SR = 480;
const SAMPLES_PER_BEAT = 240; // round((60/120)*480)
const CONST_VALUE = 10000; // int16
const ORIG_NORM = CONST_VALUE / 0x8000; // decoded float of a CONST_VALUE sample

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-gain-'));
});
afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Write a constant-value 16-bit PCM WAV with `frames` frames. */
function writeConstWav(filePath: string, value: number, frames: number, channels = 1): void {
  const bytesPerSample = 2;
  const dataBytes = frames * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < frames * channels; i++) {
    buf.writeInt16LE(value, 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

/** Read a WAV back as decoded interleaved floats (uses the production reader). */
async function readMono(filePath: string): Promise<Float64Array> {
  const { buffer, info } = await readWavInfo(filePath);
  return decodePcm(buffer, info);
}

function approx(actual: number, expected: number, tol = 0.0008): void {
  expect(Math.abs(actual - expected)).toBeLessThanOrEqual(tol);
}

describe('applyLaneProcessors — equal_power_fade', () => {
  it('fade-in (0→1) follows the sine taper: midpoint gain ≈ 0.707', async () => {
    const wav = path.join(tmpDir, 'fade-in.wav');
    writeConstWav(wav, CONST_VALUE, 4 * SAMPLES_PER_BEAT);
    const procs: LaneProcessor[] = [
      { kind: 'equal_power_fade', start_slot: 0, end_slot: 4, from_gain: 0, to_gain: 1, curve: 'equal_power' },
    ];

    const res = await applyLaneProcessors({ wavPath: wav, processors: procs, bpm: BPM });
    expect(res).toEqual({ applied: 1, skipped: 0 });

    const out = await readMono(wav);
    approx(out[0], 0); // t=0 → gain 0
    approx(out[2 * SAMPLES_PER_BEAT], ORIG_NORM * Math.SQRT1_2); // midpoint → sin(π/4)
    approx(out[out.length - 1], ORIG_NORM, 0.002); // t≈1 → ~full
  });

  it('fade-out (1→0) follows the cosine taper: midpoint gain ≈ 0.707', async () => {
    const wav = path.join(tmpDir, 'fade-out.wav');
    writeConstWav(wav, CONST_VALUE, 4 * SAMPLES_PER_BEAT);
    const procs: LaneProcessor[] = [
      { kind: 'equal_power_fade', start_slot: 0, end_slot: 4, from_gain: 1, to_gain: 0, curve: 'equal_power' },
    ];

    await applyLaneProcessors({ wavPath: wav, processors: procs, bpm: BPM });

    const out = await readMono(wav);
    approx(out[0], ORIG_NORM); // t=0 → full
    approx(out[2 * SAMPLES_PER_BEAT], ORIG_NORM * Math.SQRT1_2); // midpoint → cos(π/4)
    approx(out[out.length - 1], 0, 0.002); // t≈1 → ~0
  });

  it('linear curve: midpoint gain = 0.5', async () => {
    const wav = path.join(tmpDir, 'linear.wav');
    writeConstWav(wav, CONST_VALUE, 4 * SAMPLES_PER_BEAT);
    const procs: LaneProcessor[] = [
      { kind: 'equal_power_fade', start_slot: 0, end_slot: 4, from_gain: 0, to_gain: 1, curve: 'linear' },
    ];

    await applyLaneProcessors({ wavPath: wav, processors: procs, bpm: BPM });

    const out = await readMono(wav);
    approx(out[2 * SAMPLES_PER_BEAT], ORIG_NORM * 0.5);
  });

  it('composes fade-in + fade-out into a crossfade envelope (hold full in the middle)', async () => {
    const wav = path.join(tmpDir, 'compose.wav');
    writeConstWav(wav, CONST_VALUE, 16 * SAMPLES_PER_BEAT);
    const procs: LaneProcessor[] = [
      { kind: 'equal_power_fade', start_slot: 0, end_slot: 4, from_gain: 0, to_gain: 1, curve: 'equal_power' },
      { kind: 'equal_power_fade', start_slot: 12, end_slot: 16, from_gain: 1, to_gain: 0, curve: 'equal_power' },
    ];

    const res = await applyLaneProcessors({ wavPath: wav, processors: procs, bpm: BPM });
    expect(res).toEqual({ applied: 2, skipped: 0 });

    const out = await readMono(wav);
    approx(out[0], 0); // fade-in start
    approx(out[2 * SAMPLES_PER_BEAT], ORIG_NORM * Math.SQRT1_2); // fade-in midpoint
    approx(out[8 * SAMPLES_PER_BEAT], ORIG_NORM); // middle: full (held)
    approx(out[14 * SAMPLES_PER_BEAT], ORIG_NORM * Math.SQRT1_2); // fade-out midpoint
    approx(out[out.length - 1], 0, 0.002); // fade-out end
  });

  it('applies the same gain to both channels of a stereo lane', async () => {
    const wav = path.join(tmpDir, 'stereo.wav');
    writeConstWav(wav, CONST_VALUE, 4 * SAMPLES_PER_BEAT, 2);
    const procs: LaneProcessor[] = [
      { kind: 'equal_power_fade', start_slot: 0, end_slot: 4, from_gain: 1, to_gain: 0, curve: 'equal_power' },
    ];

    await applyLaneProcessors({ wavPath: wav, processors: procs, bpm: BPM });

    const out = await readMono(wav); // interleaved L,R
    const midFrame = 2 * SAMPLES_PER_BEAT;
    approx(out[midFrame * 2], ORIG_NORM * Math.SQRT1_2); // L
    approx(out[midFrame * 2 + 1], ORIG_NORM * Math.SQRT1_2); // R
  });
});

describe('applyLaneProcessors — band_gain (full)', () => {
  it('applies a constant full-band level cut (−6.0206 dB ≈ 0.5×)', async () => {
    const wav = path.join(tmpDir, 'band-full.wav');
    writeConstWav(wav, CONST_VALUE, 4 * SAMPLES_PER_BEAT);
    const procs: LaneProcessor[] = [
      { kind: 'band_gain', band: 'full', start_slot: 0, end_slot: 4, from_gain_db: -6.0206, to_gain_db: -6.0206, curve: 'linear' },
    ];

    const res = await applyLaneProcessors({ wavPath: wav, processors: procs, bpm: BPM });
    expect(res).toEqual({ applied: 1, skipped: 0 });

    const out = await readMono(wav);
    approx(out[0], ORIG_NORM * 0.5);
    approx(out[2 * SAMPLES_PER_BEAT], ORIG_NORM * 0.5);
  });
});

describe('applyLaneProcessors — skips not-yet-renderable kinds', () => {
  it('ignores filter_sweep (handled by the filter-sweep stage) and leaves the WAV unchanged', async () => {
    const wav = path.join(tmpDir, 'skip-filter.wav');
    writeConstWav(wav, CONST_VALUE, 4 * SAMPLES_PER_BEAT);
    const procs: LaneProcessor[] = [
      { kind: 'filter_sweep', filter_type: 'lowpass', start_hz: 20000, end_hz: 200, start_slot: 0, end_slot: 4, curve: 'linear' },
    ];

    // filter_sweep is neither applied here nor "skipped" — the gain pass leaves
    // it for the separate filter-sweep render stage.
    const res = await applyLaneProcessors({ wavPath: wav, processors: procs, bpm: BPM });
    expect(res).toEqual({ applied: 0, skipped: 0 });

    const out = await readMono(wav);
    approx(out[0], ORIG_NORM);
    approx(out[2 * SAMPLES_PER_BEAT], ORIG_NORM);
  });

  it('skips band-limited band_gain (low) and leaves the WAV unchanged', async () => {
    const wav = path.join(tmpDir, 'skip-low.wav');
    writeConstWav(wav, CONST_VALUE, 4 * SAMPLES_PER_BEAT);
    const procs: LaneProcessor[] = [
      { kind: 'band_gain', band: 'low', start_slot: 0, end_slot: 4, from_gain_db: 0, to_gain_db: -60, curve: 'exp' },
    ];

    const res = await applyLaneProcessors({ wavPath: wav, processors: procs, bpm: BPM });
    expect(res).toEqual({ applied: 0, skipped: 1 });

    const out = await readMono(wav);
    approx(out[2 * SAMPLES_PER_BEAT], ORIG_NORM);
  });

  it('applies the gain processor and leaves filter_sweep for the sweep stage', async () => {
    const wav = path.join(tmpDir, 'mixed.wav');
    writeConstWav(wav, CONST_VALUE, 4 * SAMPLES_PER_BEAT);
    const procs: LaneProcessor[] = [
      { kind: 'equal_power_fade', start_slot: 0, end_slot: 4, from_gain: 1, to_gain: 0, curve: 'equal_power' },
      { kind: 'filter_sweep', filter_type: 'highpass', start_hz: 20, end_hz: 5000, start_slot: 0, end_slot: 4, curve: 'linear' },
    ];

    const res = await applyLaneProcessors({ wavPath: wav, processors: procs, bpm: BPM });
    expect(res).toEqual({ applied: 1, skipped: 0 });
  });
});

describe('applyLaneProcessors — no-ops', () => {
  it('returns zero counts and leaves the WAV unchanged for an empty list', async () => {
    const wav = path.join(tmpDir, 'empty.wav');
    writeConstWav(wav, CONST_VALUE, 4 * SAMPLES_PER_BEAT);

    const res = await applyLaneProcessors({ wavPath: wav, processors: [], bpm: BPM });
    expect(res).toEqual({ applied: 0, skipped: 0 });

    const out = await readMono(wav);
    approx(out[0], ORIG_NORM);
  });
});
