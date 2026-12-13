/**
 * Chord-bridge builder — per-bar-count gating.
 *
 * The deterministic V-I cadence (ground / tension / reveal / establish)
 * is musically meaningful only at 4 bars. For 2-bar and 8-bar transitions
 * the builder bails to LLM fallback. This test pins that gating + the
 * bar-key shape of the deterministic 4-bar grid.
 */

import {
  buildChordBridge,
  isWellFormedChordGrid,
} from '../chord-bridge-builder';
import type { QuarterBarChordGrid } from '../../../shared/types/transition-plan.types';

const A_CHORDS: QuarterBarChordGrid = {
  '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
  '2': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
  '3': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
  '4': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
};

const B_CHORDS: QuarterBarChordGrid = {
  '1': ['A:min', 'A:min', 'A:min', 'A:min'],
  '2': ['D:min', 'D:min', 'D:min', 'D:min'],
  '3': ['E:min', 'E:min', 'E:min', 'E:min'],
  '4': ['A:min', 'A:min', 'A:min', 'A:min'],
};

describe('chord-bridge builder — per-bar-count gating', () => {
  it('barCount=4 returns a deterministic V-I cadence with 4 bar keys', () => {
    const r = buildChordBridge({
      aChords: A_CHORDS,
      bChords: B_CHORDS,
      sharedKey: 'c major',
      barCount: 4,
    });
    expect(r.status).toBe('deterministic');
    if (r.status !== 'deterministic') return;

    const keys = Object.keys(r.chords).sort();
    expect(keys).toEqual(['1', '2', '3', '4']);
    expect(isWellFormedChordGrid(r.chords, 4)).toBe(true);

    // Bar 1 grounds on A's last chord, bar 3+4 stabilize on B's first.
    expect(r.chords['1'][0]).toBe('C:maj');
    expect(r.chords['3'][0]).toBe('A:min');
    expect(r.chords['4'][0]).toBe('A:min');
  });

  it.each([2, 8] as const)(
    'barCount=%i bails out to LLM fallback (deterministic V-I cadence is 4-bar only)',
    barCount => {
      const r = buildChordBridge({
        aChords: A_CHORDS,
        bChords: B_CHORDS,
        sharedKey: 'c major',
        barCount,
      });
      expect(r.status).toBe('fallback-required');
      if (r.status !== 'fallback-required') return;
      expect(r.reason).toMatch(/4-bar/);
      expect(r.reason).toMatch(String(barCount));
    }
  );

  it('default barCount (omitted) is 4 — back-compat with pre-Phase-3 callers', () => {
    const r = buildChordBridge({
      aChords: A_CHORDS,
      bChords: B_CHORDS,
      sharedKey: 'c major',
    });
    expect(r.status).toBe('deterministic');
  });

  it('barCount=4 with malformed sceneA still bails out (input check, not bar-count check)', () => {
    const broken: QuarterBarChordGrid = {
      '1': ['', '', '', ''] as [string, string, string, string],
      '2': A_CHORDS['2'],
      '3': A_CHORDS['3'],
      '4': ['', '', '', ''] as [string, string, string, string],
    };
    const r = buildChordBridge({
      aChords: broken,
      bChords: B_CHORDS,
      sharedKey: 'c major',
      barCount: 4,
    });
    expect(r.status).toBe('fallback-required');
    if (r.status !== 'fallback-required') return;
    // Should NOT mention "4-bar" — it's an empty-grid fallback, not the
    // bar-count gating.
    expect(r.reason).not.toMatch(/only handles 4-bar/);
  });

  it('barCount=4 with a 2-bar source A still produces deterministic output (lastChordOfGrid reads the actual last bar, not hardcoded "4")', () => {
    // 2-bar source A. Pre-fix, lastChordOfGrid(A) read grid['4']=undefined and
    // returned null, forcing an LLM fallback even when destination is 4 bars.
    const twoBarA: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
    };
    const r = buildChordBridge({
      aChords: twoBarA,
      bChords: B_CHORDS,
      sharedKey: 'c major',
      barCount: 4,
    });
    expect(r.status).toBe('deterministic');
    if (r.status !== 'deterministic') return;
    // Bar 1 of the bridge grounds on A's last chord — F:maj (bar 2 of the
    // 2-bar source), not C:maj.
    expect(r.chords['1'][0]).toBe('F:maj');
    // Bars 3-4 stabilize on B's first chord (A:min).
    expect(r.chords['3'][0]).toBe('A:min');
    expect(r.chords['4'][0]).toBe('A:min');
  });

  it('barCount=4 with an 8-bar source A reads bar 8 as last (not hardcoded 4)', () => {
    const eightBarA: QuarterBarChordGrid = {
      '1': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '2': ['F:maj', 'F:maj', 'F:maj', 'F:maj'],
      '3': ['G:maj', 'G:maj', 'G:maj', 'G:maj'],
      '4': ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      '5': ['A:min', 'A:min', 'A:min', 'A:min'],
      '6': ['D:min', 'D:min', 'D:min', 'D:min'],
      '7': ['E:min', 'E:min', 'E:min', 'E:min'],
      '8': ['G:7',   'G:7',   'G:7',   'G:7'  ],
    };
    const r = buildChordBridge({
      aChords: eightBarA,
      bChords: B_CHORDS,
      sharedKey: 'c major',
      barCount: 4,
    });
    expect(r.status).toBe('deterministic');
    if (r.status !== 'deterministic') return;
    // Bar 1 grounds on A's last chord — G:7 (bar 8), not C:maj (bar 4).
    expect(r.chords['1'][0]).toBe('G:7');
  });
});
