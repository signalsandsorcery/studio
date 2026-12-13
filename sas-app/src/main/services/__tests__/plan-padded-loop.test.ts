/**
 * Arbitrary-length loops are padded up to the next musical length (1/2/4/8/16
 * bars) — a 3.25-bar import becomes a 4-bar loop with 0.75 bar of silence.
 */
import { describe, it, expect } from '@jest/globals';
import { planPaddedLoop } from '../sample-bars-fit-service';

const sec = (bars: number, bpm: number): number => (bars * 240) / bpm;

describe('planPaddedLoop', () => {
  it('pads a fractional loop up to the next musical length', () => {
    expect(planPaddedLoop(sec(3.25, 120), 120, 120)?.impliedBars).toBe(4);
    expect(planPaddedLoop(sec(1.5, 120), 120, 120)?.impliedBars).toBe(2);
    expect(planPaddedLoop(sec(4.5, 120), 120, 120)?.impliedBars).toBe(8);
    expect(planPaddedLoop(sec(9, 120), 120, 120)?.impliedBars).toBe(16);
    expect(planPaddedLoop(sec(0.9, 120), 120, 120)?.impliedBars).toBe(1);
  });

  it('pads an odd whole-bar count (3, 6, 12) to the next power of two', () => {
    expect(planPaddedLoop(sec(3, 100), 100, 100)?.impliedBars).toBe(4);
    expect(planPaddedLoop(sec(6, 100), 100, 100)?.impliedBars).toBe(8);
    expect(planPaddedLoop(sec(12, 100), 100, 100)?.impliedBars).toBe(16);
  });

  it('rounds a hair-over musical length DOWN (1/16-bar tolerance), never up to double', () => {
    expect(planPaddedLoop(sec(4.03, 120), 120, 120)?.impliedBars).toBe(4);
    expect(planPaddedLoop(sec(16.05, 120), 120, 120)?.impliedBars).toBe(16);
    expect(planPaddedLoop(sec(4.1, 120), 120, 120)?.impliedBars).toBe(8);
  });

  it('supports loops up to 16 bars and refuses longer ones', () => {
    expect(planPaddedLoop(sec(16, 90), 90, 90)?.impliedBars).toBe(16);
    expect(planPaddedLoop(sec(16.5, 90), 90, 90)).toBeNull();
  });

  it('carries the stretch rate from the source tempo and guards the engine range', () => {
    const plan = planPaddedLoop(sec(3.25, 120), 120, 90);
    expect(plan?.impliedBars).toBe(4);
    expect(plan?.effectiveSourceBpm).toBe(120);
    expect(plan?.rate).toBeCloseTo(0.75, 6);
    expect(planPaddedLoop(sec(3.25, 60), 60, 150)).toBeNull(); // rate 2.5 > 2.0
    expect(planPaddedLoop(0, 120, 120)).toBeNull();
  });
});
