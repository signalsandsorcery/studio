/**
 * Phase 4 — stop-the-world guard.
 *
 * Verifies that the lock + `isTransitionRenderInProgress()` contract
 * correctly gates concurrent deck-start calls. Uses the lock primitive
 * directly rather than spinning up every IPC handler — the IPC handlers all
 * call `isTransitionRenderInProgress` from the same module, so testing the
 * module contract here covers them uniformly.
 */

import {
  configureTransitionRenderLock,
  isTransitionRenderInProgress,
  resetTransitionRenderLockForTests,
  ConcurrentTransitionRenderError,
} from '../../../main/services/transition-render-lock';
import type { DeckController } from '../../../main/services/transition-render-lock';

function makeDeckController(): DeckController & { log: string[] } {
  const log: string[] = [];
  return {
    log,
    async stopCueDeck() { log.push('stopCue'); },
    async stopMainDeck() { log.push('stopMain'); },
  };
}

/**
 * Simulates a deck-start IPC handler — it's the exact shape used by the
 * guards wired into deck:play, deck-assignment:load-*-to-deck, etc.
 */
function simulatedDeckPlay(): { success: boolean; error?: string; code?: string } {
  if (isTransitionRenderInProgress()) {
    return {
      success: false,
      error: 'Transition render in progress — please wait for it to finish before starting playback',
      code: 'TRANSITION_RENDER_IN_PROGRESS',
    };
  }
  return { success: true };
}

describe('stop-the-world — IPC guards (Phase 4)', () => {
  afterEach(() => {
    resetTransitionRenderLockForTests();
  });

  it('deck-start returns the render-in-progress error while the lock is held', async () => {
    const deck = makeDeckController();
    const lock = configureTransitionRenderLock({ deckController: deck });

    // Before: deck-start succeeds.
    expect(simulatedDeckPlay().success).toBe(true);

    // During: deck-start refuses with the expected error envelope + code.
    let result: { success: boolean; error?: string; code?: string } | null = null;
    await lock.withLock(async () => {
      result = simulatedDeckPlay();
    });
    expect(result).not.toBeNull();
    expect(result!.success).toBe(false);
    expect(result!.code).toBe('TRANSITION_RENDER_IN_PROGRESS');
    expect(result!.error).toMatch(/render in progress/i);

    // After: lock released, deck-start allowed again.
    expect(simulatedDeckPlay().success).toBe(true);
  });

  it('is safe to call before the singleton is configured', () => {
    resetTransitionRenderLockForTests();
    expect(isTransitionRenderInProgress()).toBe(false);
    expect(simulatedDeckPlay().success).toBe(true);
  });

  it('concurrent lock acquisition is rejected with the dedicated error type', async () => {
    const deck = makeDeckController();
    const lock = configureTransitionRenderLock({ deckController: deck });
    let release: () => void = () => {};
    const first = lock.withLock(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
    });
    await Promise.resolve();          // ensure the first call is inside withLock
    await expect(lock.withLock(async () => 'second')).rejects.toBeInstanceOf(ConcurrentTransitionRenderError);
    release();
    await first;
  });

  it('releases the lock even when the critical section throws', async () => {
    const deck = makeDeckController();
    const lock = configureTransitionRenderLock({ deckController: deck });
    await expect(lock.withLock(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(isTransitionRenderInProgress()).toBe(false);
    expect(simulatedDeckPlay().success).toBe(true);
  });

  it('stops both decks before the critical section begins', async () => {
    const deck = makeDeckController();
    const lock = configureTransitionRenderLock({ deckController: deck });
    await lock.withLock(async () => {
      expect(deck.log).toEqual(['stopCue', 'stopMain']);
    });
  });
});
