/**
 * @jest-environment node
 *
 * S-411 — the pure audio half of readTrackOnsets: mono decoding (PCM and float), the loop span, the detector's cyclic
 * copy, the fold of the detector's attack times back onto one loop pass, and the interim peak strength.
 */
import { describe, it, expect, afterAll } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  ONSET_SNAP_FRAMES,
  cyclicAnalysisBuffer,
  foldDetectorTimes,
  loopPeriod,
  peakAbs,
  peakStrengths,
  readWavMono,
  wrapFramesFor,
  writeMonoFloatWav,
} from '../onset-audio';
import { writePcm16Wav } from './drum-loop-fixture';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s411-audio-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('readWavMono', () => {
  it('a 16-bit stereo WAV → the mean of its channels', async () => {
    const p = path.join(tmp, 'pcm.wav');
    writePcm16Wav(p, new Float32Array([0, 0.5, -0.25]), 22050, 2);
    const { samples, sampleRate } = await readWavMono(p);
    expect(sampleRate).toBe(22050);
    expect(Array.from(samples).map((v) => Math.round(v * 1000) / 1000)).toEqual([0, 0.5, -0.25]);
  });

  it('a 32-bit float WAV (what this module writes for the detector) reads back exactly, above 0 dBFS too', async () => {
    const p = path.join(tmp, 'float.wav');
    await writeMonoFloatWav(p, new Float32Array([0.25, -1.5, 2]), 48000);
    const { samples, sampleRate } = await readWavMono(p);
    expect(sampleRate).toBe(48000);
    expect(Array.from(samples)).toEqual([0.25, -1.5, 2]);
  });

  it('an unsupported format is an error, not a guess', async () => {
    const p = path.join(tmp, 'alaw.wav');
    writePcm16Wav(p, new Float32Array([0.1]), 8000, 1);
    const buf = fs.readFileSync(p);
    buf.writeUInt16LE(6, 20); // A-law
    fs.writeFileSync(p, buf);
    await expect(readWavMono(p)).rejects.toThrow(/unsupported WAV format/);
  });
});

describe('loop span and the cyclic copy', () => {
  it('loopPeriod cuts a long bounce and pads a short one with silence', () => {
    expect(Array.from(loopPeriod(new Float32Array([1, 2, 3, 4]), 3))).toEqual([1, 2, 3]);
    expect(Array.from(loopPeriod(new Float32Array([1, 2]), 4))).toEqual([1, 2, 0, 0]);
    expect(peakAbs(new Float32Array([0.1, -0.7, 0.3]))).toBeCloseTo(0.7);
    expect(peakAbs(new Float32Array(5))).toBe(0);
  });

  it('cyclicAnalysisBuffer is [tail | loop | head], the wrap capped at the loop length', () => {
    const loop = new Float32Array([1, 2, 3, 4, 5]);
    expect(Array.from(cyclicAnalysisBuffer(loop, 2))).toEqual([4, 5, 1, 2, 3, 4, 5, 1, 2]);
    expect(Array.from(cyclicAnalysisBuffer(loop, 9))).toEqual([1, 2, 3, 4, 5, 1, 2, 3, 4, 5, 1, 2, 3, 4, 5]);
    expect(wrapFramesFor(100_000, 44100)).toBe(44100);
    expect(wrapFramesFor(1000, 44100)).toBe(1000);
  });
});

describe('foldDetectorTimes', () => {
  const sr = 44100;
  const pad = 44100;
  const D = 4;
  const snap = ONSET_SNAP_FRAMES / sr;
  /** A true loop time as the detector reports it in the cyclic copy: the attack, after the wrap (#559, no offset). */
  const reported = (t: number): number => t + pad / sr;

  it('removes the wrap and nothing else: the tool\'s true attack times come back as they are (#559)', () => {
    const out = foldDetectorTimes([reported(0.5), reported(1.25)], { padFrames: pad, sampleRate: sr, durationSec: D });
    expect(out.map((o) => o.timeSec)).toEqual([expect.closeTo(0.5, 9), expect.closeTo(1.25, 9)]);
    expect(out.map((o) => o.index)).toEqual([0, 1]);
  });

  it('each loop instant once: the tail copy and the head copy of the downbeat give ONE hit at 0', () => {
    // The downbeat as the tail copy sees it (a hair early) and as the head copy sees it (one loop later).
    const times = [reported(-0.004), reported(2), reported(D - 0.004), reported(D + 0.3)];
    const out = foldDetectorTimes(times, { padFrames: pad, sampleRate: sr, durationSec: D });
    expect(out.map((o) => o.timeSec)).toEqual([0, expect.closeTo(2, 9)]);
    expect(out.map((o) => o.index)).toEqual([0, 1]);
  });

  it('a hit more than one snap before the end is the end of the loop, not the downbeat', () => {
    const t = D - 3 * snap;
    const out = foldDetectorTimes([reported(t - D), reported(t)], { padFrames: pad, sampleRate: sr, durationSec: D });
    expect(out.map((o) => o.timeSec)).toEqual([expect.closeTo(t, 9)]);
    expect(out[0].index).toBe(1);
  });

  it('drops non-finite times', () => {
    expect(foldDetectorTimes([Number.NaN, Infinity], { padFrames: pad, sampleRate: sr, durationSec: D })).toEqual([]);
  });
});

describe('peakStrengths (strategy A, interim)', () => {
  it('the peak |sample| in [t, t + 50 ms), read cyclically', () => {
    const sr = 1000; // 50 samples per window
    const loop = new Float32Array(200);
    loop[10] = -0.8; // inside [0, 50)
    loop[60] = 0.3; // outside [0, 50), inside [50, 100)
    loop[5] = 0.2; // the loop's head, reached from a hit near the end
    expect(peakStrengths(loop, sr, [0, 0.05, 0.18])).toEqual([expect.closeTo(0.8, 6), expect.closeTo(0.3, 6), expect.closeTo(0.8, 6)]);
    expect(peakStrengths(new Float32Array(0), sr, [0])).toEqual([0]);
  });
});
