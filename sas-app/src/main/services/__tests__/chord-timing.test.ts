import { describe, it, expect } from '@jest/globals';
import {
  collapseChordTiming,
  expandStoredChordsToTiming,
  type StoredChordEntry,
} from '../chord-timing';
import type { PluginChordTiming } from '../../../shared/types/plugin-sdk.types';

const c = (symbol: string, startQn: number, endQn: number): PluginChordTiming => ({
  symbol,
  startQn,
  endQn,
});

/**
 * Build a stored chord array in PRODUCTION format: one entry PER BEAT,
 * `position` = beat index, each per-bar chord repeated across its 4 beats.
 * (Every one of the 512 real scenes stores chords this way.)
 */
function perBeatStored(perBar: Array<[string, string]>): StoredChordEntry[] {
  const out: StoredChordEntry[] = [];
  let position = 0;
  for (const [root, quality] of perBar) {
    for (let b = 0; b < 4; b++) out.push({ root, quality, position: position++ });
  }
  return out;
}

describe('collapseChordTiming', () => {
  it('merges four identical adjacent per-bar chords into one spanning entry', () => {
    // The real-world case: an LLM-composed 16-bar progression stores Fm once
    // per bar (beats 0-4, 4-8, 8-12, 12-16).
    const input = [c('Fm', 0, 4), c('Fm', 4, 8), c('Fm', 8, 12), c('Fm', 12, 16)];
    expect(collapseChordTiming(input)).toEqual([c('Fm', 0, 16)]);
  });

  it('collapses a held progression to one entry per distinct chord', () => {
    // Fm×4, Gb×4, Eb×4, Db×4 → four merged spans, in order.
    const input = [
      c('Fm', 0, 4), c('Fm', 4, 8), c('Fm', 8, 12), c('Fm', 12, 16),
      c('Gb', 16, 20), c('Gb', 20, 24), c('Gb', 24, 28), c('Gb', 28, 32),
      c('Eb', 32, 36), c('Eb', 36, 40), c('Eb', 40, 44), c('Eb', 44, 48),
      c('Db', 48, 52), c('Db', 52, 56), c('Db', 56, 60), c('Db', 60, 64),
    ];
    expect(collapseChordTiming(input)).toEqual([
      c('Fm', 0, 16),
      c('Gb', 16, 32),
      c('Eb', 32, 48),
      c('Db', 48, 64),
    ]);
  });

  it('leaves distinct adjacent chords untouched (one per bar, all different)', () => {
    const input = [c('Cm', 0, 4), c('Ab', 4, 8), c('Fm', 8, 12), c('G', 12, 16)];
    expect(collapseChordTiming(input)).toEqual(input);
  });

  it('does NOT merge same-symbol chords that are not contiguous in time', () => {
    // A gap between two Fm entries means they are genuinely separate; keep both.
    const input = [c('Fm', 0, 4), c('Fm', 8, 12)];
    expect(collapseChordTiming(input)).toEqual([c('Fm', 0, 4), c('Fm', 8, 12)]);
  });

  it('re-merges after an interruption (Fm Fm Gb Fm)', () => {
    const input = [c('Fm', 0, 4), c('Fm', 4, 8), c('Gb', 8, 12), c('Fm', 12, 16)];
    expect(collapseChordTiming(input)).toEqual([
      c('Fm', 0, 8),
      c('Gb', 8, 12),
      c('Fm', 12, 16),
    ]);
  });

  it('passes through a single chord and an empty progression', () => {
    expect(collapseChordTiming([c('Cm', 0, 16)])).toEqual([c('Cm', 0, 16)]);
    expect(collapseChordTiming([])).toEqual([]);
  });

  it('does not mutate the input array or its entries', () => {
    const first = c('Fm', 0, 4);
    const input = [first, c('Fm', 4, 8)];
    const result = collapseChordTiming(input);
    expect(input).toHaveLength(2);
    expect(first).toEqual({ symbol: 'Fm', startQn: 0, endQn: 4 });
    expect(result[0]).not.toBe(first);
  });
});

describe('expandStoredChordsToTiming', () => {
  it('maps each per-beat entry to a one-beat segment (position is the beat index)', () => {
    const stored: StoredChordEntry[] = [
      { root: 'C', quality: 'm', position: 0 },
      { root: 'C', quality: 'm', position: 1 },
      { root: 'G', quality: '', position: 2 },
    ];
    expect(expandStoredChordsToTiming(stored)).toEqual([
      c('Cm', 0, 1),
      c('Cm', 1, 2),
      c('G', 2, 3),
    ]);
  });

  it('maps DB qualities to compact symbols (min→m, min7→m7, maj→"", dom7→7)', () => {
    const stored: StoredChordEntry[] = [
      { root: 'E', quality: 'min', position: 0 },
      { root: 'A', quality: 'min7', position: 1 },
      { root: 'G', quality: 'maj', position: 2 },
      { root: 'D', quality: '7', position: 3 },
    ];
    expect(expandStoredChordsToTiming(stored).map((t) => t.symbol)).toEqual(['Em', 'Am7', 'G', 'D7']);
  });

  it('does NOT stretch the progression: a 16-bar contract stays 16 bars (64 beats), not 64', () => {
    // The exact "minor-major" regression. The LLM emitted 16 distinct per-bar
    // chords; stored per-beat that is 64 entries. The pre-fix bug multiplied
    // position by beatsPerChord (4), stretching this to 256 beats / 64 bars so a
    // 16-bar clip only saw the first four chords (Em·G·Em·G, each 4 bars).
    const stored = perBeatStored([
      ['E', 'min'], ['G', 'maj'], ['E', 'min'], ['G', 'maj'],
      ['E', 'min'], ['G', 'maj'], ['E', 'min'], ['B', 'min'],
      ['E', 'min'], ['G', 'maj'], ['E', 'min'], ['G', 'maj'],
      ['C', 'maj'], ['G', 'maj'], ['A', 'min'], ['B', '7'],
    ]);
    expect(stored).toHaveLength(64); // per-beat: 16 bars × 4 beats

    const collapsed = collapseChordTiming(expandStoredChordsToTiming(stored));

    // 16 distinct per-bar chords → 16 segments, each exactly one bar (4 beats).
    expect(collapsed).toHaveLength(16);
    expect(collapsed.every((seg) => seg.endQn - seg.startQn === 4)).toBe(true);
    // Spans exactly the scene (64 beats = 16 bars), NOT 256.
    expect(collapsed[0].startQn).toBe(0);
    expect(collapsed[collapsed.length - 1].endQn).toBe(64);
    // The chords the MIDI generator now sees match what the contract displays.
    expect(collapsed.map((seg) => seg.symbol)).toEqual([
      'Em', 'G', 'Em', 'G', 'Em', 'G', 'Em', 'Bm',
      'Em', 'G', 'Em', 'G', 'C', 'G', 'Am', 'B7',
    ]);
  });

  it('collapses a chord held for several bars into one multi-bar segment', () => {
    // Cm held 4 bars (16 per-beat entries) → a single 0-16 segment.
    const collapsed = collapseChordTiming(
      expandStoredChordsToTiming(perBeatStored([['C', 'm'], ['C', 'm'], ['C', 'm'], ['C', 'm']])),
    );
    expect(collapsed).toEqual([c('Cm', 0, 16)]);
  });

  it('handles an empty progression', () => {
    expect(expandStoredChordsToTiming([])).toEqual([]);
  });
});
