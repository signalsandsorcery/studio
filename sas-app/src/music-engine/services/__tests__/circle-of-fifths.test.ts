/**
 * Unit Tests for Circle of Fifths Utility
 *
 * Tests all key relationship functions based on music theory
 */

import { describe, it, expect } from '@jest/globals';
import {
  normalizeKeyTonic,
  getCirclePosition,
  getCircleDistance,
  getRelativeKey,
  areRelativeKeys,
  getParallelKey,
  getDominantKey,
  getSubdominantKey,
  getHalfStepUp,
  getWholeStepUp,
  getChromaticMediant,
  getCloselyRelatedKeys,
  getKeyCompatibilityScore,
  getRandomPopularKey,
} from '../circle-of-fifths';
import { Key } from '../../models/LoopProject';

describe('Circle of Fifths Utility', () => {
  describe('normalizeKeyTonic', () => {
    it('should normalize enharmonic equivalents to standard form', () => {
      expect(normalizeKeyTonic('C#')).toBe('Db');
      expect(normalizeKeyTonic('D#')).toBe('Eb');
      expect(normalizeKeyTonic('F#')).toBe('F#'); // F# is the standard form
      expect(normalizeKeyTonic('Gb')).toBe('F#');
      expect(normalizeKeyTonic('G#')).toBe('Ab');
      expect(normalizeKeyTonic('A#')).toBe('Bb');
    });

    it('should return non-enharmonic notes unchanged', () => {
      expect(normalizeKeyTonic('C')).toBe('C');
      expect(normalizeKeyTonic('D')).toBe('D');
      expect(normalizeKeyTonic('E')).toBe('E');
      expect(normalizeKeyTonic('F')).toBe('F');
      expect(normalizeKeyTonic('G')).toBe('G');
      expect(normalizeKeyTonic('A')).toBe('A');
      expect(normalizeKeyTonic('B')).toBe('B');
    });
  });

  describe('getCirclePosition', () => {
    it('should return correct position for major keys', () => {
      expect(getCirclePosition({ tonic: 'C', mode: 'major' })).toBe(0);
      expect(getCirclePosition({ tonic: 'G', mode: 'major' })).toBe(1);
      expect(getCirclePosition({ tonic: 'D', mode: 'major' })).toBe(2);
      expect(getCirclePosition({ tonic: 'F', mode: 'major' })).toBe(11);
    });

    it('should return correct position for minor keys', () => {
      expect(getCirclePosition({ tonic: 'A', mode: 'minor' })).toBe(0);
      expect(getCirclePosition({ tonic: 'E', mode: 'minor' })).toBe(1);
      expect(getCirclePosition({ tonic: 'B', mode: 'minor' })).toBe(2);
      expect(getCirclePosition({ tonic: 'D', mode: 'minor' })).toBe(11);
    });

    it('should handle enharmonic keys', () => {
      expect(getCirclePosition({ tonic: 'Db', mode: 'major' })).toBe(7);
      expect(getCirclePosition({ tonic: 'C#', mode: 'major' })).toBe(7); // Normalized to Db
    });
  });

  describe('getCircleDistance', () => {
    it('should return 0 for same key', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      expect(getCircleDistance(cMajor, cMajor)).toBe(0);
    });

    it('should calculate shortest distance around circle', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const gMajor: Key = { tonic: 'G', mode: 'major' };
      const fMajor: Key = { tonic: 'F', mode: 'major' };
      const fSharpMajor: Key = { tonic: 'F#', mode: 'major' };

      expect(getCircleDistance(cMajor, gMajor)).toBe(1); // 1 step clockwise
      expect(getCircleDistance(cMajor, fMajor)).toBe(1); // 1 step counter-clockwise
      expect(getCircleDistance(cMajor, fSharpMajor)).toBe(6); // Opposite on circle (tritone)
    });

    it('should return 0 for parallel keys (same tonic, different mode)', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const cMinor: Key = { tonic: 'C', mode: 'minor' };
      expect(getCircleDistance(cMajor, cMinor)).toBe(0);
    });

    it('should return 0 for relative keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const aMinor: Key = { tonic: 'A', mode: 'minor' };
      expect(getCircleDistance(cMajor, aMinor)).toBe(0);
    });
  });

  describe('getRelativeKey', () => {
    it('should return relative minor for major keys', () => {
      expect(getRelativeKey({ tonic: 'C', mode: 'major' })).toEqual({ tonic: 'A', mode: 'minor' });
      expect(getRelativeKey({ tonic: 'G', mode: 'major' })).toEqual({ tonic: 'E', mode: 'minor' });
      expect(getRelativeKey({ tonic: 'D', mode: 'major' })).toEqual({ tonic: 'B', mode: 'minor' });
      expect(getRelativeKey({ tonic: 'F', mode: 'major' })).toEqual({ tonic: 'D', mode: 'minor' });
    });

    it('should return relative major for minor keys', () => {
      expect(getRelativeKey({ tonic: 'A', mode: 'minor' })).toEqual({ tonic: 'C', mode: 'major' });
      expect(getRelativeKey({ tonic: 'E', mode: 'minor' })).toEqual({ tonic: 'G', mode: 'major' });
      expect(getRelativeKey({ tonic: 'B', mode: 'minor' })).toEqual({ tonic: 'D', mode: 'major' });
      expect(getRelativeKey({ tonic: 'D', mode: 'minor' })).toEqual({ tonic: 'F', mode: 'major' });
    });

    it('should handle keys with flats', () => {
      expect(getRelativeKey({ tonic: 'Eb', mode: 'major' })).toEqual({ tonic: 'C', mode: 'minor' });
      expect(getRelativeKey({ tonic: 'Bb', mode: 'major' })).toEqual({ tonic: 'G', mode: 'minor' });
    });
  });

  describe('areRelativeKeys', () => {
    it('should return true for relative major/minor pairs', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const aMinor: Key = { tonic: 'A', mode: 'minor' };
      expect(areRelativeKeys(cMajor, aMinor)).toBe(true);
      expect(areRelativeKeys(aMinor, cMajor)).toBe(true);
    });

    it('should return false for non-relative keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const dMinor: Key = { tonic: 'D', mode: 'minor' };
      expect(areRelativeKeys(cMajor, dMinor)).toBe(false);
    });

    it('should return false for same mode keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const gMajor: Key = { tonic: 'G', mode: 'major' };
      expect(areRelativeKeys(cMajor, gMajor)).toBe(false);
    });
  });

  describe('getParallelKey', () => {
    it('should return parallel minor for major keys', () => {
      expect(getParallelKey({ tonic: 'C', mode: 'major' })).toEqual({ tonic: 'C', mode: 'minor' });
      expect(getParallelKey({ tonic: 'G', mode: 'major' })).toEqual({ tonic: 'G', mode: 'minor' });
      expect(getParallelKey({ tonic: 'D', mode: 'major' })).toEqual({ tonic: 'D', mode: 'minor' });
    });

    it('should return parallel major for minor keys', () => {
      expect(getParallelKey({ tonic: 'C', mode: 'minor' })).toEqual({ tonic: 'C', mode: 'major' });
      expect(getParallelKey({ tonic: 'A', mode: 'minor' })).toEqual({ tonic: 'A', mode: 'major' });
      expect(getParallelKey({ tonic: 'E', mode: 'minor' })).toEqual({ tonic: 'E', mode: 'major' });
    });
  });

  describe('getDominantKey', () => {
    it('should return key a perfect 5th up (7 semitones)', () => {
      expect(getDominantKey({ tonic: 'C', mode: 'major' })).toEqual({ tonic: 'G', mode: 'major' });
      expect(getDominantKey({ tonic: 'G', mode: 'major' })).toEqual({ tonic: 'D', mode: 'major' });
      expect(getDominantKey({ tonic: 'D', mode: 'major' })).toEqual({ tonic: 'A', mode: 'major' });
    });

    it('should preserve mode', () => {
      expect(getDominantKey({ tonic: 'A', mode: 'minor' })).toEqual({ tonic: 'E', mode: 'minor' });
      expect(getDominantKey({ tonic: 'D', mode: 'minor' })).toEqual({ tonic: 'A', mode: 'minor' });
    });
  });

  describe('getSubdominantKey', () => {
    it('should return key a perfect 5th down (4th up)', () => {
      expect(getSubdominantKey({ tonic: 'C', mode: 'major' })).toEqual({ tonic: 'F', mode: 'major' });
      expect(getSubdominantKey({ tonic: 'G', mode: 'major' })).toEqual({ tonic: 'C', mode: 'major' });
      expect(getSubdominantKey({ tonic: 'D', mode: 'major' })).toEqual({ tonic: 'G', mode: 'major' });
    });

    it('should preserve mode', () => {
      expect(getSubdominantKey({ tonic: 'A', mode: 'minor' })).toEqual({ tonic: 'D', mode: 'minor' });
      expect(getSubdominantKey({ tonic: 'E', mode: 'minor' })).toEqual({ tonic: 'A', mode: 'minor' });
    });
  });

  describe('getHalfStepUp', () => {
    it('should return key a half step (semitone) higher', () => {
      expect(getHalfStepUp({ tonic: 'C', mode: 'major' })).toEqual({ tonic: 'Db', mode: 'major' });
      expect(getHalfStepUp({ tonic: 'G', mode: 'major' })).toEqual({ tonic: 'Ab', mode: 'major' });
      expect(getHalfStepUp({ tonic: 'A', mode: 'major' })).toEqual({ tonic: 'Bb', mode: 'major' });
    });

    it('should preserve mode', () => {
      expect(getHalfStepUp({ tonic: 'C', mode: 'minor' })).toEqual({ tonic: 'Db', mode: 'minor' });
    });
  });

  describe('getWholeStepUp', () => {
    it('should return key a whole step (two semitones) higher', () => {
      expect(getWholeStepUp({ tonic: 'C', mode: 'major' })).toEqual({ tonic: 'D', mode: 'major' });
      expect(getWholeStepUp({ tonic: 'G', mode: 'major' })).toEqual({ tonic: 'A', mode: 'major' });
      expect(getWholeStepUp({ tonic: 'D', mode: 'major' })).toEqual({ tonic: 'E', mode: 'major' });
    });

    it('should preserve mode', () => {
      expect(getWholeStepUp({ tonic: 'A', mode: 'minor' })).toEqual({ tonic: 'B', mode: 'minor' });
    });
  });

  describe('getChromaticMediant', () => {
    it('should return a chromatic mediant relationship', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const chromatic = getChromaticMediant(cMajor);

      // Chromatic mediants should be 3 or 4 semitones away
      const validChromaticTonicss = ['E', 'Eb', 'Ab', 'A'];
      expect(validChromaticTonicss).toContain(chromatic.tonic);
    });

    it('should not return the relative key', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const chromatic = getChromaticMediant(cMajor);

      // A minor is the relative key - should be excluded
      if (chromatic.tonic === 'A') {
        // If tonic is A, mode should be major (not minor which is relative)
        expect(chromatic.mode).toBe('major');
      }
    });

    it('should return either major or minor mode', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const chromatic = getChromaticMediant(cMajor);
      expect(['major', 'minor']).toContain(chromatic.mode);
    });
  });

  describe('getCloselyRelatedKeys', () => {
    it('should return 4 closely related keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const related = getCloselyRelatedKeys(cMajor);

      expect(related).toHaveLength(4);
    });

    it('should include dominant, subdominant, relative, and parallel', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const related = getCloselyRelatedKeys(cMajor);

      expect(related).toContainEqual({ tonic: 'G', mode: 'major' });  // Dominant
      expect(related).toContainEqual({ tonic: 'F', mode: 'major' });  // Subdominant
      expect(related).toContainEqual({ tonic: 'A', mode: 'minor' });  // Relative
      expect(related).toContainEqual({ tonic: 'C', mode: 'minor' });  // Parallel
    });
  });

  describe('getKeyCompatibilityScore', () => {
    it('should return 100 for identical keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      expect(getKeyCompatibilityScore(cMajor, cMajor)).toBe(100);
    });

    it('should return 95 for relative keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const aMinor: Key = { tonic: 'A', mode: 'minor' };
      expect(getKeyCompatibilityScore(cMajor, aMinor)).toBe(95);
    });

    it('should return 85 for parallel keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const cMinor: Key = { tonic: 'C', mode: 'minor' };
      expect(getKeyCompatibilityScore(cMajor, cMinor)).toBe(85);
    });

    it('should return 80 for dominant/subdominant keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const gMajor: Key = { tonic: 'G', mode: 'major' };
      const fMajor: Key = { tonic: 'F', mode: 'major' };

      expect(getKeyCompatibilityScore(cMajor, gMajor)).toBe(80);
      expect(getKeyCompatibilityScore(cMajor, fMajor)).toBe(80);
    });

    it('should return lower scores for more distant keys', () => {
      const cMajor: Key = { tonic: 'C', mode: 'major' };
      const dMajor: Key = { tonic: 'D', mode: 'major' }; // 2 steps
      const eMajor: Key = { tonic: 'E', mode: 'major' }; // 4 steps
      const fSharpMajor: Key = { tonic: 'F#', mode: 'major' }; // 6 steps (tritone)

      expect(getKeyCompatibilityScore(cMajor, dMajor)).toBe(60);
      expect(getKeyCompatibilityScore(cMajor, eMajor)).toBe(30);
      expect(getKeyCompatibilityScore(cMajor, fSharpMajor)).toBe(20);
    });
  });

  describe('getRandomPopularKey', () => {
    it('should return a valid key object', () => {
      const key = getRandomPopularKey();
      expect(key).toHaveProperty('tonic');
      expect(key).toHaveProperty('mode');
      expect(typeof key.tonic).toBe('string');
      expect(['major', 'minor']).toContain(key.mode);
    });

    it('should return popular keys over multiple calls', () => {
      const keys = new Set<string>();
      const popularKeys = ['C', 'G', 'D', 'A', 'E', 'F', 'Bb']; // Popular major keys

      // Generate 50 keys to get variety
      for (let i = 0; i < 50; i++) {
        const key = getRandomPopularKey();
        keys.add(key.tonic);
      }

      // Should include at least some popular keys
      const hasPopularKey = Array.from(keys).some(tonic => popularKeys.includes(tonic));
      expect(hasPopularKey).toBe(true);
    });

    it('should generate both major and minor keys', () => {
      // Deterministically exercise both branches of the 60/40 major/minor split
      // by stubbing Math.random. The first value gates major vs minor (< 0.6 = major),
      // the second picks an index into the tonic list.
      const randomSpy = jest.spyOn(Math, 'random');

      randomSpy.mockReturnValueOnce(0.1).mockReturnValueOnce(0);
      const majorKey = getRandomPopularKey();
      expect(majorKey.mode).toBe('major');

      randomSpy.mockReturnValueOnce(0.9).mockReturnValueOnce(0);
      const minorKey = getRandomPopularKey();
      expect(minorKey.mode).toBe('minor');

      randomSpy.mockRestore();
    });
  });
});
