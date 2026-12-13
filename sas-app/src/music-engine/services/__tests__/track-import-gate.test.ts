import { evaluateTrackImport, type ImportGateInput } from '../track-import-gate';

/** Build a gate input with sensible defaults, overridable per test. */
function input(overrides: {
  source?: Partial<ImportGateInput['source']>;
  sourceKey?: string | null;
  destKey?: string | null;
  destBars?: number;
  destTempo?: number;
  sourceTempo?: number;
}): ImportGateInput {
  return {
    source: {
      role: 'bass',
      pluginId: null,
      layerFamily: null,
      contentType: 'midi',
      bars: 4,
      ...overrides.source,
    },
    sourceScene: { key: overrides.sourceKey ?? 'C major' },
    destScene: {
      key: overrides.destKey ?? 'C major',
      bars: overrides.destBars ?? 4,
      tempo: overrides.destTempo ?? 120,
    },
    sourceTempo: overrides.sourceTempo ?? 120,
  };
}

describe('evaluateTrackImport — harmonic gate', () => {
  it('allows a neutral (drum) track even across incompatible keys', () => {
    const r = evaluateTrackImport(
      input({ source: { role: 'kicks' }, sourceKey: 'C major', destKey: 'F# major' }),
    );
    expect(r.allowed).toBe(true);
  });

  it('allows a neutral track flagged via persisted layerFamily', () => {
    const r = evaluateTrackImport(
      input({ source: { role: 'unclassified', layerFamily: 'neutral' }, sourceKey: 'C major', destKey: 'F# major' }),
    );
    expect(r.allowed).toBe(true);
  });

  it('blocks a harmonic track when the keys clash (tritone)', () => {
    const r = evaluateTrackImport(input({ source: { role: 'bass' }, sourceKey: 'C major', destKey: 'F# major' }));
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/compatible/i);
  });

  it('allows a harmonic track into the same key', () => {
    const r = evaluateTrackImport(input({ source: { role: 'bass' }, sourceKey: 'C major', destKey: 'C major' }));
    expect(r.allowed).toBe(true);
  });

  it('allows a harmonic track into a relative key (C major → A minor)', () => {
    const r = evaluateTrackImport(input({ source: { role: 'pads' }, sourceKey: 'C major', destKey: 'A minor' }));
    expect(r.allowed).toBe(true);
  });

  it('allows a harmonic track into the dominant key (C major → G major)', () => {
    const r = evaluateTrackImport(input({ source: { role: 'lead' }, sourceKey: 'C major', destKey: 'G major' }));
    expect(r.allowed).toBe(true);
  });

  it('defaults an unclassified role with no provenance to the harmonic gate', () => {
    const r = evaluateTrackImport(
      input({ source: { role: 'unclassified', pluginId: null, layerFamily: null }, sourceKey: 'C major', destKey: 'F# major' }),
    );
    expect(r.allowed).toBe(false);
  });
});

describe('evaluateTrackImport — MIDI length policy', () => {
  it('allows an equal-length import with no tiling', () => {
    const r = evaluateTrackImport(input({ source: { bars: 4 }, destBars: 4 }));
    expect(r).toEqual({ allowed: true });
  });

  it('tiles a 2-bar pattern into a 4-bar scene (×2)', () => {
    const r = evaluateTrackImport(input({ source: { bars: 2 }, destBars: 4 }));
    expect(r.allowed).toBe(true);
    expect(r.requiresTiling).toBe(true);
    expect(r.tileFactor).toBe(2);
  });

  it('tiles a 2-bar pattern into an 8-bar scene (×4)', () => {
    const r = evaluateTrackImport(input({ source: { bars: 2 }, destBars: 8 }));
    expect(r.tileFactor).toBe(4);
  });

  it('rejects a source longer than the destination', () => {
    const r = evaluateTrackImport(input({ source: { bars: 8 }, destBars: 4 }));
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/8 bars.*only 4/);
  });
});

describe('evaluateTrackImport — audio/sample strict policy', () => {
  const loop = { role: 'unclassified', layerFamily: 'neutral' as const, contentType: 'sample', kind: 'sample' as const };

  it('allows a loop when length and tempo match', () => {
    const r = evaluateTrackImport(input({ source: { ...loop, bars: 4 }, destBars: 4, destTempo: 120, sourceTempo: 120 }));
    expect(r.allowed).toBe(true);
  });

  it('rejects a loop whose length differs (no tiling for audio)', () => {
    const r = evaluateTrackImport(input({ source: { ...loop, bars: 2 }, destBars: 4 }));
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/matching length/i);
    expect(r.requiresTiling).toBeUndefined();
  });

  it('rejects a stem whose tempo differs', () => {
    const r = evaluateTrackImport(
      input({ source: { role: 'pads', layerFamily: 'neutral', contentType: 'audio', bars: 4 }, destBars: 4, destTempo: 140, sourceTempo: 120 }),
    );
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/BPM/);
  });
});
