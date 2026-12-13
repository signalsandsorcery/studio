/**
 * contract-midi-consistency — sub-bar (per-beat) comparison.
 *
 * The bar-aligned behavior is pinned by contract-midi-consistency.test.ts.
 * This suite pins the per-beat upgrade: notes are judged against the chord
 * active on THEIR OWN beat, so a mid-bar chord change is enforced (the old
 * downbeat-only sample silently ignored beats 2-4), and legacy sparse rows
 * carry forward to reproduce the old verdicts.
 */

import { describe, it, expect } from '@jest/globals';
import { checkContractMidiConsistency } from '../contract-midi-consistency';

/** One track playing the given (pitch, startTime) pairs. */
function track(notes: Array<[number, number]>): {
  trackId: string;
  trackName: string;
  role: string;
  notes: Array<{ pitch: number; startTime: number }>;
} {
  return {
    trackId: 't1',
    trackName: 'Keys',
    role: 'keys',
    notes: notes.map(([pitch, startTime]) => ({ pitch, startTime })),
  };
}

// Dense 1-bar grid: C:maj on beats 0-1, G:7 on beats 2-3.
const SUBBAR_CMAJ_G7 = [
  { root: 'C', quality: 'maj', position: 0 },
  { root: 'C', quality: 'maj', position: 1 },
  { root: 'G', quality: '7', position: 2 },
  { root: 'G', quality: '7', position: 3 },
];

describe('sub-bar consistency', () => {
  it('accepts MIDI that follows the mid-bar change', () => {
    // C-E on beats 0-1 (C:maj tones), G-B-F on beats 2-3 (G:7 tones).
    const result = checkContractMidiConsistency(
      SUBBAR_CMAJ_G7,
      1,
      [track([[60, 0], [64, 1], [67, 2], [71, 2.5], [65, 3]])],
    );
    expect(result.consistent).toBe(true);
    expect(result.judgedBars).toBe(1);
  });

  it('flags MIDI that ignores the mid-bar change', () => {
    // Plays C:maj tones across the WHOLE bar — beats 2-3 belong to G:7 now.
    // C(60) and E(64) are not G:7 tones; only G(67)/B(71)/F(65)/D(62) are.
    const result = checkContractMidiConsistency(
      SUBBAR_CMAJ_G7,
      1,
      [track([[60, 0], [64, 1], [60, 2], [64, 2.5], [60, 3], [64, 3.5]])],
    );
    expect(result.consistent).toBe(false);
    expect(result.mismatches[0].contractChord).toBe('C:maj / G:7');
    // 2 of 6 note instances match their own beat's chord.
    expect(result.mismatches[0].chordToneFraction).toBeCloseTo(2 / 6, 3);
  });

  it('carries a legacy sparse row forward across the bar (old verdicts preserved)', () => {
    // Legacy shape: single entry at the downbeat only.
    const sparse = [{ root: 'C', quality: 'maj', position: 0 }];
    const good = checkContractMidiConsistency(sparse, 1, [track([[60, 0], [64, 2], [67, 3]])]);
    expect(good.consistent).toBe(true);

    const bad = checkContractMidiConsistency(sparse, 1, [track([[61, 0], [66, 1], [61, 2], [66, 3]])]);
    expect(bad.consistent).toBe(false);
    expect(bad.mismatches[0].contractChord).toBe('C:maj');
  });

  it('bar-aligned dense data behaves exactly like the historical per-bar check', () => {
    const dense = [
      { root: 'C', quality: 'maj', position: 0 },
      { root: 'C', quality: 'maj', position: 1 },
      { root: 'C', quality: 'maj', position: 2 },
      { root: 'C', quality: 'maj', position: 3 },
    ];
    const result = checkContractMidiConsistency(dense, 1, [track([[60, 0], [64, 1.5], [67, 3]])]);
    expect(result.consistent).toBe(true);
    const flagged = checkContractMidiConsistency(dense, 1, [track([[61, 0], [66, 1], [68, 2]])]);
    expect(flagged.consistent).toBe(false);
    expect(flagged.mismatches[0].contractChord).toBe('C:maj');
  });
});
