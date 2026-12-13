import { parseExtractedBpm, isExtractedBpmDifferent } from '../bpm-display';

describe('parseExtractedBpm', () => {
  it('parses a valid numeric string', () => {
    expect(parseExtractedBpm('120')).toBe(120);
  });

  it('parses a decimal BPM string', () => {
    expect(parseExtractedBpm('72.5')).toBe(72.5);
  });

  it('returns null for null input', () => {
    expect(parseExtractedBpm(null)).toBeNull();
  });

  it('returns null for undefined input', () => {
    expect(parseExtractedBpm(undefined)).toBeNull();
  });

  it('returns null for empty string', () => {
    expect(parseExtractedBpm('')).toBeNull();
  });

  it('returns null for whitespace-only string', () => {
    expect(parseExtractedBpm('   ')).toBeNull();
  });

  it('returns null for non-numeric string', () => {
    expect(parseExtractedBpm('slow')).toBeNull();
  });

  it('returns null for negative number', () => {
    expect(parseExtractedBpm('-10')).toBeNull();
  });

  it('returns null for zero', () => {
    expect(parseExtractedBpm('0')).toBeNull();
  });
});

describe('isExtractedBpmDifferent', () => {
  it('returns false when extractedBpm is null', () => {
    expect(isExtractedBpmDifferent(null, 120)).toBe(false);
  });

  it('returns false when extractedBpm is undefined', () => {
    expect(isExtractedBpmDifferent(undefined, 120)).toBe(false);
  });

  it('returns false when extractedBpm matches project tempo', () => {
    expect(isExtractedBpmDifferent('120', 120)).toBe(false);
  });

  it('returns true when extractedBpm differs from project tempo', () => {
    expect(isExtractedBpmDifferent('90', 120)).toBe(true);
  });

  it('returns false when extractedBpm is invalid', () => {
    expect(isExtractedBpmDifferent('fast', 120)).toBe(false);
  });

  it('returns false when extractedBpm is empty string', () => {
    expect(isExtractedBpmDifferent('', 120)).toBe(false);
  });
});
