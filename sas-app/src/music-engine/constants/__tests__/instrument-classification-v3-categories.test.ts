/**
 * v3 sample-pack category coverage (2026-05).
 *
 * The v3 drum (24 roles) and instrument (28 categories) packs introduced many
 * new folder names. Each is written verbatim to `tracks.role`, so it must
 * resolve through `normalizePluginRole` to a canonical role of the correct
 * kind: drum roles → NEUTRAL (crossfaded through transitions), instrument
 * categories → HARMONIC (chord-conformed). This also guarantees a real UI icon
 * (not the unclassified ❓) with the raw category name preserved as the label.
 */

import { describe, it, expect } from '@jest/globals';
import {
  normalizePluginRole,
  getInstrumentDisplayInfo,
  NEUTRAL_INSTRUMENT_TYPES,
  HARMONIC_INSTRUMENT_TYPES,
  INSTRUMENT_ICONS,
  type InstrumentType,
} from '../instrument-classification';

// New v3 instrument categories → expected canonical (harmonic) role.
const NEW_INSTRUMENT_CATEGORIES: Record<string, InstrumentType> = {
  guitars: 'plucked',
  banjos: 'plucked',
  mandolin: 'plucked',
  sitar: 'plucked',
  harp: 'plucked',
  'pluck-synth': 'plucked',
  '808-bass': 'bass',
  'reese-bass': 'bass',
  'lead-fm': 'lead',
  'lead-acid': 'lead',
  'lead-supersaw': 'lead',
  accordion: 'keys',
  mallets: 'bells',
  timpani: 'bells',
  percussion: 'bells',
  choir: 'vocals',
};

// New v3 drum roles → expected canonical (neutral) role.
const NEW_DRUM_ROLES: Record<string, InstrumentType> = {
  '808': '808s',
  clap: 'snares',
  'foley-perc': 'perc',
  impact: 'fx',
  riser: 'fx',
  downlifter: 'fx',
  'sub-drop': 'fx',
  sweep: 'fx',
  texture: 'fx',
  zap: 'fx',
};

describe('v3 instrument categories resolve to harmonic roles', () => {
  for (const [category, expected] of Object.entries(NEW_INSTRUMENT_CATEGORIES)) {
    it(`${category} → ${expected} (harmonic)`, () => {
      expect(normalizePluginRole(category)).toBe(expected);
      expect(HARMONIC_INSTRUMENT_TYPES.has(expected)).toBe(true);
    });
  }
});

describe('v3 drum roles resolve to neutral roles', () => {
  for (const [role, expected] of Object.entries(NEW_DRUM_ROLES)) {
    it(`${role} → ${expected} (neutral)`, () => {
      expect(normalizePluginRole(role)).toBe(expected);
      expect(NEUTRAL_INSTRUMENT_TYPES.has(expected)).toBe(true);
    });
  }
});

describe('every v3 category shows a real icon + keeps its raw name as the label', () => {
  const all = { ...NEW_INSTRUMENT_CATEGORIES, ...NEW_DRUM_ROLES };
  for (const category of Object.keys(all)) {
    it(`${category} is not unclassified ❓`, () => {
      const info = getInstrumentDisplayInfo(category);
      expect(info.icon).not.toBe(INSTRUMENT_ICONS.unclassified);
      expect(info.label).toBe(category); // raw category name preserved
    });
  }
});
