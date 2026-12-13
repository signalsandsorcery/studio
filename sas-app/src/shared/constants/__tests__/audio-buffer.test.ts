import {
  ALLOWED_BUFFER_SIZES,
  DEFAULT_BUFFER_SIZE,
  RECOMMENDED_BUFFER_SIZE,
  isAllowedBufferSize,
} from '../audio-buffer';

describe('audio-buffer constants', () => {
  it('offers 4096 as the maximum-headroom option', () => {
    expect(ALLOWED_BUFFER_SIZES).toContain(4096);
    expect(isAllowedBufferSize(4096)).toBe(true);
  });

  it('keeps DEFAULT and RECOMMENDED within the allowed set', () => {
    expect(isAllowedBufferSize(DEFAULT_BUFFER_SIZE)).toBe(true);
    expect(isAllowedBufferSize(RECOMMENDED_BUFFER_SIZE)).toBe(true);
  });

  it('recommends 2048 (headroom without sluggish deck response)', () => {
    expect(RECOMMENDED_BUFFER_SIZE).toBe(2048);
  });

  it('rejects sizes outside the allowlist', () => {
    expect(isAllowedBufferSize(999)).toBe(false);
    expect(isAllowedBufferSize(8192)).toBe(false);
    expect(isAllowedBufferSize('2048')).toBe(false);
  });
});
