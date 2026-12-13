import {
  familyFromProvenanceAndRole,
  resolveLayerFamily,
} from '../layer-family-resolver';

const DRUM = '@signalsandsorcery/drum-generator';
const SYNTH = '@signalsandsorcery/synth-generator';
const INST = '@signalsandsorcery/instrument-generator';
const LOOPS = '@signalsandsorcery/loops';

/** A clip flattened to a single pitch class (drum sampler shape). */
const flattened = (): Record<string, Set<number>> => ({
  '1': new Set([0]),
  '2': new Set([0]),
  '3': new Set<number>(),
  '4': new Set<number>(),
});
/** A pitched clip (C-E-G) → 3 distinct pitch classes. */
const pitched = (): Record<string, Set<number>> => ({
  '1': new Set([0, 4, 7]),
  '2': new Set<number>(),
  '3': new Set<number>(),
  '4': new Set<number>(),
});

describe('familyFromProvenanceAndRole (write-time / backfill decision)', () => {
  it('drum/sample provenance is authoritative neutral, regardless of role', () => {
    expect(familyFromProvenanceAndRole(DRUM, 'kick')).toBe('neutral');
    expect(familyFromProvenanceAndRole(DRUM, 'bass')).toBe('neutral'); // even a harmonic-looking role
    expect(familyFromProvenanceAndRole(DRUM, 'claps')).toBe('neutral'); // unmapped folder
    expect(familyFromProvenanceAndRole(LOOPS, 'whatever')).toBe('neutral');
  });

  it('harmonic provenance trusts the declared role', () => {
    expect(familyFromProvenanceAndRole(SYNTH, 'bass')).toBe('harmonic');
    expect(familyFromProvenanceAndRole(INST, 'pianos')).toBe('harmonic'); // category → keys
    // Drums made in the synth panel: role='kicks' is neutral by intent.
    expect(familyFromProvenanceAndRole(SYNTH, 'kicks')).toBe('neutral');
    // Unmapped role under harmonic provenance → defer to content (null).
    expect(familyFromProvenanceAndRole(SYNTH, 'wobblefoo')).toBeNull();
  });

  it('NULL / unknown provenance falls through to the role', () => {
    expect(familyFromProvenanceAndRole(null, 'kick')).toBe('neutral');
    expect(familyFromProvenanceAndRole(null, 'pianos')).toBe('harmonic');
    expect(familyFromProvenanceAndRole(null, 'wobblefoo')).toBeNull();
    expect(familyFromProvenanceAndRole('@some/unknown-plugin', 'lead')).toBe('harmonic');
  });

  it('sample kind short-circuits to neutral', () => {
    expect(familyFromProvenanceAndRole(SYNTH, 'bass', undefined, 'sample')).toBe('neutral');
  });

  it('empty/whitespace role falls back to displayName', () => {
    expect(familyFromProvenanceAndRole(null, '   ', 'kick drums')).toBe('neutral');
    expect(familyFromProvenanceAndRole(null, '', 'bass')).toBe('harmonic');
  });
});

describe('resolveLayerFamily (read-time resolution)', () => {
  it('sample kind → neutral, drum-scaffolded', () => {
    const r = resolveLayerFamily({ pluginId: null, role: null, kind: 'sample' });
    expect(r).toMatchObject({ harmonicity: 'neutral', isDrum: true, reason: 'kind-sample' });
  });

  it('a frozen persisted family wins over role + content', () => {
    // role + MIDI both say harmonic, but the stamp says neutral.
    const neutral = resolveLayerFamily({
      pluginId: SYNTH, role: 'pianos', persistedFamily: 'neutral', pitchClassesByBar: pitched(),
    });
    expect(neutral).toMatchObject({ harmonicity: 'neutral', reason: 'persisted-neutral' });
    expect(neutral.midiPitchClassesByBar).toBeUndefined();

    // persisted harmonic carries pitch classes through for chord-gating.
    const harmonic = resolveLayerFamily({
      pluginId: null, role: 'kicks', persistedFamily: 'harmonic', pitchClassesByBar: pitched(),
    });
    expect(harmonic).toMatchObject({ harmonicity: 'harmonic', isDrum: false, reason: 'persisted-harmonic' });
    expect(harmonic.midiPitchClassesByBar).toBeDefined();
  });

  it('drum-generator provenance is NEVER overridden by pitched content', () => {
    const r = resolveLayerFamily({ pluginId: DRUM, role: 'kick', pitchClassesByBar: pitched() });
    expect(r.harmonicity).toBe('neutral');
    expect(r.isDrum).toBe(true);
    expect(r.midiPitchClassesByBar).toBeUndefined();
  });

  it('unmapped drum-generator folder → neutral/perc via provenance', () => {
    const r = resolveLayerFamily({ pluginId: DRUM, role: 'claps', pitchClassesByBar: pitched() });
    expect(r).toMatchObject({ harmonicity: 'neutral', isDrum: true, canonicalRole: 'perc' });
  });

  it('harmonic provenance + pitched content → harmonic with pitch classes', () => {
    const r = resolveLayerFamily({ pluginId: SYNTH, role: 'lead', pitchClassesByBar: pitched() });
    expect(r).toMatchObject({ harmonicity: 'harmonic', isDrum: false, canonicalRole: 'lead' });
    expect(r.midiPitchClassesByBar).toBeDefined();
  });

  it('harmonic provenance + no content → harmonic, no pitch classes (classifier will exclude)', () => {
    const r = resolveLayerFamily({ pluginId: INST, role: 'pianos', pitchClassesByBar: null });
    expect(r).toMatchObject({ harmonicity: 'harmonic', canonicalRole: 'keys' });
    expect(r.midiPitchClassesByBar).toBeUndefined();
  });

  it('fx is neutral but NOT a drum (LLM-placed, not constant-power scaffolded)', () => {
    const r = resolveLayerFamily({ pluginId: null, role: 'fx' });
    expect(r).toMatchObject({ harmonicity: 'neutral', isDrum: false, canonicalRole: 'fx' });
  });

  it('unclassified role with no provenance → MIDI shape decides', () => {
    const drumish = resolveLayerFamily({ pluginId: null, role: 'wobblefoo', pitchClassesByBar: flattened() });
    expect(drumish).toMatchObject({ harmonicity: 'neutral', canonicalRole: 'perc', reason: 'content-percussive' });

    const melodic = resolveLayerFamily({ pluginId: null, role: 'wobblefoo', pitchClassesByBar: pitched() });
    expect(melodic).toMatchObject({ harmonicity: 'harmonic', canonicalRole: 'keys', reason: 'content-harmonic' });
    expect(melodic.midiPitchClassesByBar).toBeDefined();
  });

  it('unclassified role with no content → unknown harmonic (excluded by classifier)', () => {
    const r = resolveLayerFamily({ pluginId: null, role: 'wobblefoo', pitchClassesByBar: null });
    expect(r).toMatchObject({
      harmonicity: 'harmonic',
      canonicalRole: 'unclassified',
      reason: 'unclassified-no-content',
    });
    expect(r.midiPitchClassesByBar).toBeUndefined();
  });
});
