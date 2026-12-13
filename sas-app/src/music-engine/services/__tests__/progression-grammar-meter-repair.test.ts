/**
 * P6 slot-count repair table (multi-meter plan §6) — byte-pins for the
 * musically-aware normalizeCellSlots precedence:
 *   exact → unchanged; 0/1 special cases; divisible → EVEN DISTRIBUTION;
 *   count === grouping length → anchor on strong slots; else sequential +
 *   trailing holds; over-full → slice.
 * The legacy 4-slot table stays byte-identical (also pinned in
 * progression-grammar.test.ts / progression-grammar-meter.test.ts).
 */

import { describe, it, expect } from '@jest/globals';
import { expandCellsToBeats, normalizeCellSlots, parseProgressionCells } from '../progression-grammar';
import { beatGrouping } from '../../../shared/utils/time-signature';

describe('normalizeCellSlots — P6 repair precedence', () => {
  it('legacy 4-slot table is byte-identical (with or without grouping)', () => {
    const g44 = beatGrouping('4/4'); // [4]
    expect(normalizeCellSlots(['A', 'B'], 4, g44)).toEqual(['A', '.', 'B', '.']);
    expect(normalizeCellSlots(['A', 'B', 'C'], 4, g44)).toEqual(['A', 'B', 'C', '.']);
    expect(normalizeCellSlots(['A', 'B', 'C', 'D'], 4, g44)).toEqual(['A', 'B', 'C', 'D']);
    expect(normalizeCellSlots(['A', 'B', 'C', 'D', 'E'], 4, g44)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('even distribution when the bar divides cleanly (task-spec examples)', () => {
    // 2 tokens in 4/4 → 'A . B .' (the legacy half-bar shape).
    expect(normalizeCellSlots(['A', 'B'], 4)).toEqual(['A', '.', 'B', '.']);
    // 2 tokens in 6/8 → 'A . . B . .'.
    expect(normalizeCellSlots(['A', 'B'], 6, beatGrouping('6/8'))).toEqual(['A', '.', '.', 'B', '.', '.']);
    // 3 tokens in 6/8 → every 2 slots (divisibility beats group anchoring).
    expect(normalizeCellSlots(['A', 'B', 'C'], 6, beatGrouping('6/8'))).toEqual(['A', '.', 'B', '.', 'C', '.']);
    // 3 tokens in 12/8 → every 4 slots.
    expect(normalizeCellSlots(['A', 'B', 'C'], 12, beatGrouping('12/8'))).toEqual([
      'A', '.', '.', '.', 'B', '.', '.', '.', 'C', '.', '.', '.',
    ]);
  });

  it('anchors on strong slots when the token count matches the grouping', () => {
    // 3 tokens in 7/8 [2,2,3] → slots 1, 3, 5 (0-based 0, 2, 4).
    expect(normalizeCellSlots(['A', 'B', 'C'], 7, beatGrouping('7/8'))).toEqual([
      'A', '.', 'B', '.', 'C', '.', '.',
    ]);
    // 2 tokens in 5/8 [2,3] → slots 1, 3.
    expect(normalizeCellSlots(['A', 'B'], 5, beatGrouping('5/8'))).toEqual(['A', '.', 'B', '.', '.']);
    // Same slot count, different meter: 2 tokens in 5/4 [3,2] → slots 1, 4.
    expect(normalizeCellSlots(['A', 'B'], 5, beatGrouping('5/4'))).toEqual(['A', '.', '.', 'B', '.']);
  });

  it('sequential + trailing holds when neither divisible nor group-matched', () => {
    // 4 tokens in 7/8 (7 % 4 ≠ 0; grouping length 3 ≠ 4).
    expect(normalizeCellSlots(['A', 'B', 'C', 'D'], 7, beatGrouping('7/8'))).toEqual([
      'A', 'B', 'C', 'D', '.', '.', '.',
    ]);
    // Without grouping info the anchor rule is skipped → sequential.
    expect(normalizeCellSlots(['A', 'B', 'C'], 7)).toEqual(['A', 'B', 'C', '.', '.', '.', '.']);
  });

  it('exact / over-full / degenerate counts', () => {
    expect(normalizeCellSlots(['A', 'B', 'C', 'D', 'E', 'F', 'G'], 7)).toEqual([
      'A', 'B', 'C', 'D', 'E', 'F', 'G',
    ]);
    expect(normalizeCellSlots(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'], 7)).toEqual([
      'A', 'B', 'C', 'D', 'E', 'F', 'G',
    ]);
    expect(normalizeCellSlots([], 6)).toEqual(['.']);
    expect(normalizeCellSlots(['A'], 6)).toEqual(['A']);
  });
});

describe('expandCellsToBeats — grouping-aware expansion', () => {
  const resolve = (t: string): string | null => (/^[A-G]$/.test(t) ? t : null);

  it('7/8: a grouping-anchored cell expands with holds continuing each group', () => {
    const cells = parseProgressionCells('A B C | D');
    const beats = expandCellsToBeats(cells, 2, resolve, 'A', 7, beatGrouping('7/8'));
    // Bar 1: A anchors slots 1-2, B slots 3-4, C slots 5-7. Bar 2: D whole bar.
    expect(beats).toEqual(['A', 'A', 'B', 'B', 'C', 'C', 'C', 'D', 'D', 'D', 'D', 'D', 'D', 'D']);
  });
});
