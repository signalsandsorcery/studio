/**
 * Tests for generateRandomKeyAndChords in LoopProject.ts
 *
 * This test verifies that chords generated for a random key
 * are actually diatonic to that key (not from a default key like C major).
 */

import { createLoopProject, createScene } from '../../models/LoopProject';
import type { Key, ChordSymbol } from '../../models/LoopProject';

/**
 * Get the diatonic chord roots for a given key
 */
function getDiatonicRoots(tonic: string, mode: 'major' | 'minor'): string[] {
  const notes = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const tonicIndex = notes.indexOf(tonic);

  if (tonicIndex === -1) {
    // Handle flat notes
    const flatToSharp: Record<string, string> = {
      'Db': 'C#', 'Eb': 'D#', 'Gb': 'F#', 'Ab': 'G#', 'Bb': 'A#'
    };
    const sharpTonic = flatToSharp[tonic] || tonic;
    const idx = notes.indexOf(sharpTonic);
    if (idx === -1) throw new Error(`Invalid tonic: ${tonic}`);
    return getDiatonicRoots(sharpTonic, mode);
  }

  if (mode === 'major') {
    // Major scale: W-W-H-W-W-W-H (0, 2, 4, 5, 7, 9, 11)
    const degrees = [0, 2, 4, 5, 7, 9, 11];
    return degrees.map(d => notes[(tonicIndex + d) % 12]);
  } else {
    // Natural minor: W-H-W-W-H-W-W (0, 2, 3, 5, 7, 8, 10)
    const degrees = [0, 2, 3, 5, 7, 8, 10];
    return degrees.map(d => notes[(tonicIndex + d) % 12]);
  }
}

/**
 * Extract the root note from a chord symbol like "C:maj7" or "A:min7"
 */
function extractRoot(chord: ChordSymbol): string {
  const match = chord.match(/^([A-G][#b]?)/);
  return match ? match[1] : '';
}

/**
 * Normalize a note to use sharps (for comparison)
 */
function normalizeToSharp(note: string): string {
  const flatToSharp: Record<string, string> = {
    'Db': 'C#', 'Eb': 'D#', 'Gb': 'F#', 'Ab': 'G#', 'Bb': 'A#'
  };
  return flatToSharp[note] || note;
}

/**
 * Check if all chord roots are diatonic to the given key
 */
function areChordsInKey(chords: ChordSymbol[], key: Key): { inKey: boolean; invalidRoots: string[]; expectedRoots: string[] } {
  const diatonicRoots = getDiatonicRoots(key.tonic, key.mode as 'major' | 'minor');
  const normalizedDiatonic = diatonicRoots.map(normalizeToSharp);

  const chordRoots = chords.map(extractRoot);
  const uniqueRoots = [...new Set(chordRoots)];

  const invalidRoots = uniqueRoots.filter(root => {
    const normalizedRoot = normalizeToSharp(root);
    return !normalizedDiatonic.includes(normalizedRoot);
  });

  return {
    inKey: invalidRoots.length === 0,
    invalidRoots,
    expectedRoots: diatonicRoots
  };
}

describe('Random Key and Chord Generation', () => {
  describe('createLoopProject generates chords matching the key', () => {
    test('should generate chords that are diatonic to the selected key (20 iterations)', () => {
      const failedCases: Array<{
        key: Key;
        chords: ChordSymbol[];
        invalidRoots: string[];
        expectedRoots: string[];
      }> = [];

      for (let i = 0; i < 20; i++) {
        const project = createLoopProject('Test');
        const key = project.currentLoop.chordProgression.key;
        const chords = project.currentLoop.chordProgression.chords;

        const result = areChordsInKey(chords, key);

        if (!result.inKey) {
          failedCases.push({
            key,
            chords,
            invalidRoots: result.invalidRoots,
            expectedRoots: result.expectedRoots
          });
        }
      }

      if (failedCases.length > 0) {
        console.error('Failed cases:');
        failedCases.forEach((fc, idx) => {
          console.error(`\nCase ${idx + 1}:`);
          console.error(`  Key: ${fc.key.tonic} ${fc.key.mode}`);
          console.error(`  Chords: ${[...new Set(fc.chords)].join(', ')}`);
          console.error(`  Invalid roots: ${fc.invalidRoots.join(', ')}`);
          console.error(`  Expected roots: ${fc.expectedRoots.join(', ')}`);
        });
      }

      expect(failedCases.length).toBe(0);
    });
  });

  describe('createScene generates chords matching the key', () => {
    test('should generate chords that are diatonic to the selected key for first scene', () => {
      const failedCases: Array<{
        key: Key;
        chords: ChordSymbol[];
        invalidRoots: string[];
        expectedRoots: string[];
      }> = [];

      for (let i = 0; i < 20; i++) {
        const scene = createScene('Test Scene', 0, 'test-project-id');
        const key = scene.chordProgression.key;
        const chords = scene.chordProgression.chords;

        const result = areChordsInKey(chords, key);

        if (!result.inKey) {
          failedCases.push({
            key,
            chords,
            invalidRoots: result.invalidRoots,
            expectedRoots: result.expectedRoots
          });
        }
      }

      if (failedCases.length > 0) {
        console.error('Failed cases for createScene:');
        failedCases.forEach((fc, idx) => {
          console.error(`\nCase ${idx + 1}:`);
          console.error(`  Key: ${fc.key.tonic} ${fc.key.mode}`);
          console.error(`  Chords: ${[...new Set(fc.chords)].join(', ')}`);
          console.error(`  Invalid roots: ${fc.invalidRoots.join(', ')}`);
          console.error(`  Expected roots: ${fc.expectedRoots.join(', ')}`);
        });
      }

      expect(failedCases.length).toBe(0);
    });
  });

  describe('Specific key validation', () => {
    // Test C# minor specifically since that was the reported issue
    test('C# minor should have chords with roots: C#, D#, E, F#, G#, A, B', () => {
      const expectedRoots = ['C#', 'D#', 'E', 'F#', 'G#', 'A', 'B'];
      const diatonic = getDiatonicRoots('C#', 'minor');
      expect(diatonic).toEqual(expectedRoots);
    });

    test('C major/A minor should have roots: C, D, E, F, G, A, B', () => {
      const majorRoots = getDiatonicRoots('C', 'major');
      const minorRoots = getDiatonicRoots('A', 'minor');

      // Both should have the same pitch classes
      expect(majorRoots).toEqual(['C', 'D', 'E', 'F', 'G', 'A', 'B']);
      expect(minorRoots).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G']);
    });
  });

  describe('BPM randomization', () => {
    test('should generate BPM values within the valid range (60-150)', () => {
      for (let i = 0; i < 50; i++) {
        const project = createLoopProject('Test');
        const bpm = project.tempo;

        expect(bpm).toBeGreaterThanOrEqual(60);
        expect(bpm).toBeLessThanOrEqual(150);
        expect(Number.isInteger(bpm)).toBe(true);
      }
    });

    test('should NOT always generate 120 BPM (randomization check)', () => {
      const bpms = new Set<number>();

      // Create 20 projects and collect unique BPMs
      for (let i = 0; i < 20; i++) {
        const project = createLoopProject('Test');
        bpms.add(project.tempo);
      }

      // With randomization, we should see more than 1 unique BPM value
      // (statistically, 20 iterations should produce multiple unique values)
      expect(bpms.size).toBeGreaterThan(1);
    });

    test('project tempo and currentLoop.bpm should match', () => {
      for (let i = 0; i < 10; i++) {
        const project = createLoopProject('Test');
        expect(project.tempo).toBe(project.currentLoop.bpm);
      }
    });
  });

  describe('Key randomization', () => {
    test('should NOT always generate C major (randomization check)', () => {
      const keys = new Set<string>();

      // Create 30 projects and collect unique keys
      for (let i = 0; i < 30; i++) {
        const project = createLoopProject('Test');
        const key = project.currentLoop.chordProgression.key;
        keys.add(`${key.tonic} ${key.mode}`);
      }

      // With randomization, we should see more than 1 unique key
      // (12 tonics * 2 modes = 24 possible keys, so 30 iterations should produce variety)
      expect(keys.size).toBeGreaterThan(1);
    });

    test('scene key should match project key for initial scene', () => {
      for (let i = 0; i < 10; i++) {
        const project = createLoopProject('Test');
        const projectKey = project.currentLoop.chordProgression.key;
        const sceneKey = project.scenes[0].chordProgression.key;

        expect(sceneKey.tonic).toBe(projectKey.tonic);
        expect(sceneKey.mode).toBe(projectKey.mode);
      }
    });
  });
});
