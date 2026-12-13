/**
 * The treatment steps on the phone (S-198): trim-range and concat are EXACT
 * (sas-audio-tool's banker's rounding, zero padding, reverse after the trim);
 * filter-sweep, tape-stop and reverb are approximate — checked for what
 * they must do, within tolerance.
 */
import { describe, expect, it } from 'vitest';

import { bankerRound, concat, filterSweep, reverb, tapeStop, trimRange } from '../dsp';

const SR = 48000;
const ramp = (n: number, from = 0) => Float32Array.from({ length: n }, (_, i) => from + i);
const sine = (hz: number, seconds: number) => Float32Array.from({ length: Math.round(seconds * SR) }, (_, i) => Math.sin((2 * Math.PI * hz * i) / SR));
const rms = (x: Float32Array, a: number, b: number) => Math.sqrt(x.subarray(a, b).reduce((s, v) => s + v * v, 0) / Math.max(1, b - a));

describe('exact steps', () => {
  it("banker's rounding, like the tool (and Python)", () => {
    expect([0.5, 1.5, 2.5, 2.4999, 2.6].map(bankerRound)).toEqual([0, 2, 2, 2, 3]);
  });

  it('trim-range: banker-rounded start and length in frames at the bpm; zero-padded past the end; reversed after', () => {
    // 120 bpm at 48 kHz: 24000 frames a beat; the input is 10 frames, so a tiny bpm to land on frames.
    const input = [ramp(10, 1)];
    const spb = 1; // start / duration in "beats" of 1 frame: bpm = 60 × sr
    const bpm = 60 * SR * spb;
    expect([...trimRange(input, SR, bpm, 2, 4)[0]]).toEqual([3, 4, 5, 6]);
    expect([...trimRange(input, SR, bpm, 8, 4)[0]]).toEqual([9, 10, 0, 0]); // past the end: zeros
    expect([...trimRange(input, SR, bpm, 2, 4, true)[0]]).toEqual([6, 5, 4, 3]);
    expect([...trimRange(input, SR, bpm, 2.5, 2)[0]]).toEqual([3, 4]); // 2.5 → 2 (half to even)
    expect(trimRange([sine(440, 1)], SR, 120, 0.25, 0.5)[0].length).toBe(12000);
  });

  it('concat: back to back, sample for sample', () => {
    const a = [ramp(3, 1), ramp(3, 10)];
    const b = [ramp(2, 4), ramp(2, 13)];
    expect(concat([a, b]).map((ch) => [...ch])).toEqual([
      [1, 2, 3, 4, 5],
      [10, 11, 12, 13, 14],
    ]);
  });
});

describe('approximate steps', () => {
  it('a low-pass sweep down takes a 5 kHz tone away by the end; a high-pass sweep up takes a 100 Hz tone away', () => {
    const tone = sine(5000, 1);
    const lp = filterSweep([tone], SR, 'lowpass', 20000, 200, 'exp')[0];
    expect(rms(lp, 4800, 12000)).toBeGreaterThan(0.5);
    expect(rms(lp, 40000, 48000)).toBeLessThan(0.05);
    const low = sine(100, 1);
    const hp = filterSweep([low], SR, 'highpass', 20, 4000, 'exp')[0];
    expect(rms(hp, 4800, 12000)).toBeGreaterThan(0.5);
    expect(rms(hp, 40000, 48000)).toBeLessThan(0.05);
  });

  it('tape-stop: untouched until the span, then slows to silence; the length stays', () => {
    const tone = sine(1000, 1);
    const out = tapeStop([tone], SR, 0.5)[0];
    expect(out.length).toBe(tone.length);
    expect([...out.subarray(0, 24000)]).toEqual([...tone.subarray(0, 24000)]);
    const crossings = (x: Float32Array, a: number, b: number) => {
      let n = 0;
      for (let i = a + 1; i < b; i++) if (Math.sign(x[i]) !== Math.sign(x[i - 1])) n++;
      return n;
    };
    expect(crossings(out, 24000, 30000)).toBeGreaterThan(crossings(out, 40000, 46000)); // the pitch falls
    expect(rms(out, 47500, 48000)).toBeLessThan(0.05);
  });

  it('reverb: rings on past the input, keeps the dry signal', () => {
    const hit = new Float32Array(4800);
    hit[0] = 1;
    hit[1] = -0.5;
    const out = reverb([hit, hit], SR, 0.85, 0.35, 0.6)[0];
    expect(out.length).toBe(4800 + 1.5 * SR);
    expect(out[0]).toBeGreaterThan(0.5); // dry
    expect(rms(out, 4800, 4800 + 24000)).toBeGreaterThan(1e-4); // the tail
  });
});
