/**
 * Tests for music-engine/validation.ts
 *
 * Covers:
 * - parseChordString
 * - validateChordFormat
 * - validateChordsInKey
 * - validateChordCount
 * - getEffectiveKey
 * - validateLoop
 * - validateLoopInSection
 * - validateSection
 * - calculateSectionLength
 * - validateLoopSequenceLength
 * - validateLoopUpdate
 * - detectPossibleKeys
 * - analyzeProgression
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  parseChordString,
  validateChordFormat,
  validateChordsInKey,
  validateChordCount,
  getEffectiveKey,
  validateLoop,
  validateLoopInSection,
  validateSection,
  calculateSectionLength,
  validateLoopSequenceLength,
  validateLoopUpdate,
  detectPossibleKeys,
  analyzeProgression,
} from '../validation';
import { MusicEngineError, ErrorCode } from '../errors';
import type { Key, Loop, Section, Song } from '../song-schema';

describe('validation', () => {
  // ─── parseChordString ──────────────────────────────────────────

  describe('parseChordString', () => {
    it('should parse valid "root:type" format', () => {
      const result = parseChordString('C:maj');
      expect(result).toEqual({ root: 'C', type: 'maj' });
    });

    it('should parse sharps and flats', () => {
      expect(parseChordString('C#:min7')).toEqual({ root: 'C#', type: 'min7' });
      expect(parseChordString('Bb:7')).toEqual({ root: 'Bb', type: '7' });
      expect(parseChordString('Ab:dim')).toEqual({ root: 'Ab', type: 'dim' });
    });

    it('should parse various chord qualities', () => {
      expect(parseChordString('D:min')).toEqual({ root: 'D', type: 'min' });
      expect(parseChordString('G:7')).toEqual({ root: 'G', type: '7' });
      expect(parseChordString('F:maj7')).toEqual({ root: 'F', type: 'maj7' });
      expect(parseChordString('A:m7b5')).toEqual({ root: 'A', type: 'm7b5' });
      expect(parseChordString('E:sus2')).toEqual({ root: 'E', type: 'sus2' });
    });

    it('should return null for strings without a colon', () => {
      expect(parseChordString('Cmaj')).toBeNull();
    });

    it('should return null for empty string', () => {
      expect(parseChordString('')).toBeNull();
    });

    it('should return null for strings with more than one colon', () => {
      expect(parseChordString('C:maj:7')).toBeNull();
    });

    it('should handle edge case of colon only', () => {
      // ":" splits to ["", ""] which has length 2
      const result = parseChordString(':');
      expect(result).toEqual({ root: '', type: '' });
    });
  });

  // ─── validateChordFormat ──────────────────────────────────────

  describe('validateChordFormat', () => {
    it('should not throw for valid chord format', () => {
      expect(() => validateChordFormat('C:maj')).not.toThrow();
      expect(() => validateChordFormat('A:min7')).not.toThrow();
      expect(() => validateChordFormat('Bb:7')).not.toThrow();
    });

    it('should throw MusicEngineError for invalid chord format', () => {
      expect(() => validateChordFormat('Cmaj')).toThrow(MusicEngineError);
      expect(() => validateChordFormat('Cmaj')).toThrow(/Invalid chord format/);
    });

    it('should throw for empty string', () => {
      expect(() => validateChordFormat('')).toThrow(MusicEngineError);
    });

    it('should throw for format with multiple colons', () => {
      expect(() => validateChordFormat('C:maj:7')).toThrow(MusicEngineError);
    });

    it('should include the INVALID_CHORD_FORMAT error code', () => {
      try {
        validateChordFormat('invalid');
        fail('Expected to throw');
      } catch (error) {
        expect(error).toBeInstanceOf(MusicEngineError);
        expect((error as MusicEngineError).code).toBe(ErrorCode.INVALID_CHORD_FORMAT);
      }
    });
  });

  // ─── validateChordsInKey ──────────────────────────────────────

  describe('validateChordsInKey', () => {
    it('should pass for chords in C major', () => {
      const chords = ['C:maj', 'F:maj', 'G:maj', 'A:min'];
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key)).not.toThrow();
    });

    it('should throw for out-of-key chord in C major', () => {
      const chords = ['C:maj', 'F#:maj']; // F# major is not in C major
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key)).toThrow(MusicEngineError);
    });

    it('should skip validation when key is undefined', () => {
      const chords = ['F#:maj', 'Bb:dim']; // any chords
      expect(() => validateChordsInKey(chords, undefined)).not.toThrow();
    });

    it('should skip validation for blues mode', () => {
      const chords = ['C:7', 'F:7', 'G:7'];
      const key: Key = { tonic: 'C', mode: 'blues' };
      expect(() => validateChordsInKey(chords, key)).not.toThrow();
    });

    it('should skip validation for chromatic mode', () => {
      const chords = ['C:maj', 'C#:maj', 'D#:aug'];
      const key: Key = { tonic: 'C', mode: 'chromatic' };
      expect(() => validateChordsInKey(chords, key)).not.toThrow();
    });

    it('should skip validation for none mode', () => {
      const chords = ['X:whatever'];
      const key: Key = { tonic: 'C', mode: 'none' };
      expect(() => validateChordsInKey(chords, key)).not.toThrow();
    });

    it('should skip validation for flexible styles (blues)', () => {
      const chords = ['C#:maj', 'F#:7']; // non-diatonic
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key, 'blues')).not.toThrow();
    });

    it('should skip validation for flexible styles (jazz)', () => {
      const chords = ['C#:maj', 'F#:7'];
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key, 'jazz')).not.toThrow();
    });

    it('should skip validation for flexible styles (chromatic)', () => {
      const chords = ['C#:maj', 'F#:7'];
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key, 'chromatic')).not.toThrow();
    });

    it('should skip validation for flexible styles (atonal)', () => {
      const chords = ['C#:maj', 'F#:7'];
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key, 'atonal')).not.toThrow();
    });

    it('should skip validation for flexible styles (free)', () => {
      const chords = ['C#:maj', 'F#:7'];
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key, 'free')).not.toThrow();
    });

    it('should NOT skip validation for non-flexible styles (pop)', () => {
      const chords = ['C#:maj']; // not in C major
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key, 'pop')).toThrow(MusicEngineError);
    });

    it('should throw for unknown mode', () => {
      const chords = ['C:maj'];
      const key = { tonic: 'C', mode: 'unknownmode' } as unknown as Key;
      expect(() => validateChordsInKey(chords, key)).toThrow(/Unknown mode/);
    });

    it('should throw for invalid chord format within chords array', () => {
      const chords = ['Cmaj']; // no colon
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key)).toThrow(MusicEngineError);
    });

    it('should throw for unknown chord type', () => {
      const chords = ['C:unknowntype'];
      const key: Key = { tonic: 'C', mode: 'major' };
      expect(() => validateChordsInKey(chords, key)).toThrow(/Unknown chord type/);
    });

    it('should include context in error message', () => {
      const chords = ['F#:maj'];
      const key: Key = { tonic: 'C', mode: 'major' };
      try {
        validateChordsInKey(chords, key, undefined, 'test context');
        fail('Expected to throw');
      } catch (error) {
        expect((error as MusicEngineError).message).toContain('test context');
      }
    });

    it('should validate chords in A minor', () => {
      const chords = ['A:min', 'D:min', 'E:min', 'C:maj'];
      const key: Key = { tonic: 'A', mode: 'minor' };
      expect(() => validateChordsInKey(chords, key)).not.toThrow();
    });

    it('should validate chords in dorian mode', () => {
      const chords = ['D:min', 'G:maj', 'A:min'];
      const key: Key = { tonic: 'D', mode: 'dorian' };
      expect(() => validateChordsInKey(chords, key)).not.toThrow();
    });
  });

  // ─── validateChordCount ───────────────────────────────────────

  describe('validateChordCount', () => {
    it('should pass when chord count matches bars * beatsPerBar', () => {
      const chords = ['C:maj', 'C:maj', 'F:maj', 'F:maj', 'G:maj', 'G:maj', 'C:maj', 'C:maj'];
      expect(() => validateChordCount(chords, 2, 4)).not.toThrow();
    });

    it('should pass for 1 bar in 4/4 with 4 chords', () => {
      const chords = ['C:maj', 'D:min', 'E:min', 'F:maj'];
      expect(() => validateChordCount(chords, 1, 4)).not.toThrow();
    });

    it('should throw when chord count does not match', () => {
      const chords = ['C:maj', 'D:min'];
      expect(() => validateChordCount(chords, 1, 4)).toThrow(MusicEngineError);
    });

    it('should have CHORD_COUNT_MISMATCH error code', () => {
      try {
        validateChordCount(['C:maj'], 1, 4);
        fail('Expected to throw');
      } catch (error) {
        expect((error as MusicEngineError).code).toBe(ErrorCode.CHORD_COUNT_MISMATCH);
      }
    });

    it('should default beatsPerBar to 4', () => {
      const chords = ['C:maj', 'D:min', 'E:min', 'F:maj'];
      expect(() => validateChordCount(chords, 1)).not.toThrow();
    });

    it('should work with 3/4 time signature', () => {
      const chords = ['C:maj', 'D:min', 'E:min'];
      expect(() => validateChordCount(chords, 1, 3)).not.toThrow();
    });

    it('should handle multi-bar in 3/4 time', () => {
      const chords = ['C:maj', 'D:min', 'E:min', 'F:maj', 'G:maj', 'A:min'];
      expect(() => validateChordCount(chords, 2, 3)).not.toThrow();
    });
  });

  // ─── getEffectiveKey ──────────────────────────────────────────

  describe('getEffectiveKey', () => {
    it('should return entity key when present', () => {
      const key: Key = { tonic: 'D', mode: 'minor' };
      const result = getEffectiveKey({ key });
      expect(result).toEqual({ tonic: 'D', mode: 'minor' });
    });

    it('should fall back to parent key when entity key is undefined', () => {
      const parentKey: Key = { tonic: 'G', mode: 'major' };
      const result = getEffectiveKey({}, { key: parentKey });
      expect(result).toEqual({ tonic: 'G', mode: 'major' });
    });

    it('should fall back to grandparent key when entity and parent keys are undefined', () => {
      const grandParentKey: Key = { tonic: 'E', mode: 'minor' };
      const result = getEffectiveKey({}, {}, { key: grandParentKey });
      expect(result).toEqual({ tonic: 'E', mode: 'minor' });
    });

    it('should return C major default when all keys are undefined', () => {
      const result = getEffectiveKey({}, {}, {});
      expect(result).toEqual({ tonic: 'C', mode: 'major' });
    });

    it('should return C major default when no parents provided', () => {
      const result = getEffectiveKey({});
      expect(result).toEqual({ tonic: 'C', mode: 'major' });
    });

    it('should prefer entity key over parent and grandparent', () => {
      const entityKey: Key = { tonic: 'A', mode: 'minor' };
      const parentKey: Key = { tonic: 'C', mode: 'major' };
      const grandParentKey: Key = { tonic: 'G', mode: 'major' };
      const result = getEffectiveKey({ key: entityKey }, { key: parentKey }, { key: grandParentKey });
      expect(result).toEqual({ tonic: 'A', mode: 'minor' });
    });

    it('should prefer parent key over grandparent when entity key is undefined', () => {
      const parentKey: Key = { tonic: 'F', mode: 'major' };
      const grandParentKey: Key = { tonic: 'G', mode: 'major' };
      const result = getEffectiveKey({}, { key: parentKey }, { key: grandParentKey });
      expect(result).toEqual({ tonic: 'F', mode: 'major' });
    });
  });

  // ─── validateLoop ─────────────────────────────────────────────

  describe('validateLoop', () => {
    it('should pass for a valid loop', () => {
      const loop: Partial<Loop> = {
        name: 'Test Loop',
        bars: 1,
        chordsPerBeat: ['C:maj', 'D:min', 'E:min', 'F:maj'],
        key: { tonic: 'C', mode: 'major' },
      };
      expect(() => validateLoop(loop)).not.toThrow();
    });

    it('should throw VALIDATION_FAILED when name is missing', () => {
      const loop: Partial<Loop> = {
        bars: 1,
        chordsPerBeat: ['C:maj', 'D:min', 'E:min', 'F:maj'],
      };
      try {
        validateLoop(loop);
        fail('Expected to throw');
      } catch (error) {
        expect((error as MusicEngineError).code).toBe(ErrorCode.VALIDATION_FAILED);
      }
    });

    it('should throw when name is empty string', () => {
      const loop: Partial<Loop> = {
        name: '',
        bars: 1,
        chordsPerBeat: ['C:maj', 'D:min', 'E:min', 'F:maj'],
      };
      expect(() => validateLoop(loop)).toThrow(MusicEngineError);
    });

    it('should throw when name is whitespace only', () => {
      const loop: Partial<Loop> = {
        name: '   ',
        bars: 1,
        chordsPerBeat: ['C:maj', 'D:min', 'E:min', 'F:maj'],
      };
      expect(() => validateLoop(loop)).toThrow(MusicEngineError);
    });

    it('should throw when bars is zero', () => {
      const loop: Partial<Loop> = {
        name: 'Test',
        bars: 0,
        chordsPerBeat: [],
      };
      expect(() => validateLoop(loop)).toThrow(MusicEngineError);
    });

    it('should throw when bars is negative', () => {
      const loop: Partial<Loop> = {
        name: 'Test',
        bars: -1,
        chordsPerBeat: [],
      };
      expect(() => validateLoop(loop)).toThrow(MusicEngineError);
    });

    it('should throw when chordsPerBeat is missing', () => {
      const loop: Partial<Loop> = {
        name: 'Test',
        bars: 1,
      };
      expect(() => validateLoop(loop)).toThrow(MusicEngineError);
    });

    it('should throw when chord count does not match bars', () => {
      const loop: Partial<Loop> = {
        name: 'Test',
        bars: 2,
        chordsPerBeat: ['C:maj', 'D:min'], // Only 2, needs 8 for 2 bars * 4 beats
      };
      expect(() => validateLoop(loop)).toThrow(MusicEngineError);
    });

    it('should throw when chord format is invalid', () => {
      const loop: Partial<Loop> = {
        name: 'Test',
        bars: 1,
        chordsPerBeat: ['Cmaj', 'Dmin', 'Emin', 'Fmaj'], // missing colons
      };
      expect(() => validateLoop(loop)).toThrow(MusicEngineError);
    });

    it('should use parent key when loop has no key', () => {
      // These chords are in A minor: A:min, D:min, E:min, C:maj
      const loop: Partial<Loop> = {
        name: 'Test',
        bars: 1,
        chordsPerBeat: ['A:min', 'D:min', 'E:min', 'C:maj'],
      };
      const parentKey: Key = { tonic: 'A', mode: 'minor' };
      expect(() => validateLoop(loop, parentKey)).not.toThrow();
    });

    it('should validate with custom beatsPerBar', () => {
      const loop: Partial<Loop> = {
        name: 'Waltz',
        bars: 1,
        chordsPerBeat: ['C:maj', 'E:min', 'G:maj'],
        key: { tonic: 'C', mode: 'major' },
      };
      expect(() => validateLoop(loop, undefined, 3)).not.toThrow();
    });

    it('should skip key validation for blues style', () => {
      const loop: Partial<Loop> = {
        name: 'Blues Loop',
        bars: 1,
        chordsPerBeat: ['C:7', 'F:7', 'G:7', 'C:7'],
        key: { tonic: 'C', mode: 'major' },
        style: 'blues',
      };
      expect(() => validateLoop(loop)).not.toThrow();
    });

    it('should aggregate multiple validation errors', () => {
      const loop: Partial<Loop> = {
        // missing name, bars, and chordsPerBeat
      };
      try {
        validateLoop(loop);
        fail('Expected to throw');
      } catch (error) {
        const err = error as MusicEngineError;
        expect(err.code).toBe(ErrorCode.VALIDATION_FAILED);
        expect(err.validationErrors).toBeDefined();
        expect(err.validationErrors!.length).toBeGreaterThanOrEqual(3);
      }
    });
  });

  // ─── validateLoopInSection ────────────────────────────────────

  describe('validateLoopInSection', () => {
    it('should pass when loop chords fit section key', () => {
      const loop: Loop = {
        id: 'loop-1',
        name: 'Test Loop',
        bars: 1,
        chordsPerBeat: ['C:maj', 'F:maj', 'G:maj', 'C:maj'],
        key: { tonic: 'C', mode: 'major' },
      };
      const section: Section = {
        id: 'section-1',
        name: 'Test Section',
        loopSequence: ['loop-1'],
      };
      const song: Song = {
        schemaVersion: 1,
        id: 'song-1',
        name: 'Test Song',
        key: { tonic: 'C', mode: 'major' },
        timebase: 'beat',
        tempoMap: [{ atBar: 0, bpm: 120 }],
        meterMap: [{ atBar: 0, num: 4, den: 4 }],
        loops: { 'loop-1': loop },
        sections: { 'section-1': section },
        arrangement: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      expect(() => validateLoopInSection(loop, section, song)).not.toThrow();
    });

    it('should use key inheritance: loop -> section -> song', () => {
      // Loop has no key, section has no key, song has C major
      const loop: Loop = {
        id: 'loop-1',
        name: 'Test Loop',
        bars: 1,
        chordsPerBeat: ['C:maj', 'F:maj', 'G:maj', 'A:min'],
      };
      const section: Section = {
        id: 'section-1',
        name: 'Test Section',
        loopSequence: ['loop-1'],
      };
      const song: Song = {
        schemaVersion: 1,
        id: 'song-1',
        name: 'Test Song',
        key: { tonic: 'C', mode: 'major' },
        timebase: 'beat',
        tempoMap: [{ atBar: 0, bpm: 120 }],
        meterMap: [{ atBar: 0, num: 4, den: 4 }],
        loops: { 'loop-1': loop },
        sections: { 'section-1': section },
        arrangement: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      expect(() => validateLoopInSection(loop, section, song)).not.toThrow();
    });
  });

  // ─── validateSection ──────────────────────────────────────────

  describe('validateSection', () => {
    function makeSong(loops: Record<string, Loop>): Song {
      return {
        schemaVersion: 1,
        id: 'song-1',
        name: 'Test Song',
        key: { tonic: 'C', mode: 'major' },
        timebase: 'beat',
        tempoMap: [{ atBar: 0, bpm: 120 }],
        meterMap: [{ atBar: 0, num: 4, den: 4 }],
        loops,
        sections: {},
        arrangement: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    }

    it('should throw when section name is missing', () => {
      const song = makeSong({});
      expect(() => validateSection({ loopSequence: ['loop-1'] }, song)).toThrow(MusicEngineError);
    });

    it('should throw when loopSequence is missing', () => {
      const song = makeSong({});
      expect(() => validateSection({ name: 'Section 1' }, song)).toThrow(MusicEngineError);
    });

    it('should throw when loopSequence is empty', () => {
      const song = makeSong({});
      expect(() => validateSection({ name: 'Section 1', loopSequence: [] }, song)).toThrow(MusicEngineError);
    });

    it('should throw when referenced loop does not exist in song', () => {
      const song = makeSong({});
      expect(() =>
        validateSection({ name: 'Section 1', loopSequence: ['missing-loop'] }, song)
      ).toThrow(MusicEngineError);
    });

    it('should pass for valid section with existing loops', () => {
      const loop: Loop = {
        id: 'loop-1',
        name: 'Test Loop',
        bars: 1,
        chordsPerBeat: ['C:maj', 'F:maj', 'G:maj', 'A:min'],
        key: { tonic: 'C', mode: 'major' },
      };
      const song = makeSong({ 'loop-1': loop });
      expect(() =>
        validateSection({ name: 'Section 1', loopSequence: ['loop-1'] }, song)
      ).not.toThrow();
    });
  });

  // ─── calculateSectionLength ───────────────────────────────────

  describe('calculateSectionLength', () => {
    function makeSong(loops: Record<string, Loop>): Song {
      return {
        schemaVersion: 1,
        id: 'song-1',
        name: 'Test Song',
        key: { tonic: 'C', mode: 'major' },
        timebase: 'beat',
        tempoMap: [{ atBar: 0, bpm: 120 }],
        meterMap: [{ atBar: 0, num: 4, den: 4 }],
        loops,
        sections: {},
        arrangement: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    }

    it('should calculate total beats for a section', () => {
      const loops: Record<string, Loop> = {
        'loop-1': {
          id: 'loop-1',
          name: 'Loop 1',
          bars: 4,
          chordsPerBeat: Array(16).fill('C:maj'),
        },
        'loop-2': {
          id: 'loop-2',
          name: 'Loop 2',
          bars: 2,
          chordsPerBeat: Array(8).fill('D:min'),
        },
      };
      const song = makeSong(loops);
      const section: Section = {
        id: 's1',
        name: 'Section 1',
        loopSequence: ['loop-1', 'loop-2'],
      };

      // 4 bars * 4 beats + 2 bars * 4 beats = 24
      expect(calculateSectionLength(section, song, 4)).toBe(24);
    });

    it('should return 0 for empty loop sequence when loops missing', () => {
      const song = makeSong({});
      const section: Section = {
        id: 's1',
        name: 'Section 1',
        loopSequence: [],
      };
      expect(calculateSectionLength(section, song)).toBe(0);
    });

    it('should handle custom beatsPerBar', () => {
      const loops: Record<string, Loop> = {
        'loop-1': {
          id: 'loop-1',
          name: 'Loop 1',
          bars: 2,
          chordsPerBeat: Array(6).fill('C:maj'),
        },
      };
      const song = makeSong(loops);
      const section: Section = {
        id: 's1',
        name: 'Section 1',
        loopSequence: ['loop-1'],
      };

      // 2 bars * 3 beats = 6
      expect(calculateSectionLength(section, song, 3)).toBe(6);
    });
  });

  // ─── validateLoopSequenceLength ───────────────────────────────

  describe('validateLoopSequenceLength', () => {
    function makeSong(loops: Record<string, Loop>): Song {
      return {
        schemaVersion: 1,
        id: 'song-1',
        name: 'Test Song',
        key: { tonic: 'C', mode: 'major' },
        timebase: 'beat',
        tempoMap: [{ atBar: 0, bpm: 120 }],
        meterMap: [{ atBar: 0, num: 4, den: 4 }],
        loops,
        sections: {},
        arrangement: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    }

    it('should pass when no expectedTotalBeats is provided', () => {
      const loops: Record<string, Loop> = {
        'loop-1': {
          id: 'loop-1',
          name: 'Loop 1',
          bars: 2,
          chordsPerBeat: Array(8).fill('C:maj'),
        },
      };
      const song = makeSong(loops);
      expect(() => validateLoopSequenceLength(['loop-1'], song)).not.toThrow();
    });

    it('should pass when total beats match expected', () => {
      const loops: Record<string, Loop> = {
        'loop-1': {
          id: 'loop-1',
          name: 'Loop 1',
          bars: 2,
          chordsPerBeat: Array(8).fill('C:maj'),
        },
      };
      const song = makeSong(loops);
      expect(() => validateLoopSequenceLength(['loop-1'], song, 8, 4)).not.toThrow();
    });

    it('should throw when total beats do not match expected', () => {
      const loops: Record<string, Loop> = {
        'loop-1': {
          id: 'loop-1',
          name: 'Loop 1',
          bars: 2,
          chordsPerBeat: Array(8).fill('C:maj'),
        },
      };
      const song = makeSong(loops);
      expect(() => validateLoopSequenceLength(['loop-1'], song, 16, 4)).toThrow(MusicEngineError);
    });

    it('should throw for missing loop', () => {
      const song = makeSong({});
      expect(() => validateLoopSequenceLength(['nonexistent'], song)).toThrow(MusicEngineError);
      try {
        validateLoopSequenceLength(['nonexistent'], song);
        fail('Expected to throw');
      } catch (error) {
        expect((error as MusicEngineError).code).toBe(ErrorCode.LOOP_NOT_FOUND);
      }
    });
  });

  // ─── validateLoopUpdate ───────────────────────────────────────

  describe('validateLoopUpdate', () => {
    function makeSong(loops: Record<string, Loop>, sections: Record<string, Section> = {}): Song {
      return {
        schemaVersion: 1,
        id: 'song-1',
        name: 'Test Song',
        key: { tonic: 'C', mode: 'major' },
        timebase: 'beat',
        tempoMap: [{ atBar: 0, bpm: 120 }],
        meterMap: [{ atBar: 0, num: 4, den: 4 }],
        loops,
        sections,
        arrangement: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    }

    it('should pass for valid loop update', () => {
      const existingLoop: Loop = {
        id: 'loop-1',
        name: 'Test Loop',
        bars: 1,
        chordsPerBeat: ['C:maj', 'F:maj', 'G:maj', 'A:min'],
        key: { tonic: 'C', mode: 'major' },
      };
      const song = makeSong({ 'loop-1': existingLoop });

      expect(() =>
        validateLoopUpdate(existingLoop, { name: 'Updated Loop' }, song)
      ).not.toThrow();
    });

    it('should throw when update creates invalid loop', () => {
      const existingLoop: Loop = {
        id: 'loop-1',
        name: 'Test Loop',
        bars: 1,
        chordsPerBeat: ['C:maj', 'F:maj', 'G:maj', 'A:min'],
        key: { tonic: 'C', mode: 'major' },
      };
      const song = makeSong({ 'loop-1': existingLoop });

      // Change bars without changing chord count -> mismatch
      expect(() =>
        validateLoopUpdate(existingLoop, { bars: 2 }, song)
      ).toThrow(MusicEngineError);
    });
  });

  // ─── detectPossibleKeys ───────────────────────────────────────

  describe('detectPossibleKeys', () => {
    it('should detect C major for C:maj F:maj G:maj progression', () => {
      const chords = ['C:maj', 'F:maj', 'G:maj', 'A:min'];
      const results = detectPossibleKeys(chords);
      expect(results.length).toBeGreaterThan(0);

      // C major should be among the results with high confidence
      const cMajor = results.find(r => r.key.tonic === 'C' && r.key.mode === 'major');
      expect(cMajor).toBeDefined();
      expect(cMajor!.confidence).toBeGreaterThan(0.6);
    });

    it('should return empty array for no valid chords', () => {
      const results = detectPossibleKeys([]);
      expect(results).toEqual([]);
    });

    it('should return empty array for all invalid chord formats', () => {
      const results = detectPossibleKeys(['notachord', 'alsonotachord']);
      // All parsed to null, so parsedChords is empty
      expect(results).toEqual([]);
    });

    it('should detect blues for dominant 7th heavy progression', () => {
      const chords = ['C:7', 'F:7', 'G:7', 'C:7'];
      const results = detectPossibleKeys(chords);
      const bluesResult = results.find(r => r.key.mode === 'blues');
      expect(bluesResult).toBeDefined();
    });

    it('should suggest chromatic when no good matches', () => {
      // Use very non-diatonic progression
      const chords = ['C:aug', 'F#:aug', 'C#:aug', 'G#:aug'];
      const results = detectPossibleKeys(chords);
      // Should have at least one result
      expect(results.length).toBeGreaterThan(0);
    });

    it('should sort results by confidence (highest first)', () => {
      const chords = ['C:maj', 'F:maj', 'G:maj', 'A:min'];
      const results = detectPossibleKeys(chords);

      for (let i = 1; i < results.length; i++) {
        expect(results[i - 1].confidence).toBeGreaterThanOrEqual(results[i].confidence);
      }
    });
  });

  // ─── analyzeProgression ───────────────────────────────────────

  describe('analyzeProgression', () => {
    it('should detect blues characteristics', () => {
      const chords = ['C:7', 'F:7', 'G:7', 'C:7'];
      const analysis = analyzeProgression(chords);
      expect(analysis.isBlues).toBe(true);
      expect(analysis.suggestedStyle).toBe('blues');
    });

    it('should detect jazz characteristics (7ths + extensions)', () => {
      const chords = ['C:maj9', 'D:min7', 'G:9', 'C:maj7'];
      const analysis = analyzeProgression(chords);
      expect(analysis.isJazz).toBe(true);
    });

    it('should return possibleKeys', () => {
      const chords = ['C:maj', 'F:maj', 'G:maj'];
      const analysis = analyzeProgression(chords);
      expect(analysis.possibleKeys.length).toBeGreaterThan(0);
    });

    it('should handle all triad chords (no 7ths or extensions)', () => {
      const chords = ['C:maj', 'F:maj', 'G:maj', 'A:min'];
      const analysis = analyzeProgression(chords);
      expect(analysis.isBlues).toBe(false);
      expect(analysis.isJazz).toBe(false);
    });

    it('should handle empty chord array', () => {
      const analysis = analyzeProgression([]);
      expect(analysis.possibleKeys).toEqual([]);
      expect(analysis.isBlues).toBe(false);
      expect(analysis.isJazz).toBe(false);
    });
  });
});
