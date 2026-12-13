/**
 * resolveTransitionBarsForScene — table-driven test for the policy
 * "scene bar count → transition bar count" mapping.
 *
 *   sceneBars 2  → transition 2
 *   sceneBars 4  → transition 4
 *   sceneBars 8  → transition 8
 *   sceneBars 16 → transition 8 (longest still-allowed transition length)
 *
 * Anything outside {2, 4, 8, 16} is a programmer error and throws.
 */

import {
  ALLOWED_SCENE_BARS,
  ALLOWED_TRANSITION_BARS,
  resolveTransitionBarsForScene,
} from '../transition-bars';

describe('resolveTransitionBarsForScene', () => {
  it.each([
    [2, 2],
    [4, 4],
    [8, 8],
    [16, 8],
  ])('sceneBars=%i → transition=%i', (sceneBars, expected) => {
    expect(resolveTransitionBarsForScene(sceneBars)).toBe(expected);
  });

  it.each([1, 3, 5, 6, 7, 9, 12, 15, 17, 32, 0, -2])(
    'throws for out-of-set sceneBars=%i',
    sceneBars => {
      expect(() => resolveTransitionBarsForScene(sceneBars)).toThrow(
        /sceneBars must be one of \{2, 4, 8, 16\}/
      );
    }
  );

  it('exposes ALLOWED_SCENE_BARS as {2, 4, 8, 16}', () => {
    expect([...ALLOWED_SCENE_BARS]).toEqual([2, 4, 8, 16]);
  });

  it('exposes ALLOWED_TRANSITION_BARS as {2, 4, 8} (transitions cap at 8)', () => {
    expect([...ALLOWED_TRANSITION_BARS]).toEqual([2, 4, 8]);
  });
});
