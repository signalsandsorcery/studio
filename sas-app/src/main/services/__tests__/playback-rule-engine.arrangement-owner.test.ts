/**
 * PlaybackRuleEngine — the arrangement as D-039's second playback owner (S-059).
 *
 * Steve (D-039): "the composer and arranger are to never playback at the same
 * time". The ENGINE enforces it (arrangement.play and every composition start
 * perform the handoff atomically); the rule engine MIRRORS it:
 *   - the arrangement's pre-play check issues no engine calls (a deck stop
 *     would only race the engine's own handoff), refuses under a render lock,
 *     and reports an already-playing arrangement so nothing starts twice;
 *   - engine-initiated stops (playbackOwnerChanged) are accepted as fact;
 *   - getPlayingDeck / isPlaybackActive include the arrangement.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { until } from './fixtures/until';
import {
  getPlaybackRuleEngine,
  resetPlaybackRuleEngine,
  type PlaybackRuleEngine,
} from '../playback-rule-engine';
import {
  configureTransitionRenderLock,
  resetTransitionRenderLockForTests,
} from '../transition-render-lock';

jest.mock('../deck-operation-manager', () => {
  throw new Error('DeckOperationManager not available in unit tests');
});

type Ok = { ok: boolean; data?: unknown; error?: string };
const ok = (): Promise<Ok> => Promise.resolve({ ok: true });

function createMockEngine(): Record<string, jest.Mock<(...args: unknown[]) => Promise<Ok>>> {
  return {
    deckStop: jest.fn(ok),
    deckStopAll: jest.fn(ok),
    deckMute: jest.fn(ok),
    deckUnmute: jest.fn(ok),
    setSceneMute: jest.fn(ok),
    activateScene: jest.fn(ok),
    clearAllSolos: jest.fn(ok),
    setTrackSolo: jest.fn(ok),
    performanceDeckStopAndReset: jest.fn(ok),
    performanceDeckClearQueue: jest.fn(ok),
    arrangementStop: jest.fn(ok),
    getSceneList: jest.fn((): Promise<Ok> => Promise.resolve({ ok: true, data: [] })),
    getTrackList: jest.fn((): Promise<Ok> => Promise.resolve({ ok: true, data: [] })),
  };
}

const projectBinding = {
  getSceneTracks: async (): Promise<unknown[]> => [],
  getTransitionTracks: async (): Promise<unknown[]> => [],
  getAllTransitionTrackEngineIds: async (): Promise<string[]> => [],
  getAllSceneTrackEngineIds: async (): Promise<string[]> => [],
  getCurrentProject: (): { activeSceneId: string | null; targetSceneId: string | null } => ({
    activeSceneId: null,
    targetSceneId: null,
  }),
};

const NOTHING_STOPPED = { transport: false, loopA: false, loopB: false, preview: false };

describe('PlaybackRuleEngine — the arrangement owner (D-039 mirror)', () => {
  let rules: PlaybackRuleEngine;
  let mock: ReturnType<typeof createMockEngine>;

  beforeEach(() => {
    resetPlaybackRuleEngine();
    resetTransitionRenderLockForTests();
    mock = createMockEngine();
    rules = getPlaybackRuleEngine();
    rules.initialize(
      mock as unknown as Parameters<PlaybackRuleEngine['initialize']>[0],
      projectBinding as unknown as Parameters<PlaybackRuleEngine['initialize']>[1]
    );
  });
  afterEach(() => {
    resetPlaybackRuleEngine();
    resetTransitionRenderLockForTests();
  });

  it('the pre-play check makes NO engine calls — the engine performs the handoff itself', () => {
    rules.syncPlayingState('loop-a', true);
    expect(rules.prepareForArrangementPlayback()).toEqual({ success: true });
    for (const fn of Object.values(mock)) expect(fn).not.toHaveBeenCalled();
    // loop-a still reads as playing until the engine says otherwise.
    expect(rules.getPlayingDeck()).toBe('loop-a');
  });

  it('a successful arrangement.play mirrors the handoff: decks stopped, the arrangement plays', () => {
    rules.syncPlayingState('loop-b', true);
    rules.onArrangementPlayStarted({ ...NOTHING_STOPPED, loopB: true });
    expect(rules.isDeckCurrentlyPlaying('loop-b')).toBe(false);
    expect(rules.isArrangementPlaying()).toBe(true);
    expect(rules.getPlayingDeck()).toBe('arrangement');
    expect(rules.getPlaybackOwner()).toBe('arrangement');
    expect(rules.isPlaybackActive()).toBe(true);
  });

  it('never starts twice: a playing arrangement is reported, not re-started', () => {
    rules.onArrangementPlayStarted(NOTHING_STOPPED);
    expect(rules.prepareForArrangementPlayback()).toEqual({ success: true, alreadyPlaying: true });
  });

  it('accepts ENGINE-initiated stops: a composition start that took the output', () => {
    rules.onArrangementPlayStarted(NOTHING_STOPPED);
    rules.onPlaybackOwnerChanged({
      owner: 'composition',
      previous: 'arrangement',
      stopped: { ...NOTHING_STOPPED, arrangement: true },
      reason: 'deck.play',
    });
    expect(rules.isArrangementPlaying()).toBe(false);
    rules.syncPlayingState('loop-a', true); // the deck event that follows
    expect(rules.getPlaybackOwner()).toBe('composition');
  });

  it('accepts ENGINE-initiated stops the other way: the arrangement took the output (e.g. the watchdog)', () => {
    rules.syncPlayingState('loop-a', true);
    rules.onPlaybackOwnerChanged({
      owner: 'arrangement',
      previous: 'composition',
      stopped: { ...NOTHING_STOPPED, loopA: true },
      reason: 'watchdog',
    });
    expect(rules.isDeckCurrentlyPlaying('loop-a')).toBe(false);
    expect(rules.isArrangementPlaying()).toBe(true);
    // D-039 as an invariant of the mirror: never both.
    expect(rules.getPlayingDeck()).toBe('arrangement');
  });

  it('refuses to start the arrangement while a render holds the lock (the deck guards\' code)', async () => {
    const lock = configureTransitionRenderLock({
      deckController: { stopCueDeck: async () => undefined, stopMainDeck: async () => undefined },
    });
    let release: (() => void) | null = null;
    const held = lock.withLock(() => new Promise<void>((r) => { release = r; }), { kind: 'arrangement-prep' });
    await until(() => release, () => 'the lock did not run its callback'); // the lock runs its callback after stopping decks
    expect(rules.prepareForArrangementPlayback()).toEqual({
      success: false,
      error: 'Arrangement stem render in progress',
      errorCode: 'TRANSITION_RENDER_IN_PROGRESS',
    });
    (release as unknown as () => void)();
    await held;
    expect(rules.prepareForArrangementPlayback().success).toBe(true);
  });

  it('"stop all" stops a playing arrangement too, and only then', async () => {
    await rules.stopAllDecks();
    expect(mock.arrangementStop).not.toHaveBeenCalled();
    rules.onArrangementPlayStarted(NOTHING_STOPPED);
    await rules.stopAllDecks();
    expect(mock.arrangementStop).toHaveBeenCalledTimes(1);
    expect(rules.isPlaybackActive()).toBe(false);
  });
});
