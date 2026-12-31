/**
 * Comprehensive tests for unified preset category resolution (`note-range-analyzer.ts`).
 *
 * Categories are unified across all registers (no `-low` / `-hi` suffixes or MIDI pitch cutoffs).
 */

import {
  buildPresetCategory,
  instrumentTypeToRole,
  INSTRUMENT_TO_ROLE,
  LLM_PROMPT_ROLES,
} from '../note-range-analyzer';

describe('note-range-analyzer (unified preset categories)', () => {
  describe('INSTRUMENT_TO_ROLE', () => {
    it('maps every canonical LLM_PROMPT_ROLES token to an unsplit preset category', () => {
      for (const role of LLM_PROMPT_ROLES) {
        const mapped = INSTRUMENT_TO_ROLE[role];
        expect(typeof mapped).toBe('string');
        expect(mapped.length).toBeGreaterThan(0);
        expect(mapped).not.toMatch(/-(hi|low)$/i);
      }
    });
  });

  describe('instrumentTypeToRole', () => {
    it('maps canonical singular/plural roles to unified category keys', () => {
      expect(instrumentTypeToRole('bass')).toBe('basses');
      expect(instrumentTypeToRole('lead')).toBe('synths');
      expect(instrumentTypeToRole('arp')).toBe('synths');
      expect(instrumentTypeToRole('pads')).toBe('pads');
      expect(instrumentTypeToRole('plucked')).toBe('plucks');
      expect(instrumentTypeToRole('drums')).toBe('percussion');
      expect(instrumentTypeToRole('kicks')).toBe('kicks');
      expect(instrumentTypeToRole('snares')).toBe('snares');
      expect(instrumentTypeToRole('hats')).toBe('hats');
      expect(instrumentTypeToRole('808s')).toBe('808s');
    });

    it('is case- and whitespace-insensitive', () => {
      expect(instrumentTypeToRole('BASS')).toBe('basses');
      expect(instrumentTypeToRole('Lead')).toBe('synths');
      expect(instrumentTypeToRole('  bass  ')).toBe('basses');
      expect(instrumentTypeToRole(' KICKS ')).toBe('kicks');
    });

    it('strips legacy -hi and -low suffixes cleanly', () => {
      expect(instrumentTypeToRole('Basses-Low')).toBe('basses');
      expect(instrumentTypeToRole('Basses-Hi')).toBe('basses');
      expect(instrumentTypeToRole('Pads-Hi')).toBe('pads');
      expect(instrumentTypeToRole('Synths-low')).toBe('synths');
      expect(instrumentTypeToRole('Plucks-Hi')).toBe('plucks');
      expect(instrumentTypeToRole('FX-Hi')).toBe('fx');
    });

    it('returns normalized input for unknown custom roles without appending -hi/-low', () => {
      expect(instrumentTypeToRole('unknown')).toBe('unknown');
      expect(instrumentTypeToRole('custom')).toBe('custom');
    });
  });

  describe('buildPresetCategory', () => {
    it('returns unified unsplit categories regardless of MIDI note pitch register', () => {
      expect(buildPresetCategory('bass', [30, 35, 38])).toBe('basses');
      expect(buildPresetCategory('bass', [45, 50, 55])).toBe('basses');
      expect(buildPresetCategory('bass', [])).toBe('basses');
      expect(buildPresetCategory('bass')).toBe('basses');

      expect(buildPresetCategory('lead', [50, 55, 58])).toBe('synths');
      expect(buildPresetCategory('lead', [65, 70, 75])).toBe('synths');

      expect(buildPresetCategory('arp', [50, 55, 58])).toBe('synths');
      expect(buildPresetCategory('arp', [65, 70, 75])).toBe('synths');

      expect(buildPresetCategory('pads', [60, 62, 64])).toBe('pads');
      expect(buildPresetCategory('pads', [70, 75, 80])).toBe('pads');

      expect(buildPresetCategory('plucked', [50, 55, 58])).toBe('plucks');
      expect(buildPresetCategory('plucked', [65, 70, 75])).toBe('plucks');

      expect(buildPresetCategory('pianos', [50, 55, 58])).toBe('pianos');
      expect(buildPresetCategory('pianos', [65, 70, 75])).toBe('pianos');

      expect(buildPresetCategory('keys', [50, 55, 58])).toBe('keys');
      expect(buildPresetCategory('bells', [75, 80, 85])).toBe('bells');
      expect(buildPresetCategory('percussion', [50, 55, 58])).toBe('percussion');
      expect(buildPresetCategory('perc', [65, 70, 75])).toBe('percussion');
      expect(buildPresetCategory('drums', [65, 70, 75])).toBe('percussion');
    });

    it('preserves dedicated percussion categories (kicks, snares, hats, 808s)', () => {
      expect(buildPresetCategory('kicks', [36, 72])).toBe('kicks');
      expect(buildPresetCategory('snares', [38, 72])).toBe('snares');
      expect(buildPresetCategory('hats', [42, 44, 46])).toBe('hats');
      expect(buildPresetCategory('808s', [36, 48, 80])).toBe('808s');
    });

    it('works with every LLM_PROMPT_ROLES entry and never emits -low or -hi', () => {
      for (const role of LLM_PROMPT_ROLES) {
        const lowCat = buildPresetCategory(role, [30]);
        const hiCat = buildPresetCategory(role, [90]);
        expect(lowCat).toBe(hiCat);
        expect(lowCat).not.toMatch(/-(hi|low)$/i);
      }
    });
  });
});
