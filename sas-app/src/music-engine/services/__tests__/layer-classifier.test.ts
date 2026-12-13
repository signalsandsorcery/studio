/**
 * Layer Classifier — Phase 3 unit tests.
 *
 * Covers every row of the classification matrix in the plan:
 *   docs-ai-planning/signals_and_sorcery_transition_generator_proposal.md
 *   §"Layer-kind strategy (drums, samples, AI generations)"
 */

import {
  classifyLayer,
  classifyLayers,
  NEUTRAL_WILDCARD,
  isWildcardBar,
} from '../layer-classifier';

describe('classifyLayer — neutral roles', () => {
  it('classifies "drums" as harmonic_neutral with wildcards', () => {
    const r = classifyLayer({ layerId: 'a_kick', role: 'drums' });
    expect(r.classification).toBe('harmonic_neutral');
    for (const bar of ['1', '2', '3', '4'] as const) {
      expect(r.validForByBar[bar]).toEqual([NEUTRAL_WILDCARD]);
      expect(isWildcardBar(r.validForByBar[bar])).toBe(true);
    }
    expect(r.warnings).toEqual([]);
  });

  it('classifies every canonical NEUTRAL_INSTRUMENT_TYPE as harmonic_neutral', () => {
    // Canonical InstrumentType plural forms. Legacy singular/alias forms
    // (kick, hihat, percussion, drum, sfx) are normalized to these by
    // migration 056 before they reach the classifier.
    const cases = ['drums', 'kicks', 'snares', 'hats', '808s', 'perc', 'cymbals', 'fx'];
    for (const role of cases) {
      const r = classifyLayer({ layerId: `a_${role}`, role });
      expect(r.classification).toBe('harmonic_neutral');
    }
  });

  it('handles whitespace and mixed case ("808 Drums")', () => {
    const r = classifyLayer({ layerId: 'a_808', role: '808 Drums' });
    expect(r.classification).toBe('harmonic_neutral');
  });
});

describe('classifyLayer — harmonic_typed (MIDI)', () => {
  it('computes valid_for chords from MIDI pitch classes per bar', () => {
    // Bar 1: C, E, G → C major triad tones exactly. Valid chords must include
    // all three PCs {0, 4, 7}. C:maj should qualify; E:min (E, G, B = 4, 7, 11)
    // should NOT (missing 0).
    const r = classifyLayer({
      layerId: 'a_piano',
      role: 'pad',
      midiPitchClassesByBar: {
        '1': new Set([0, 4, 7]),
        '2': new Set([2, 5, 9]),       // D minor triad pcs
        '3': new Set([7, 11, 2]),      // G major triad pcs
        '4': new Set<number>(),        // empty → wildcard
      },
    });
    expect(r.classification).toBe('harmonic_typed');
    // Bar 1 must include C:maj (valid_for) and must NOT include E:min (missing PC 0).
    expect(r.validForByBar['1']).toContain('C:maj');
    expect(r.validForByBar['1']).not.toContain('E:min');
    // Empty bar → wildcard.
    expect(isWildcardBar(r.validForByBar['4'])).toBe(true);
  });

  it('dedupes enharmonic spellings so C#:min and Db:min do not both appear', () => {
    // A single PC set containing {1, 4, 8} — C# minor triad pcs.
    // The chord universe includes both C#:min and Db:min, but the dedupe must
    // collapse them to one canonical entry.
    const r = classifyLayer({
      layerId: 'a_pad',
      role: 'pad',
      midiPitchClassesByBar: {
        '1': new Set([1, 4, 8]),
        '2': new Set<number>(),
        '3': new Set<number>(),
        '4': new Set<number>(),
      },
    });
    const bar1 = r.validForByBar['1'];
    // Exactly one of C#:min / Db:min should be present.
    const hasCs = bar1.includes('C#:min');
    const hasDb = bar1.includes('Db:min');
    expect(hasCs !== hasDb).toBe(true);    // XOR
  });

  it('rejects chords missing a pitch class that the bar contains', () => {
    // Bar with F# (pc 6) — a C:maj triad (pcs {0,4,7}) does not contain 6, so
    // C:maj must NOT appear in valid_for.
    const r = classifyLayer({
      layerId: 'a_leads',
      role: 'lead',
      midiPitchClassesByBar: {
        '1': new Set([6]),
        '2': new Set<number>(),
        '3': new Set<number>(),
        '4': new Set<number>(),
      },
    });
    expect(r.validForByBar['1']).not.toContain('C:maj');
    // A chord that DOES contain PC 6 (F#:maj, pcs {6,10,1}) should qualify.
    expect(r.validForByBar['1']).toContain('F#:maj');
  });
});

describe('classifyLayer — hybrid relax (busy / passing-tone bars)', () => {
  it('keeps best-fit chords when no chord strictly covers the bar', () => {
    // Bar 1: C, E, G + Db (passing tone) → {0, 4, 7, 1}. No single chord
    // contains all four, so the STRICT pass yields nothing. The RELAX pass keeps
    // the best-fit chords (those covering 3 of the 4 PCs) so the melodic layer
    // stays PRESENT and chord-aware instead of being dropped.
    const r = classifyLayer({
      layerId: 'a_keys',
      role: 'keys',
      midiPitchClassesByBar: {
        '1': new Set([0, 4, 7, 1]),
        '2': new Set<number>(),
        '3': new Set<number>(),
        '4': new Set<number>(),
      },
    });
    expect(r.classification).toBe('harmonic_typed');
    expect(r.validForByBar['1'].length).toBeGreaterThan(0); // not dropped
    expect(r.validForByBar['1']).toContain('C:maj'); // best fit (covers 0,4,7)
  });

  it('still prefers an exact strict match (no relax) when one exists', () => {
    // {0, 4, 7} is exactly C major — the strict pass finds chords, so relax must
    // NOT run. A relax-only chord like C:min (0,3,7 — overlap 2, missing 4) must
    // not leak in.
    const r = classifyLayer({
      layerId: 'a_keys2',
      role: 'keys',
      midiPitchClassesByBar: {
        '1': new Set([0, 4, 7]),
        '2': new Set<number>(),
        '3': new Set<number>(),
        '4': new Set<number>(),
      },
    });
    expect(r.validForByBar['1']).toContain('C:maj');
    expect(r.validForByBar['1']).not.toContain('C:min'); // would only pass under relax
  });
});

describe('classifyLayer — harmonic_typed (sample chord tags)', () => {
  it('uses sample chord metadata as valid_for per bar', () => {
    const r = classifyLayer({
      layerId: 's_pad',
      role: 'pad',
      sampleChordsByBar: {
        '1': ['C:maj'],
        '2': ['A:min'],
        '3': ['F:maj', 'D:min'],
        '4': [],
      },
    });
    expect(r.classification).toBe('harmonic_typed');
    expect(r.validForByBar['1']).toEqual(['C:maj']);
    expect(r.validForByBar['3']).toEqual(['F:maj', 'D:min']);
    expect(r.validForByBar['4']).toEqual([]);
  });

  it('dedupes enharmonic chord tags', () => {
    const r = classifyLayer({
      layerId: 's_tagged',
      role: 'pad',
      sampleChordsByBar: {
        '1': ['C#:min', 'Db:min'],    // same chord, different spelling
        '2': [],
        '3': [],
        '4': [],
      },
    });
    expect(r.validForByBar['1']).toHaveLength(1);
  });

  it('skips malformed chord tags silently without crashing', () => {
    const r = classifyLayer({
      layerId: 's_mixed',
      role: 'pad',
      sampleChordsByBar: {
        '1': ['C:maj', 'garbage', 'Xylophone:minor7'],
        '2': [],
        '3': [],
        '4': [],
      },
    });
    expect(r.validForByBar['1']).toEqual(['C:maj']);
  });
});

describe('classifyLayer — harmonic_unknown', () => {
  it('excludes harmonic layers with no content and warns', () => {
    const r = classifyLayer({ layerId: 'a_audio', role: 'ambient' });
    expect(r.classification).toBe('harmonic_unknown');
    for (const bar of ['1', '2', '3', '4'] as const) {
      expect(r.validForByBar[bar]).toEqual([]);
    }
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toContain('Excluded');
    expect(r.warnings[0]).toContain('ambient');
  });

  it('emits a distinctive warning when role is null', () => {
    const r = classifyLayer({ layerId: 'a_mystery', role: null });
    expect(r.classification).toBe('harmonic_unknown');
    expect(r.warnings[0]).toContain('unknown');
  });
});

describe('classifyLayers — batch', () => {
  it('returns results + aggregated warnings', () => {
    const { results, warnings } = classifyLayers([
      { layerId: 'a_kick', role: 'drums' },
      { layerId: 'a_bass', role: 'bass', midiPitchClassesByBar: {
        '1': new Set([0]),
        '2': new Set([0]),
        '3': new Set([0]),
        '4': new Set([0]),
      } },
      { layerId: 'a_ambient', role: 'pad' },              // harmonic_unknown
    ]);
    expect(results).toHaveLength(3);
    expect(results[0].classification).toBe('harmonic_neutral');
    expect(results[1].classification).toBe('harmonic_typed');
    expect(results[2].classification).toBe('harmonic_unknown');
    expect(warnings).toHaveLength(1);              // only the unknown warns
  });
});
