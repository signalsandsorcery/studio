/**
 * Deck Operation Manager
 *
 * A finite state machine per deck that tracks operation lifecycle and prevents
 * concurrent operations from racing. Replaces the layered guard approach
 * (playbackRequestInProgress flag, STUCK_FLAG_TIMEOUT_MS, anyDeckPlaying check)
 * with explicit state transitions.
 *
 * State machine per deck:
 *   IDLE -> PREPARING -> STARTING -> PLAYING
 *                                       |
 *   IDLE <- STOPPING <-----------------+
 *              ^
 *   Any state -> ERROR -> IDLE (recovery or timeout)
 *
 * Key behaviors:
 * - Rejects re-entry: if state is PREPARING or STARTING, new play returns busy
 * - Supports cancellation: each operation gets a token that can be invalidated
 * - Exposes isBusy() for UI and initializeFromProject to check
 * - Auto-recovers from ERROR state after a timeout
 *
 * @see src/main/services/playback-rule-engine.ts (consumer)
 * @see src/main/ipc.ts (consumer - deck:play, deck:stop handlers)
 */

import type { DeckId } from '../../shared/types/deck.types';

// ============================================================================
// Types
// ============================================================================

/** Possible states for a deck operation */
export type DeckOperationState = 'idle' | 'preparing' | 'starting' | 'playing' | 'stopping' | 'error';

/** A cancellation token for an in-flight operation */
export interface CancellationToken {
  /** Whether the operation has been cancelled */
  readonly cancelled: boolean;
  /** Cancel the operation */
  cancel(): void;
}

/** Result of attempting to start an operation */
export interface OperationAttemptResult {
  /** Whether the operation was allowed to proceed */
  allowed: boolean;
  /** If not allowed, why */
  reason?: string;
  /** Cancellation token for the operation (only if allowed) */
  token?: CancellationToken;
}

/** Timeout for auto-recovery from ERROR state (ms) */
const ERROR_RECOVERY_TIMEOUT_MS = 10000;

/** Timeout for stuck PREPARING/STARTING states (ms) */
const STUCK_OPERATION_TIMEOUT_MS = 15000;

// ============================================================================
// CancellationToken Implementation
// ============================================================================

class CancellationTokenImpl implements CancellationToken {
  private _cancelled = false;

  get cancelled(): boolean {
    return this._cancelled;
  }

  cancel(): void {
    this._cancelled = true;
  }
}

// ============================================================================
// DeckOperationManager
// ============================================================================

export class DeckOperationManager {
  private deckStates: Map<DeckId, DeckOperationState> = new Map();
  private stateTimestamps: Map<DeckId, number> = new Map();
  private tokens: Map<DeckId, CancellationTokenImpl> = new Map();
  private stuckCheckInterval: ReturnType<typeof setInterval> | null = null;

  constructor() {
    // Initialize known decks
    this.deckStates.set('loop-a', 'idle');
    this.deckStates.set('loop-b', 'idle');
    this.stateTimestamps.set('loop-a', Date.now());
    this.stateTimestamps.set('loop-b', Date.now());

    // Periodically check for stuck operations
    this.stuckCheckInterval = setInterval(() => this.checkForStuckOperations(), 5000);
  }

  /**
   * Clean up resources (call on app shutdown)
   */
  destroy(): void {
    if (this.stuckCheckInterval) {
      clearInterval(this.stuckCheckInterval);
      this.stuckCheckInterval = null;
    }
  }

  // ==========================================================================
  // State Queries
  // ==========================================================================

  /** Get the current state of a deck */
  getState(deckId: DeckId): DeckOperationState {
    return this.deckStates.get(deckId) ?? 'idle';
  }

  /** Check if a deck is in a transitional (busy) state */
  isBusy(deckId: DeckId): boolean {
    const state = this.getState(deckId);
    return state === 'preparing' || state === 'starting' || state === 'stopping';
  }

  /** Check if ANY deck is busy (for initializeFromProject guard) */
  isAnyDeckBusy(): boolean {
    for (const [deckId] of this.deckStates) {
      if (this.isBusy(deckId)) {
        return true;
      }
    }
    return false;
  }

  /** S-333: a deck Play is under way (preparing / starting) — background renders must not start under it. */
  isAnyPlayStarting(): boolean {
    for (const state of this.deckStates.values()) {
      if (state === 'preparing' || state === 'starting') return true;
    }
    return false;
  }

  /** Check if ANY deck is playing or busy (broader guard) */
  isAnyDeckActiveOrBusy(): boolean {
    for (const [deckId] of this.deckStates) {
      const state = this.getState(deckId);
      if (state !== 'idle' && state !== 'error') {
        return true;
      }
    }
    return false;
  }

  // ==========================================================================
  // Operation Lifecycle
  // ==========================================================================

  /**
   * Attempt to start a play operation on a deck.
   * Returns allowed=false if the deck is in a state that prevents play.
   */
  tryStartPlay(deckId: DeckId): OperationAttemptResult {
    const state = this.getState(deckId);

    if (state === 'preparing' || state === 'starting') {
      return {
        allowed: false,
        reason: `Deck ${deckId} is ${state} — operation in progress`,
      };
    }

    if (state === 'stopping') {
      return {
        allowed: false,
        reason: `Deck ${deckId} is stopping — wait for stop to complete`,
      };
    }

    // Cancel any existing token for this deck
    const existingToken = this.tokens.get(deckId);
    if (existingToken) {
      existingToken.cancel();
    }

    // Transition to PREPARING
    const token = new CancellationTokenImpl();
    this.tokens.set(deckId, token);
    this.setState(deckId, 'preparing');

    return { allowed: true, token };
  }

  /**
   * Transition from PREPARING to STARTING.
   * Called after prepareForPlayback completes successfully.
   */
  transitionToStarting(deckId: DeckId): boolean {
    const state = this.getState(deckId);
    if (state !== 'preparing') {
      console.warn(
        `[DeckOperationManager] Cannot transition ${deckId} to starting: current state is ${state}`
      );
      return false;
    }
    this.setState(deckId, 'starting');
    return true;
  }

  /**
   * Transition to PLAYING state.
   * Called after playback is confirmed (syncPlayingState).
   */
  transitionToPlaying(deckId: DeckId): boolean {
    const state = this.getState(deckId);
    if (state !== 'starting' && state !== 'preparing') {
      console.warn(
        `[DeckOperationManager] Cannot transition ${deckId} to playing: current state is ${state}`
      );
      return false;
    }
    this.setState(deckId, 'playing');
    return true;
  }

  /**
   * Attempt to start a stop operation on a deck.
   * Stop is always allowed (we always want to be able to stop).
   */
  tryStartStop(deckId: DeckId): OperationAttemptResult {
    const state = this.getState(deckId);

    // Cancel any in-flight play operation
    const existingToken = this.tokens.get(deckId);
    if (existingToken) {
      existingToken.cancel();
    }

    // If already idle, no-op
    if (state === 'idle') {
      return { allowed: true };
    }

    this.setState(deckId, 'stopping');
    return { allowed: true };
  }

  /**
   * Mark an operation as complete, transitioning to the final state.
   */
  complete(deckId: DeckId, finalState: 'idle' | 'playing' | 'error'): void {
    this.setState(deckId, finalState);
    if (finalState === 'idle' || finalState === 'error') {
      this.tokens.delete(deckId);
    }
  }

  /**
   * Force a deck back to idle (for error recovery).
   */
  forceIdle(deckId: DeckId): void {
    const existingToken = this.tokens.get(deckId);
    if (existingToken) {
      existingToken.cancel();
    }
    this.tokens.delete(deckId);
    this.setState(deckId, 'idle');
  }

  // ==========================================================================
  // Internal
  // ==========================================================================

  private setState(deckId: DeckId, state: DeckOperationState): void {
    const prev = this.deckStates.get(deckId);
    this.deckStates.set(deckId, state);
    this.stateTimestamps.set(deckId, Date.now());

    if (prev !== state) {
      console.log(`[DeckOperationManager] ${deckId}: ${prev} → ${state}`);
    }
  }

  /**
   * Check for operations that have been in transitional states too long.
   * Auto-recovers stuck operations to prevent permanent lockout.
   */
  private checkForStuckOperations(): void {
    const now = Date.now();

    for (const [deckId, state] of this.deckStates) {
      const timestamp = this.stateTimestamps.get(deckId) ?? now;
      const elapsed = now - timestamp;

      if (state === 'error' && elapsed > ERROR_RECOVERY_TIMEOUT_MS) {
        console.warn(
          `[DeckOperationManager] ${deckId} stuck in ERROR for ${elapsed}ms, auto-recovering to idle`
        );
        this.forceIdle(deckId);
      }

      if ((state === 'preparing' || state === 'starting' || state === 'stopping') &&
          elapsed > STUCK_OPERATION_TIMEOUT_MS) {
        console.warn(
          `[DeckOperationManager] ${deckId} stuck in ${state} for ${elapsed}ms, force-clearing to idle`
        );
        this.forceIdle(deckId);
      }
    }
  }
}

// ============================================================================
// Singleton
// ============================================================================

let instance: DeckOperationManager | null = null;

/** Get the singleton DeckOperationManager */
export function getDeckOperationManager(): DeckOperationManager {
  if (!instance) {
    instance = new DeckOperationManager();
  }
  return instance;
}

/** Reset the singleton (for testing) */
export function resetDeckOperationManager(): void {
  if (instance) {
    instance.destroy();
  }
  instance = null;
}
