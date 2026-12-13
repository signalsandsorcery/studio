/**
 * chord-grid — the shared per-beat chord primitives.
 *
 * These pin the segmentation semantics every consumer now shares:
 * contiguous same-chord runs merge, sub-bar changes produce their own
 * segments, gaps in legacy sparse rows are NOT merged across, and the
 * dense-grid invariant (position === index, length === bars*4) is checkable
 * both as a boolean and as an assertion.
 */

import { describe, it, expect } from '@jest/globals';
import {
  collapseStoredChords,
  collapseSlotRuns,
  isDenseChordGrid,
  assertDenseChordGrid,
  type StoredChordEntry,
} from '../chord-grid';

/** Build a dense per-beat array from per-bar tokens ("Am" style split into root/quality). */
function denseFromBars(bars: Array<{ root: string; quality: string }>): StoredChordEntry[] {
  const out: StoredChordEntry[] = [];
  bars.forEach((bar, barIdx) => {
    for (let beat = 0; beat < 4; beat++) {
      out.push({ root: bar.root, quality: bar.quality, position: barIdx * 4 + beat });
    }
  });
  return out;
}

describe('collapseStoredChords', () => {
  it('returns [] for null/undefined/empty', () => {
    expect(collapseStoredChords(null)).toEqual([]);
    expect(collapseStoredChords(undefined)).toEqual([]);
    expect(collapseStoredChords([])).toEqual([]);
  });

  it('collapses bar-aligned runs-of-4 into whole-bar segments', () => {
    const chords = denseFromBars([
      { root: 'A', quality: 'm' },
      { root: 'F', quality: '' },
      { root: 'C', quality: '' },
      { root: 'G', quality: '' },
    ]);
    expect(collapseStoredChords(chords)).toEqual([
      { root: 'A', quality: 'm', startQn: 0, endQn: 4 },
      { root: 'F', quality: '', startQn: 4, endQn: 8 },
      { root: 'C', quality: '', startQn: 8, endQn: 12 },
      { root: 'G', quality: '', startQn: 12, endQn: 16 },
    ]);
  });

  it('gives sub-bar changes their own segments (mid-bar boundary)', () => {
    // Bar 1: Am for beats 0-2, G7 on beats 2-3 — a genuine sub-bar change.
    const chords: StoredChordEntry[] = [
      { root: 'A', quality: 'm', position: 0 },
      { root: 'A', quality: 'm', position: 1 },
      { root: 'G', quality: '7', position: 2 },
      { root: 'G', quality: '7', position: 3 },
    ];
    expect(collapseStoredChords(chords)).toEqual([
      { root: 'A', quality: 'm', startQn: 0, endQn: 2 },
      { root: 'G', quality: '7', startQn: 2, endQn: 4 },
    ]);
  });

  it('merges a chord held across multiple bars into one segment', () => {
    const chords = denseFromBars([
      { root: 'G', quality: 'maj' },
      { root: 'G', quality: 'maj' },
    ]);
    expect(collapseStoredChords(chords)).toEqual([
      { root: 'G', quality: 'maj', startQn: 0, endQn: 8 },
    ]);
  });

  it('does NOT merge identical chords across a position gap (legacy sparse rows)', () => {
    const sparse: StoredChordEntry[] = [
      { root: 'A', quality: 'm', position: 0 },
      { root: 'A', quality: 'm', position: 4 },
    ];
    expect(collapseStoredChords(sparse)).toEqual([
      { root: 'A', quality: 'm', startQn: 0, endQn: 1 },
      { root: 'A', quality: 'm', startQn: 4, endQn: 5 },
    ]);
  });

  it('sorts by position before collapsing', () => {
    const outOfOrder: StoredChordEntry[] = [
      { root: 'F', quality: '', position: 2 },
      { root: 'A', quality: 'm', position: 0 },
      { root: 'A', quality: 'm', position: 1 },
      { root: 'F', quality: '', position: 3 },
    ];
    expect(collapseStoredChords(outOfOrder)).toEqual([
      { root: 'A', quality: 'm', startQn: 0, endQn: 2 },
      { root: 'F', quality: '', startQn: 2, endQn: 4 },
    ]);
  });

  it('keeps a chord that recurs non-consecutively (C - G - C)', () => {
    const chords: StoredChordEntry[] = [
      { root: 'C', quality: '', position: 0 },
      { root: 'G', quality: '', position: 1 },
      { root: 'C', quality: '', position: 2 },
    ];
    expect(collapseStoredChords(chords).map((s) => s.root)).toEqual(['C', 'G', 'C']);
  });

  it('treats a quality change on the same root as a new segment', () => {
    const chords: StoredChordEntry[] = [
      { root: 'A', quality: 'm', position: 0 },
      { root: 'A', quality: 'm7', position: 1 },
    ];
    expect(collapseStoredChords(chords)).toHaveLength(2);
  });

  it('does not mutate its input', () => {
    const chords: StoredChordEntry[] = [
      { root: 'A', quality: 'm', position: 1 },
      { root: 'A', quality: 'm', position: 0 },
    ];
    const snapshot = JSON.parse(JSON.stringify(chords));
    collapseStoredChords(chords);
    expect(chords).toEqual(snapshot);
  });
});

describe('collapseSlotRuns', () => {
  it('groups consecutive identical values into runs', () => {
    const slots = ['A:min', 'A:min', 'F:maj', 'F:maj'];
    expect(collapseSlotRuns(4, (i) => slots[i])).toEqual([
      { value: 'A:min', startQn: 0, endQn: 2 },
      { value: 'F:maj', startQn: 2, endQn: 4 },
    ]);
  });

  it('returns [] for length 0', () => {
    expect(collapseSlotRuns(0, () => 'X')).toEqual([]);
  });

  it('captures undefined tails from short arrays as their own run', () => {
    const slots = ['C:maj', 'C:maj'];
    expect(collapseSlotRuns(4, (i) => slots[i])).toEqual([
      { value: 'C:maj', startQn: 0, endQn: 2 },
      { value: undefined, startQn: 2, endQn: 4 },
    ]);
  });

  it('separates non-adjacent repeats', () => {
    const slots = ['C', 'G', 'C'];
    expect(collapseSlotRuns(3, (i) => slots[i]).map((r) => r.value)).toEqual(['C', 'G', 'C']);
  });
});

describe('isDenseChordGrid / assertDenseChordGrid', () => {
  const dense4Bars = denseFromBars([
    { root: 'A', quality: 'm' },
    { root: 'F', quality: '' },
    { root: 'C', quality: '' },
    { root: 'G', quality: '' },
  ]);

  it('accepts a canonical dense grid (with and without bars)', () => {
    expect(isDenseChordGrid(dense4Bars)).toBe(true);
    expect(isDenseChordGrid(dense4Bars, 4)).toBe(true);
    expect(() => assertDenseChordGrid(dense4Bars, 4, 'test')).not.toThrow();
  });

  it('accepts sub-bar (beat-varying) dense grids — bar alignment is NOT required', () => {
    const subBar: StoredChordEntry[] = [
      { root: 'A', quality: 'm', position: 0 },
      { root: 'A', quality: 'm', position: 1 },
      { root: 'G', quality: '7', position: 2 },
      { root: 'G', quality: '7', position: 3 },
    ];
    expect(isDenseChordGrid(subBar, 1)).toBe(true);
  });

  it('rejects null/empty', () => {
    expect(isDenseChordGrid(null)).toBe(false);
    expect(isDenseChordGrid([])).toBe(false);
  });

  it('rejects a length that disagrees with bars*4', () => {
    expect(isDenseChordGrid(dense4Bars, 8)).toBe(false);
  });

  it('rejects sparse positions (the legacy set_musical_context shape)', () => {
    const sparse: StoredChordEntry[] = [
      { root: 'A', quality: 'm', position: 0 },
      { root: 'F', quality: '', position: 4 },
      { root: 'C', quality: '', position: 8 },
      { root: 'G', quality: '', position: 12 },
    ];
    expect(isDenseChordGrid(sparse)).toBe(false);
  });

  it('rejects an empty root', () => {
    const bad: StoredChordEntry[] = [{ root: '', quality: 'm', position: 0 }];
    expect(isDenseChordGrid(bad, undefined)).toBe(false);
  });

  it('assert throws with the caller context in the message', () => {
    const sparse: StoredChordEntry[] = [{ root: 'A', quality: 'm', position: 4 }];
    expect(() => assertDenseChordGrid(sparse, 1, 'my_tool')).toThrow(/my_tool/);
  });
});
