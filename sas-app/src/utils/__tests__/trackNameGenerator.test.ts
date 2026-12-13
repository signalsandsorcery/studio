import {
  parseTrackName,
  indexToTrackName,
  trackNameToIndex,
  findHighestTrackName,
  generateNextTrackName,
  isValidTrackName,
  filterValidTrackNames,
  generateTrackNameBatch
} from '../trackNameGenerator';

describe('trackNameGenerator', () => {
  describe('parseTrackName', () => {
    it('should parse valid track names', () => {
      expect(parseTrackName('a01')).toEqual({ letter: 'a', number: 1 });
      expect(parseTrackName('z99')).toEqual({ letter: 'z', number: 99 });
      expect(parseTrackName('m50')).toEqual({ letter: 'm', number: 50 });
    });

    it('should handle uppercase letters', () => {
      expect(parseTrackName('A01')).toEqual({ letter: 'a', number: 1 });
      expect(parseTrackName('Z99')).toEqual({ letter: 'z', number: 99 });
    });

    it('should return null for invalid formats', () => {
      expect(parseTrackName('a1')).toBeNull(); // Single digit
      expect(parseTrackName('a001')).toBeNull(); // Three digits
      expect(parseTrackName('ab01')).toBeNull(); // Two letters
      expect(parseTrackName('1a01')).toBeNull(); // Number first
      expect(parseTrackName('a00')).toBeNull(); // Zero not allowed
      expect(parseTrackName('a100')).toBeNull(); // > 99
      expect(parseTrackName('')).toBeNull(); // Empty
      expect(parseTrackName('a')).toBeNull(); // Letter only
      expect(parseTrackName('01')).toBeNull(); // Numbers only
    });
  });

  describe('indexToTrackName', () => {
    it('should convert indices to track names correctly', () => {
      expect(indexToTrackName(0)).toBe('a01');
      expect(indexToTrackName(1)).toBe('a02');
      expect(indexToTrackName(98)).toBe('a99');
      expect(indexToTrackName(99)).toBe('b01');
      expect(indexToTrackName(197)).toBe('b99');
      expect(indexToTrackName(198)).toBe('c01');
      expect(indexToTrackName(2573)).toBe('z99');
    });

    it('should throw error for out of range indices', () => {
      expect(() => indexToTrackName(-1)).toThrow('Index -1 out of range');
      expect(() => indexToTrackName(2574)).toThrow('Index 2574 out of range');
      expect(() => indexToTrackName(10000)).toThrow('Index 10000 out of range');
    });
  });

  describe('trackNameToIndex', () => {
    it('should convert track names to indices correctly', () => {
      expect(trackNameToIndex('a01')).toBe(0);
      expect(trackNameToIndex('a02')).toBe(1);
      expect(trackNameToIndex('a99')).toBe(98);
      expect(trackNameToIndex('b01')).toBe(99);
      expect(trackNameToIndex('b99')).toBe(197);
      expect(trackNameToIndex('c01')).toBe(198);
      expect(trackNameToIndex('z99')).toBe(2573);
    });

    it('should handle uppercase names', () => {
      expect(trackNameToIndex('A01')).toBe(0);
      expect(trackNameToIndex('Z99')).toBe(2573);
    });

    it('should return -1 for invalid names', () => {
      expect(trackNameToIndex('invalid')).toBe(-1);
      expect(trackNameToIndex('a100')).toBe(-1);
      expect(trackNameToIndex('aa01')).toBe(-1);
      expect(trackNameToIndex('')).toBe(-1);
    });
  });

  describe('findHighestTrackName', () => {
    it('should find the highest track name', () => {
      expect(findHighestTrackName(['a01', 'a05', 'a03'])).toBe('a05');
      expect(findHighestTrackName(['a99', 'b01', 'a50'])).toBe('b01');
      expect(findHighestTrackName(['z99', 'a01', 'm50'])).toBe('z99');
    });

    it('should handle mixed case when case-insensitive', () => {
      expect(findHighestTrackName(['A01', 'a05', 'A03'], false)).toBe('a05');
      expect(findHighestTrackName(['a01', 'B01', 'A99'], false)).toBe('b01');
    });

    it('should preserve case when case-sensitive', () => {
      // When case-sensitive, 'a05' (index 4) is still higher than 'A03' (index 2)
      expect(findHighestTrackName(['A01', 'a05', 'A03'], true)).toBe('a05');
    });

    it('should ignore invalid track names', () => {
      expect(findHighestTrackName(['invalid', 'a01', 'track1'])).toBe('a01');
      expect(findHighestTrackName(['a100', 'a01', 'aa01'])).toBe('a01');
    });

    it('should return null for empty array or no valid names', () => {
      expect(findHighestTrackName([])).toBeNull();
      expect(findHighestTrackName(['invalid', 'track1'])).toBeNull();
    });
  });

  describe('generateNextTrackName', () => {
    it('should generate a01 when no existing names', () => {
      expect(generateNextTrackName()).toBe('a01');
      expect(generateNextTrackName({ existingNames: [] })).toBe('a01');
    });

    it('should generate next sequential name', () => {
      expect(generateNextTrackName({ existingNames: ['a01'] })).toBe('a02');
      expect(generateNextTrackName({ existingNames: ['a99'] })).toBe('b01');
      expect(generateNextTrackName({ existingNames: ['z98'] })).toBe('z99');
    });

    it('should find highest and increment', () => {
      expect(generateNextTrackName({ 
        existingNames: ['a01', 'a05', 'a03'] 
      })).toBe('a06');
      
      expect(generateNextTrackName({ 
        existingNames: ['a01', 'c01', 'b01'] 
      })).toBe('c02');
    });

    it('should handle mixed case', () => {
      expect(generateNextTrackName({ 
        existingNames: ['A01', 'a02', 'A03'],
        caseSensitive: false 
      })).toBe('a04');
    });

    it('should ignore invalid names', () => {
      expect(generateNextTrackName({ 
        existingNames: ['invalid', 'a01', 'track1'] 
      })).toBe('a02');
    });

    it('should throw error when all names exhausted', () => {
      expect(() => generateNextTrackName({ 
        existingNames: ['z99'] 
      })).toThrow('All possible track names (a01-z99) have been used');
    });

    it('should handle gaps in sequence', () => {
      expect(generateNextTrackName({ 
        existingNames: ['a01', 'a03', 'a10'] 
      })).toBe('a11');
    });
  });

  describe('isValidTrackName', () => {
    it('should validate correct track names', () => {
      expect(isValidTrackName('a01')).toBe(true);
      expect(isValidTrackName('z99')).toBe(true);
      expect(isValidTrackName('M50')).toBe(true);
    });

    it('should reject invalid track names', () => {
      expect(isValidTrackName('a1')).toBe(false);
      expect(isValidTrackName('a001')).toBe(false);
      expect(isValidTrackName('ab01')).toBe(false);
      expect(isValidTrackName('invalid')).toBe(false);
      expect(isValidTrackName('')).toBe(false);
    });
  });

  describe('filterValidTrackNames', () => {
    it('should filter valid track names', () => {
      const names = ['a01', 'invalid', 'b02', 'track1', 'c03'];
      expect(filterValidTrackNames(names)).toEqual(['a01', 'b02', 'c03']);
    });

    it('should handle empty array', () => {
      expect(filterValidTrackNames([])).toEqual([]);
    });

    it('should normalize case when case-insensitive', () => {
      const names = ['A01', 'B02', 'c03'];
      expect(filterValidTrackNames(names, false)).toEqual(['a01', 'b02', 'c03']);
    });

    it('should preserve case when case-sensitive', () => {
      const names = ['A01', 'B02', 'c03'];
      expect(filterValidTrackNames(names, true)).toEqual(['A01', 'B02', 'c03']);
    });
  });

  describe('generateTrackNameBatch', () => {
    it('should generate multiple sequential names', () => {
      expect(generateTrackNameBatch(3)).toEqual(['a01', 'a02', 'a03']);
      
      expect(generateTrackNameBatch(3, { 
        existingNames: ['a01', 'a02'] 
      })).toEqual(['a03', 'a04', 'a05']);
    });

    it('should handle zero or negative count', () => {
      expect(generateTrackNameBatch(0)).toEqual([]);
      expect(generateTrackNameBatch(-1)).toEqual([]);
    });

    it('should handle boundary transitions', () => {
      expect(generateTrackNameBatch(3, { 
        existingNames: ['a98'] 
      })).toEqual(['a99', 'b01', 'b02']);
    });

    it('should respect existing names throughout batch', () => {
      const batch = generateTrackNameBatch(5, { 
        existingNames: ['a01', 'a03', 'a05'] 
      });
      expect(batch).toEqual(['a06', 'a07', 'a08', 'a09', 'a10']);
    });

    it('should throw when approaching limit', () => {
      expect(() => generateTrackNameBatch(3, { 
        existingNames: ['z98'] 
      })).toThrow('All possible track names (a01-z99) have been used');
    });
  });

  describe('edge cases and integration', () => {
    it('should handle full alphabet transitions', () => {
      // Test transition points
      const names = [];
      for (let i = 1; i <= 99; i++) {
        names.push(`a${String(i).padStart(2, '0')}`);
      }
      expect(generateNextTrackName({ existingNames: names })).toBe('b01');
    });

    it('should handle sparse name distributions', () => {
      const sparse = ['a01', 'f15', 'k30', 'p45', 'u60', 'z90'];
      expect(generateNextTrackName({ existingNames: sparse })).toBe('z91');
    });

    it('should maintain consistency with mixed operations', () => {
      const names = ['a01', 'a02', 'a03'];
      const next = generateNextTrackName({ existingNames: names });
      expect(next).toBe('a04');
      
      const index = trackNameToIndex(next);
      expect(index).toBe(3);
      
      const backToName = indexToTrackName(index);
      expect(backToName).toBe(next);
    });

    it('should handle real-world scenario with mixed valid/invalid names', () => {
      const realNames = [
        'Drums',
        'a01',
        'Bass Track',
        'a02',
        'Lead Vocal',
        'a05',
        'Track 1',
        'b01',
        'Guitar Solo'
      ];
      
      expect(generateNextTrackName({ existingNames: realNames })).toBe('b02');
      expect(filterValidTrackNames(realNames)).toEqual(['a01', 'a02', 'a05', 'b01']);
    });
  });
});