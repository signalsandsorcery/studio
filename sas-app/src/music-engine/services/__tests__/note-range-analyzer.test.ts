/**
 * Comprehensive tests for note-range-analyzer
 *
 * Tests cover:
 * - All roles with their specific cutoffs
 * - Edge cases: empty arrays, single notes, all low, all hi, 50/50 split
 * - Default cutoff for unknown roles
 * - Non-split roles (kicks, snares, hats)
 * - Category building function
 * - InstrumentType to role mapping
 */

import {
  analyzeNoteRange,
  buildPresetCategory,
  getCutoffForRole,
  isRoleSplitByRange,
  instrumentTypeToRole,
  NoteRangeResult,
  ROLE_CUTOFFS,
  DEFAULT_CUTOFF,
  NON_SPLIT_ROLES,
  INSTRUMENT_TO_ROLE,
  LLM_PROMPT_ROLES,
} from '../note-range-analyzer';

describe('note-range-analyzer', () => {
  describe('ROLE_CUTOFFS', () => {
    it('should have correct cutoff values for all roles', () => {
      // Low-range instruments
      expect(ROLE_CUTOFFS.basses).toBe(41); // F2
      expect(ROLE_CUTOFFS.drones).toBe(48); // C3

      // Mid-range instruments
      expect(ROLE_CUTOFFS.atmospheres).toBe(60); // C4
      expect(ROLE_CUTOFFS.keys).toBe(60); // C4
      expect(ROLE_CUTOFFS.synths).toBe(60); // C4
      expect(ROLE_CUTOFFS.pads).toBe(66); // F#4

      // High-range instruments
      expect(ROLE_CUTOFFS.bells).toBe(72); // C5
      expect(ROLE_CUTOFFS.mallets).toBe(72); // C5
      expect(ROLE_CUTOFFS.pianos).toBe(60); // C4
    });

    it('should have DEFAULT_CUTOFF set to middle C (60)', () => {
      expect(DEFAULT_CUTOFF).toBe(60);
    });
  });

  describe('NON_SPLIT_ROLES', () => {
    it('should include only single-purpose percussion and 808s', () => {
      expect(NON_SPLIT_ROLES).toContain('kicks');
      expect(NON_SPLIT_ROLES).toContain('snares');
      expect(NON_SPLIT_ROLES).toContain('hats');
      expect(NON_SPLIT_ROLES).toContain('808s');
      expect(NON_SPLIT_ROLES).toHaveLength(4);
    });

    it('should NOT include percussion (which gets -low/-hi)', () => {
      expect(NON_SPLIT_ROLES).not.toContain('percussion');
      expect(NON_SPLIT_ROLES).not.toContain('drums');
    });
  });

  describe('INSTRUMENT_TO_ROLE', () => {
    it('should map singular InstrumentTypes to plural role names', () => {
      expect(INSTRUMENT_TO_ROLE.bass).toBe('basses');
      expect(INSTRUMENT_TO_ROLE.lead).toBe('synths');
      expect(INSTRUMENT_TO_ROLE.arp).toBe('synths');
      expect(INSTRUMENT_TO_ROLE.plucked).toBe('plucks');
    });

    it('should map drums/perc/cymbals to percussion', () => {
      expect(INSTRUMENT_TO_ROLE.drums).toBe('percussion');
      expect(INSTRUMENT_TO_ROLE.perc).toBe('percussion');
      expect(INSTRUMENT_TO_ROLE.cymbals).toBe('percussion');
    });

    it('should keep non-split percussion as-is', () => {
      expect(INSTRUMENT_TO_ROLE.kicks).toBe('kicks');
      expect(INSTRUMENT_TO_ROLE.snares).toBe('snares');
      expect(INSTRUMENT_TO_ROLE.hats).toBe('hats');
      expect(INSTRUMENT_TO_ROLE['808s']).toBe('808s');
      expect(INSTRUMENT_TO_ROLE['808']).toBe('808s');
    });

    it('should map unclassified to synths as fallback', () => {
      expect(INSTRUMENT_TO_ROLE.unclassified).toBe('synths');
    });
  });

  describe('instrumentTypeToRole', () => {
    it('should convert singular instrument types to plural role names', () => {
      expect(instrumentTypeToRole('bass')).toBe('basses');
      expect(instrumentTypeToRole('lead')).toBe('synths');
      expect(instrumentTypeToRole('arp')).toBe('synths');
    });

    it('should handle case-insensitive input', () => {
      expect(instrumentTypeToRole('BASS')).toBe('basses');
      expect(instrumentTypeToRole('Lead')).toBe('synths');
    });

    it('should trim whitespace', () => {
      expect(instrumentTypeToRole('  bass  ')).toBe('basses');
    });

    it('should return input if no mapping exists', () => {
      expect(instrumentTypeToRole('unknown')).toBe('unknown');
    });
  });

  describe('getCutoffForRole', () => {
    it('should return correct cutoff for known roles', () => {
      expect(getCutoffForRole('basses')).toBe(41);
      expect(getCutoffForRole('pianos')).toBe(60);
      expect(getCutoffForRole('pads')).toBe(66);
      expect(getCutoffForRole('synths')).toBe(60);
      expect(getCutoffForRole('bells')).toBe(72);
      expect(getCutoffForRole('drones')).toBe(48);
    });

    it('should handle case-insensitive input', () => {
      expect(getCutoffForRole('BASSES')).toBe(41);
      expect(getCutoffForRole('Pianos')).toBe(60);
      expect(getCutoffForRole('PADS')).toBe(66);
    });

    it('should handle whitespace in input', () => {
      expect(getCutoffForRole('  basses  ')).toBe(41);
      expect(getCutoffForRole('pianos ')).toBe(60);
    });

    it('should return default cutoff for unknown roles', () => {
      expect(getCutoffForRole('unknown')).toBe(DEFAULT_CUTOFF);
      expect(getCutoffForRole('')).toBe(DEFAULT_CUTOFF);
    });
  });

  describe('isRoleSplitByRange', () => {
    it('should return true for pitch-based roles', () => {
      expect(isRoleSplitByRange('basses')).toBe(true);
      expect(isRoleSplitByRange('leads')).toBe(true);
      expect(isRoleSplitByRange('pads')).toBe(true);
      expect(isRoleSplitByRange('synths')).toBe(true);
      expect(isRoleSplitByRange('bells')).toBe(true);
      expect(isRoleSplitByRange('percussion')).toBe(true); // percussion gets -low/-hi
    });

    it('should return false for non-split percussion roles', () => {
      expect(isRoleSplitByRange('kicks')).toBe(false);
      expect(isRoleSplitByRange('snares')).toBe(false);
      expect(isRoleSplitByRange('hats')).toBe(false);
      expect(isRoleSplitByRange('808s')).toBe(false);
    });

    it('should handle case-insensitive input', () => {
      expect(isRoleSplitByRange('KICKS')).toBe(false);
      expect(isRoleSplitByRange('Snares')).toBe(false);
      expect(isRoleSplitByRange('PIANOS')).toBe(true);
    });

    it('should return true for unknown roles (default to split)', () => {
      expect(isRoleSplitByRange('unknown')).toBe(true);
      expect(isRoleSplitByRange('custom')).toBe(true);
    });
  });

  describe('analyzeNoteRange', () => {
    describe('edge cases', () => {
      it('should handle empty array (default to low)', () => {
        const result = analyzeNoteRange([], 'basses');
        expect(result).toEqual({
          range: 'low',
          noteCount: 0,
          lowCount: 0,
          highCount: 0,
        });
      });

      it('should handle single note below cutoff', () => {
        const result = analyzeNoteRange([36], 'basses'); // cutoff is 41
        expect(result.range).toBe('low');
        expect(result.noteCount).toBe(1);
        expect(result.lowCount).toBe(1);
        expect(result.highCount).toBe(0);
      });

      it('should handle single note at cutoff (counted as hi)', () => {
        const result = analyzeNoteRange([41], 'basses'); // cutoff is 41
        expect(result.range).toBe('hi');
        expect(result.noteCount).toBe(1);
        expect(result.lowCount).toBe(0);
        expect(result.highCount).toBe(1);
      });

      it('should handle single note above cutoff', () => {
        const result = analyzeNoteRange([50], 'basses'); // cutoff is 41
        expect(result.range).toBe('hi');
        expect(result.noteCount).toBe(1);
        expect(result.lowCount).toBe(0);
        expect(result.highCount).toBe(1);
      });
    });

    describe('all notes low', () => {
      it('should return low when all notes are below cutoff', () => {
        const result = analyzeNoteRange([30, 35, 38, 40], 'basses'); // cutoff is 41
        expect(result.range).toBe('low');
        expect(result.lowCount).toBe(4);
        expect(result.highCount).toBe(0);
      });
    });

    describe('all notes high', () => {
      it('should return hi when all notes are at or above cutoff', () => {
        const result = analyzeNoteRange([41, 45, 50, 55], 'basses'); // cutoff is 41
        expect(result.range).toBe('hi');
        expect(result.lowCount).toBe(0);
        expect(result.highCount).toBe(4);
      });
    });

    describe('50/50 split', () => {
      it('should return low on exact tie (conservative default)', () => {
        const result = analyzeNoteRange([30, 35, 50, 55], 'basses'); // 2 low, 2 hi
        expect(result.range).toBe('low');
        expect(result.lowCount).toBe(2);
        expect(result.highCount).toBe(2);
      });
    });

    describe('majority determination', () => {
      it('should return low when majority are below cutoff', () => {
        const result = analyzeNoteRange([30, 35, 38, 40, 50], 'basses'); // 4 low, 1 hi
        expect(result.range).toBe('low');
        expect(result.lowCount).toBe(4);
        expect(result.highCount).toBe(1);
      });

      it('should return hi when majority are at or above cutoff', () => {
        const result = analyzeNoteRange([30, 50, 55, 60, 65], 'basses'); // 1 low, 4 hi
        expect(result.range).toBe('hi');
        expect(result.lowCount).toBe(1);
        expect(result.highCount).toBe(4);
      });
    });

    describe('all roles with different cutoffs', () => {
      it('should use basses cutoff (41)', () => {
        expect(analyzeNoteRange([40], 'basses').range).toBe('low');
        expect(analyzeNoteRange([41], 'basses').range).toBe('hi');
      });

      it('should use drones cutoff (48)', () => {
        expect(analyzeNoteRange([47], 'drones').range).toBe('low');
        expect(analyzeNoteRange([48], 'drones').range).toBe('hi');
      });

      it('should use keys cutoff (60)', () => {
        expect(analyzeNoteRange([59], 'keys').range).toBe('low');
        expect(analyzeNoteRange([60], 'keys').range).toBe('hi');
      });

      it('should use pads cutoff (66)', () => {
        expect(analyzeNoteRange([65], 'pads').range).toBe('low');
        expect(analyzeNoteRange([66], 'pads').range).toBe('hi');
      });

      it('should use synths cutoff (60)', () => {
        expect(analyzeNoteRange([59], 'synths').range).toBe('low');
        expect(analyzeNoteRange([60], 'synths').range).toBe('hi');
      });

      it('should use bells cutoff (72)', () => {
        expect(analyzeNoteRange([71], 'bells').range).toBe('low');
        expect(analyzeNoteRange([72], 'bells').range).toBe('hi');
      });

      it('should use pianos cutoff (60)', () => {
        expect(analyzeNoteRange([59], 'pianos').range).toBe('low');
        expect(analyzeNoteRange([60], 'pianos').range).toBe('hi');
      });
    });

    describe('unknown role uses default cutoff', () => {
      it('should use default cutoff (60) for unknown roles', () => {
        expect(analyzeNoteRange([59], 'unknown').range).toBe('low');
        expect(analyzeNoteRange([60], 'unknown').range).toBe('hi');
        expect(analyzeNoteRange([59], 'custom').range).toBe('low');
        expect(analyzeNoteRange([60], 'custom').range).toBe('hi');
      });
    });

    describe('realistic note sequences', () => {
      it('should correctly classify a low bass line', () => {
        // Typical low bass: E1-E2 range (28-40)
        const lowBassNotes = [28, 30, 33, 35, 38, 40, 33, 28];
        const result = analyzeNoteRange(lowBassNotes, 'basses');
        expect(result.range).toBe('low');
      });

      it('should correctly classify a high bass line', () => {
        // Higher bass: E2-E3 range (40-52)
        const highBassNotes = [42, 45, 47, 50, 52, 45, 42, 47];
        const result = analyzeNoteRange(highBassNotes, 'basses');
        expect(result.range).toBe('hi');
      });

      it('should correctly classify a low piano melody', () => {
        // Piano in low range: C3-B3 (48-59)
        const lowPianoNotes = [48, 50, 52, 55, 57, 59, 52, 48];
        const result = analyzeNoteRange(lowPianoNotes, 'pianos'); // cutoff 60
        expect(result.range).toBe('low');
      });

      it('should correctly classify a high piano melody', () => {
        // Piano in high range: C4-B4 (60-71)
        const highPianoNotes = [60, 64, 67, 71, 67, 64, 60, 64];
        const result = analyzeNoteRange(highPianoNotes, 'pianos'); // cutoff 60
        expect(result.range).toBe('hi');
      });
    });
  });

  describe('buildPresetCategory', () => {
    describe('with InstrumentType input (singular -> plural mapping)', () => {
      it('should convert bass (singular) to basses-low/basses-hi', () => {
        expect(buildPresetCategory('bass', [30, 35, 38])).toBe('basses-low');
        expect(buildPresetCategory('bass', [45, 50, 55])).toBe('basses-hi');
      });

      it('should convert lead (singular) to synths-low/synths-hi', () => {
        expect(buildPresetCategory('lead', [50, 55, 58])).toBe('synths-low');
        expect(buildPresetCategory('lead', [65, 70, 75])).toBe('synths-hi');
      });

      it('should convert arp (singular) to synths-low/synths-hi', () => {
        expect(buildPresetCategory('arp', [50, 55, 58])).toBe('synths-low');
        expect(buildPresetCategory('arp', [65, 70, 75])).toBe('synths-hi');
      });

      it('should convert drums to percussion-low/percussion-hi', () => {
        expect(buildPresetCategory('drums', [50, 55, 58])).toBe('percussion-low');
        expect(buildPresetCategory('drums', [65, 70, 75])).toBe('percussion-hi');
      });

      it('should convert plucked to plucks-low/plucks-hi', () => {
        expect(buildPresetCategory('plucked', [50, 55, 58])).toBe('plucks-low');
        expect(buildPresetCategory('plucked', [65, 70, 75])).toBe('plucks-hi');
      });
    });

    describe('with role name input (plural)', () => {
      it('should handle basses (plural) correctly', () => {
        expect(buildPresetCategory('basses', [30, 35, 38])).toBe('basses-low');
        expect(buildPresetCategory('basses', [45, 50, 55])).toBe('basses-hi');
      });

      it('should handle all split roles correctly', () => {
        // All below cutoff -> low
        expect(buildPresetCategory('pianos', [50, 55, 58])).toBe('pianos-low');
        expect(buildPresetCategory('pads', [60, 62, 64])).toBe('pads-low');
        expect(buildPresetCategory('keys', [50, 55, 58])).toBe('keys-low');
        expect(buildPresetCategory('bells', [65, 68, 70])).toBe('bells-low');
        expect(buildPresetCategory('synths', [50, 55, 58])).toBe('synths-low');

        // All above cutoff -> hi
        expect(buildPresetCategory('pianos', [65, 70, 75])).toBe('pianos-hi');
        expect(buildPresetCategory('pads', [70, 75, 80])).toBe('pads-hi');
        expect(buildPresetCategory('keys', [65, 70, 75])).toBe('keys-hi');
        expect(buildPresetCategory('bells', [75, 80, 85])).toBe('bells-hi');
        expect(buildPresetCategory('synths', [65, 70, 75])).toBe('synths-hi');
      });
    });

    describe('non-split roles (percussion)', () => {
      it('should return just kicks (no suffix)', () => {
        expect(buildPresetCategory('kicks', [36])).toBe('kicks');
      });

      it('should return just snares (no suffix)', () => {
        expect(buildPresetCategory('snares', [38])).toBe('snares');
      });

      it('should return just hats (no suffix)', () => {
        expect(buildPresetCategory('hats', [42, 44, 46])).toBe('hats');
      });

      it('should return just 808s (no suffix)', () => {
        expect(buildPresetCategory('808s', [36, 48, 60])).toBe('808s');
        expect(buildPresetCategory('808s', [72, 80, 90])).toBe('808s');
      });
    });

    describe('split percussion role', () => {
      it('should return percussion-low/-hi (percussion IS split)', () => {
        expect(buildPresetCategory('percussion', [50, 55, 58])).toBe('percussion-low');
        expect(buildPresetCategory('percussion', [65, 70, 75])).toBe('percussion-hi');
      });

      it('should convert perc to percussion-low/-hi', () => {
        expect(buildPresetCategory('perc', [50, 55, 58])).toBe('percussion-low');
        expect(buildPresetCategory('perc', [65, 70, 75])).toBe('percussion-hi');
      });
    });

    describe('case handling', () => {
      it('should normalize role to lowercase', () => {
        expect(buildPresetCategory('BASS', [30, 35])).toBe('basses-low');
        expect(buildPresetCategory('Lead', [80, 85])).toBe('synths-hi');
        expect(buildPresetCategory('KICKS', [36, 38])).toBe('kicks');
      });

      it('should trim whitespace', () => {
        expect(buildPresetCategory('  bass  ', [30, 35])).toBe('basses-low');
        expect(buildPresetCategory(' kicks ', [36, 38])).toBe('kicks');
      });
    });

    describe('empty notes array', () => {
      it('should default to -low for split roles with empty array', () => {
        expect(buildPresetCategory('bass', [])).toBe('basses-low');
        expect(buildPresetCategory('lead', [])).toBe('synths-low');
        expect(buildPresetCategory('basses', [])).toBe('basses-low');
        expect(buildPresetCategory('pianos', [])).toBe('pianos-low');
      });

      it('should return just role for non-split roles with empty array', () => {
        expect(buildPresetCategory('kicks', [])).toBe('kicks');
        expect(buildPresetCategory('snares', [])).toBe('snares');
      });
    });

    describe('unknown roles', () => {
      it('should treat unknown roles as split (with -low/-hi suffix)', () => {
        expect(buildPresetCategory('custom', [50, 55])).toBe('custom-low'); // below default 60
        expect(buildPresetCategory('custom', [65, 70])).toBe('custom-hi'); // above default 60
      });
    });

    describe('regression: non-split percussion roles stay as-is (no lossy mapping)', () => {
      it('buildPresetCategory("kicks", ...) returns "kicks" not "percussion-*"', () => {
        expect(buildPresetCategory('kicks', [36, 38, 40])).toBe('kicks');
        expect(buildPresetCategory('kicks', [60, 70, 80])).toBe('kicks');
      });

      it('buildPresetCategory("snares", ...) returns "snares" not "percussion-*"', () => {
        expect(buildPresetCategory('snares', [38, 40])).toBe('snares');
        expect(buildPresetCategory('snares', [60, 70])).toBe('snares');
      });

      it('buildPresetCategory("hats", ...) returns "hats" not "percussion-*"', () => {
        expect(buildPresetCategory('hats', [42, 44, 46])).toBe('hats');
        expect(buildPresetCategory('hats', [60, 70])).toBe('hats');
      });
    });

    describe('all 22 split categories produce correct output', () => {
      const splitRoles = [
        'atmospheres', 'basses', 'bells', 'brass', 'drones', 'fx',
        'guitars', 'keys', 'mallets', 'organs', 'pads', 'percussion',
        'pianos', 'plucks', 'rhythms', 'soundscapes',
        'strings', 'synths', 'vocals', 'winds'
      ];

      it('should have 20 split roles', () => {
        expect(splitRoles).toHaveLength(20);
      });

      it.each(splitRoles)('should produce %s-low and %s-hi', (role) => {
        const lowResult = buildPresetCategory(role, [30]); // Very low note
        const hiResult = buildPresetCategory(role, [90]);  // Very high note
        expect(lowResult).toBe(`${role}-low`);
        expect(hiResult).toBe(`${role}-hi`);
      });
    });
  });

  // =========================================================================
  // LLM_PROMPT_ROLES (canonical InstrumentType list exposed to LLM prompts)
  // =========================================================================

  describe('LLM_PROMPT_ROLES', () => {
    it('should contain all canonical InstrumentType role names (plural)', () => {
      expect(LLM_PROMPT_ROLES).toContain('bass');
      expect(LLM_PROMPT_ROLES).toContain('kicks');
      expect(LLM_PROMPT_ROLES).toContain('snares');
      expect(LLM_PROMPT_ROLES).toContain('hats');
      expect(LLM_PROMPT_ROLES).toContain('808s');
      expect(LLM_PROMPT_ROLES).toContain('perc');
      expect(LLM_PROMPT_ROLES).toContain('lead');
      expect(LLM_PROMPT_ROLES).toContain('pads');
      expect(LLM_PROMPT_ROLES).toContain('fx');
    });

    it('should have no duplicates', () => {
      const unique = new Set<string>(LLM_PROMPT_ROLES);
      expect(unique.size).toBe(LLM_PROMPT_ROLES.length);
    });

    it('should exclude the `unclassified` sentinel', () => {
      expect(LLM_PROMPT_ROLES).not.toContain('unclassified');
    });

    it('every role should be a valid key in INSTRUMENT_TO_ROLE', () => {
      for (const role of LLM_PROMPT_ROLES) {
        expect(INSTRUMENT_TO_ROLE).toHaveProperty(role);
      }
    });

    it('buildPresetCategory should work with every LLM_PROMPT_ROLES entry', () => {
      for (const role of LLM_PROMPT_ROLES) {
        const category = buildPresetCategory(role, [60]);
        expect(typeof category).toBe('string');
        expect(category.length).toBeGreaterThan(0);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Bar-agnostic invariant (Migration 059 / per-scene bars)
  //
  // The note-range analyzer operates on pitch only; it has no concept of bars
  // or beats. Repeating the same pitch distribution across 2/4/8/16-bar scenes
  // must yield the same hi/lo classification. This pins the invariant so a
  // future refactor can't accidentally couple range analysis to bar count.
  // ---------------------------------------------------------------------------
  describe('bar-agnostic invariant for {2, 4, 8, 16}-bar scenes', () => {
    // Same pitch set repeated per "bar" — the analyzer should classify
    // identically regardless of how many bars repeat it.
    const PITCHES_PER_BAR = [40, 43, 47, 50]; // E1, G1, B1, D2

    it('analyzeNoteRange returns the same range across {2, 4, 8, 16}-bar scenes', () => {
      const ranges = ([2, 4, 8, 16] as const).map((bars) => {
        const notes: number[] = [];
        for (let b = 0; b < bars; b++) notes.push(...PITCHES_PER_BAR);
        return analyzeNoteRange(notes, 'basses').range;
      });
      // The classification depends only on the pitch distribution, which is
      // identical when every bar repeats the same notes — so all three scene
      // lengths must yield the same range answer.
      expect(new Set(ranges).size).toBe(1);
    });

    it('hi/lo split for `keys` is identical at {2, 4, 8, 16}-bar scene lengths', () => {
      // Pitches straddling middle C (cutoff 60 for keys).
      const PER_BAR = [55, 60, 64, 67]; // G3, C4, E4, G4
      const ranges = ([2, 4, 8, 16] as const).map((bars) => {
        const notes: number[] = [];
        for (let b = 0; b < bars; b++) notes.push(...PER_BAR);
        return analyzeNoteRange(notes, 'keys').range;
      });
      // All three scene lengths must agree — the analyzer is purely a function
      // of the pitch distribution, so the answer is identical regardless of
      // how many times the bar repeats.
      expect(new Set(ranges).size).toBe(1);
    });

    it('buildPresetCategory matches across {2, 4, 8, 16}-bar scenes for the same role', () => {
      const PER_BAR = [40, 43, 47, 50];
      const cats = ([2, 4, 8, 16] as const).map((bars) => {
        const notes: number[] = [];
        for (let b = 0; b < bars; b++) notes.push(...PER_BAR);
        return buildPresetCategory('basses', notes);
      });
      expect(new Set(cats).size).toBe(1);
    });
  });
});
