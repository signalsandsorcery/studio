/**
 * Chord Bridge Builder — Phase 3 unit tests.
 */

import { buildChordBridge, computeCommonChords, isWellFormedChordGrid } from '../chord-bridge-builder';

import type {
  QuarterBarChordGrid,
} from '../../../shared/types/transition-plan.types';

const A_CHORDS: QuarterBarChordGrid = {
  '1': ['C#:min', 'C#:min', 'C#:min', 'C#:min'],
  '2': ['F#:min', 'F#:min', 'F#:min', 'F#:min'],
  '3': ['C#:min', 'C#:min', 'C#:min', 'C#:min'],
  '4': ['G#:min', 'G#:min', 'G#:min', 'G#:min'],
};

const B_CHORDS: QuarterBarChordGrid = {
  '1': ['A:maj7', 'A:maj7', 'A:maj7', 'A:maj7'],
  '2': ['F#:min', 'F#:min', 'F#:min', 'F#:min'],
  '3': ['D#:dim', 'D#:dim', 'G#:7', 'G#:7'],
  '4': ['C#:min', 'C#:min', 'G#:7', 'G#:7'],
};

describe('buildChordBridge — deterministic path', () => {
  it('produces a valid 4-bar bridge when both scenes have parseable endpoints', () => {
    const r = buildChordBridge({ aChords: A_CHORDS, bChords: B_CHORDS, sharedKey: 'c# minor' });
    expect(r.status).toBe('deterministic');
    if (r.status !== 'deterministic') return;

    // Bar 1 grounds on A's last chord (G#:min).
    expect(r.chords['1']).toEqual(['G#:min', 'G#:min', 'G#:min', 'G#:min']);
    // Bar 2 is the dominant of B's first chord (V of A = E:7).
    expect(r.chords['2']).toEqual(['E:7', 'E:7', 'E:7', 'E:7']);
    // Bars 3 and 4 stabilize on B's first chord (A:maj7).
    expect(r.chords['3']).toEqual(['A:maj7', 'A:maj7', 'A:maj7', 'A:maj7']);
    expect(r.chords['4']).toEqual(['A:maj7', 'A:maj7', 'A:maj7', 'A:maj7']);

    // And the rationale is non-empty so the logger has something meaningful to capture.
    expect(r.rationale.length).toBeGreaterThan(20);
  });

  it('produces a grid that is well-formed per isWellFormedChordGrid', () => {
    const r = buildChordBridge({ aChords: A_CHORDS, bChords: B_CHORDS, sharedKey: 'c# minor' });
    if (r.status !== 'deterministic') throw new Error('expected deterministic');
    expect(isWellFormedChordGrid(r.chords)).toBe(true);
  });

  // NOTE: a former case here cross-checked the bridge grid against
  // `validateTransitionPlan` from the legacy transition-plan-validator. That
  // module was deleted with the legacy transition pipeline; the structural
  // guarantees it asserted are now covered directly by
  // `isWellFormedChordGrid` above.

  it('uses the sharp/flat convention of the input for transposition', () => {
    // If B starts with "Db:maj" (flat spelling), the dominant should come back flat (Ab:7).
    const bFlat: QuarterBarChordGrid = {
      ...B_CHORDS,
      '1': ['Db:maj', 'Db:maj', 'Db:maj', 'Db:maj'],
    };
    const r = buildChordBridge({ aChords: A_CHORDS, bChords: bFlat });
    if (r.status !== 'deterministic') throw new Error('expected deterministic');
    expect(r.chords['2']).toEqual(['Ab:7', 'Ab:7', 'Ab:7', 'Ab:7']);
    expect(r.chords['3']).toEqual(['Db:maj', 'Db:maj', 'Db:maj', 'Db:maj']);
  });
});

describe('buildChordBridge — fallback-required path', () => {
  it('reports fallback when A has a malformed grid', () => {
    const bad = { ...A_CHORDS, '4': ['not', 'valid', 'chord', 'here'] } as unknown as QuarterBarChordGrid;
    const r = buildChordBridge({ aChords: bad, bChords: B_CHORDS });
    expect(r.status).toBe('fallback-required');
    if (r.status === 'fallback-required') {
      expect(r.reason.toLowerCase()).toMatch(/unparseable|invalid|malformed/);
    }
  });

  it('reports fallback when B has an unparseable first chord', () => {
    const bad: QuarterBarChordGrid = {
      ...B_CHORDS,
      '1': ['Nonsense', 'Nonsense', 'Nonsense', 'Nonsense'],
    };
    const r = buildChordBridge({ aChords: A_CHORDS, bChords: bad });
    expect(r.status).toBe('fallback-required');
  });

  it('reports fallback when a bar has the wrong slot count', () => {
    const bad: QuarterBarChordGrid = {
      ...A_CHORDS,
      '4': ['G#:min', 'G#:min', 'G#:min'] as unknown as [string, string, string, string],
    };
    const r = buildChordBridge({ aChords: bad, bChords: B_CHORDS });
    expect(r.status).toBe('fallback-required');
  });
});

describe('isWellFormedChordGrid', () => {
  it('accepts a valid grid', () => {
    expect(isWellFormedChordGrid(A_CHORDS)).toBe(true);
  });
  it('rejects non-object inputs', () => {
    expect(isWellFormedChordGrid(null)).toBe(false);
    expect(isWellFormedChordGrid('C:maj')).toBe(false);
  });
  it('rejects bars with wrong slot count', () => {
    expect(isWellFormedChordGrid({ ...A_CHORDS, '1': ['C:maj', 'C:maj'] })).toBe(false);
  });
  it('rejects bars with malformed chord strings', () => {
    expect(isWellFormedChordGrid({ ...A_CHORDS, '1': ['Cmaj', 'C:maj', 'C:maj', 'C:maj'] })).toBe(false);
  });
});

describe('computeCommonChords', () => {
  it('returns the chord intersection, deduplicated, preserving scene A spelling', () => {
    // A has C#:min + F#:min + G#:min + C#:min → unique {C#:min, F#:min, G#:min}.
    // B has A:maj7 + F#:min + D#:dim/G#:7 + C#:min/G#:7 → unique
    //   {A:maj7, F#:min, D#:dim, G#:7, C#:min}.
    // Intersection: F#:min + C#:min.
    expect(computeCommonChords(A_CHORDS, B_CHORDS)).toEqual(['C#:min', 'F#:min']);
  });

  it('collapses enharmonic spellings (C#:min ≡ Db:min)', () => {
    const a: QuarterBarChordGrid = {
      '1': ['C#:min', 'C#:min', 'C#:min', 'C#:min'],
      '2': ['C#:min', 'C#:min', 'C#:min', 'C#:min'],
      '3': ['C#:min', 'C#:min', 'C#:min', 'C#:min'],
      '4': ['C#:min', 'C#:min', 'C#:min', 'C#:min'],
    };
    const b: QuarterBarChordGrid = {
      '1': ['Db:min', 'Db:min', 'Db:min', 'Db:min'],
      '2': ['Db:min', 'Db:min', 'Db:min', 'Db:min'],
      '3': ['Db:min', 'Db:min', 'Db:min', 'Db:min'],
      '4': ['Db:min', 'Db:min', 'Db:min', 'Db:min'],
    };
    // Scene A's spelling wins.
    expect(computeCommonChords(a, b)).toEqual(['C#:min']);
  });

  it('returns empty when scenes share no chords', () => {
    const a: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
      '3': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
      '4': ['A:min', 'A:min', 'A:min', 'A:min'],
    };
    const b: QuarterBarChordGrid = {
      '1': ['B:maj', 'B:maj', 'B:maj', 'B:maj'],
      '2': ['E:maj', 'E:maj', 'E:maj', 'E:maj'],
      '3': ['F#:maj', 'F#:maj', 'F#:maj', 'F#:maj'],
      '4': ['G#:min', 'G#:min', 'G#:min', 'G#:min'],
    };
    expect(computeCommonChords(a, b)).toEqual([]);
  });

  it('distinguishes chord TYPE as well as root (C:maj ≠ C:min)', () => {
    const a: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '3': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '4': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
    };
    const b: QuarterBarChordGrid = {
      '1': ['C:min', 'C:min', 'C:min', 'C:min'],
      '2': ['C:min', 'C:min', 'C:min', 'C:min'],
      '3': ['C:min', 'C:min', 'C:min', 'C:min'],
      '4': ['C:min', 'C:min', 'C:min', 'C:min'],
    };
    expect(computeCommonChords(a, b)).toEqual([]);
  });

  it('silently skips unparseable chord strings', () => {
    const a: QuarterBarChordGrid = {
      '1': ['???', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '3': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '4': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
    };
    const b: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '3': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '4': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
    };
    expect(computeCommonChords(a, b)).toEqual(['C:maj']);
  });

  // -- Per-scene bars: mixed-size grids -----------------------------------
  // Regression coverage for "aChords[bar] is not iterable" — the function
  // previously hardcoded BAR_KEYS=['1','2','3','4'] and crashed when either
  // grid was 2 or 8 bars. After the fix it iterates the actual keys present
  // in each grid.

  it('does not throw for a 2-bar A vs. 4-bar B (the user-reported crash)', () => {
    const a: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
    };
    const b: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
      '3': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
      '4': ['A:min', 'A:min', 'A:min', 'A:min'],
    };
    expect(() => computeCommonChords(a, b)).not.toThrow();
    // C:maj appears in both bars 1 of A and 1 of B. F:maj appears in bar 2
    // of A and bar 3 of B. A's spelling and first-seen ordering wins.
    expect(computeCommonChords(a, b)).toEqual(['C:maj', 'F:maj']);
  });

  it('handles 4-bar A vs. 2-bar B symmetrically (B truncated)', () => {
    const a: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
      '3': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
      '4': ['A:min', 'A:min', 'A:min', 'A:min'],
    };
    const b: QuarterBarChordGrid = {
      '1': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
      '2': ['A:min', 'A:min', 'A:min', 'A:min'],
    };
    expect(computeCommonChords(a, b)).toEqual(['G:maj', 'A:min']);
  });

  it('handles 8-bar A vs. 2-bar B (larger grid path)', () => {
    const a: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
      '3': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
      '4': ['A:min', 'A:min', 'A:min', 'A:min'],
      '5': ['D:min', 'D:min', 'D:min', 'D:min'],
      '6': ['E:min', 'E:min', 'E:min', 'E:min'],
      '7': ['B:dim', 'B:dim', 'B:dim', 'B:dim'],
      '8': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
    };
    const b: QuarterBarChordGrid = {
      '1': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
      '2': ['B:dim', 'B:dim', 'B:dim', 'B:dim'],
    };
    expect(computeCommonChords(a, b)).toEqual(['G:maj', 'B:dim']);
  });

  it('handles 2-bar A vs. 2-bar B (small grids on both sides)', () => {
    const a: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
    };
    const b: QuarterBarChordGrid = {
      '1': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
      '2': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
    };
    expect(computeCommonChords(a, b)).toEqual(['C:maj', 'F:maj']);
  });

  it('returns [] for empty grids without throwing', () => {
    const empty: QuarterBarChordGrid = {};
    const fourBar: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '3': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '4': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
    };
    expect(() => computeCommonChords(empty, fourBar)).not.toThrow();
    expect(computeCommonChords(empty, fourBar)).toEqual([]);
    expect(computeCommonChords(fourBar, empty)).toEqual([]);
    expect(computeCommonChords(empty, empty)).toEqual([]);
  });
});
