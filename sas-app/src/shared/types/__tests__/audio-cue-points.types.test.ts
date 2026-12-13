/**
 * CuePoints schema validation + JSON round-trip.
 */

import {
  CuePointsSchema,
  CUE_POINTS_SCHEMA_VERSION,
  parseCuePointsJson,
  serializeCuePoints,
  type CuePoints,
} from '../audio-cue-points.types';

const VALID: CuePoints = {
  schema: CUE_POINTS_SCHEMA_VERSION,
  sample_rate: 44100,
  detected_bpm: 120.3,
  downbeat_sample: 10318,
  beats: [10318, 32340, 54362, 76384],
  detected_at: '2026-04-26T12:34:56Z',
};

describe('CuePointsSchema', () => {
  it('accepts a valid object', () => {
    expect(CuePointsSchema.parse(VALID)).toEqual(VALID);
  });

  it('accepts detected_bpm = null', () => {
    const next = { ...VALID, detected_bpm: null };
    expect(CuePointsSchema.parse(next).detected_bpm).toBeNull();
  });

  it.each([0, -1, 'not-a-number', undefined])(
    'rejects detected_bpm = %s',
    (bpm) => {
      const next = { ...VALID, detected_bpm: bpm };
      expect(() => CuePointsSchema.parse(next)).toThrow();
    }
  );

  it.each([-1, 1.5, 'a'])('rejects downbeat_sample = %s', (s) => {
    const next = { ...VALID, downbeat_sample: s };
    expect(() => CuePointsSchema.parse(next)).toThrow();
  });

  it('rejects schema version != 1', () => {
    const next = { ...VALID, schema: 2 };
    expect(() => CuePointsSchema.parse(next)).toThrow();
  });

  it('rejects negative sample_rate', () => {
    const next = { ...VALID, sample_rate: -44100 };
    expect(() => CuePointsSchema.parse(next)).toThrow();
  });

  it('accepts an empty beats array (detection produced none)', () => {
    const next = { ...VALID, beats: [] };
    expect(() => CuePointsSchema.parse(next)).not.toThrow();
  });

  it('rejects non-integer beats', () => {
    const next = { ...VALID, beats: [10318, 32340.5] };
    expect(() => CuePointsSchema.parse(next)).toThrow();
  });
});

describe('parseCuePointsJson', () => {
  it('round-trips serializeCuePoints output', () => {
    const json = serializeCuePoints(VALID);
    expect(parseCuePointsJson(json)).toEqual(VALID);
  });

  it('returns null for null/undefined/empty', () => {
    expect(parseCuePointsJson(null)).toBeNull();
    expect(parseCuePointsJson(undefined)).toBeNull();
    expect(parseCuePointsJson('')).toBeNull();
  });

  it('returns null for malformed JSON', () => {
    expect(parseCuePointsJson('{not-json')).toBeNull();
  });

  it('returns null for valid JSON that fails schema', () => {
    const badShape = JSON.stringify({ schema: 1, beats: 'not-an-array' });
    expect(parseCuePointsJson(badShape)).toBeNull();
  });

  it('returns null for older schema version', () => {
    const oldSchema = JSON.stringify({ ...VALID, schema: 0 });
    expect(parseCuePointsJson(oldSchema)).toBeNull();
  });
});

describe('serializeCuePoints', () => {
  it('refuses invalid input rather than producing garbage', () => {
    expect(() =>
      serializeCuePoints({ ...VALID, downbeat_sample: -1 })
    ).toThrow();
  });
});
