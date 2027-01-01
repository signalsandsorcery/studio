import { describe, expect, it } from '@jest/globals';
import { ANIMATION_DEFS } from '../../../../../sas-animate-plugin/src/animation-defs';
import type { AnimationSpec } from '../../types/plugin-sdk.types';
import { validateAnimationSpec } from '../animations';

/** What each card of the Animate panel sends when it is added, and with each of its presets. */
describe('The animations that the panel offers', () => {
  it.each(ANIMATION_DEFS.map((def) => [def.label, def] as const))('%s is taken as its card sends it', (_, def) => {
    for (const params of [{}, ...(def.presets ?? []).map((preset) => preset.params)]) {
      const spec = { id: 'a', type: def.type, enabled: true, targets: ['t'], params: { ...def.defaults, ...params }, ...(def.needsListen ? { listen: { sources: ['s'], derive: 'midi-onsets' } } : {}) };
      expect(() => validateAnimationSpec(spec as unknown as AnimationSpec)).not.toThrow();
    }
  });
});
