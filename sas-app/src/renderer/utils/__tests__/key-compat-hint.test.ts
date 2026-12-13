/**
 * Tests for the renderer key-compatibility hint (Create Transition modal).
 * The underlying scores come from circle-of-fifths (covered separately); this
 * checks the label/tone mapping and null-guarding.
 */

import { keyCompatHint } from '../key-compat-hint';
import type { Key } from '../../../music-engine/models/LoopProject';

const k = (tonic: string, mode: 'major' | 'minor'): Key => ({ tonic, mode });

describe('keyCompatHint', () => {
  it('returns null when either key is missing', () => {
    expect(keyCompatHint(null, k('C', 'major'))).toBeNull();
    expect(keyCompatHint(k('C', 'major'), null)).toBeNull();
    expect(keyCompatHint(undefined, undefined)).toBeNull();
  });

  it('labels an identical key "Same key" with a top score', () => {
    const hint = keyCompatHint(k('C', 'major'), k('C', 'major'));
    expect(hint?.label).toBe('Same key');
    expect(hint?.score).toBe(100);
    expect(hint?.tone).toBe('good');
  });

  it('labels relative major/minor "Relative keys"', () => {
    const hint = keyCompatHint(k('C', 'major'), k('A', 'minor'));
    expect(hint?.label).toBe('Relative keys');
    expect(hint?.tone).toBe('good');
  });

  it('labels parallel major/minor "Parallel keys"', () => {
    const hint = keyCompatHint(k('C', 'major'), k('C', 'minor'));
    expect(hint?.label).toBe('Parallel keys');
  });

  it('labels a tritone-apart pair "Distant keys" with a warn tone', () => {
    const hint = keyCompatHint(k('C', 'major'), k('F#', 'major'));
    expect(hint?.label).toBe('Distant keys');
    expect(hint?.tone).toBe('warn');
  });
});
