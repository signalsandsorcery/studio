/**
 * buildChordTiming — bar-length / contract-length desync coverage.
 *
 * `buildChordTiming(progression, totalBars)` is the single place chords are
 * mapped onto bars for MIDI generation. It reads the per-beat chord array from
 * `progression.chords[beatIndex]` while iterating `0 → totalBars * 4`, where
 * `totalBars` is the SCENE's bar length — NOT the contract's length. The two
 * are independent columns coupled only by the convention
 * `chords.length === length_bars * 4`.
 *
 * The existing generation-context-builder.test.ts only exercises the happy path
 * where that convention holds. These tests pin what happens when it is
 * VIOLATED, because that is the seam the "16 jamaicans" family of bugs lives in:
 *
 *   - contract shorter than the scene  → tail bars get an `undefined` chord
 *     (silent: the generator is handed no chord for those bars).
 *   - contract longer than the scene   → tail chords are silently dropped
 *     (the MIDI is generated against only the first N bars).
 *   - same length, different content   → the segmentation faithfully reflects
 *     whatever array it is given, so a contract rewritten AFTER generation
 *     (raggay: 4 four-bar chords → 16 one-bar chords) produces a different
 *     chord grid than the MIDI was built from, with no error raised.
 *
 * Pure logic — no engine / DB.
 */

import { describe, it, expect } from '@jest/globals';
import { GenerationContextBuilder } from '../generation-context-builder';
import { createLoopProject } from '../../models/LoopProject';

/** Expand a per-bar chord list into the per-beat array the progression stores. */
function perBeat(perBar: string[], beatsPerBar = 4): string[] {
  const out: string[] = [];
  for (const chord of perBar) for (let b = 0; b < beatsPerBar; b++) out.push(chord);
  return out;
}

function progressionWithChords(chords: string[]): ReturnType<typeof createLoopProject>['currentLoop']['chordProgression'] {
  const project = createLoopProject('Desync Test');
  project.currentLoop.chordProgression.chords = chords;
  return project.currentLoop.chordProgression;
}

describe('buildChordTiming — contract/scene bar-length agreement', () => {
  let builder: GenerationContextBuilder;
  beforeEach(() => {
    builder = new GenerationContextBuilder();
  });

  describe('baseline: chords.length === totalBars * 4', () => {
    it('produces one segment per distinct bar covering the whole scene', () => {
      const prog = progressionWithChords(perBeat(['G:maj', 'C:maj', 'G:maj', 'D:maj']));
      const timing = builder.buildChordTiming(prog, 4);

      expect(timing.chordsWithTiming).toHaveLength(4);
      expect(timing.chordsWithTiming.map((c) => c.symbol)).toEqual(['G:maj', 'C:maj', 'G:maj', 'D:maj']);
      // Full, gapless coverage of all 16 beats.
      expect(timing.chordsWithTiming[0].startQn).toBe(0);
      expect(timing.chordsWithTiming[timing.chordsWithTiming.length - 1].endQn).toBe(16);
      expect(timing.chordsWithTiming.every((c) => c.symbol)).toBe(true);
    });
  });

  describe('contract SHORTER than the scene (stale/short progression)', () => {
    it('leaves the tail bars with an undefined chord instead of failing loudly', () => {
      // Contract covers 4 bars; the scene is 8 bars.
      const prog = progressionWithChords(perBeat(['G:maj', 'C:maj', 'G:maj', 'D:maj'])); // 16 beats
      const timing = builder.buildChordTiming(prog, 8); // 32 beats

      // The four real chords cover only the first 16 beats (bars 1-4)...
      const defined = timing.chordsWithTiming.filter((c) => c.symbol);
      const definedSpan = defined.reduce((sum, c) => sum + (c.endQn - c.startQn), 0);
      expect(definedSpan).toBe(16);
      expect(defined.map((c) => c.symbol)).toEqual(['G:maj', 'C:maj', 'G:maj', 'D:maj']);

      // ...and the remaining bars 5-8 are covered by an undefined-symbol segment.
      // This is the silent degradation: the generator is handed no chord there.
      const undefinedSegs = timing.chordsWithTiming.filter((c) => !c.symbol);
      expect(undefinedSegs.length).toBeGreaterThanOrEqual(1);
      const undefinedSpan = undefinedSegs.reduce((sum, c) => sum + (c.endQn - c.startQn), 0);
      expect(undefinedSpan).toBe(16); // beats 16-31 (bars 5-8)
    });
  });

  describe('contract LONGER than the scene (stale/long progression)', () => {
    it('silently drops the tail chords, generating against only the first N bars', () => {
      // Contract has 8 distinct bars; the scene is only 4 bars.
      const prog = progressionWithChords(
        perBeat(['G:maj', 'C:maj', 'G:maj', 'D:maj', 'F:maj', 'A:min', 'E:min', 'B:min']),
      ); // 32 beats
      const timing = builder.buildChordTiming(prog, 4); // 16 beats

      // Only the first four chords survive; timing never runs past the scene.
      expect(timing.chordsWithTiming.map((c) => c.symbol)).toEqual(['G:maj', 'C:maj', 'G:maj', 'D:maj']);
      expect(timing.chordsWithTiming[timing.chordsWithTiming.length - 1].endQn).toBe(16);

      // The tail chords the contract still displays are NOT in what the
      // generator sees — the exact "MIDI only against the first few chords" shape.
      const symbols = timing.chordsWithTiming.map((c) => c.symbol);
      for (const dropped of ['F:maj', 'A:min', 'E:min', 'B:min']) {
        expect(symbols).not.toContain(dropped);
      }
    });
  });

  describe('same length, different content (the raggay drift shape)', () => {
    it('segments a held 4-chord progression and a 16-chord progression differently', () => {
      // Both are 16 bars / 64 beats — length invariant holds for both.
      const heldFour = progressionWithChords(
        perBeat(['G:maj', 'C:maj', 'G:maj', 'D:maj'].flatMap((c) => [c, c, c, c])), // each chord × 4 bars
      );
      const raggayContract = progressionWithChords(
        perBeat([
          'G:maj', 'C:maj', 'G:maj', 'D:maj', 'G:maj', 'C:maj', 'A:m7', 'D:7',
          'E:m7', 'B:m7', 'C:maj', 'G:maj', 'C:maj', 'G:maj', 'A:m7', 'D:7',
        ]),
      );

      const heldTiming = builder.buildChordTiming(heldFour, 16);
      const raggayTiming = builder.buildChordTiming(raggayContract, 16);

      // The MIDI-was-generated-from shape: 4 segments, each a full 4 bars (16 beats).
      expect(heldTiming.chordsWithTiming).toHaveLength(4);
      expect(heldTiming.chordsWithTiming.every((c) => c.endQn - c.startQn === 16)).toBe(true);

      // The displayed-contract shape after drift: 16 one-bar segments.
      expect(raggayTiming.chordsWithTiming).toHaveLength(16);
      expect(raggayTiming.chordsWithTiming.every((c) => c.endQn - c.startQn === 4)).toBe(true);

      // Same scene length, wholly different chord grid — nothing errors, which
      // is exactly why the drift is silent and needs the consistency checker.
      expect(heldTiming.chordsWithTiming.length).not.toBe(raggayTiming.chordsWithTiming.length);
    });
  });
});
