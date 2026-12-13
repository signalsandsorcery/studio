import { describe, expect, it } from 'vitest';

import {
  arrangedRole,
  isRhythmFeatures,
  RHYTHM_CLASSES,
  RHYTHM_FEATURE_KEYS,
  RHYTHM_FEATURE_VERSION,
  RHYTHM_FEATURE_VERSIONS,
  RHYTHM_VECTORS,
} from '../rhythm';

const base = () => ({ ...RHYTHM_VECTORS[0].features });

describe('isRhythmFeatures', () => {
  it('accepts every shared vector', () => {
    for (const v of RHYTHM_VECTORS) expect(isRhythmFeatures(v.features), v.name).toBe(true);
  });

  it('rejects unknown versions — a reader never reads new semantics with old thresholds', () => {
    expect(isRhythmFeatures({ ...base(), v: 'rf-2' })).toBe(false);
    expect(isRhythmFeatures({ ...base(), v: undefined })).toBe(false);
  });

  it('rejects missing or non-finite fields and non-objects', () => {
    for (const key of RHYTHM_FEATURE_KEYS) {
      const missing: Record<string, unknown> = base();
      delete missing[key];
      expect(isRhythmFeatures(missing), key).toBe(false);
      expect(isRhythmFeatures({ ...base(), [key]: Number.NaN }), key).toBe(false);
      expect(isRhythmFeatures({ ...base(), [key]: '0.5' }), key).toBe(false);
    }
    expect(isRhythmFeatures(null)).toBe(false);
    expect(isRhythmFeatures('rf-1')).toBe(false);
  });

  it('tolerates extra keys (the wire is additive)', () => {
    expect(isRhythmFeatures({ ...base(), future_field: 1 })).toBe(true);
  });
});

describe('shared vectors', () => {
  it('cover every class and only known versions', () => {
    expect(new Set(RHYTHM_VECTORS.map((v) => v.expected))).toEqual(new Set(RHYTHM_CLASSES));
    for (const v of RHYTHM_VECTORS) expect(RHYTHM_FEATURE_VERSIONS).toContain(v.features.v);
  });
});

describe('arrangedRole and the current feature version (the app mirror retires onto these)', () => {
  it('reads the arranged role as rhythm.role ?? role', () => {
    expect(arrangedRole({ role: 'drums', rhythm: { class: 'groove_top', strength: 0.4, kick: false, v: 'rf-1', role: 'hats' } })).toBe('hats');
    expect(arrangedRole({ role: 'kick', rhythm: { class: 'foundation', strength: 1, kick: true, v: 'rf-1' } })).toBe('kick');
    expect(arrangedRole({ role: null })).toBeNull();
    expect(arrangedRole({})).toBeNull();
  });

  it('the version measurers write is one readers understand', () => {
    expect(RHYTHM_FEATURE_VERSIONS).toContain(RHYTHM_FEATURE_VERSION);
  });
});
