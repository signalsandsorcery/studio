/**
 * Kind-aware render-lock labeling (deep-freeze follow-up, 2026-07-25): the
 * global render lock predates mastering/exports/freezes, and its historical
 * "Transition render in progress" wording leaked into refusals for EVERY
 * kind — a user freezing a track was told a transition was rendering. The
 * lock now exposes the active kind while held, and describeActiveRender maps
 * it to honest copy. The machine code TRANSITION_RENDER_IN_PROGRESS is a
 * wire contract and deliberately unchanged.
 */

import { describe, it, expect, afterEach } from '@jest/globals';
import {
  configureTransitionRenderLock,
  getTransitionRenderLock,
  resetTransitionRenderLockForTests,
  getActiveRenderKind,
  describeActiveRender,
} from '../transition-render-lock';

function configureBareLock(): void {
  configureTransitionRenderLock({
    deckController: {
      stopCueDeck: async () => {},
      stopMainDeck: async () => {},
    },
  });
}

describe('render lock — active-kind exposure + labels', () => {
  afterEach(() => {
    resetTransitionRenderLockForTests();
  });

  it('exposes the holding kind while held and null when free', async () => {
    configureBareLock();
    expect(getActiveRenderKind()).toBeNull();

    let observedDuring: string | null = null;
    await getTransitionRenderLock().withLock(
      async () => {
        observedDuring = getActiveRenderKind();
      },
      { kind: 'track-freeze' }
    );

    expect(observedDuring).toBe('track-freeze');
    expect(getActiveRenderKind()).toBeNull(); // cleared on release
  });

  it('clears the kind even when the render throws', async () => {
    configureBareLock();
    await expect(
      getTransitionRenderLock().withLock(
        async () => {
          throw new Error('boom');
        },
        { kind: 'scene-mastering' }
      )
    ).rejects.toThrow('boom');
    expect(getActiveRenderKind()).toBeNull();
  });

  it('describeActiveRender names every kind honestly', () => {
    expect(describeActiveRender('track-freeze')).toBe('Track freeze render in progress');
    expect(describeActiveRender('scene-mastering')).toBe('Scene mastering render in progress');
    expect(describeActiveRender('ableton-export')).toBe('Ableton export render in progress');
    expect(describeActiveRender('transition')).toBe('Transition render in progress');
    expect(describeActiveRender(null)).toBe('Transition render in progress');
  });
});
