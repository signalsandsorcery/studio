import { describe, expect, it } from '@jest/globals';
import {
  getTransitionButtonState, hostSupportsTransitions, TRANSITIONS_NEED_TWO_SCENES, TRANSITIONS_READY,
  TRANSITIONS_UNSUPPORTED_REASON,
} from '../transition-button';
import { loadBrowserShim } from '../../../services/__tests__/loadBrowserShim';

describe('the + Transition button', () => {
  it('a host that states nothing can make transitions (Desktop)', () => {
    for (const api of [undefined, null, {}, { capabilities: undefined }, { capabilities: {} }, { capabilities: { isWeb: false } },
      { capabilities: { supportsTransitions: true } }, { capabilities: { supportsTransitions: undefined } }]) {
      expect(hostSupportsTransitions(api)).toBe(true);
    }
  });

  it('only an explicit false from the adapter means it cannot', () => {
    expect(hostSupportsTransitions({ capabilities: { supportsTransitions: false } })).toBe(false);
  });

  it('the Web adapter states that it cannot', () => {
    const api = loadBrowserShim<{ capabilities: Record<string, unknown> }>();
    expect(api.capabilities.supportsTransitions).toBe(false);
    expect(hostSupportsTransitions(api)).toBe(false);
  });

  it('where the host can: disabled under two scenes, enabled from two, each with its line', () => {
    expect(getTransitionButtonState({ sceneCount: 0, hostSupports: true }))
      .toEqual({ enabled: false, title: TRANSITIONS_NEED_TWO_SCENES, unsupported: false });
    expect(getTransitionButtonState({ sceneCount: 1, hostSupports: true }))
      .toEqual({ enabled: false, title: TRANSITIONS_NEED_TWO_SCENES, unsupported: false });
    expect(getTransitionButtonState({ sceneCount: 2, hostSupports: true }))
      .toEqual({ enabled: true, title: TRANSITIONS_READY, unsupported: false });
    expect(getTransitionButtonState({ sceneCount: 9, hostSupports: true }).enabled).toBe(true);
  });

  it('where the host cannot: never enabled, whatever the scene count, and the line says why', () => {
    for (const sceneCount of [0, 1, 2, 9]) {
      expect(getTransitionButtonState({ sceneCount, hostSupports: false }))
        .toEqual({ enabled: false, title: TRANSITIONS_UNSUPPORTED_REASON, unsupported: true });
    }
    expect(TRANSITIONS_UNSUPPORTED_REASON).not.toContain('\n');
    expect(TRANSITIONS_UNSUPPORTED_REASON).not.toBe(TRANSITIONS_NEED_TWO_SCENES);
  });
});
