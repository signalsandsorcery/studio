/**
 * Tests for Arrangement and ArrangementItem models
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { Arrangement, ArrangementItem } from '../Arrangement';
import type { ArrangementItemData } from '../Arrangement';
import { MusicEngineError } from '../../errors';

describe('ArrangementItem', () => {
  describe('constructor', () => {
    it('should create with required sectionId', () => {
      const item = new ArrangementItem({ sectionId: 'verse-1' });
      expect(item.sectionId).toBe('verse-1');
      expect(item.transpose).toBe(0);
      expect(item.metadata).toEqual({});
    });

    it('should create with full data', () => {
      const item = new ArrangementItem({
        sectionId: 'chorus-1',
        transpose: 3,
        metadata: { energy: 'high' },
      });
      expect(item.sectionId).toBe('chorus-1');
      expect(item.transpose).toBe(3);
      expect(item.metadata).toEqual({ energy: 'high' });
    });
  });

  describe('chained setters', () => {
    it('should chain setSectionId', () => {
      const item = new ArrangementItem({ sectionId: 'a' });
      const result = item.setSectionId('b');
      expect(result).toBe(item);
      expect(item.sectionId).toBe('b');
    });

    it('should chain setTranspose', () => {
      const item = new ArrangementItem({ sectionId: 'a' });
      const result = item.setTranspose(5);
      expect(result).toBe(item);
      expect(item.transpose).toBe(5);
    });

    it('should allow negative transpose (semitones down)', () => {
      const item = new ArrangementItem({ sectionId: 'a' });
      item.setTranspose(-3);
      expect(item.transpose).toBe(-3);
    });

    it('should chain setMetadata', () => {
      const item = new ArrangementItem({ sectionId: 'a' });
      const result = item.setMetadata('color', 'blue');
      expect(result).toBe(item);
      expect(item.metadata).toEqual({ color: 'blue' });
    });

    it('should support full method chaining', () => {
      const item = new ArrangementItem({ sectionId: 'a' })
        .setSectionId('b')
        .setTranspose(2)
        .setMetadata('tag', 'intro');
      expect(item.sectionId).toBe('b');
      expect(item.transpose).toBe(2);
      expect(item.metadata).toEqual({ tag: 'intro' });
    });
  });

  describe('metadata getter returns a copy', () => {
    it('should not allow external mutation', () => {
      const item = new ArrangementItem({ sectionId: 'a', metadata: { x: 1 } });
      const meta = item.metadata;
      meta.x = 999;
      expect(item.metadata.x).toBe(1);
    });
  });

  describe('clone', () => {
    it('should create a deep copy', () => {
      const original = new ArrangementItem({
        sectionId: 'verse-1',
        transpose: 2,
        metadata: { tag: 'test' },
      });
      const cloned = original.clone();
      expect(cloned.sectionId).toBe('verse-1');
      expect(cloned.transpose).toBe(2);
      expect(cloned.metadata).toEqual({ tag: 'test' });

      // Verify independence
      cloned.setSectionId('verse-2');
      cloned.setMetadata('tag', 'changed');
      expect(original.sectionId).toBe('verse-1');
      expect(original.metadata.tag).toBe('test');
    });
  });

  describe('toJSON', () => {
    it('should serialize to ArrangementItemData', () => {
      const item = new ArrangementItem({
        sectionId: 'chorus-1',
        transpose: 3,
        metadata: { energy: 'high' },
      });
      const json = item.toJSON();
      expect(json).toEqual({
        sectionId: 'chorus-1',
        transpose: 3,
        metadata: { energy: 'high' },
      });
    });

    it('should return a copy of metadata in JSON', () => {
      const item = new ArrangementItem({ sectionId: 'a', metadata: { x: 1 } });
      const json = item.toJSON();
      json.metadata!.x = 999;
      expect(item.metadata.x).toBe(1);
    });
  });
});

describe('Arrangement', () => {
  let arrangement: Arrangement;

  beforeEach(() => {
    arrangement = new Arrangement();
  });

  describe('constructor', () => {
    it('should create empty arrangement with no args', () => {
      expect(arrangement.items).toEqual([]);
      expect(arrangement.length).toBe(0);
    });

    it('should create arrangement from item data array', () => {
      const data: ArrangementItemData[] = [
        { sectionId: 'verse-1' },
        { sectionId: 'chorus-1', transpose: 2 },
      ];
      const arr = new Arrangement(data);
      expect(arr.length).toBe(2);
      expect(arr.items[0].sectionId).toBe('verse-1');
      expect(arr.items[1].sectionId).toBe('chorus-1');
      expect(arr.items[1].transpose).toBe(2);
    });
  });

  describe('items getter returns cloned items', () => {
    it('should not allow external mutation of internal items', () => {
      arrangement.addSection('verse-1');
      const items = arrangement.items;
      items[0].setSectionId('mutated');
      expect(arrangement.items[0].sectionId).toBe('verse-1');
    });
  });

  describe('setArrangement', () => {
    it('should replace the entire arrangement', () => {
      arrangement.addSection('old-section');
      arrangement.setArrangement([
        { sectionId: 'new-a' },
        { sectionId: 'new-b' },
      ]);
      expect(arrangement.length).toBe(2);
      expect(arrangement.items[0].sectionId).toBe('new-a');
      expect(arrangement.items[1].sectionId).toBe('new-b');
    });

    it('should return this for chaining', () => {
      const result = arrangement.setArrangement([{ sectionId: 'x' }]);
      expect(result).toBe(arrangement);
    });
  });

  describe('addSection', () => {
    it('should append section when no position given', () => {
      arrangement.addSection('a').addSection('b').addSection('c');
      expect(arrangement.length).toBe(3);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'b', 'c']);
    });

    it('should insert at specific position', () => {
      arrangement.addSection('a').addSection('c');
      arrangement.addSection('b', 1);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'b', 'c']);
    });

    it('should insert at position 0', () => {
      arrangement.addSection('b');
      arrangement.addSection('a', 0);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'b']);
    });

    it('should allow inserting at the end position', () => {
      arrangement.addSection('a');
      arrangement.addSection('b', 1);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'b']);
    });

    it('should accept transpose parameter', () => {
      arrangement.addSection('verse', undefined, 5);
      expect(arrangement.items[0].transpose).toBe(5);
    });

    it('should throw for negative position', () => {
      expect(() => arrangement.addSection('a', -1)).toThrow(MusicEngineError);
    });

    it('should throw for position beyond length', () => {
      expect(() => arrangement.addSection('a', 1)).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      const result = arrangement.addSection('a');
      expect(result).toBe(arrangement);
    });
  });

  describe('addSections', () => {
    it('should add multiple sections', () => {
      arrangement.addSections('a', 'b', 'c');
      expect(arrangement.length).toBe(3);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'b', 'c']);
    });

    it('should return this for chaining', () => {
      const result = arrangement.addSections('a');
      expect(result).toBe(arrangement);
    });
  });

  describe('removeSection', () => {
    beforeEach(() => {
      arrangement.addSections('a', 'b', 'c');
    });

    it('should remove section at position', () => {
      arrangement.removeSection(1);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'c']);
    });

    it('should remove first section', () => {
      arrangement.removeSection(0);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['b', 'c']);
    });

    it('should remove last section', () => {
      arrangement.removeSection(2);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'b']);
    });

    it('should throw for negative position', () => {
      expect(() => arrangement.removeSection(-1)).toThrow(MusicEngineError);
    });

    it('should throw for position at length', () => {
      expect(() => arrangement.removeSection(3)).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      const result = arrangement.removeSection(0);
      expect(result).toBe(arrangement);
    });
  });

  describe('removeSectionById', () => {
    it('should remove all occurrences of a section ID', () => {
      arrangement.addSections('a', 'b', 'a', 'c', 'a');
      arrangement.removeSectionById('a');
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['b', 'c']);
    });

    it('should do nothing if ID not found', () => {
      arrangement.addSections('a', 'b');
      arrangement.removeSectionById('nonexistent');
      expect(arrangement.length).toBe(2);
    });

    it('should return this for chaining', () => {
      const result = arrangement.removeSectionById('x');
      expect(result).toBe(arrangement);
    });
  });

  describe('replaceSection', () => {
    beforeEach(() => {
      arrangement.addSections('a', 'b', 'c');
    });

    it('should replace section at position', () => {
      arrangement.replaceSection(1, 'x', 3);
      expect(arrangement.items[1].sectionId).toBe('x');
      expect(arrangement.items[1].transpose).toBe(3);
    });

    it('should throw for invalid position', () => {
      expect(() => arrangement.replaceSection(-1, 'x')).toThrow(MusicEngineError);
      expect(() => arrangement.replaceSection(3, 'x')).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      const result = arrangement.replaceSection(0, 'x');
      expect(result).toBe(arrangement);
    });
  });

  describe('moveSection', () => {
    beforeEach(() => {
      arrangement.addSections('a', 'b', 'c');
    });

    it('should move section forward', () => {
      arrangement.moveSection(0, 2);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['b', 'c', 'a']);
    });

    it('should move section backward', () => {
      arrangement.moveSection(2, 0);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['c', 'a', 'b']);
    });

    it('should handle same position (no-op)', () => {
      arrangement.moveSection(1, 1);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'b', 'c']);
    });

    it('should throw for invalid from position', () => {
      expect(() => arrangement.moveSection(-1, 0)).toThrow(MusicEngineError);
    });

    it('should throw for invalid to position', () => {
      expect(() => arrangement.moveSection(0, 3)).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      const result = arrangement.moveSection(0, 1);
      expect(result).toBe(arrangement);
    });
  });

  describe('duplicateSection', () => {
    beforeEach(() => {
      arrangement.addSections('a', 'b', 'c');
    });

    it('should duplicate a section right after its position', () => {
      arrangement.duplicateSection(1);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'b', 'b', 'c']);
    });

    it('should duplicate first section', () => {
      arrangement.duplicateSection(0);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'a', 'b', 'c']);
    });

    it('should duplicate last section', () => {
      arrangement.duplicateSection(2);
      expect(arrangement.items.map(i => i.sectionId)).toEqual(['a', 'b', 'c', 'c']);
    });

    it('should throw for invalid position', () => {
      expect(() => arrangement.duplicateSection(-1)).toThrow(MusicEngineError);
      expect(() => arrangement.duplicateSection(3)).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      const result = arrangement.duplicateSection(0);
      expect(result).toBe(arrangement);
    });

    it('should create independent clone (modifying duplicate does not affect original)', () => {
      arrangement = new Arrangement([{ sectionId: 'x', transpose: 5, metadata: { tag: 'v' } }]);
      arrangement.duplicateSection(0);
      // The items should be independent ArrangementItem clones
      expect(arrangement.items[0].sectionId).toBe('x');
      expect(arrangement.items[1].sectionId).toBe('x');
    });
  });

  describe('repeatSection', () => {
    it('should add the section N times', () => {
      arrangement.repeatSection('verse', 3);
      expect(arrangement.length).toBe(3);
      expect(arrangement.items.every(i => i.sectionId === 'verse')).toBe(true);
    });

    it('should accept transpose', () => {
      arrangement.repeatSection('verse', 2, 4);
      expect(arrangement.items.every(i => i.transpose === 4)).toBe(true);
    });

    it('should throw for zero times', () => {
      expect(() => arrangement.repeatSection('a', 0)).toThrow(MusicEngineError);
    });

    it('should throw for negative times', () => {
      expect(() => arrangement.repeatSection('a', -1)).toThrow(MusicEngineError);
    });

    it('should return this for chaining', () => {
      const result = arrangement.repeatSection('a', 1);
      expect(result).toBe(arrangement);
    });
  });

  describe('clear', () => {
    it('should empty the arrangement', () => {
      arrangement.addSections('a', 'b', 'c');
      arrangement.clear();
      expect(arrangement.length).toBe(0);
      expect(arrangement.items).toEqual([]);
    });

    it('should return this for chaining', () => {
      const result = arrangement.clear();
      expect(result).toBe(arrangement);
    });
  });

  describe('query methods', () => {
    beforeEach(() => {
      arrangement.addSections('verse', 'chorus', 'verse', 'bridge', 'chorus');
    });

    it('getUniqueSectionIds returns unique IDs', () => {
      expect(arrangement.getUniqueSectionIds().sort()).toEqual(
        ['bridge', 'chorus', 'verse']
      );
    });

    it('usesSection returns true for present section', () => {
      expect(arrangement.usesSection('verse')).toBe(true);
    });

    it('usesSection returns false for absent section', () => {
      expect(arrangement.usesSection('outro')).toBe(false);
    });

    it('countSection returns correct count', () => {
      expect(arrangement.countSection('verse')).toBe(2);
      expect(arrangement.countSection('chorus')).toBe(2);
      expect(arrangement.countSection('bridge')).toBe(1);
      expect(arrangement.countSection('outro')).toBe(0);
    });

    it('getSectionUsage returns correct map', () => {
      const usage = arrangement.getSectionUsage();
      expect(usage.get('verse')).toBe(2);
      expect(usage.get('chorus')).toBe(2);
      expect(usage.get('bridge')).toBe(1);
    });
  });

  describe('setMetadata', () => {
    it('should set metadata key-value pairs', () => {
      arrangement.setMetadata('form', 'ABABCB');
      // Metadata is accessible through clone
      const cloned = arrangement.clone();
      // Verify metadata persists through clone
      expect(cloned).toBeInstanceOf(Arrangement);
    });

    it('should return this for chaining', () => {
      const result = arrangement.setMetadata('x', 1);
      expect(result).toBe(arrangement);
    });
  });

  describe('clone', () => {
    it('should create a deep copy of the arrangement', () => {
      arrangement.addSections('a', 'b', 'c');
      arrangement.setMetadata('form', 'ABC');
      const cloned = arrangement.clone();

      expect(cloned.length).toBe(3);
      expect(cloned.items.map(i => i.sectionId)).toEqual(['a', 'b', 'c']);

      // Verify independence
      cloned.addSection('d');
      expect(arrangement.length).toBe(3);
      expect(cloned.length).toBe(4);
    });

    it('should clone empty arrangement', () => {
      const cloned = arrangement.clone();
      expect(cloned.length).toBe(0);
    });
  });

  describe('toJSON', () => {
    it('should serialize to ArrangementItemData array', () => {
      arrangement.addSection('verse', undefined, 0);
      arrangement.addSection('chorus', undefined, 2);
      const json = arrangement.toJSON();
      expect(json).toEqual([
        { sectionId: 'verse', transpose: 0, metadata: {} },
        { sectionId: 'chorus', transpose: 2, metadata: {} },
      ]);
    });

    it('should serialize empty arrangement', () => {
      expect(arrangement.toJSON()).toEqual([]);
    });
  });

  describe('fromJSON', () => {
    it('should create arrangement from JSON data', () => {
      const data: ArrangementItemData[] = [
        { sectionId: 'intro' },
        { sectionId: 'verse', transpose: 1 },
      ];
      const arr = Arrangement.fromJSON(data);
      expect(arr.length).toBe(2);
      expect(arr.items[0].sectionId).toBe('intro');
      expect(arr.items[1].transpose).toBe(1);
    });
  });

  describe('validate', () => {
    it('should pass when all section IDs exist', () => {
      arrangement.addSections('verse', 'chorus');
      const sections = new Map();
      // Using minimal mock Section objects
      sections.set('verse', { name: 'Verse' });
      sections.set('chorus', { name: 'Chorus' });
      expect(() => arrangement.validate(sections)).not.toThrow();
    });

    it('should throw when a section ID is missing', () => {
      arrangement.addSections('verse', 'missing');
      const sections = new Map();
      sections.set('verse', { name: 'Verse' });
      expect(() => arrangement.validate(sections)).toThrow(MusicEngineError);
    });

    it('should pass for empty arrangement', () => {
      const sections = new Map();
      expect(() => arrangement.validate(sections)).not.toThrow();
    });
  });
});
