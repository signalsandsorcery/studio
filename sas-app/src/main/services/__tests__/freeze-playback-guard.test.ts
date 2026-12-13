/**
 * Freeze playback guard — "a freeze NEVER happens under a running deck".
 *
 * The guard is the pre-flight every freeze/unfreeze entry point runs: probe
 * the decks, stop them if anything is live, tell the user why. The invariants
 * under test:
 *   - nothing playing ⇒ zero cost, no stop, no toast (never interrupt an
 *     audition for an operation that would not have disturbed it),
 *   - something playing ⇒ stop FIRST, then report `stopped` + the deck list so
 *     the renderer can toast,
 *   - a stop that fails, or one the decks survive, is reported as `error` —
 *     the caller must refuse the freeze rather than cut into live audio,
 *   - every probe/notify failure degrades instead of throwing: freeze
 *     bookkeeping must never be the thing that breaks a freeze.
 *
 * The default production stopper is exercised separately (mocked FSM + rule
 * engine) because its union-of-two-sources probe is exactly the kind of wiring
 * that rots silently.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { DeckId } from '../../../shared/types/deck.types';

const mockGetState = jest.fn<(deckId: DeckId) => string>();
const mockForceIdle = jest.fn<(deckId: DeckId) => void>();
jest.mock('../deck-operation-manager', () => ({
  getDeckOperationManager: () => ({
    getState: (deckId: DeckId) => mockGetState(deckId),
    forceIdle: (deckId: DeckId) => mockForceIdle(deckId),
  }),
}));

const mockDeckStates = jest.fn<() => Map<DeckId, { isPlaying: boolean }>>();
const mockStopAllDecks = jest.fn<() => Promise<{ success: boolean; error?: string }>>();
jest.mock('../playback-rule-engine', () => ({
  getPlaybackRuleEngine: () => ({
    getAllDeckStates: () => mockDeckStates(),
    stopAllDecks: () => mockStopAllDecks(),
  }),
}));

const mockTransportStop = jest.fn<() => Promise<{ ok: boolean }>>();
const mockMidiPanic = jest.fn<() => Promise<{ ok: boolean }>>();
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      transportStop: () => mockTransportStop(),
      midiPanic: () => mockMidiPanic(),
    }),
}));

import {
  configureFreezePlaybackGuard,
  createDefaultFreezePlaybackStopper,
  ensurePlaybackStoppedForFreeze,
  isFreezePlaybackGuardConfigured,
  resetFreezePlaybackGuardForTests,
  type FreezePlaybackStoppedPayload,
} from '../freeze-playback-guard';

describe('freeze-playback-guard', () => {
  const notify = jest.fn<(payload: FreezePlaybackStoppedPayload) => void>();
  let active: DeckId[];
  let stopAll: jest.Mock<() => Promise<void>>;

  beforeEach(() => {
    jest.clearAllMocks();
    resetFreezePlaybackGuardForTests();
    active = [];
    // The default stopper "works": stopping clears the active list, which is
    // what the guard's post-stop verification re-reads.
    stopAll = jest.fn<() => Promise<void>>().mockImplementation(async () => {
      active = [];
    });
    mockGetState.mockReturnValue('idle');
    mockDeckStates.mockReturnValue(new Map());
    mockStopAllDecks.mockResolvedValue({ success: true });
    mockTransportStop.mockResolvedValue({ ok: true });
    mockMidiPanic.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    resetFreezePlaybackGuardForTests();
  });

  function configure(): void {
    configureFreezePlaybackGuard({
      stopper: { activeDecks: () => [...active], stopAll },
      notify,
    });
  }

  // ==========================================================================
  // The two outcomes that matter
  // ==========================================================================

  it('is a no-op when nothing is playing — no stop, no toast', async () => {
    configure();

    const result = await ensurePlaybackStoppedForFreeze('freeze', 'Warm Lead');

    expect(result).toEqual({ decks: [], stopped: false });
    expect(stopAll).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('stops playback and reports which decks were running', async () => {
    active = ['loop-b'];
    configure();

    const result = await ensurePlaybackStoppedForFreeze('freeze', 'Warm Lead');

    expect(stopAll).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ decks: ['loop-b'], stopped: true });
    expect(result.error).toBeUndefined();
  });

  it('toasts the user with the operation, the label, and the stopped decks', async () => {
    active = ['loop-a', 'loop-b'];
    configure();

    await ensurePlaybackStoppedForFreeze('unfreeze', 'Bass');

    expect(notify).toHaveBeenCalledWith({
      operation: 'unfreeze',
      label: 'Bass',
      decks: ['loop-a', 'loop-b'],
    });
  });

  // ==========================================================================
  // Failure modes — the caller must be able to REFUSE
  // ==========================================================================

  it('reports an error (and does NOT toast) when the stop throws', async () => {
    active = ['loop-a'];
    stopAll = jest.fn<() => Promise<void>>().mockRejectedValue(new Error('engine offline'));
    configure();

    const result = await ensurePlaybackStoppedForFreeze('freeze', 'Warm Lead');

    expect(result.stopped).toBe(false);
    expect(result.error).toContain('engine offline');
    expect(result.decks).toEqual(['loop-a']);
    expect(notify).not.toHaveBeenCalled();
  });

  it('reports an error when the decks survive a "successful" stop', async () => {
    active = ['loop-b'];
    // Resolves fine, but the deck is still running — an engine that accepted
    // the RPC and kept playing must not be handed a freeze.
    stopAll = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    configure();

    const result = await ensurePlaybackStoppedForFreeze('freeze', 'Warm Lead');

    expect(result.stopped).toBe(false);
    expect(result.error).toContain('loop-b');
    expect(notify).not.toHaveBeenCalled();
  });

  // ==========================================================================
  // Degradation — bookkeeping never breaks a freeze
  // ==========================================================================

  it('proceeds without a stop when the guard is unconfigured', async () => {
    expect(isFreezePlaybackGuardConfigured()).toBe(false);

    const result = await ensurePlaybackStoppedForFreeze('freeze', 'Warm Lead');

    expect(result).toEqual({ decks: [], stopped: false });
  });

  it('proceeds without a stop when the deck probe itself fails', async () => {
    configureFreezePlaybackGuard({
      stopper: {
        activeDecks: () => {
          throw new Error('probe exploded');
        },
        stopAll,
      },
      notify,
    });

    const result = await ensurePlaybackStoppedForFreeze('freeze', 'Warm Lead');

    expect(result).toEqual({ decks: [], stopped: false });
    expect(stopAll).not.toHaveBeenCalled();
  });

  it('still reports success when the notifier throws', async () => {
    active = ['loop-a'];
    configureFreezePlaybackGuard({
      stopper: { activeDecks: () => [...active], stopAll },
      notify: () => {
        throw new Error('no window');
      },
    });

    await expect(ensurePlaybackStoppedForFreeze('freeze', 'Warm Lead')).resolves.toEqual({
      decks: ['loop-a'],
      stopped: true,
    });
  });

  it('awaits an async deck probe', async () => {
    configureFreezePlaybackGuard({
      stopper: {
        activeDecks: async (): Promise<DeckId[]> => {
          const snapshot = [...active];
          active = [];
          return snapshot;
        },
        stopAll,
      },
      notify,
    });
    active = ['loop-a'];

    const result = await ensurePlaybackStoppedForFreeze('freeze', 'Warm Lead');

    expect(result.stopped).toBe(true);
    expect(result.decks).toEqual(['loop-a']);
  });

  // ==========================================================================
  // The production stopper
  // ==========================================================================

  describe('createDefaultFreezePlaybackStopper', () => {
    it('reports a deck the FSM says is mid-start, before it makes a sound', async () => {
      mockGetState.mockImplementation((deckId: DeckId) => (deckId === 'loop-a' ? 'preparing' : 'idle'));

      await expect(createDefaultFreezePlaybackStopper().activeDecks()).resolves.toEqual(['loop-a']);
    });

    it('ignores idle and error FSM states', async () => {
      mockGetState.mockImplementation((deckId: DeckId) => (deckId === 'loop-a' ? 'error' : 'idle'));

      await expect(createDefaultFreezePlaybackStopper().activeDecks()).resolves.toEqual([]);
    });

    it('reports a deck the rule engine says is playing even when the FSM is idle', async () => {
      mockDeckStates.mockReturnValue(
        new Map<DeckId, { isPlaying: boolean }>([
          ['loop-a', { isPlaying: false }],
          ['loop-b', { isPlaying: true }],
        ])
      );

      await expect(createDefaultFreezePlaybackStopper().activeDecks()).resolves.toEqual(['loop-b']);
    });

    it('unions both sources without duplicating a deck both agree on', async () => {
      mockGetState.mockReturnValue('playing');
      mockDeckStates.mockReturnValue(
        new Map<DeckId, { isPlaying: boolean }>([
          ['loop-a', { isPlaying: true }],
          ['loop-b', { isPlaying: true }],
        ])
      );

      await expect(createDefaultFreezePlaybackStopper().activeDecks()).resolves.toEqual(['loop-a', 'loop-b']);
    });

    it('survives a probe source that throws, using whatever the other one knows', async () => {
      mockGetState.mockImplementation(() => {
        throw new Error('FSM gone');
      });
      mockDeckStates.mockReturnValue(new Map<DeckId, { isPlaying: boolean }>([['loop-b', { isPlaying: true }]]));

      await expect(createDefaultFreezePlaybackStopper().activeDecks()).resolves.toEqual(['loop-b']);
    });

    it('stops via the rule engine, idles both FSM slots, and kills the transport + stuck notes', async () => {
      await createDefaultFreezePlaybackStopper().stopAll();

      expect(mockStopAllDecks).toHaveBeenCalledTimes(1);
      expect(mockForceIdle).toHaveBeenCalledWith('loop-a');
      expect(mockForceIdle).toHaveBeenCalledWith('loop-b');
      expect(mockTransportStop).toHaveBeenCalledTimes(1);
      expect(mockMidiPanic).toHaveBeenCalledTimes(1);
    });

    it('throws when the rule engine reports the stop failed', async () => {
      mockStopAllDecks.mockResolvedValue({ success: false, error: 'Engine not initialized' });

      await expect(createDefaultFreezePlaybackStopper().stopAll()).rejects.toThrow('Engine not initialized');
      // Never claim the decks are idle when they might not be.
      expect(mockForceIdle).not.toHaveBeenCalled();
    });

    it('treats a failed transport stop as non-fatal — the decks are already down', async () => {
      mockTransportStop.mockRejectedValue(new Error('rpc timeout'));

      await expect(createDefaultFreezePlaybackStopper().stopAll()).resolves.toBeUndefined();
      expect(mockForceIdle).toHaveBeenCalledTimes(2);
    });
  });
});
