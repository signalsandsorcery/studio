/**
 * DeckOperationManager Unit Tests
 *
 * Tests the finite state machine that tracks deck operation lifecycle.
 * Verifies state transitions, re-entry rejection, cancellation tokens,
 * busy state, and auto-recovery from stuck states.
 *
 * @see src/main/services/deck-operation-manager.ts
 */

import {
  DeckOperationManager,
  resetDeckOperationManager,
  getDeckOperationManager,
} from '../deck-operation-manager';
import type { DeckOperationState } from '../deck-operation-manager';

describe('DeckOperationManager', () => {
  let manager: DeckOperationManager;

  beforeEach(() => {
    resetDeckOperationManager();
    manager = new DeckOperationManager();
  });

  afterEach(() => {
    manager.destroy();
  });

  // =========================================================================
  // Section 1: Initial State
  // =========================================================================
  describe('Initial state', () => {
    it('all decks start in idle state', () => {
      expect(manager.getState('loop-a')).toBe('idle');
      expect(manager.getState('loop-b')).toBe('idle');
    });

    it('no deck is busy initially', () => {
      expect(manager.isBusy('loop-a')).toBe(false);
      expect(manager.isBusy('loop-b')).toBe(false);
      expect(manager.isAnyDeckBusy()).toBe(false);
    });

    it('no deck is active or busy initially', () => {
      expect(manager.isAnyDeckActiveOrBusy()).toBe(false);
    });
  });

  // =========================================================================
  // Section 2: tryStartPlay Transitions
  // =========================================================================
  describe('tryStartPlay', () => {
    it('allows play from idle state', () => {
      const result = manager.tryStartPlay('loop-a');
      expect(result.allowed).toBe(true);
      expect(result.token).toBeDefined();
      expect(manager.getState('loop-a')).toBe('preparing');
    });

    it('rejects play when already preparing', () => {
      manager.tryStartPlay('loop-a');
      const result = manager.tryStartPlay('loop-a');
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('preparing');
    });

    it('rejects play when starting', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToStarting('loop-a');
      const result = manager.tryStartPlay('loop-a');
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('starting');
    });

    it('rejects play when stopping', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToPlaying('loop-a');
      manager.tryStartStop('loop-a');
      const result = manager.tryStartPlay('loop-a');
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('stopping');
    });

    it('allows play from playing state (re-prepare)', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToPlaying('loop-a');
      const result = manager.tryStartPlay('loop-a');
      expect(result.allowed).toBe(true);
      expect(manager.getState('loop-a')).toBe('preparing');
    });

    it('allows play from error state', () => {
      manager.tryStartPlay('loop-a');
      manager.complete('loop-a', 'error');
      const result = manager.tryStartPlay('loop-a');
      expect(result.allowed).toBe(true);
    });

    it('play on loop-a does not affect loop-b', () => {
      manager.tryStartPlay('loop-a');
      expect(manager.getState('loop-a')).toBe('preparing');
      expect(manager.getState('loop-b')).toBe('idle');
    });

    it('both decks can play simultaneously', () => {
      const resultA = manager.tryStartPlay('loop-a');
      const resultB = manager.tryStartPlay('loop-b');
      expect(resultA.allowed).toBe(true);
      expect(resultB.allowed).toBe(true);
      expect(manager.getState('loop-a')).toBe('preparing');
      expect(manager.getState('loop-b')).toBe('preparing');
    });
  });

  // =========================================================================
  // Section 3: State Transitions
  // =========================================================================
  describe('State transitions', () => {
    it('idle → preparing → starting → playing (happy path)', () => {
      expect(manager.getState('loop-a')).toBe('idle');

      manager.tryStartPlay('loop-a');
      expect(manager.getState('loop-a')).toBe('preparing');

      manager.transitionToStarting('loop-a');
      expect(manager.getState('loop-a')).toBe('starting');

      manager.transitionToPlaying('loop-a');
      expect(manager.getState('loop-a')).toBe('playing');
    });

    it('playing → stopping → idle (happy stop path)', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToPlaying('loop-a');
      expect(manager.getState('loop-a')).toBe('playing');

      manager.tryStartStop('loop-a');
      expect(manager.getState('loop-a')).toBe('stopping');

      manager.complete('loop-a', 'idle');
      expect(manager.getState('loop-a')).toBe('idle');
    });

    it('transitionToStarting rejects if not preparing', () => {
      const result = manager.transitionToStarting('loop-a');
      expect(result).toBe(false);
      expect(manager.getState('loop-a')).toBe('idle');
    });

    it('transitionToPlaying rejects if not preparing or starting', () => {
      const result = manager.transitionToPlaying('loop-a');
      expect(result).toBe(false);
      expect(manager.getState('loop-a')).toBe('idle');
    });

    it('transitionToPlaying accepts from preparing (skip starting)', () => {
      manager.tryStartPlay('loop-a');
      const result = manager.transitionToPlaying('loop-a');
      expect(result).toBe(true);
      expect(manager.getState('loop-a')).toBe('playing');
    });
  });

  // =========================================================================
  // Section 4: Stop Operations
  // =========================================================================
  describe('tryStartStop', () => {
    it('stop is always allowed (even from idle)', () => {
      const result = manager.tryStartStop('loop-a');
      expect(result.allowed).toBe(true);
    });

    it('stop cancels in-flight play operation', () => {
      const playResult = manager.tryStartPlay('loop-a');
      expect(playResult.token?.cancelled).toBe(false);

      manager.tryStartStop('loop-a');
      expect(playResult.token?.cancelled).toBe(true);
    });

    it('stop during preparing transitions to stopping', () => {
      manager.tryStartPlay('loop-a');
      manager.tryStartStop('loop-a');
      expect(manager.getState('loop-a')).toBe('stopping');
    });

    it('stop during starting transitions to stopping', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToStarting('loop-a');
      manager.tryStartStop('loop-a');
      expect(manager.getState('loop-a')).toBe('stopping');
    });
  });

  // =========================================================================
  // Section 5: Cancellation Tokens
  // =========================================================================
  describe('Cancellation tokens', () => {
    it('token starts not cancelled', () => {
      const result = manager.tryStartPlay('loop-a');
      expect(result.token?.cancelled).toBe(false);
    });

    it('token is cancelled when new play starts', () => {
      const result1 = manager.tryStartPlay('loop-a');
      manager.transitionToPlaying('loop-a');

      // New play on same deck cancels old token
      const result2 = manager.tryStartPlay('loop-a');
      expect(result1.token?.cancelled).toBe(true);
      expect(result2.token?.cancelled).toBe(false);
    });

    it('token is cancelled on forceIdle', () => {
      const result = manager.tryStartPlay('loop-a');
      manager.forceIdle('loop-a');
      expect(result.token?.cancelled).toBe(true);
    });

    it('tokens are per-deck', () => {
      const resultA = manager.tryStartPlay('loop-a');
      const resultB = manager.tryStartPlay('loop-b');

      manager.forceIdle('loop-a');
      expect(resultA.token?.cancelled).toBe(true);
      expect(resultB.token?.cancelled).toBe(false);
    });
  });

  // =========================================================================
  // Section 6: Busy State
  // =========================================================================
  describe('Busy state', () => {
    it('preparing is busy', () => {
      manager.tryStartPlay('loop-a');
      expect(manager.isBusy('loop-a')).toBe(true);
    });

    it('starting is busy', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToStarting('loop-a');
      expect(manager.isBusy('loop-a')).toBe(true);
    });

    it('stopping is busy', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToPlaying('loop-a');
      manager.tryStartStop('loop-a');
      expect(manager.isBusy('loop-a')).toBe(true);
    });

    it('playing is not busy', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToPlaying('loop-a');
      expect(manager.isBusy('loop-a')).toBe(false);
    });

    it('idle is not busy', () => {
      expect(manager.isBusy('loop-a')).toBe(false);
    });

    it('error is not busy', () => {
      manager.tryStartPlay('loop-a');
      manager.complete('loop-a', 'error');
      expect(manager.isBusy('loop-a')).toBe(false);
    });

    it('isAnyDeckBusy returns true if one deck is busy', () => {
      manager.tryStartPlay('loop-a');
      expect(manager.isAnyDeckBusy()).toBe(true);
    });

    it('isAnyDeckBusy returns false if no deck is busy', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToPlaying('loop-a');
      expect(manager.isAnyDeckBusy()).toBe(false);
    });
  });

  // =========================================================================
  // Section 7: isAnyDeckActiveOrBusy
  // =========================================================================
  describe('isAnyDeckActiveOrBusy', () => {
    it('returns false when all idle', () => {
      expect(manager.isAnyDeckActiveOrBusy()).toBe(false);
    });

    it('returns true when preparing', () => {
      manager.tryStartPlay('loop-a');
      expect(manager.isAnyDeckActiveOrBusy()).toBe(true);
    });

    it('returns true when playing', () => {
      manager.tryStartPlay('loop-a');
      manager.transitionToPlaying('loop-a');
      expect(manager.isAnyDeckActiveOrBusy()).toBe(true);
    });

    it('returns false when only error', () => {
      manager.tryStartPlay('loop-a');
      manager.complete('loop-a', 'error');
      expect(manager.isAnyDeckActiveOrBusy()).toBe(false);
    });
  });

  // =========================================================================
  // Section 8: Error Recovery
  // =========================================================================
  describe('Error recovery', () => {
    it('complete with error sets error state', () => {
      manager.tryStartPlay('loop-a');
      manager.complete('loop-a', 'error');
      expect(manager.getState('loop-a')).toBe('error');
    });

    it('forceIdle resets to idle from any state', () => {
      const states: DeckOperationState[] = ['preparing', 'starting', 'playing', 'stopping', 'error'];

      for (const state of states) {
        manager.tryStartPlay('loop-a');
        if (state === 'starting') manager.transitionToStarting('loop-a');
        if (state === 'playing') manager.transitionToPlaying('loop-a');
        if (state === 'stopping') {
          manager.transitionToPlaying('loop-a');
          manager.tryStartStop('loop-a');
        }
        if (state === 'error') manager.complete('loop-a', 'error');

        manager.forceIdle('loop-a');
        expect(manager.getState('loop-a')).toBe('idle');
      }
    });

    it('play is allowed after forceIdle from error', () => {
      manager.tryStartPlay('loop-a');
      manager.complete('loop-a', 'error');
      manager.forceIdle('loop-a');

      const result = manager.tryStartPlay('loop-a');
      expect(result.allowed).toBe(true);
    });
  });

  // =========================================================================
  // Section 9a: Rapid Operation Stress (R5.1–R5.3 — race coverage)
  //
  // The FSM must tolerate rapid play/stop/play sequences without getting stuck
  // in a transitional state and must always converge on the LAST requested
  // operation's outcome. Prior to this coverage, "stop then immediately play"
  // could leave a deck wedged in `stopping` if the new play attempt was
  // rejected before `complete()` ran.
  // =========================================================================
  describe('Rapid Operation Stress', () => {
    it('rapid play→stop→play converges to PLAYING (last operation wins)', () => {
      // Play 1
      const play1 = manager.tryStartPlay('loop-a');
      expect(play1.allowed).toBe(true);
      manager.transitionToStarting('loop-a');
      manager.transitionToPlaying('loop-a');
      expect(manager.getState('loop-a')).toBe('playing');

      // Stop 1
      const stop1 = manager.tryStartStop('loop-a');
      expect(stop1.allowed).toBe(true);
      expect(manager.getState('loop-a')).toBe('stopping');
      manager.complete('loop-a', 'idle');

      // Play 2 — last wins
      const play2 = manager.tryStartPlay('loop-a');
      expect(play2.allowed).toBe(true);
      manager.transitionToStarting('loop-a');
      manager.transitionToPlaying('loop-a');
      expect(manager.getState('loop-a')).toBe('playing');
    });

    it('rapid play→stop without complete still allows the next play after stop completes', () => {
      // Play, then immediately request stop while still PREPARING.
      manager.tryStartPlay('loop-a');
      expect(manager.getState('loop-a')).toBe('preparing');

      manager.tryStartStop('loop-a');
      expect(manager.getState('loop-a')).toBe('stopping');

      // Stop hasn't completed; new play must be rejected (R5.2).
      const blocked = manager.tryStartPlay('loop-a');
      expect(blocked.allowed).toBe(false);

      // Complete the stop, then play succeeds.
      manager.complete('loop-a', 'idle');
      const allowed = manager.tryStartPlay('loop-a');
      expect(allowed.allowed).toBe(true);
    });

    it('cancellation token from first play is cancelled when second play arrives', () => {
      const first = manager.tryStartPlay('loop-a');
      expect(first.allowed).toBe(true);
      const firstToken = first.token;

      manager.complete('loop-a', 'playing');

      const second = manager.tryStartPlay('loop-a');
      expect(second.allowed).toBe(true);

      // First token is cancelled — its work should bail out.
      expect(firstToken?.cancelled).toBe(true);
      // Second token is fresh.
      expect(second.token?.cancelled).toBe(false);
    });

    it('forceIdle recovers a wedged deck back to idle (error recovery)', () => {
      manager.tryStartPlay('loop-a');
      expect(manager.getState('loop-a')).toBe('preparing');

      // Simulate a hang: deck is stuck in PREPARING.
      manager.forceIdle('loop-a');
      expect(manager.getState('loop-a')).toBe('idle');

      // Subsequent play succeeds.
      const allowed = manager.tryStartPlay('loop-a');
      expect(allowed.allowed).toBe(true);
    });
  });

  // =========================================================================
  // Section 9: Singleton
  // =========================================================================
  describe('Singleton', () => {
    it('getDeckOperationManager returns same instance', () => {
      resetDeckOperationManager();
      const a = getDeckOperationManager();
      const b = getDeckOperationManager();
      expect(a).toBe(b);
      a.destroy();
    });

    it('resetDeckOperationManager creates fresh instance', () => {
      resetDeckOperationManager();
      const a = getDeckOperationManager();
      a.tryStartPlay('loop-a');
      expect(a.getState('loop-a')).toBe('preparing');

      resetDeckOperationManager();
      const b = getDeckOperationManager();
      expect(b.getState('loop-a')).toBe('idle');
      b.destroy();
    });
  });
});
