import { describe, it, expect } from '@jest/globals';
import {
  DEFAULT_SCENE_BARS,
  SCENE_BARS_MAX,
  SCENE_BARS_MIN,
  clampSceneBars,
} from '../bars-clamp';

describe('bars-clamp shared helpers', () => {
  it('clamps finite bar counts to [1, 64] with rounding', () => {
    expect(clampSceneBars(0)).toBe(SCENE_BARS_MIN);
    expect(clampSceneBars(-8)).toBe(SCENE_BARS_MIN);
    expect(clampSceneBars(7.6)).toBe(8);
    expect(clampSceneBars(16)).toBe(16);
    expect(clampSceneBars(999)).toBe(SCENE_BARS_MAX);
  });

  it('falls back cleanly for non-finite or non-number values', () => {
    expect(clampSceneBars(Number.NaN)).toBe(DEFAULT_SCENE_BARS);
    expect(clampSceneBars(Number.POSITIVE_INFINITY)).toBe(DEFAULT_SCENE_BARS);
    expect(clampSceneBars('8')).toBe(DEFAULT_SCENE_BARS);
    expect(clampSceneBars(undefined, 8)).toBe(8);
  });
});
