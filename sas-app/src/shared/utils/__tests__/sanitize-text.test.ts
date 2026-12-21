import { describe, it, expect } from '@jest/globals';
import {
  sanitizeDisplayName,
  sanitizeFileBaseName,
  stripControlChars,
} from '../sanitize-text';

describe('sanitize-text shared helpers', () => {
  it('strips ASCII control chars and DEL cleanly', () => {
    expect(stripControlChars('Hello\x00\x1f\x7f World')).toBe('Hello World');
  });

  it('sanitizes display names with trimming, length cap, and non-string guard', () => {
    expect(sanitizeDisplayName('  Chorus\x07 1  ')).toBe('Chorus 1');
    expect(sanitizeDisplayName('x'.repeat(120), 80)).toHaveLength(80);
    expect(sanitizeDisplayName(null)).toBe('');
    expect(sanitizeDisplayName(42)).toBe('');
  });

  it('sanitizes file base names with fallback and replacement char', () => {
    expect(sanitizeFileBaseName('my:scene/1?.wav', 'scene', '_')).toBe('my_scene_1_.wav');
    expect(sanitizeFileBaseName(undefined, 'scene', '_')).toBe('scene');
    expect(sanitizeFileBaseName('', 'scene', '_')).toBe('scene');
  });
});
