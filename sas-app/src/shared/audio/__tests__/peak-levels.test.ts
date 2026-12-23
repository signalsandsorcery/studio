import { describe, expect, it } from '@jest/globals';
import { PEAK_LEVELS, PeakCollector } from '../peak-levels';

describe('PeakCollector', () => {
  it('keeps the lowest and highest value of each bucket, over both channels, at every level', () => {
    const left = new Float32Array(100);
    const right = new Float32Array(100);
    left[3] = 0.5;
    right[15] = -0.25;
    right[16] = 0.75;
    left[99] = -0.125;
    const peaks = new PeakCollector(100);
    peaks.add(0, left, 100);
    peaks.add(0, right, 100);
    const [fine, next, coarse] = peaks.levels();
    expect(Array.from(fine.max)).toEqual([0.5, 0.75, 0, 0, 0, 0, 0]);
    expect(Array.from(fine.min)).toEqual([-0.25, 0, 0, 0, 0, 0, -0.125]);
    expect([Array.from(next.min), Array.from(next.max)]).toEqual([[-0.25, -0.125], [0.75, 0]]);
    expect([Array.from(coarse.min), Array.from(coarse.max)]).toEqual([[-0.25], [0.75]]);
    expect(peaks.levels().map((level) => level.samplesPerPeak)).toEqual(PEAK_LEVELS);
  });

  it('reads interleaved pieces as it reads whole channels', () => {
    const frames = 5000;
    const left = Float32Array.from({ length: frames }, (_, i) => Math.sin(i / 9) * 0.9);
    const right = Float32Array.from({ length: frames }, (_, i) => Math.cos(i / 31) * 1.5);
    const mixed = Float32Array.from({ length: frames * 2 }, (_, i) => (i % 2 ? right : left)[i >> 1]);
    const whole = new PeakCollector(frames);
    whole.add(0, left, frames);
    whole.add(0, right, frames);
    const pieces = new PeakCollector(frames);
    for (let start = 0; start < frames; start += 777) {
      const block = mixed.subarray(start * 2, (start + 777) * 2);
      for (const c of [0, 1]) pieces.add(start, block, block.length / 2, c, 2);
    }
    expect(pieces.levels()).toEqual(whole.levels());
    // Beyond full scale is drawn at full scale.
    expect(Math.max(...whole.levels()[4].max)).toBe(1);
    expect(Math.min(...whole.levels()[4].min)).toBe(-1);
  });

  it('draws what nothing was read into as silence', () => {
    for (const { min, max } of new PeakCollector(40).levels()) {
      expect([...min, ...max].every((v) => v === 0)).toBe(true);
    }
  });
});
