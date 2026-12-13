/**
 * expandStoredChordsToTiming — qnPerSlot unit-conversion threading
 * (Migration 078).
 *
 * The stored grid is SLOT-indexed (one entry per denominator beat); the
 * timing layer is quarter-notes. `qnPerSlot` is the ONE conversion boundary:
 * a UNIFORM scale, never the forbidden structural stretch.
 */

import { describe, it, expect } from '@jest/globals';
import { expandStoredChordsToTiming, collapseChordTiming } from '../chord-timing';
import { parseTimeSignature } from '../../../shared/utils/time-signature';
import type { StoredChordEntry } from '../../../shared/utils/chord-grid';

function grid(...roots: string[]): StoredChordEntry[] {
  return roots.map((root, i) => ({ root, quality: 'min', position: i }));
}

describe('expandStoredChordsToTiming — qnPerSlot threading', () => {
  it('omitted qnPerSlot ≡ explicit 1 (the legacy 4/4 identity, pinned)', () => {
    const chords = grid('A', 'A', 'F', 'G');
    expect(expandStoredChordsToTiming(chords)).toEqual(expandStoredChordsToTiming(chords, 1));
  });

  it('legacy shape unchanged: entry i spans [i, i+1) with qnPerSlot omitted', () => {
    const timing = expandStoredChordsToTiming(grid('A', 'F'));
    expect(timing).toEqual([
      { symbol: 'Am', startQn: 0, endQn: 1 },
      { symbol: 'Fm', startQn: 1, endQn: 2 },
    ]);
  });

  it('6/8 (qnPerSlot 0.5): slot 3 expands to startQn 1.5', () => {
    const { qnPerSlot } = parseTimeSignature('6/8');
    expect(qnPerSlot).toBe(0.5);

    const timing = expandStoredChordsToTiming(grid('A', 'A', 'A', 'F', 'F', 'F'), qnPerSlot);
    expect(timing[3]).toEqual({ symbol: 'Fm', startQn: 1.5, endQn: 2 });
    // Whole 6-slot bar spans exactly 3 quarter notes.
    expect(timing[5].endQn).toBe(3);
  });

  it('every /4 meter is the ×1 identity (3/4 slot indices ARE quarter notes)', () => {
    const { qnPerSlot } = parseTimeSignature('3/4');
    const chords = grid('C', 'C', 'C');
    expect(expandStoredChordsToTiming(chords, qnPerSlot)).toEqual(
      expandStoredChordsToTiming(chords),
    );
  });

  it('scaling is uniform — collapse still merges adjacent same-symbol slots seamlessly', () => {
    const collapsed = collapseChordTiming(
      expandStoredChordsToTiming(grid('A', 'A', 'A', 'F', 'F', 'F'), 0.5),
    );
    expect(collapsed).toEqual([
      { symbol: 'Am', startQn: 0, endQn: 1.5 },
      { symbol: 'Fm', startQn: 1.5, endQn: 3 },
    ]);
  });
});
