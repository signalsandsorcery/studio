/**
 * Tests for Loop model
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { Loop } from '../Loop';
import type { LoopData } from '../Loop';
import { MusicEngineError } from '../../errors';

describe('Loop', () => {
  describe('constructor', () => {
    it('should create with defaults when no data provided', () => {
      const loop = new Loop();
      expect(loop.id).toBeDefined();
      expect(typeof loop.id).toBe('string');
      expect(loop.name).toBe('New Loop');
      expect(loop.bars).toBe(1);
      expect(loop.key).toBeUndefined();
      expect(loop.chordsPerBeat).toEqual([]);
      expect(loop.metadata).toEqual({});
    });

    it('should create with full data', () => {
      const data: LoopData = {
        id: 'loop-1',
        name: 'Verse Loop',
        bars: 2,
        key: { tonic: 'C', mode: 'major' },
        chordsPerBeat: [
          'C:maj', 'C:maj', 'C:maj', 'C:maj',
          'G:maj', 'G:maj', 'G:maj', 'G:maj',
        ],
        metadata: { genre: 'pop' },
      };
      const loop = new Loop(data);
      expect(loop.id).toBe('loop-1');
      expect(loop.name).toBe('Verse Loop');
      expect(loop.bars).toBe(2);
      expect(loop.key).toEqual({ tonic: 'C', mode: 'major' });
      expect(loop.chordsPerBeat).toHaveLength(8);
      expect(loop.metadata).toEqual({ genre: 'pop' });
    });

    it('should generate a UUID if id not provided', () => {
      const loop = new Loop({ name: 'Test' });
      expect(loop.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    });

    it('should use provided id', () => {
      const loop = new Loop({ id: 'custom-id' });
      expect(loop.id).toBe('custom-id');
    });
  });

  describe('getters return copies', () => {
    it('chordsPerBeat should return a copy', () => {
      const loop = new Loop({ chordsPerBeat: ['C:maj', 'G:maj'] });
      const chords = loop.chordsPerBeat;
      chords.push('A:min');
      expect(loop.chordsPerBeat).toHaveLength(2);
    });

    it('metadata should return a copy', () => {
      const loop = new Loop({ metadata: { x: 1 } });
      const meta = loop.metadata;
      meta.x = 999;
      expect(loop.metadata.x).toBe(1);
    });
  });

  describe('setName', () => {
    let loop: Loop;

    beforeEach(() => {
      loop = new Loop();
    });

    it('should set a valid name', () => {
      const result = loop.setName('Chorus Loop');
      expect(loop.name).toBe('Chorus Loop');
      expect(result).toBe(loop); // chaining
    });

    it('should throw for empty string', () => {
      expect(() => loop.setName('')).toThrow(MusicEngineError);
    });

    it('should throw for whitespace-only string', () => {
      expect(() => loop.setName('   ')).toThrow(MusicEngineError);
    });

    it('should throw for null-ish value', () => {
      // The constructor allows undefined but setName should reject it
      expect(() => loop.setName(null as unknown as string)).toThrow(MusicEngineError);
      expect(() => loop.setName(undefined as unknown as string)).toThrow(MusicEngineError);
    });
  });

  describe('setBars', () => {
    let loop: Loop;

    beforeEach(() => {
      loop = new Loop();
    });

    it('should set valid bars', () => {
      const result = loop.setBars(4);
      expect(loop.bars).toBe(4);
      expect(result).toBe(loop); // chaining
    });

    it('should set 1 bar', () => {
      loop.setBars(1);
      expect(loop.bars).toBe(1);
    });

    it('should throw for zero bars', () => {
      expect(() => loop.setBars(0)).toThrow(MusicEngineError);
    });

    it('should throw for negative bars', () => {
      expect(() => loop.setBars(-1)).toThrow(MusicEngineError);
    });

    it('should throw for non-integer bars', () => {
      expect(() => loop.setBars(2.5)).toThrow(MusicEngineError);
    });
  });

  describe('setKey', () => {
    it('should set a key', () => {
      const loop = new Loop();
      const result = loop.setKey({ tonic: 'A', mode: 'minor' });
      expect(loop.key).toEqual({ tonic: 'A', mode: 'minor' });
      expect(result).toBe(loop); // chaining
    });

    it('should allow clearing key with undefined', () => {
      const loop = new Loop({ key: { tonic: 'C', mode: 'major' } });
      loop.setKey(undefined);
      expect(loop.key).toBeUndefined();
    });
  });

  describe('setChords', () => {
    let loop: Loop;

    beforeEach(() => {
      loop = new Loop({ bars: 1 });
    });

    it('should set valid chords matching bar count', () => {
      const chords = ['C:maj', 'C:maj', 'G:maj', 'G:maj'];
      const result = loop.setChords(chords);
      expect(loop.chordsPerBeat).toEqual(chords);
      expect(result).toBe(loop); // chaining
    });

    it('should throw for invalid chord format', () => {
      expect(() => loop.setChords(['invalid'])).toThrow(MusicEngineError);
    });

    it('should throw for mismatched chord count', () => {
      // 1 bar = 4 beats expected, providing only 2
      expect(() => loop.setChords(['C:maj', 'G:maj'])).toThrow(MusicEngineError);
    });

    it('should make a copy of the input array', () => {
      const chords = ['C:maj', 'C:maj', 'G:maj', 'G:maj'];
      loop.setChords(chords);
      chords[0] = 'X:xxx';
      expect(loop.chordsPerBeat[0]).toBe('C:maj');
    });
  });

  describe('addChord', () => {
    it('should append chord to reach exact bar count', () => {
      // 1 bar = 4 beats; start with 3 chords, add 1 to reach exactly 4
      const loop = new Loop({
        bars: 1,
        chordsPerBeat: ['C:maj', 'C:maj', 'C:maj'],
      });
      loop.addChord('G:maj');
      expect(loop.chordsPerBeat).toEqual(['C:maj', 'C:maj', 'C:maj', 'G:maj']);
    });

    it('should insert chord at specific position to reach exact bar count', () => {
      // 1 bar = 4 beats; start with 3 chords, insert 1 at position 1
      const loop = new Loop({
        bars: 1,
        chordsPerBeat: ['C:maj', 'G:maj', 'A:min'],
      });
      loop.addChord('F:maj', 1);
      expect(loop.chordsPerBeat).toEqual(['C:maj', 'F:maj', 'G:maj', 'A:min']);
    });

    it('should throw for invalid chord format', () => {
      const loop = new Loop({ bars: 1 });
      expect(() => loop.addChord('bad')).toThrow(MusicEngineError);
    });

    it('should throw for negative position', () => {
      const loop = new Loop({ bars: 1 });
      expect(() => loop.addChord('C:maj', -1)).toThrow(MusicEngineError);
    });

    it('should throw for position beyond array length', () => {
      const loop = new Loop({ bars: 1 });
      expect(() => loop.addChord('C:maj', 1)).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      // 1 bar = 4 beats; start with 3, adding 1 makes exactly 4
      const loop = new Loop({
        bars: 1,
        chordsPerBeat: ['C:maj', 'C:maj', 'C:maj'],
      });
      const result = loop.addChord('C:maj');
      expect(result).toBe(loop);
    });

    it('should throw when adding chord exceeds expected count', () => {
      // 1 bar = 4 beats; already at 4, adding another should throw
      const loop = new Loop({
        bars: 1,
        chordsPerBeat: ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      });
      expect(() => loop.addChord('G:maj')).toThrow(MusicEngineError);
    });
  });

  describe('removeChord', () => {
    it('should remove chord and leave empty (no count validation when empty)', () => {
      // Start with exactly 1 chord, remove it to get 0 (validation skipped when empty)
      const loop = new Loop({ bars: 1, chordsPerBeat: ['C:maj'] });
      loop.removeChord(0);
      expect(loop.chordsPerBeat).toEqual([]);
    });

    it('should throw when removing chord leaves non-zero mismatched count', () => {
      // 1 bar = 4 beats; removing 1 from 4 leaves 3, which mismatches
      const loop = new Loop({ bars: 1, chordsPerBeat: ['C:maj', 'D:min', 'E:min', 'F:maj'] });
      expect(() => loop.removeChord(1)).toThrow(MusicEngineError);
    });

    it('should throw for negative position', () => {
      const loop = new Loop({ bars: 1, chordsPerBeat: ['C:maj', 'D:min', 'E:min', 'F:maj'] });
      expect(() => loop.removeChord(-1)).toThrow(MusicEngineError);
    });

    it('should throw for position at array length', () => {
      const loop = new Loop({ bars: 1, chordsPerBeat: ['C:maj', 'D:min', 'E:min', 'F:maj'] });
      expect(() => loop.removeChord(4)).toThrow(MusicEngineError);
    });

    it('should return this for chaining when removing to empty', () => {
      const loop = new Loop({ bars: 1, chordsPerBeat: ['C:maj'] });
      const result = loop.removeChord(0);
      expect(result).toBe(loop);
    });
  });

  describe('updateChord', () => {
    let loop: Loop;

    beforeEach(() => {
      loop = new Loop({ bars: 1, chordsPerBeat: ['C:maj', 'D:min', 'E:min', 'F:maj'] });
    });

    it('should update chord at valid position', () => {
      loop.updateChord(2, 'A:min');
      expect(loop.chordsPerBeat[2]).toBe('A:min');
    });

    it('should throw for invalid position', () => {
      expect(() => loop.updateChord(4, 'A:min')).toThrow(MusicEngineError);
      expect(() => loop.updateChord(-1, 'A:min')).toThrow(MusicEngineError);
    });

    it('should throw for invalid chord format', () => {
      expect(() => loop.updateChord(0, 'bad')).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      const result = loop.updateChord(0, 'G:maj');
      expect(result).toBe(loop);
    });
  });

  describe('clearChords', () => {
    it('should clear all chords', () => {
      const loop = new Loop({ chordsPerBeat: ['C:maj', 'G:maj'] });
      const result = loop.clearChords();
      expect(loop.chordsPerBeat).toEqual([]);
      expect(result).toBe(loop); // chaining
    });
  });

  describe('setMetadata', () => {
    it('should set metadata key-value pairs', () => {
      const loop = new Loop();
      const result = loop.setMetadata('genre', 'rock');
      expect(loop.metadata).toEqual({ genre: 'rock' });
      expect(result).toBe(loop); // chaining
    });

    it('should update existing metadata keys', () => {
      const loop = new Loop({ metadata: { genre: 'pop' } });
      loop.setMetadata('genre', 'rock');
      expect(loop.metadata.genre).toBe('rock');
    });
  });

  describe('getChords', () => {
    it('should return a copy of chordsPerBeat', () => {
      const chords = ['C:maj', 'G:maj', 'A:min', 'F:maj'];
      const loop = new Loop({ bars: 1, chordsPerBeat: chords });
      const result = loop.getChords();
      expect(result).toEqual(chords);
      result.push('X:xxx');
      expect(loop.getChords()).toHaveLength(4);
    });
  });

  describe('getBars', () => {
    it('should return bar count', () => {
      const loop = new Loop({ bars: 4 });
      expect(loop.getBars()).toBe(4);
    });
  });

  describe('getBeats', () => {
    it('should calculate beats with default 4/4', () => {
      const loop = new Loop({ bars: 2 });
      expect(loop.getBeats()).toBe(8);
    });

    it('should calculate beats with custom beatsPerBar', () => {
      const loop = new Loop({ bars: 2 });
      expect(loop.getBeats(3)).toBe(6);
    });
  });

  describe('getTotalBeats', () => {
    it('should be an alias for getBeats', () => {
      const loop = new Loop({ bars: 3 });
      expect(loop.getTotalBeats()).toBe(loop.getBeats());
      expect(loop.getTotalBeats(3)).toBe(loop.getBeats(3));
    });
  });

  describe('getDuration', () => {
    it('should calculate duration in seconds at given tempo', () => {
      const loop = new Loop({ bars: 2 }); // 8 beats at 4/4
      // At 120 BPM: 8 beats / 2 beats per second = 4 seconds
      expect(loop.getDuration(120)).toBe(4);
    });

    it('should calculate duration with custom beatsPerBar', () => {
      const loop = new Loop({ bars: 2 }); // 6 beats at 3/4
      // At 60 BPM: 6 beats / 1 beat per second = 6 seconds
      expect(loop.getDuration(60, 3)).toBe(6);
    });
  });

  describe('getUniqueChords', () => {
    it('should return unique chords', () => {
      const loop = new Loop({
        chordsPerBeat: ['C:maj', 'G:maj', 'C:maj', 'G:maj'],
      });
      const unique = loop.getUniqueChords();
      expect(unique.sort()).toEqual(['C:maj', 'G:maj']);
    });

    it('should return empty array for no chords', () => {
      const loop = new Loop();
      expect(loop.getUniqueChords()).toEqual([]);
    });
  });

  describe('hasChord', () => {
    it('should return true when chord exists', () => {
      const loop = new Loop({ chordsPerBeat: ['C:maj', 'G:maj'] });
      expect(loop.hasChord('G:maj')).toBe(true);
    });

    it('should return false when chord does not exist', () => {
      const loop = new Loop({ chordsPerBeat: ['C:maj', 'G:maj'] });
      expect(loop.hasChord('A:min')).toBe(false);
    });
  });

  describe('clone', () => {
    it('should create a deep copy with new ID', () => {
      const original = new Loop({
        id: 'original-id',
        name: 'Verse',
        bars: 2,
        key: { tonic: 'C', mode: 'major' },
        chordsPerBeat: ['C:maj', 'C:maj', 'G:maj', 'G:maj', 'A:min', 'A:min', 'F:maj', 'F:maj'],
        metadata: { tag: 'v1' },
      });
      const cloned = original.clone();

      // New ID
      expect(cloned.id).not.toBe(original.id);

      // Default clone name
      expect(cloned.name).toBe('Verse (Copy)');

      // Same data
      expect(cloned.bars).toBe(2);
      expect(cloned.key).toEqual({ tonic: 'C', mode: 'major' });
      expect(cloned.chordsPerBeat).toEqual(original.chordsPerBeat);
      expect(cloned.metadata).toEqual({ tag: 'v1' });

      // Independence
      cloned.setName('Modified');
      expect(original.name).toBe('Verse');
    });

    it('should accept a custom name', () => {
      const original = new Loop({ name: 'Verse' });
      const cloned = original.clone('Custom Name');
      expect(cloned.name).toBe('Custom Name');
    });

    it('should deep copy the key object', () => {
      const original = new Loop({ key: { tonic: 'C', mode: 'major' } });
      const cloned = original.clone();
      // Verify key independence (key is a plain object, clone should copy it)
      expect(cloned.key).toEqual(original.key);
      expect(cloned.key).not.toBe(original.key);
    });
  });

  describe('toJSON', () => {
    it('should serialize to LoopData', () => {
      const loop = new Loop({
        id: 'test-id',
        name: 'Test Loop',
        bars: 1,
        key: { tonic: 'G', mode: 'major' },
        chordsPerBeat: ['G:maj', 'G:maj', 'D:maj', 'D:maj'],
        metadata: { tempo: 120 },
      });
      const json = loop.toJSON();
      expect(json).toEqual({
        id: 'test-id',
        name: 'Test Loop',
        bars: 1,
        key: { tonic: 'G', mode: 'major' },
        chordsPerBeat: ['G:maj', 'G:maj', 'D:maj', 'D:maj'],
        metadata: { tempo: 120 },
      });
    });

    it('should include undefined key as-is', () => {
      const loop = new Loop({ name: 'No Key' });
      const json = loop.toJSON();
      expect(json.key).toBeUndefined();
    });

    it('should return copies of arrays and objects', () => {
      const loop = new Loop({
        chordsPerBeat: ['C:maj'],
        metadata: { x: 1 },
      });
      const json = loop.toJSON();
      json.chordsPerBeat.push('G:maj');
      json.metadata!.x = 999;
      expect(loop.chordsPerBeat).toEqual(['C:maj']);
      expect(loop.metadata.x).toBe(1);
    });
  });

  describe('fromJSON', () => {
    it('should create Loop from LoopData', () => {
      const data: LoopData = {
        id: 'from-json-id',
        name: 'From JSON',
        bars: 1,
        chordsPerBeat: ['C:maj', 'C:maj', 'C:maj', 'C:maj'],
      };
      const loop = Loop.fromJSON(data);
      expect(loop.id).toBe('from-json-id');
      expect(loop.name).toBe('From JSON');
      expect(loop.bars).toBe(1);
      expect(loop.chordsPerBeat).toEqual(['C:maj', 'C:maj', 'C:maj', 'C:maj']);
    });
  });

  describe('roundtrip toJSON -> fromJSON', () => {
    it('should preserve all data through serialization roundtrip', () => {
      const original = new Loop({
        id: 'rt-id',
        name: 'Roundtrip',
        bars: 2,
        key: { tonic: 'D', mode: 'minor' },
        chordsPerBeat: ['D:min', 'D:min', 'D:min', 'D:min', 'A:min', 'A:min', 'A:min', 'A:min'],
        metadata: { version: 1 },
      });

      const json = original.toJSON();
      const restored = Loop.fromJSON(json);

      expect(restored.id).toBe(original.id);
      expect(restored.name).toBe(original.name);
      expect(restored.bars).toBe(original.bars);
      expect(restored.key).toEqual(original.key);
      expect(restored.chordsPerBeat).toEqual(original.chordsPerBeat);
      expect(restored.metadata).toEqual(original.metadata);
    });
  });
});
