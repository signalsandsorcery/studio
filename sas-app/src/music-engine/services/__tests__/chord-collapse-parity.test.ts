/**
 * Cross-implementation parity for per-beat → segment collapsing.
 *
 * Three surfaces turn the dense per-beat chord array into segments/labels:
 *   1. GenerationContextBuilder.buildChordTiming (renderer string path)
 *   2. collapseStoredChords (shared chord-grid, used by getMusicalContext-
 *      adjacent readers and the agent tools)
 *   3. collapseChordProgression (sibling-scene prompt context)
 *
 * Historically each had its own loop; they agreed only because bar-aligned
 * data makes any grouping equivalent. Sub-bar data is where off-by-ones would
 * diverge, so this suite runs shared fixtures — bar-aligned, sub-bar, and
 * multi-bar holds — through all three and pins identical segmentation.
 */

import { describe, it, expect } from '@jest/globals';
import { GenerationContextBuilder } from '../generation-context-builder';
import { collapseStoredChords, type StoredChordEntry } from '../../../shared/utils/chord-grid';
import { collapseChordProgression } from '../../../main/services/sibling-scene-context';

interface Fixture {
  name: string;
  bars: number;
  /** Per-beat tokens; index = beat. */
  perBeat: Array<{ root: string; quality: string }>;
}

const FIXTURES: Fixture[] = [
  {
    name: 'bar-aligned 4-bar progression (runs of 4)',
    bars: 4,
    perBeat: ([] as Array<{ root: string; quality: string }>).concat(
      Array(4).fill({ root: 'A', quality: 'min' }),
      Array(4).fill({ root: 'F', quality: 'maj' }),
      Array(4).fill({ root: 'C', quality: 'maj' }),
      Array(4).fill({ root: 'G', quality: 'maj' }),
    ),
  },
  {
    name: 'sub-bar changes (half-bar and beat-4 push)',
    bars: 2,
    perBeat: [
      // Bar 1: Am for 2 beats, F for 2 beats (half-bar change)
      { root: 'A', quality: 'min' },
      { root: 'A', quality: 'min' },
      { root: 'F', quality: 'maj' },
      { root: 'F', quality: 'maj' },
      // Bar 2: C for 3 beats, G7 pushed on beat 4
      { root: 'C', quality: 'maj' },
      { root: 'C', quality: 'maj' },
      { root: 'C', quality: 'maj' },
      { root: 'G', quality: '7' },
    ],
  },
  {
    name: 'single chord held for 4 bars',
    bars: 4,
    perBeat: Array(16).fill({ root: 'G', quality: 'maj' }),
  },
];

function toStoredEntries(fixture: Fixture): StoredChordEntry[] {
  return fixture.perBeat.map((t, i) => ({ root: t.root, quality: t.quality, position: i }));
}

function toChordSymbols(fixture: Fixture): string[] {
  return fixture.perBeat.map((t) => `${t.root}:${t.quality}`);
}

describe('collapse parity across the three segmenters', () => {
  const builder = new GenerationContextBuilder();

  for (const fixture of FIXTURES) {
    it(`agrees on segment boundaries — ${fixture.name}`, () => {
      // 1. buildChordTiming over the renderer's ChordSymbol strings
      const timing = builder.buildChordTiming(
        {
          key: { tonic: 'C', mode: 'major' },
          chords: toChordSymbols(fixture),
          barsPerChord: 1,
          locked: false,
        } as Parameters<GenerationContextBuilder['buildChordTiming']>[0],
        fixture.bars,
      );
      const builderBounds = timing.chordsWithTiming.map((c) => [c.startQn, c.endQn]);

      // 2. collapseStoredChords over the stored {root,quality,position} form
      const segments = collapseStoredChords(toStoredEntries(fixture));
      const sharedBounds = segments.map((s) => [s.startQn, s.endQn]);

      expect(builderBounds).toEqual(sharedBounds);
    });

    it(`agrees on label sequence — ${fixture.name}`, () => {
      const segments = collapseStoredChords(toStoredEntries(fixture));
      const sharedLabels = segments.map((s) => `${s.root}${s.quality}`).join(' - ');

      // 3. collapseChordProgression (sibling context) renders the same labels.
      const siblingLabels = collapseChordProgression(toStoredEntries(fixture));

      expect(siblingLabels).toBe(sharedLabels);
    });
  }

  it('sub-bar fixture actually produces mid-bar boundaries (sanity)', () => {
    const segments = collapseStoredChords(toStoredEntries(FIXTURES[1]));
    expect(segments.map((s) => [s.startQn, s.endQn])).toEqual([
      [0, 2],
      [2, 4],
      [4, 7],
      [7, 8],
    ]);
  });
});
