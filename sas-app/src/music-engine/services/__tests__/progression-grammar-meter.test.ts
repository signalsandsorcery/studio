/**
 * Progression-grammar slotsPerBar threading (Migration 078): the default
 * (4) path must stay byte-identical to the historical grammar; non-4 slot
 * counts use the P6 musically-aware repair table (even distribution when
 * the bar divides cleanly, group anchoring when the token count matches the
 * meter's grouping, sequential + trailing holds otherwise).
 */

import { describe, it, expect } from '@jest/globals';
import {
  normalizeCellSlots,
  expandCellsToBeats,
  parseProgressionCells,
  GRAMMAR_BEATS_PER_BAR,
} from '../progression-grammar';

describe('normalizeCellSlots — slotsPerBar', () => {
  it('default (omitted) is byte-identical to the historical 4-slot repair table', () => {
    expect(normalizeCellSlots([])).toEqual(['.']);
    expect(normalizeCellSlots(['A'])).toEqual(['A']);
    expect(normalizeCellSlots(['A', 'B'])).toEqual(['A', '.', 'B', '.']);
    expect(normalizeCellSlots(['A', 'B', 'C'])).toEqual(['A', 'B', 'C', '.']);
    expect(normalizeCellSlots(['A', 'B', 'C', 'D'])).toEqual(['A', 'B', 'C', 'D']);
    expect(normalizeCellSlots(['A', 'B', 'C', 'D', 'E'])).toEqual(['A', 'B', 'C', 'D']);
    // Explicit 4 === omitted.
    expect(normalizeCellSlots(['A', 'B'], GRAMMAR_BEATS_PER_BAR)).toEqual(['A', '.', 'B', '.']);
  });

  it('slotsPerBar 6: exact unchanged, divisible counts distribute evenly, long sliced', () => {
    expect(normalizeCellSlots(['A', 'B', 'C', 'D', 'E', 'F'], 6)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    // P6 repair table: 6 % 2 === 0 → even distribution (half-bar each).
    expect(normalizeCellSlots(['A', 'B'], 6)).toEqual(['A', '.', '.', 'B', '.', '.']);
    expect(normalizeCellSlots(['A', 'B', 'C', 'D', 'E', 'F', 'G'], 6)).toEqual(['A', 'B', 'C', 'D', 'E', 'F']);
    // Single token still means "whole bar".
    expect(normalizeCellSlots(['A'], 6)).toEqual(['A']);
    expect(normalizeCellSlots([], 6)).toEqual(['.']);
  });
});

describe('expandCellsToBeats — slotsPerBar', () => {
  const resolve = (t: string): string | null => (/^[A-G]$/.test(t) ? t : null);

  it('default (omitted) ≡ explicit 4 (legacy identity)', () => {
    const cells = parseProgressionCells('A | B . C . | D');
    const a = expandCellsToBeats(cells, 4, resolve, 'A');
    const b = expandCellsToBeats(cells, 4, resolve, 'A', 4);
    expect(a).toEqual(b);
    expect(a).toHaveLength(16);
  });

  it('slotsPerBar 6 expands 2 bars to 12 resolved slots with holds continuing', () => {
    const cells = parseProgressionCells('A | B');
    const beats = expandCellsToBeats(cells, 2, resolve, 'A', 6);
    expect(beats).toHaveLength(12);
    expect(beats.slice(0, 6)).toEqual(['A', 'A', 'A', 'A', 'A', 'A']);
    expect(beats.slice(6, 12)).toEqual(['B', 'B', 'B', 'B', 'B', 'B']);
  });

  it('slotsPerBar 3 (3/4): a subdivided cell fills exactly 3 slots per bar', () => {
    const cells = parseProgressionCells('A . B | C');
    const beats = expandCellsToBeats(cells, 2, resolve, 'A', 3);
    expect(beats).toEqual(['A', 'A', 'B', 'C', 'C', 'C']);
  });
});
