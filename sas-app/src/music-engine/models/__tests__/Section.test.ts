/**
 * Tests for Section model
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { Section } from '../Section';
import type { SectionData } from '../Section';
import { Loop } from '../Loop';
import { MusicEngineError } from '../../errors';

/**
 * Helper to create a Loop instance for testing section methods
 * that require a Map<string, Loop>.
 */
function createTestLoop(overrides: Partial<{ id: string; name: string; bars: number; chordsPerBeat: string[] }> = {}): Loop {
  return new Loop({
    id: overrides.id ?? 'loop-1',
    name: overrides.name ?? 'Test Loop',
    bars: overrides.bars ?? 2,
    chordsPerBeat: overrides.chordsPerBeat ?? [
      'C:maj', 'C:maj', 'C:maj', 'C:maj',
      'G:maj', 'G:maj', 'G:maj', 'G:maj',
    ],
  });
}

describe('Section', () => {
  describe('constructor', () => {
    it('should create with defaults when no data provided', () => {
      const section = new Section();
      expect(section.id).toBeDefined();
      expect(typeof section.id).toBe('string');
      expect(section.name).toBe('New Section');
      expect(section.key).toBeUndefined();
      expect(section.loopSequence).toEqual([]);
      expect(section.metadata).toEqual({});
    });

    it('should create with full data', () => {
      const data: SectionData = {
        id: 'sec-1',
        name: 'Verse',
        key: { tonic: 'A', mode: 'minor' },
        loopSequence: ['loop-a', 'loop-b'],
        metadata: { energy: 'low' },
      };
      const section = new Section(data);
      expect(section.id).toBe('sec-1');
      expect(section.name).toBe('Verse');
      expect(section.key).toEqual({ tonic: 'A', mode: 'minor' });
      expect(section.loopSequence).toEqual(['loop-a', 'loop-b']);
      expect(section.metadata).toEqual({ energy: 'low' });
    });

    it('should generate UUID when id not provided', () => {
      const section = new Section({ name: 'Test' });
      expect(section.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    });

    it('should use provided id', () => {
      const section = new Section({ id: 'custom-id' });
      expect(section.id).toBe('custom-id');
    });
  });

  describe('getters return copies', () => {
    it('loopSequence should return a copy', () => {
      const section = new Section({ loopSequence: ['a', 'b'] });
      const seq = section.loopSequence;
      seq.push('c');
      expect(section.loopSequence).toHaveLength(2);
    });

    it('metadata should return a copy', () => {
      const section = new Section({ metadata: { x: 1 } });
      const meta = section.metadata;
      meta.x = 999;
      expect(section.metadata.x).toBe(1);
    });
  });

  describe('setName', () => {
    let section: Section;

    beforeEach(() => {
      section = new Section();
    });

    it('should set a valid name', () => {
      const result = section.setName('Chorus');
      expect(section.name).toBe('Chorus');
      expect(result).toBe(section); // chaining
    });

    it('should throw for empty string', () => {
      expect(() => section.setName('')).toThrow(MusicEngineError);
    });

    it('should throw for whitespace-only string', () => {
      expect(() => section.setName('   ')).toThrow(MusicEngineError);
    });

    it('should throw for null/undefined', () => {
      expect(() => section.setName(null as unknown as string)).toThrow(MusicEngineError);
      expect(() => section.setName(undefined as unknown as string)).toThrow(MusicEngineError);
    });
  });

  describe('setKey', () => {
    it('should set a key', () => {
      const section = new Section();
      const result = section.setKey({ tonic: 'D', mode: 'dorian' });
      expect(section.key).toEqual({ tonic: 'D', mode: 'dorian' });
      expect(result).toBe(section); // chaining
    });

    it('should clear key with undefined', () => {
      const section = new Section({ key: { tonic: 'C', mode: 'major' } });
      section.setKey(undefined);
      expect(section.key).toBeUndefined();
    });
  });

  describe('setLoopSequence', () => {
    it('should replace the entire loop sequence', () => {
      const section = new Section({ loopSequence: ['old-a', 'old-b'] });
      const result = section.setLoopSequence(['new-x', 'new-y', 'new-z']);
      expect(section.loopSequence).toEqual(['new-x', 'new-y', 'new-z']);
      expect(result).toBe(section); // chaining
    });

    it('should make a copy of the input array', () => {
      const ids = ['a', 'b'];
      const section = new Section();
      section.setLoopSequence(ids);
      ids.push('c');
      expect(section.loopSequence).toEqual(['a', 'b']);
    });
  });

  describe('addLoop', () => {
    let section: Section;

    beforeEach(() => {
      section = new Section();
    });

    it('should append loop when no position given', () => {
      section.addLoop('a').addLoop('b').addLoop('c');
      expect(section.loopSequence).toEqual(['a', 'b', 'c']);
    });

    it('should insert at specific position', () => {
      section.addLoop('a').addLoop('c');
      section.addLoop('b', 1);
      expect(section.loopSequence).toEqual(['a', 'b', 'c']);
    });

    it('should insert at position 0', () => {
      section.addLoop('b');
      section.addLoop('a', 0);
      expect(section.loopSequence).toEqual(['a', 'b']);
    });

    it('should allow inserting at end position', () => {
      section.addLoop('a');
      section.addLoop('b', 1);
      expect(section.loopSequence).toEqual(['a', 'b']);
    });

    it('should throw for negative position', () => {
      expect(() => section.addLoop('a', -1)).toThrow(MusicEngineError);
    });

    it('should throw for position beyond length', () => {
      expect(() => section.addLoop('a', 1)).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      const result = section.addLoop('x');
      expect(result).toBe(section);
    });
  });

  describe('addLoops', () => {
    it('should add multiple loops', () => {
      const section = new Section();
      const result = section.addLoops('a', 'b', 'c');
      expect(section.loopSequence).toEqual(['a', 'b', 'c']);
      expect(result).toBe(section); // chaining
    });
  });

  describe('removeLoop', () => {
    let section: Section;

    beforeEach(() => {
      section = new Section({ loopSequence: ['a', 'b', 'c'] });
    });

    it('should remove loop at position', () => {
      section.removeLoop(1);
      expect(section.loopSequence).toEqual(['a', 'c']);
    });

    it('should remove first loop', () => {
      section.removeLoop(0);
      expect(section.loopSequence).toEqual(['b', 'c']);
    });

    it('should remove last loop', () => {
      section.removeLoop(2);
      expect(section.loopSequence).toEqual(['a', 'b']);
    });

    it('should throw for negative position', () => {
      expect(() => section.removeLoop(-1)).toThrow(MusicEngineError);
    });

    it('should throw for position at length', () => {
      expect(() => section.removeLoop(3)).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      const result = section.removeLoop(0);
      expect(result).toBe(section);
    });
  });

  describe('removeLoopById', () => {
    it('should remove all occurrences of a loop ID', () => {
      const section = new Section({ loopSequence: ['a', 'b', 'a', 'c', 'a'] });
      const result = section.removeLoopById('a');
      expect(section.loopSequence).toEqual(['b', 'c']);
      expect(result).toBe(section); // chaining
    });

    it('should do nothing if ID not found', () => {
      const section = new Section({ loopSequence: ['a', 'b'] });
      section.removeLoopById('nonexistent');
      expect(section.loopSequence).toEqual(['a', 'b']);
    });
  });

  describe('replaceLoop', () => {
    let section: Section;

    beforeEach(() => {
      section = new Section({ loopSequence: ['a', 'b', 'c'] });
    });

    it('should replace loop at position', () => {
      const result = section.replaceLoop(1, 'x');
      expect(section.loopSequence).toEqual(['a', 'x', 'c']);
      expect(result).toBe(section); // chaining
    });

    it('should throw for invalid position', () => {
      expect(() => section.replaceLoop(-1, 'x')).toThrow(MusicEngineError);
      expect(() => section.replaceLoop(3, 'x')).toThrow(MusicEngineError);
    });
  });

  describe('clearLoops', () => {
    it('should clear all loops', () => {
      const section = new Section({ loopSequence: ['a', 'b', 'c'] });
      const result = section.clearLoops();
      expect(section.loopSequence).toEqual([]);
      expect(result).toBe(section); // chaining
    });
  });

  describe('repeatLoop', () => {
    it('should repeat a loop N times', () => {
      const section = new Section();
      const result = section.repeatLoop('verse', 3);
      expect(section.loopSequence).toEqual(['verse', 'verse', 'verse']);
      expect(result).toBe(section); // chaining
    });

    it('should throw for zero times', () => {
      const section = new Section();
      expect(() => section.repeatLoop('a', 0)).toThrow(MusicEngineError);
    });

    it('should throw for negative times', () => {
      const section = new Section();
      expect(() => section.repeatLoop('a', -1)).toThrow(MusicEngineError);
    });
  });

  describe('setMetadata', () => {
    it('should set metadata key-value pairs', () => {
      const section = new Section();
      const result = section.setMetadata('energy', 'high');
      expect(section.metadata).toEqual({ energy: 'high' });
      expect(result).toBe(section); // chaining
    });
  });

  describe('getChords', () => {
    it('should concatenate chords from all loops in sequence', () => {
      const loopA = createTestLoop({ id: 'a', bars: 1, chordsPerBeat: ['C:maj', 'C:maj', 'G:maj', 'G:maj'] });
      const loopB = createTestLoop({ id: 'b', bars: 1, chordsPerBeat: ['A:min', 'A:min', 'F:maj', 'F:maj'] });
      const loops = new Map<string, Loop>([['a', loopA], ['b', loopB]]);

      const section = new Section({ loopSequence: ['a', 'b'] });
      expect(section.getChords(loops)).toEqual([
        'C:maj', 'C:maj', 'G:maj', 'G:maj',
        'A:min', 'A:min', 'F:maj', 'F:maj',
      ]);
    });

    it('should skip missing loops', () => {
      const loopA = createTestLoop({ id: 'a', bars: 1, chordsPerBeat: ['C:maj', 'C:maj', 'C:maj', 'C:maj'] });
      const loops = new Map<string, Loop>([['a', loopA]]);

      const section = new Section({ loopSequence: ['a', 'missing'] });
      expect(section.getChords(loops)).toEqual(['C:maj', 'C:maj', 'C:maj', 'C:maj']);
    });

    it('should return empty for empty sequence', () => {
      const section = new Section();
      expect(section.getChords(new Map())).toEqual([]);
    });
  });

  describe('getBars', () => {
    it('should sum bars from all loops', () => {
      const loopA = createTestLoop({ id: 'a', bars: 2 });
      const loopB = createTestLoop({ id: 'b', bars: 4, chordsPerBeat: Array(16).fill('C:maj') });
      const loops = new Map<string, Loop>([['a', loopA], ['b', loopB]]);

      const section = new Section({ loopSequence: ['a', 'b'] });
      expect(section.getBars(loops)).toBe(6);
    });

    it('should return 0 for empty sequence', () => {
      const section = new Section();
      expect(section.getBars(new Map())).toBe(0);
    });
  });

  describe('getBeats', () => {
    it('should calculate total beats with default 4/4', () => {
      const loopA = createTestLoop({ id: 'a', bars: 2 });
      const loops = new Map<string, Loop>([['a', loopA]]);

      const section = new Section({ loopSequence: ['a', 'a'] });
      expect(section.getBeats(loops)).toBe(16); // 2 * 2 bars * 4 beats
    });

    it('should calculate beats with custom beatsPerBar', () => {
      const loopA = createTestLoop({ id: 'a', bars: 2 });
      const loops = new Map<string, Loop>([['a', loopA]]);

      const section = new Section({ loopSequence: ['a'] });
      expect(section.getBeats(loops, 3)).toBe(6); // 2 bars * 3 beats
    });
  });

  describe('getTotalBeats', () => {
    it('should be alias for getBeats', () => {
      const loopA = createTestLoop({ id: 'a', bars: 2 });
      const loops = new Map<string, Loop>([['a', loopA]]);
      const section = new Section({ loopSequence: ['a'] });
      expect(section.getTotalBeats(loops)).toBe(section.getBeats(loops));
    });
  });

  describe('getDuration', () => {
    it('should calculate duration in seconds', () => {
      const loopA = createTestLoop({ id: 'a', bars: 2 }); // 8 beats at 4/4
      const loops = new Map<string, Loop>([['a', loopA]]);

      const section = new Section({ loopSequence: ['a'] });
      // 8 beats at 120 BPM = 8 / 2 = 4 seconds
      expect(section.getDuration(loops, 120)).toBe(4);
    });
  });

  describe('getUniqueChords', () => {
    it('should return unique chords across all loops', () => {
      const loopA = createTestLoop({ id: 'a', bars: 1, chordsPerBeat: ['C:maj', 'C:maj', 'G:maj', 'G:maj'] });
      const loopB = createTestLoop({ id: 'b', bars: 1, chordsPerBeat: ['G:maj', 'G:maj', 'A:min', 'A:min'] });
      const loops = new Map<string, Loop>([['a', loopA], ['b', loopB]]);

      const section = new Section({ loopSequence: ['a', 'b'] });
      const unique = section.getUniqueChords(loops);
      expect(unique.sort()).toEqual(['A:min', 'C:maj', 'G:maj']);
    });
  });

  describe('getLoopUsage', () => {
    it('should return usage counts', () => {
      const section = new Section({ loopSequence: ['a', 'b', 'a', 'c', 'a'] });
      const usage = section.getLoopUsage();
      expect(usage.get('a')).toBe(3);
      expect(usage.get('b')).toBe(1);
      expect(usage.get('c')).toBe(1);
    });
  });

  describe('hasChord', () => {
    it('should return true when chord exists in any loop', () => {
      const loopA = createTestLoop({ id: 'a', bars: 1, chordsPerBeat: ['C:maj', 'C:maj', 'G:maj', 'G:maj'] });
      const loops = new Map<string, Loop>([['a', loopA]]);

      const section = new Section({ loopSequence: ['a'] });
      expect(section.hasChord(loops, 'G:maj')).toBe(true);
    });

    it('should return false when chord does not exist', () => {
      const loopA = createTestLoop({ id: 'a', bars: 1, chordsPerBeat: ['C:maj', 'C:maj', 'C:maj', 'C:maj'] });
      const loops = new Map<string, Loop>([['a', loopA]]);

      const section = new Section({ loopSequence: ['a'] });
      expect(section.hasChord(loops, 'D:min')).toBe(false);
    });
  });

  describe('getUniqueLoopIds', () => {
    it('should return unique loop IDs', () => {
      const section = new Section({ loopSequence: ['a', 'b', 'a', 'c'] });
      expect(section.getUniqueLoopIds().sort()).toEqual(['a', 'b', 'c']);
    });
  });

  describe('usesLoop', () => {
    it('should return true for present loop', () => {
      const section = new Section({ loopSequence: ['a', 'b'] });
      expect(section.usesLoop('a')).toBe(true);
    });

    it('should return false for absent loop', () => {
      const section = new Section({ loopSequence: ['a', 'b'] });
      expect(section.usesLoop('c')).toBe(false);
    });
  });

  describe('validate', () => {
    it('should pass when all loop IDs exist', () => {
      const loopA = createTestLoop({ id: 'a' });
      const loopB = createTestLoop({ id: 'b' });
      const loops = new Map<string, Loop>([['a', loopA], ['b', loopB]]);

      const section = new Section({ loopSequence: ['a', 'b'] });
      expect(() => section.validate(loops)).not.toThrow();
    });

    it('should throw when a loop ID is missing', () => {
      const loopA = createTestLoop({ id: 'a' });
      const loops = new Map<string, Loop>([['a', loopA]]);

      const section = new Section({ loopSequence: ['a', 'missing'] });
      expect(() => section.validate(loops)).toThrow(MusicEngineError);
    });

    it('should pass for empty loop sequence', () => {
      const section = new Section();
      expect(() => section.validate(new Map())).not.toThrow();
    });
  });

  describe('clone', () => {
    it('should create deep copy with new ID', () => {
      const original = new Section({
        id: 'orig-id',
        name: 'Verse',
        key: { tonic: 'E', mode: 'minor' },
        loopSequence: ['a', 'b'],
        metadata: { intensity: 3 },
      });
      const cloned = original.clone();

      expect(cloned.id).not.toBe(original.id);
      expect(cloned.name).toBe('Verse (Copy)');
      expect(cloned.key).toEqual({ tonic: 'E', mode: 'minor' });
      expect(cloned.loopSequence).toEqual(['a', 'b']);
      expect(cloned.metadata).toEqual({ intensity: 3 });
    });

    it('should accept a custom name', () => {
      const original = new Section({ name: 'Verse' });
      const cloned = original.clone('Bridge');
      expect(cloned.name).toBe('Bridge');
    });

    it('should be independent of the original', () => {
      const original = new Section({
        key: { tonic: 'C', mode: 'major' },
        loopSequence: ['a'],
        metadata: { x: 1 },
      });
      const cloned = original.clone();

      cloned.addLoop('b');
      cloned.setMetadata('x', 999);
      cloned.setKey({ tonic: 'G', mode: 'major' });

      expect(original.loopSequence).toEqual(['a']);
      expect(original.metadata.x).toBe(1);
      expect(original.key).toEqual({ tonic: 'C', mode: 'major' });
    });
  });

  describe('toJSON', () => {
    it('should serialize to SectionData', () => {
      const section = new Section({
        id: 'test-id',
        name: 'Test Section',
        key: { tonic: 'F', mode: 'lydian' },
        loopSequence: ['x', 'y'],
        metadata: { color: 'blue' },
      });
      const json = section.toJSON();
      expect(json).toEqual({
        id: 'test-id',
        name: 'Test Section',
        key: { tonic: 'F', mode: 'lydian' },
        loopSequence: ['x', 'y'],
        metadata: { color: 'blue' },
      });
    });

    it('should return copies of arrays and objects', () => {
      const section = new Section({
        loopSequence: ['a'],
        metadata: { val: 1 },
      });
      const json = section.toJSON();
      json.loopSequence.push('b');
      json.metadata!.val = 999;
      expect(section.loopSequence).toEqual(['a']);
      expect(section.metadata.val).toBe(1);
    });

    it('should include undefined key as-is', () => {
      const section = new Section();
      expect(section.toJSON().key).toBeUndefined();
    });
  });

  describe('fromJSON', () => {
    it('should create Section from SectionData', () => {
      const data: SectionData = {
        id: 'from-json',
        name: 'From JSON',
        key: { tonic: 'A', mode: 'aeolian' },
        loopSequence: ['loop-1', 'loop-2'],
        metadata: { tag: 'imported' },
      };
      const section = Section.fromJSON(data);
      expect(section.id).toBe('from-json');
      expect(section.name).toBe('From JSON');
      expect(section.key).toEqual({ tonic: 'A', mode: 'aeolian' });
      expect(section.loopSequence).toEqual(['loop-1', 'loop-2']);
    });
  });

  describe('roundtrip toJSON -> fromJSON', () => {
    it('should preserve all data through serialization', () => {
      const original = new Section({
        id: 'rt-id',
        name: 'Roundtrip',
        key: { tonic: 'Bb', mode: 'mixolydian' },
        loopSequence: ['l1', 'l2', 'l3'],
        metadata: { version: 2 },
      });

      const json = original.toJSON();
      const restored = Section.fromJSON(json);

      expect(restored.id).toBe(original.id);
      expect(restored.name).toBe(original.name);
      expect(restored.key).toEqual(original.key);
      expect(restored.loopSequence).toEqual(original.loopSequence);
      expect(restored.metadata).toEqual(original.metadata);
    });
  });
});
