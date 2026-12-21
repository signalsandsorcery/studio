import { describe, it, expect } from '@jest/globals';
import { dbToLinear, linearToDbFloored } from '../db-linear';

describe('db-linear shared helpers', () => {
  it('converts dB to linear gain accurately', () => {
    expect(dbToLinear(0)).toBe(1);
    expect(dbToLinear(-6)).toBeCloseTo(0.501187, 5);
    expect(dbToLinear(-20)).toBeCloseTo(0.1, 6);
    expect(dbToLinear(6)).toBeCloseTo(1.995262, 5);
  });

  it('converts linear gain to floored dB across zero, negative, non-finite, and positive inputs', () => {
    expect(linearToDbFloored(1)).toBe(0);
    expect(linearToDbFloored(0.1)).toBeCloseTo(-20, 6);
    expect(linearToDbFloored(0, -60)).toBe(-60);
    expect(linearToDbFloored(-0.5, -96)).toBe(-96);
    expect(linearToDbFloored(Number.NaN, -96)).toBe(-96);
    expect(linearToDbFloored(1e-12, -96)).toBe(-96);
  });
});
