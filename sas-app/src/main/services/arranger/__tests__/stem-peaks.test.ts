/**
 * Stem waveform peaks (S-101): one pass of a cyclic stem as min / max per
 * bucket (channels merged, [-1, 1]) at 16 / 64 / 256 / 1024 / 4096 frames per
 * peak, cached beside the stem and re-read only while the WAV is unchanged.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  PEAK_LEVELS,
  computeStemPeaks,
  peaksPathFor,
  readPeaksSidecar,
  stemPeaks,
  stemPeaksKey,
} from '../stem-peaks';
import { writeWavFile, type WavEncoding } from './arranger-stem-fixtures';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-stem-peaks-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A stereo stem of `frames` frames: silence except the given (frame, left, right) samples. */
function stem(name: string, frames: number, marks: Array<[number, number, number]>, encoding: WavEncoding = 'float32'): string {
  const samples = new Float64Array(frames * 2);
  for (const [frame, left, right] of marks) {
    samples[frame * 2] = left;
    samples[frame * 2 + 1] = right;
  }
  const file = path.join(dir, name);
  writeWavFile(file, samples, 2, 48000, encoding);
  return file;
}

describe('computeStemPeaks', () => {
  it('reads one pass at every level: lengths ceil(frames / samplesPerPeak), channels merged', async () => {
    const frames = 10_000; // not a multiple of any level: the last bucket is partial
    const file = stem('a.wav', frames, [
      [0, 0.25, -0.5], // bucket 0: max 0.25, min -0.5 (both channels count)
      [40, 0.9, 0.1], // 16-frame bucket 2
      [9_999, -0.75, 0.3], // the last frame: the partial last bucket
    ]);
    const peaks = await computeStemPeaks(file);
    expect(peaks).toMatchObject({ loopFrames: frames, sampleRate: 48000 });
    expect(peaks.levels.map((l) => l.samplesPerPeak)).toEqual([...PEAK_LEVELS]);
    for (const level of peaks.levels) {
      expect(level.min).toBeInstanceOf(Float32Array);
      expect(level.min.length).toBe(Math.ceil(frames / level.samplesPerPeak));
      expect(level.max.length).toBe(level.min.length);
    }
    const [fine, lane] = peaks.levels;
    expect([fine.min[0], fine.max[0]]).toEqual([-0.5, 0.25]);
    expect(fine.max[2]).toBeCloseTo(0.9, 6);
    expect([fine.min[1], fine.max[1]]).toEqual([0, 0]); // silence
    const last = fine.min.length - 1;
    expect(fine.min[last]).toBeCloseTo(-0.75, 6);
    expect(fine.max[last]).toBeCloseTo(0.3, 6);
    // A coarser level holds the extremes of the finer buckets it covers.
    expect(lane.min[0]).toBeCloseTo(-0.5, 6);
    expect(lane.max[0]).toBeCloseTo(0.9, 6);
    const coarsest = peaks.levels[peaks.levels.length - 1];
    expect(coarsest.min.length).toBe(3);
    expect(coarsest.min[2]).toBeCloseTo(-0.75, 6);
  });

  it('clamps an over-full float stem to [-1, 1] and reads integer stems too', async () => {
    const hot = await computeStemPeaks(stem('hot.wav', 64, [[3, 1.6, -2]]));
    expect([hot.levels[0].min[0], hot.levels[0].max[0]]).toEqual([-1, 1]);
    const int16 = await computeStemPeaks(stem('int16.wav', 64, [[3, 0.5, -0.5]], 'int16'));
    expect(int16.levels[0].max[0]).toBeCloseTo(0.5, 3);
    expect(int16.levels[0].min[0]).toBeCloseTo(-0.5, 3);
  });
});

describe('the peaks cache (beside the stem)', () => {
  it('writes `<stem>.peaks` once and reads it back identically', async () => {
    const file = stem('b.wav', 5_000, [[100, 0.5, 0.5]]);
    const first = await stemPeaks(file);
    expect(fs.existsSync(peaksPathFor(file))).toBe(true);
    const cached = readPeaksSidecar(file);
    expect(cached).not.toBeNull();
    expect(cached?.loopFrames).toBe(first?.loopFrames);
    expect(cached?.levels.map((l) => [l.samplesPerPeak, Array.from(l.min), Array.from(l.max)])).toEqual(
      first?.levels.map((l) => [l.samplesPerPeak, Array.from(l.min), Array.from(l.max)])
    );
  });

  it('a re-rendered stem (new size or mtime) never serves the old peaks', async () => {
    const file = stem('c.wav', 5_000, [[100, 0.5, 0.5]]);
    await stemPeaks(file);
    const keyBefore = stemPeaksKey(file, false);
    stem('c.wav', 6_000, [[100, -0.25, -0.25]]); // same path, new render
    expect(readPeaksSidecar(file)).toBeNull();
    expect(stemPeaksKey(file, false)).not.toBe(keyBefore);
    const fresh = await stemPeaks(file);
    expect(fresh?.loopFrames).toBe(6_000);
    expect(fresh?.levels[0].min[6]).toBeCloseTo(-0.25, 6);
  });

  it('a garbled sidecar is ignored and replaced', async () => {
    const file = stem('d.wav', 2_000, [[10, 0.5, 0.5]]);
    fs.writeFileSync(peaksPathFor(file), 'not peaks');
    expect(readPeaksSidecar(file)).toBeNull();
    const peaks = await stemPeaks(file);
    expect(peaks?.loopFrames).toBe(2_000);
    expect(readPeaksSidecar(file)).not.toBeNull();
  });

  it('computes once when asked concurrently; a missing stem is null', async () => {
    const file = stem('e.wav', 50_000, [[10, 0.5, 0.5]]);
    const a = stemPeaks(file);
    const b = stemPeaks(file);
    expect(b).toBe(a);
    await a;
    expect(await stemPeaks(path.join(dir, 'gone.wav'))).toBeNull();
    expect(stemPeaksKey(path.join(dir, 'gone.wav'), false)).toBeNull();
  });

  it('the key names the level set (the lanes vs the wave editor)', () => {
    const file = stem('f.wav', 100, []);
    expect(stemPeaksKey(file, false)).not.toBe(stemPeaksKey(file, true));
  });
});
