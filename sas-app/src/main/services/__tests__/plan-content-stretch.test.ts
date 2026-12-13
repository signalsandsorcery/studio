/**
 * Unit tests for `planContentStretch` — the pure planner that turns a measured
 * content span + a (possibly wrong/rounded) stored BPM into an effective source
 * tempo that lands the stretched content on the target bar grid.
 *
 * Pure arithmetic, no I/O — these assert the core math the Phase-1 diagnosis
 * validated empirically (mean grid error 0.20 → 0.01 bars).
 */
import { describe, it, expect } from '@jest/globals';
import { planContentStretch } from '../sample-bars-fit-service';

/** Content seconds for `bars` whole bars at `bpm` (4/4). */
const barsToSec = (bars: number, bpm: number): number => (bars * 240) / bpm;

/** The stretched content span = contentSpan * effSource/target. Should be whole bars at target. */
const stretchedBars = (contentSpanSec: number, effBpm: number, targetBpm: number): number => {
  const stretchedSec = (contentSpanSec * effBpm) / targetBpm;
  return stretchedSec / barsToSec(1, targetBpm);
};

describe('planContentStretch', () => {
  it('derives an effective source tempo that lands content exactly on the target grid', () => {
    const contentSpan = barsToSec(4, 90); // 10.667s of true 4-bar @ 90 content
    const plan = planContentStretch(contentSpan, 90, 120);
    expect(plan).not.toBeNull();
    expect(plan!.impliedBars).toBe(4);
    expect(plan!.effectiveSourceBpm).toBeCloseTo(90, 5);
    // content fills exactly 4 bars at the target
    expect(stretchedBars(contentSpan, plan!.effectiveSourceBpm, 120)).toBeCloseTo(4, 6);
    expect(plan!.rate).toBeGreaterThanOrEqual(0.5);
    expect(plan!.rate).toBeLessThanOrEqual(2.0);
    expect(plan!.octaveFolded).toBe(false);
  });

  it('corrects a wrong/rounded stored BPM (true 110.4 content stored as 110)', () => {
    const contentSpan = barsToSec(4, 110.4); // real tempo 110.4
    const plan = planContentStretch(contentSpan, 110, 91); // stored a rounded 110
    expect(plan).not.toBeNull();
    expect(plan!.impliedBars).toBe(4);
    // effective tempo recovers the TRUE tempo, not the stored rounded one
    expect(plan!.effectiveSourceBpm).toBeCloseTo(110.4, 1);
    expect(stretchedBars(contentSpan, plan!.effectiveSourceBpm, 91)).toBeCloseTo(4, 6);
  });

  it('is independent of the stored BPM error magnitude (grid still lands)', () => {
    const contentSpan = barsToSec(4, 100); // true 4 bars @ 100
    // feed deliberately-off stored BPMs; impliedBars stays 4, grid still lands
    for (const wrongStored of [98, 99, 101, 102]) {
      const plan = planContentStretch(contentSpan, wrongStored, 128);
      expect(plan).not.toBeNull();
      expect(plan!.impliedBars).toBe(4);
      expect(stretchedBars(contentSpan, plan!.effectiveSourceBpm, 128)).toBeCloseTo(4, 6);
    }
  });

  it('octave-folds a too-slow source up to keep the rate within [0.5, 2.0]', () => {
    const contentSpan = barsToSec(4, 60); // 16s
    const plan = planContentStretch(contentSpan, 60, 140); // raw rate 140/60 = 2.33 → out of range
    expect(plan).not.toBeNull();
    expect(plan!.octaveFolded).toBe(true);
    expect(plan!.impliedBars).toBe(8); // 4 → 8
    expect(plan!.effectiveSourceBpm).toBeCloseTo(120, 5); // recovers a sane tempo
    expect(plan!.rate).toBeGreaterThanOrEqual(0.5);
    expect(plan!.rate).toBeLessThanOrEqual(2.0);
  });

  it('octave-folds a too-fast source down (double-time detection)', () => {
    const contentSpan = barsToSec(8, 200); // 8 "bars" @ 200 == real 4 bars @ 100
    const plan = planContentStretch(contentSpan, 200, 91); // raw rate 91/200 = 0.455 → out of range
    expect(plan).not.toBeNull();
    expect(plan!.octaveFolded).toBe(true);
    expect(plan!.rate).toBeGreaterThanOrEqual(0.5);
    expect(plan!.rate).toBeLessThanOrEqual(2.0);
  });

  it('snaps a near-miss implied-bar count to a musical length', () => {
    // content measures 3.97 bars at stored tempo → should snap to 4, not stay 4 by luck
    const contentSpan = 3.97 * barsToSec(1, 100);
    const plan = planContentStretch(contentSpan, 100, 110);
    expect(plan).not.toBeNull();
    expect(plan!.impliedBars).toBe(4);
  });

  it('leaves a genuinely odd-length (3-bar) loop on its rounded value', () => {
    const contentSpan = barsToSec(3, 120);
    const plan = planContentStretch(contentSpan, 120, 100);
    expect(plan).not.toBeNull();
    expect(plan!.impliedBars).toBe(3); // not snapped to 2 or 4
  });

  it('falls back (null) for a clearly-fractional length so legacy preserves the odd loop', () => {
    // 2.3 bars at the stored tempo — too far from a whole bar to confidently
    // stretch onto the grid; must not be forced to 2 bars.
    const contentSpan = 2.3 * barsToSec(1, 120);
    expect(planContentStretch(contentSpan, 120, 120)).toBeNull();
    expect(planContentStretch(contentSpan, 120, 100)).toBeNull();
  });

  it('returns null when no in-range stretch plan exists (extreme, unfoldable)', () => {
    const contentSpan = barsToSec(1, 240); // 1 bar @ 240, odd bar count can't fold down
    const plan = planContentStretch(contentSpan, 240, 91); // rate 0.379, bars=1 → null
    expect(plan).toBeNull();
  });

  it('rejects invalid inputs', () => {
    expect(planContentStretch(0, 120, 120)).toBeNull();
    expect(planContentStretch(4, 0, 120)).toBeNull();
    expect(planContentStretch(4, 120, 0)).toBeNull();
  });
});
