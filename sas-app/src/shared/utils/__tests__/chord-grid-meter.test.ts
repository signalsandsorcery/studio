/**
 * Dense chord-grid slotsPerBar threading (Migration 078): the grid length
 * invariant generalizes from `bars * 4` to `bars * slotsPerBar` (slotsPerBar
 * = the meter's numerator). Default 4 keeps every existing caller identical.
 */

import { describe, it, expect } from '@jest/globals';
import {
  isDenseChordGrid,
  assertDenseChordGrid,
  type StoredChordEntry,
} from '../chord-grid';

function grid(len: number): StoredChordEntry[] {
  return Array.from({ length: len }, (_, i) => ({ root: 'C', quality: 'maj', position: i }));
}

describe('isDenseChordGrid / assertDenseChordGrid — slotsPerBar', () => {
  it('default slotsPerBar (4) preserves the legacy bars×4 check', () => {
    expect(isDenseChordGrid(grid(16), 4)).toBe(true);
    expect(isDenseChordGrid(grid(12), 4)).toBe(false);
  });

  it('slotsPerBar 6 accepts a 12-slot 2-bar grid (6/8)', () => {
    expect(isDenseChordGrid(grid(12), 2, 6)).toBe(true);
    expect(() => assertDenseChordGrid(grid(12), 2, 'test', 6)).not.toThrow();
  });

  it('slotsPerBar 6 rejects the 4/4-shaped 8-entry grid for 2 bars', () => {
    expect(isDenseChordGrid(grid(8), 2, 6)).toBe(false);
    expect(() => assertDenseChordGrid(grid(8), 2, 'test', 6)).toThrow(/12 entries/);
  });

  it('slotsPerBar 3 accepts a 12-slot 4-bar grid (3/4)', () => {
    expect(isDenseChordGrid(grid(12), 4, 3)).toBe(true);
  });

  it('position === index still enforced regardless of slotsPerBar', () => {
    const broken = grid(12);
    broken[5] = { ...broken[5], position: 99 };
    expect(isDenseChordGrid(broken, 2, 6)).toBe(false);
  });
});
