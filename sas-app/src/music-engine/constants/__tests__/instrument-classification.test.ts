/**
 * Consistency tests for the canonical role taxonomy.
 *
 * The file `instrument-classification.ts` is THE single source of truth for
 * track role tokens. Several derived constants (LLM_PROMPT_ROLES,
 * NEUTRAL_ROLES, HARMONIC_INSTRUMENT_TYPES, ARRANGEMENT_ROLES,
 * LLM_PROMPT_ROLES_TUPLE) reference the same underlying InstrumentType
 * union. If they drift, runtime classifiers silently miss values.
 *
 * These tests assert every derived constant is internally consistent
 * with `INSTRUMENT_LABELS` — the authoritative keyed record of all
 * InstrumentType values.
 */

import * as fs from 'fs';
import * as path from 'path';

import {
  INSTRUMENT_LABELS,
  INSTRUMENT_ICONS,
  LLM_PROMPT_ROLES,
  LLM_PROMPT_ROLES_TUPLE,
  NEUTRAL_INSTRUMENT_TYPES,
  NEUTRAL_ROLES,
  HARMONIC_INSTRUMENT_TYPES,
  ARRANGEMENT_ROLES,
  DRUM_FOLDER_TO_INSTRUMENT,
  INSTRUMENT_CATEGORY_TO_INSTRUMENT,
  PLUGIN_ID_TO_PROVENANCE,
  normalizePluginRole,
  type InstrumentType,
} from '../instrument-classification';

describe('instrument-classification — derived constants are self-consistent', () => {
  const ALL_INSTRUMENT_TYPES = new Set<string>(Object.keys(INSTRUMENT_LABELS));

  it('INSTRUMENT_LABELS and INSTRUMENT_ICONS cover the same keys', () => {
    expect(new Set(Object.keys(INSTRUMENT_ICONS))).toEqual(ALL_INSTRUMENT_TYPES);
  });

  it('LLM_PROMPT_ROLES is INSTRUMENT_LABELS minus `unclassified`', () => {
    const expected = new Set<string>(Object.keys(INSTRUMENT_LABELS));
    expected.delete('unclassified');
    expect(new Set<string>(LLM_PROMPT_ROLES)).toEqual(expected);
  });

  it('LLM_PROMPT_ROLES has no duplicates', () => {
    expect(new Set(LLM_PROMPT_ROLES).size).toBe(LLM_PROMPT_ROLES.length);
  });

  it('LLM_PROMPT_ROLES does not contain `unclassified`', () => {
    expect(LLM_PROMPT_ROLES).not.toContain('unclassified');
  });

  it('LLM_PROMPT_ROLES_TUPLE membership equals LLM_PROMPT_ROLES (zod-enum drift guard)', () => {
    expect(new Set<string>(LLM_PROMPT_ROLES_TUPLE)).toEqual(new Set<string>(LLM_PROMPT_ROLES));
    expect(LLM_PROMPT_ROLES_TUPLE.length).toBe(LLM_PROMPT_ROLES.length);
  });

  it('every NEUTRAL_INSTRUMENT_TYPES member is a valid InstrumentType', () => {
    for (const role of NEUTRAL_INSTRUMENT_TYPES) {
      expect(ALL_INSTRUMENT_TYPES).toContain(role);
    }
  });

  it('NEUTRAL_ROLES and NEUTRAL_INSTRUMENT_TYPES have the same membership', () => {
    expect(new Set<string>(NEUTRAL_ROLES)).toEqual(new Set<string>(NEUTRAL_INSTRUMENT_TYPES));
  });

  it('every HARMONIC_INSTRUMENT_TYPES member is a valid InstrumentType', () => {
    for (const role of HARMONIC_INSTRUMENT_TYPES) {
      expect(ALL_INSTRUMENT_TYPES).toContain(role);
    }
  });

  it('HARMONIC_INSTRUMENT_TYPES and NEUTRAL_INSTRUMENT_TYPES are disjoint', () => {
    for (const role of HARMONIC_INSTRUMENT_TYPES) {
      expect(NEUTRAL_INSTRUMENT_TYPES.has(role as InstrumentType)).toBe(false);
    }
  });

  it('every ARRANGEMENT_ROLES member is a valid InstrumentType', () => {
    for (const role of ARRANGEMENT_ROLES) {
      expect(ALL_INSTRUMENT_TYPES).toContain(role);
    }
  });

  it('ARRANGEMENT_ROLES does not contain `unclassified`, `drums`, `cymbals`, `arp`, or `chords`', () => {
    // These are intentionally excluded in EXCLUDED_ARRANGEMENT_ROLES.
    expect(ARRANGEMENT_ROLES).not.toContain('unclassified');
    expect(ARRANGEMENT_ROLES).not.toContain('drums');
    expect(ARRANGEMENT_ROLES).not.toContain('cymbals');
    expect(ARRANGEMENT_ROLES).not.toContain('arp');
    expect(ARRANGEMENT_ROLES).not.toContain('chords');
  });
});

describe('instrument-classification — canonical list is complete (no regression)', () => {
  // Guard: if someone accidentally removes a role, catch it here.
  const REQUIRED_ROLES: readonly InstrumentType[] = [
    'bass', 'keys', 'lead', 'pads', 'strings', 'brass', 'winds', 'bells',
    'plucked', 'arp', 'chords',
    'drums', 'kicks', 'snares', 'hats', '808s', 'perc', 'cymbals',
    'atmospheres', 'fx', 'vocals', 'unclassified',
  ];

  it('INSTRUMENT_LABELS includes every required role', () => {
    for (const role of REQUIRED_ROLES) {
      expect(INSTRUMENT_LABELS).toHaveProperty(role);
    }
  });

  it('every INSTRUMENT_LABELS key is in the required list (no unexpected extras)', () => {
    const requiredSet = new Set<string>(REQUIRED_ROLES);
    for (const key of Object.keys(INSTRUMENT_LABELS)) {
      expect(requiredSet).toContain(key);
    }
  });
});

describe('normalizePluginRole — plugin folder/category → canonical role', () => {
  it('maps every DRUM_FOLDER_TO_INSTRUMENT folder to a NEUTRAL role', () => {
    for (const [folder, role] of Object.entries(DRUM_FOLDER_TO_INSTRUMENT)) {
      // Drum folders MUST resolve to a neutral role so they're crossfaded
      // through a transition, never chord-gated.
      expect(NEUTRAL_INSTRUMENT_TYPES.has(role)).toBe(true);
      expect(normalizePluginRole(folder)).toBe(role);
    }
  });

  it('maps every INSTRUMENT_CATEGORY_TO_INSTRUMENT category to a HARMONIC role', () => {
    for (const [category, role] of Object.entries(INSTRUMENT_CATEGORY_TO_INSTRUMENT)) {
      // Instrument categories MUST resolve to a harmonic role so they're
      // chord-conformed rather than treated as neutral.
      expect(HARMONIC_INSTRUMENT_TYPES.has(role)).toBe(true);
      expect(normalizePluginRole(category)).toBe(role);
    }
  });

  it('passes canonical InstrumentTypes through unchanged (case-insensitive)', () => {
    expect(normalizePluginRole('kicks')).toBe('kicks');
    expect(normalizePluginRole('bass')).toBe('bass');
    expect(normalizePluginRole('FX')).toBe('fx');
  });

  it('is separator-insensitive', () => {
    expect(normalizePluginRole('hat_closed')).toBe('hats');
    expect(normalizePluginRole('hat closed')).toBe('hats');
    expect(normalizePluginRole('cymbal-crash')).toBe('cymbals');
  });

  it('falls back to the fuzzy preset-category matcher for near-misses', () => {
    expect(normalizePluginRole('Pianos')).toBe('keys');
    expect(normalizePluginRole('synth')).toBe('lead');
  });

  it('returns unclassified for genuinely unknown roles (caller uses MIDI shape)', () => {
    expect(normalizePluginRole('wobblefoo')).toBe('unclassified');
    expect(normalizePluginRole('')).toBe('unclassified');
    expect(normalizePluginRole(null)).toBe('unclassified');
    expect(normalizePluginRole(undefined)).toBe('unclassified');
  });
});

describe('drum-sample folder drift guard', () => {
  // The drum plugin discovers roles as flat folder names and writes them
  // verbatim to tracks.role. Every BUNDLED folder must resolve to a NEUTRAL
  // role via normalizePluginRole, or it silently drops out of transitions.
  // This scans the bundled pack and fails the build the moment a new folder is
  // added without a mapping. Downloaded packs can't be scanned here — the
  // transition adapter's MIDI-shape fallback covers those.
  const drumSamplesDir = path.resolve(__dirname, '../../../../resources/drum-samples');
  const folders = fs.existsSync(drumSamplesDir)
    ? fs
        .readdirSync(drumSamplesDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
        .map((d) => d.name)
    : [];

  it('every bundled drum-sample folder maps to a NEUTRAL role', () => {
    if (folders.length === 0) {
      console.warn(
        '[drift-guard] resources/drum-samples absent — skipping (downloaded pack).'
      );
      return;
    }
    const unmapped = folders.filter(
      (f) => !NEUTRAL_INSTRUMENT_TYPES.has(normalizePluginRole(f))
    );
    expect(unmapped).toEqual([]);
  });
});

describe('PLUGIN_ID_TO_PROVENANCE — transition provenance registry', () => {
  it('every value is a valid ProvenanceFamily and every key is a @signalsandsorcery id', () => {
    const valid = new Set(['drum', 'harmonic', 'sample']);
    for (const [pluginId, family] of Object.entries(PLUGIN_ID_TO_PROVENANCE)) {
      expect(valid.has(family)).toBe(true);
      expect(pluginId.startsWith('@signalsandsorcery/')).toBe(true);
    }
  });

  it('maps the built-in generators to the expected family', () => {
    expect(PLUGIN_ID_TO_PROVENANCE['@signalsandsorcery/drum-generator']).toBe('drum');
    expect(PLUGIN_ID_TO_PROVENANCE['@signalsandsorcery/synth-generator']).toBe('harmonic');
    expect(PLUGIN_ID_TO_PROVENANCE['@signalsandsorcery/instrument-generator']).toBe('harmonic');
    expect(PLUGIN_ID_TO_PROVENANCE['@signalsandsorcery/loops']).toBe('sample');
  });
});
