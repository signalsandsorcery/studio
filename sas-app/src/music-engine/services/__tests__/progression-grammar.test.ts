/**
 * progression-grammar — the bar-grouped chord notation shared by the contract
 * extractor (Roman tokens) and transition extractor (concrete tokens).
 *
 * Pins: dual-grammar parsing (legacy hyphen list stays one-token-per-bar
 * forever), hold-token normalization, slot-count repair (grid alignment
 * only), and beat expansion (holds resolve after tiling, left-to-right;
 * invalid tokens hold; a leading hold resolves to the caller's fallback).
 */

import { describe, it, expect } from '@jest/globals';
import {
  parseProgressionCells,
  countProgressionCells,
  normalizeCellSlots,
  formatCells,
  expandCellsToBeats,
  isHoldToken,
} from '../progression-grammar';

describe('parseProgressionCells', () => {
  it('parses a legacy hyphen list as one single-token cell per bar', () => {
    expect(parseProgressionCells('i-VI-V7-i')).toEqual([['i'], ['VI'], ['V7'], ['i']]);
  });

  it('parses the pipe grammar into cells of slot tokens', () => {
    expect(parseProgressionCells('i | VI . . V7 | i | iv . V7 .')).toEqual([
      ['i'],
      ['VI', '.', '.', 'V7'],
      ['i'],
      ['iv', '.', 'V7', '.'],
    ]);
  });

  it('normalizes hold synonyms ("/" and "%") to "."', () => {
    expect(parseProgressionCells('i | VI / % V7')).toEqual([['i'], ['VI', '.', '.', 'V7']]);
    expect(isHoldToken('/')).toBe(true);
    expect(isHoldToken('%')).toBe(true);
  });

  it('strips parenthetical annotations (historical behavior)', () => {
    expect(parseProgressionCells('i-VI-V7-i (pop minor)')).toEqual([
      ['i'], ['VI'], ['V7'], ['i'],
    ]);
  });

  it('tolerates stray hyphens inside pipe cells', () => {
    expect(parseProgressionCells('i | VI-.-.-V7')).toEqual([['i'], ['VI', '.', '.', 'V7']]);
  });

  it('returns [] for null/empty/garbage-whitespace', () => {
    expect(parseProgressionCells(null)).toEqual([]);
    expect(parseProgressionCells('')).toEqual([]);
    expect(parseProgressionCells('   ')).toEqual([]);
  });

  it('countProgressionCells equals the legacy token count for hyphen input', () => {
    expect(countProgressionCells('i-VI-V7-i')).toBe(4);
    expect(countProgressionCells('i | VI . . V7 | i')).toBe(3);
  });
});

describe('normalizeCellSlots', () => {
  it('keeps 1-token and 4-slot cells unchanged', () => {
    expect(normalizeCellSlots(['i'])).toEqual(['i']);
    expect(normalizeCellSlots(['i', '.', '.', 'V7'])).toEqual(['i', '.', '.', 'V7']);
  });

  it('repairs 2 slots to half-bar form "A . B ."', () => {
    expect(normalizeCellSlots(['iv', 'V7'])).toEqual(['iv', '.', 'V7', '.']);
  });

  it('pads 3 slots with a trailing hold', () => {
    expect(normalizeCellSlots(['i', 'iv', 'V7'])).toEqual(['i', 'iv', 'V7', '.']);
  });

  it('keeps only the first 4 of 5+ slots', () => {
    expect(normalizeCellSlots(['a', 'b', 'c', 'd', 'e'])).toEqual(['a', 'b', 'c', 'd']);
  });

  it('turns an empty cell into a whole-bar hold', () => {
    expect(normalizeCellSlots([])).toEqual(['.']);
  });
});

describe('expandCellsToBeats', () => {
  const identity = (t: string): string => t;

  it('expands single-token cells to 4 identical beats (legacy behavior)', () => {
    expect(expandCellsToBeats([['Am'], ['F']], 2, identity, 'X')).toEqual([
      'Am', 'Am', 'Am', 'Am', 'F', 'F', 'F', 'F',
    ]);
  });

  it('expands 4-slot cells with holds continuing the previous beat', () => {
    expect(expandCellsToBeats([['Am', '.', 'G7', '.']], 1, identity, 'X')).toEqual([
      'Am', 'Am', 'G7', 'G7',
    ]);
  });

  it('lets a hold continue across a barline', () => {
    expect(expandCellsToBeats([['Am'], ['.', '.', 'F', '.']], 2, identity, 'X')).toEqual([
      'Am', 'Am', 'Am', 'Am', 'Am', 'Am', 'F', 'F',
    ]);
  });

  it('resolves a LEADING hold to the fallback', () => {
    expect(expandCellsToBeats([['.', 'Am', '.', '.']], 1, identity, 'FALLBACK')).toEqual([
      'FALLBACK', 'Am', 'Am', 'Am',
    ]);
  });

  it('treats an invalid token (resolveToken → null) as a hold', () => {
    const resolver = (t: string): string | null => (t === 'BAD' ? null : t);
    expect(expandCellsToBeats([['Am', 'BAD', 'G7', '.']], 1, resolver, 'X')).toEqual([
      'Am', 'Am', 'G7', 'G7',
    ]);
  });

  it('tiles short cell lists and trims long ones to the bar count', () => {
    // 2 cells over 4 bars → A F A F
    const tiled = expandCellsToBeats([['A'], ['F']], 4, identity, 'X');
    expect(tiled).toHaveLength(16);
    expect([tiled[0], tiled[4], tiled[8], tiled[12]]).toEqual(['A', 'F', 'A', 'F']);
    // 4 cells over 2 bars → first 2 used
    const trimmed = expandCellsToBeats([['A'], ['F'], ['C'], ['G']], 2, identity, 'X');
    expect(trimmed).toHaveLength(8);
    expect([trimmed[0], trimmed[4]]).toEqual(['A', 'F']);
  });

  it('resolves a tiled cell\'s leading hold against its NEW predecessor', () => {
    // Cells [G] and [". . F ."] tiled over 3 bars: bar 3 re-uses cell 0 (G).
    const beats = expandCellsToBeats([['G'], ['.', '.', 'F', '.']], 3, identity, 'X');
    expect(beats.slice(4, 8)).toEqual(['G', 'G', 'F', 'F']);
    expect(beats.slice(8, 12)).toEqual(['G', 'G', 'G', 'G']);
  });

  it('always emits bars*4 beats and handles empty cell lists', () => {
    expect(expandCellsToBeats([], 2, identity, 'T')).toEqual(['T', 'T', 'T', 'T', 'T', 'T', 'T', 'T']);
    expect(expandCellsToBeats([['A']], 0, identity, 'T')).toEqual([]);
  });
});

describe('formatCells', () => {
  it('renders cells back to the canonical grammar string', () => {
    expect(formatCells([['i'], ['VI', '.', '.', 'V7']])).toBe('i | VI . . V7');
  });
});
