/**
 * Unit Tests for Intelligent Key Selection Service
 *
 * Tests probability-based key selection and key analysis functions
 */

import { describe, it, expect } from '@jest/globals';
import {
  analyzeProjectKeys,
  selectKeyWithProbabilities,
  generateIntelligentKeyAndChords,
  describeKeyRelationship,
  validateKeySelection,
  KeyAnalysis,
} from '../intelligent-key-selection';
import { Scene, Key } from '../../models/LoopProject';

// Helper function to create a mock scene with a specific key
function createMockScene(tonic: string, mode: 'major' | 'minor', position: number = 0): Scene {
  return {
    id: `scene_${position}`,
    name: `Scene ${position + 1}`,
    position,
    color: '#3B82F6',
    chordProgression: {
      key: { tonic, mode },
      chords: ['I', 'IV', 'V', 'I'],
      barsPerChord: 1,
      locked: false,
    },
    bars: 4,
    startBar: 0,
    engineFolderId: null,
    collapsed: false,
    createdAt: new Date(),
  };
}

describe('Intelligent Key Selection Service', () => {
  describe('analyzeProjectKeys', () => {
    it('should throw error when no previous scenes exist', () => {
      expect(() => analyzeProjectKeys([])).toThrow('Cannot analyze keys: no previous scenes');
    });

    it('should analyze a single scene', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const analysis: KeyAnalysis = analyzeProjectKeys(scenes);

      expect(analysis.mostRecentKey).toEqual({ tonic: 'C', mode: 'major' });
      expect(analysis.uniqueKeys).toHaveLength(1);
      expect(analysis.dominantKey).toEqual({ tonic: 'C', mode: 'major' });
      expect(analysis.keyChangeCount).toBe(0);
    });

    it('should identify most recent key', () => {
      const scenes = [
        createMockScene('C', 'major', 0),
        createMockScene('G', 'major', 1),
        createMockScene('D', 'major', 2),
      ];
      const analysis: KeyAnalysis = analyzeProjectKeys(scenes);

      expect(analysis.mostRecentKey).toEqual({ tonic: 'D', mode: 'major' });
    });

    it('should count unique keys correctly', () => {
      const scenes = [
        createMockScene('C', 'major', 0),
        createMockScene('C', 'major', 1),
        createMockScene('G', 'major', 2),
        createMockScene('C', 'major', 3),
      ];
      const analysis: KeyAnalysis = analyzeProjectKeys(scenes);

      expect(analysis.uniqueKeys).toHaveLength(2);
    });

    it('should identify the most frequently used key', () => {
      const scenes = [
        createMockScene('C', 'major', 0),
        createMockScene('G', 'major', 1),
        createMockScene('C', 'major', 2),
        createMockScene('D', 'major', 3),
        createMockScene('C', 'major', 4),
      ];
      const analysis: KeyAnalysis = analyzeProjectKeys(scenes);

      expect(analysis.dominantKey).toEqual({ tonic: 'C', mode: 'major' });
    });

    it('should count key changes correctly', () => {
      const scenes = [
        createMockScene('C', 'major', 0),
        createMockScene('C', 'major', 1), // No change
        createMockScene('G', 'major', 2), // Change 1
        createMockScene('C', 'major', 3), // Change 2
        createMockScene('C', 'major', 4), // No change
      ];
      const analysis: KeyAnalysis = analyzeProjectKeys(scenes);

      expect(analysis.keyChangeCount).toBe(2);
    });

    it('should handle mode changes as key changes', () => {
      const scenes = [
        createMockScene('C', 'major', 0),
        createMockScene('C', 'minor', 1), // Mode change = key change
      ];
      const analysis: KeyAnalysis = analyzeProjectKeys(scenes);

      expect(analysis.keyChangeCount).toBe(1);
    });

    it('should normalize enharmonic keys', () => {
      const scene1 = createMockScene('C#', 'major', 0);
      const scene2 = createMockScene('Db', 'major', 1);
      const scenes = [scene1, scene2];

      const analysis: KeyAnalysis = analyzeProjectKeys(scenes);

      // Both C# and Db should be normalized to Db
      expect(analysis.uniqueKeys).toHaveLength(1);
      expect(analysis.keyChangeCount).toBe(0);
    });
  });

  describe('selectKeyWithProbabilities', () => {
    it('should throw error when no previous scenes exist', () => {
      expect(() => selectKeyWithProbabilities([])).toThrow('Cannot select key: no previous scenes');
    });

    it('should return a valid key', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const selectedKey = selectKeyWithProbabilities(scenes);

      expect(selectedKey).toHaveProperty('tonic');
      expect(selectedKey).toHaveProperty('mode');
      expect(['major', 'minor']).toContain(selectedKey.mode);
    });

    it('should select musically related keys based on previous scene', () => {
      const scenes = [createMockScene('C', 'major', 0)];

      // Valid musical relationships from C major:
      const validKeys: Key[] = [
        { tonic: 'C', mode: 'major' } as Key,  // Same
        { tonic: 'A', mode: 'minor' } as Key,  // Relative
        { tonic: 'G', mode: 'major' } as Key,  // Dominant
        { tonic: 'F', mode: 'major' } as Key,  // Subdominant
        { tonic: 'C', mode: 'minor' } as Key,  // Parallel
        { tonic: 'Db', mode: 'major' } as Key, // Half-step up
        { tonic: 'D', mode: 'major' } as Key,  // Whole-step up
        // Chromatic mediants:
        { tonic: 'E', mode: 'major' } as Key,
        { tonic: 'E', mode: 'minor' } as Key,
        { tonic: 'Ab', mode: 'major' } as Key,
        { tonic: 'Ab', mode: 'minor' } as Key,
        { tonic: 'Eb', mode: 'major' } as Key,
        { tonic: 'Eb', mode: 'minor' } as Key,
      ];

      const selectedKey = selectKeyWithProbabilities(scenes);

      const isValid = validKeys.some(
        (key: Key): boolean => key.tonic === selectedKey.tonic && key.mode === selectedKey.mode
      );

      expect(isValid).toBe(true);
    });

    describe('Statistical Probability Tests', () => {
      it('should follow probability distribution over many samples', () => {
        const scenes = [createMockScene('C', 'major', 0)];
        const sampleSize = 1000;
        const results: { [key: string]: number } = {
          same: 0,
          relative: 0,
          dominant: 0,
          subdominant: 0,
          parallel: 0,
          halfStep: 0,
          wholeStep: 0,
          chromatic: 0,
        };

        for (let i = 0; i < sampleSize; i++) {
          const selected = selectKeyWithProbabilities(scenes);

          // Categorize the selection
          if (selected.tonic === 'C' && selected.mode === 'major') {
            results.same++;
          } else if (selected.tonic === 'A' && selected.mode === 'minor') {
            results.relative++;
          } else if (selected.tonic === 'G' && selected.mode === 'major') {
            results.dominant++;
          } else if (selected.tonic === 'F' && selected.mode === 'major') {
            results.subdominant++;
          } else if (selected.tonic === 'C' && selected.mode === 'minor') {
            results.parallel++;
          } else if (selected.tonic === 'Db') {
            results.halfStep++;
          } else if (selected.tonic === 'D') {
            results.wholeStep++;
          } else {
            results.chromatic++;
          }
        }

        // Calculate percentages
        const percentages = {
          same: (results.same / sampleSize) * 100,
          relative: (results.relative / sampleSize) * 100,
          dominantAndSubdominant: ((results.dominant + results.subdominant) / sampleSize) * 100,
          parallel: (results.parallel / sampleSize) * 100,
          stepModulation: ((results.halfStep + results.wholeStep) / sampleSize) * 100,
          chromatic: (results.chromatic / sampleSize) * 100,
        };

        // Test against expected ranges (with wider tolerance for statistical variance)
        // Using ~8% tolerance bands to avoid flaky tests from random variance
        // Expected: 45% same key
        expect(percentages.same).toBeGreaterThan(37);
        expect(percentages.same).toBeLessThan(53);

        // Expected: 30% relative
        expect(percentages.relative).toBeGreaterThan(22);
        expect(percentages.relative).toBeLessThan(38);

        // Expected: 12% dominant/subdominant combined
        expect(percentages.dominantAndSubdominant).toBeGreaterThan(6);
        expect(percentages.dominantAndSubdominant).toBeLessThan(18);

        // Expected: 5% parallel
        expect(percentages.parallel).toBeGreaterThan(1);
        expect(percentages.parallel).toBeLessThan(9);

        // Expected: 5% step modulation (half + whole)
        expect(percentages.stepModulation).toBeGreaterThan(1);
        expect(percentages.stepModulation).toBeLessThan(9);

        // Expected: 3% chromatic
        expect(percentages.chromatic).toBeGreaterThan(0);
        expect(percentages.chromatic).toBeLessThan(7);
      });
    });
  });

  describe('generateIntelligentKeyAndChords', () => {
    it('should return key and chords', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const result = generateIntelligentKeyAndChords(scenes);

      expect(result).toHaveProperty('key');
      expect(result).toHaveProperty('chords');
      expect(result.key).toHaveProperty('tonic');
      expect(result.key).toHaveProperty('mode');
      expect(Array.isArray(result.chords)).toBe(true);
      expect(result.chords.length).toBeGreaterThan(0);
    });

    it('should generate chords that match the selected key', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const result = generateIntelligentKeyAndChords(scenes);

      // Chords should be valid chord symbols
      expect(result.chords.every((chord: string): boolean => typeof chord === 'string')).toBe(true);
      expect(result.chords.every((chord: string): boolean => chord.length > 0)).toBe(true);
    });

    it('should respect bars parameter', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const result = generateIntelligentKeyAndChords(scenes, 8);

      // Should generate progression for 8 bars (typically 8 chords)
      expect(result.chords.length).toBeGreaterThan(0);
    });

    it('should work with different styles', () => {
      const scenes = [createMockScene('C', 'major', 0)];

      const popResult = generateIntelligentKeyAndChords(scenes, 4, 'pop');
      const jazzResult = generateIntelligentKeyAndChords(scenes, 4, 'jazz');
      const bluesResult = generateIntelligentKeyAndChords(scenes, 4, 'blues');

      expect(popResult.chords).toBeDefined();
      expect(jazzResult.chords).toBeDefined();
      expect(bluesResult.chords).toBeDefined();
    });

    it('should work with multiple previous scenes', () => {
      const scenes = [
        createMockScene('C', 'major', 0),
        createMockScene('G', 'major', 1),
        createMockScene('D', 'major', 2),
      ];

      const result = generateIntelligentKeyAndChords(scenes);

      expect(result.key).toBeDefined();
      expect(result.chords).toBeDefined();
    });
  });

  describe('describeKeyRelationship', () => {
    it('should describe same key relationship', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const description = describeKeyRelationship(cMajor, cMajor);

      expect(description).toContain('Same key');
    });

    it('should describe relative key relationship', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const aMinor: Key = { tonic: 'A', mode: 'minor' };
      const description = describeKeyRelationship(cMajor, aMinor);

      expect(description).toContain('Relative key');
    });

    it('should describe parallel key relationship', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const cMinor: Key = { tonic: 'C', mode: 'minor' };
      const description = describeKeyRelationship(cMajor, cMinor);

      expect(description).toContain('Parallel');
      expect(description).toContain('minor');
    });

    it('should describe dominant key relationship', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const gMajor: Key = { tonic: 'G', mode: 'major' };
      const description = describeKeyRelationship(cMajor, gMajor);

      expect(description).toContain('Dominant');
    });

    it('should describe subdominant key relationship', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const fMajor: Key = { tonic: 'F', mode: 'major' };
      const description = describeKeyRelationship(cMajor, fMajor);

      expect(description).toContain('Subdominant');
    });

    it('should describe half-step modulation', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const dbMajor: Key = { tonic: 'Db', mode: 'major' };
      const description = describeKeyRelationship(cMajor, dbMajor);

      expect(description).toContain('Half-step');
    });

    it('should describe whole-step modulation', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const dMajor: Key = { tonic: 'D', mode: 'major' };
      const description = describeKeyRelationship(cMajor, dMajor);

      expect(description).toContain('Whole-step');
    });

    it('should describe moderately related keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const aMajor: Key = { tonic: 'A', mode: 'major' }; // 3 steps on circle
      const description = describeKeyRelationship(cMajor, aMajor);

      expect(description.toLowerCase()).toContain('related');
    });

    it('should describe distant relationships', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const fSharpMajor: Key = { tonic: 'F#', mode: 'major' };
      const description = describeKeyRelationship(cMajor, fSharpMajor);

      expect(description.toLowerCase()).toContain('distant');
    });
  });

  describe('validateKeySelection', () => {
    it('should return true for valid keys', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const validKey: Key = { tonic: 'G', mode: 'major' };

      expect(validateKeySelection(scenes, validKey)).toBe(true);
    });

    it('should return true when no previous scenes exist', () => {
      const validKey: Key = { tonic: 'C', mode: 'major' };
      expect(validateKeySelection([], validKey)).toBe(true);
    });

    it('should return false for invalid tonic', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const invalidKey: Key = { tonic: 'X', mode: 'major' };

      expect(validateKeySelection(scenes, invalidKey)).toBe(false);
    });

    it('should return false for invalid mode', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const invalidKey = { tonic: 'C', mode: 'invalid' } as unknown as Key;

      expect(validateKeySelection(scenes, invalidKey)).toBe(false);
    });

    it('should return false for missing tonic', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const invalidKey = { mode: 'major' } as Key;

      expect(validateKeySelection(scenes, invalidKey)).toBe(false);
    });

    it('should return false for missing mode', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const invalidKey = { tonic: 'C' } as Key;

      expect(validateKeySelection(scenes, invalidKey)).toBe(false);
    });

    it('should accept all valid note names', () => {
      const scenes = [createMockScene('C', 'major', 0)];
      const validNotes = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'F#', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B', 'C#', 'D#', 'G#', 'A#'];

      for (const note of validNotes) {
        const key: Key = { tonic: note, mode: 'major' };
        expect(validateKeySelection(scenes, key)).toBe(true);
      }
    });

    it('should accept both major and minor modes', () => {
      const scenes = [createMockScene('C', 'major', 0)];

      expect(validateKeySelection(scenes, { tonic: 'C', mode: 'major' })).toBe(true);
      expect(validateKeySelection(scenes, { tonic: 'C', mode: 'minor' })).toBe(true);
    });
  });

  describe('Integration with multiple scenes', () => {
    it('should consider all previous scenes when selecting key', () => {
      const scenes = [
        createMockScene('C', 'major', 0),
        createMockScene('C', 'major', 1),
        createMockScene('C', 'major', 2),
        createMockScene('C', 'major', 3),
      ];

      const analysis = analyzeProjectKeys(scenes);
      expect(analysis.dominantKey).toEqual({ tonic: 'C', mode: 'major' });

      // Selection should be based on most recent key
      const selectedKey = selectKeyWithProbabilities(scenes);
      expect(selectedKey).toBeDefined();
    });

    it('should handle projects with frequent key changes', () => {
      const scenes = [
        createMockScene('C', 'major', 0),
        createMockScene('G', 'major', 1),
        createMockScene('D', 'major', 2),
        createMockScene('A', 'major', 3),
      ];

      const analysis = analyzeProjectKeys(scenes);
      expect(analysis.keyChangeCount).toBe(3);

      const selectedKey = selectKeyWithProbabilities(scenes);
      expect(selectedKey).toBeDefined();
    });

    it('should handle mixed major and minor keys', () => {
      const scenes = [
        createMockScene('C', 'major', 0),
        createMockScene('A', 'minor', 1),
        createMockScene('F', 'major', 2),
        createMockScene('D', 'minor', 3),
      ];

      const analysis = analyzeProjectKeys(scenes);
      expect(analysis.uniqueKeys.length).toBeGreaterThan(1);

      const selectedKey = selectKeyWithProbabilities(scenes);
      expect(selectedKey).toBeDefined();
    });
  });
});
