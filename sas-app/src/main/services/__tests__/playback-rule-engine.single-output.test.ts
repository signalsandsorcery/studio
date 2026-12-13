/**
 * PlaybackRuleEngine — single shared output (canonical deck-exclusivity test).
 *
 * S&S plays both decks on ONE stereo output (loop-a = live composition deck,
 * loop-b = baked loop via SimpleLoopPlayer). There is no Solo/Performance
 * playback mode any more, so exclusivity is unconditional and symmetric:
 *   - starting loop-a stops a playing loop-b through
 *     performanceDeckStopAndReset (SimpleLoopPlayer ignores deckStop) and
 *     bus-mutes it;
 *   - starting loop-b stops loop-a and bus-mutes it;
 *   - the rule engine exposes no mode API a caller could flip.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  getPlaybackRuleEngine,
  resetPlaybackRuleEngine,
  type PlaybackRuleEngine,
} from '../playback-rule-engine';

// Force initializeFromProject onto its local fallback (see playback-rule-engine.test.ts).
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
    midiPanic: jest.fn(ok),
    performanceDeckStopAndReset: jest.fn(ok),
    performanceDeckClearQueue: jest.fn(ok),
    getSceneList: jest.fn(
      (): Promise<Ok> =>
        Promise.resolve({ ok: true, data: [{ id: 'scene-engine-a', name: 'scene-a', trackIds: ['t1'] }] })
    ),
    getTrackList: jest.fn((): Promise<Ok> => Promise.resolve({ ok: true, data: [] })),
  };
}

const projectBinding = {
  getSceneTracks: async (): Promise<Array<{ id: string; engine_track_id: string }>> => [
    { id: '1', engine_track_id: 't1' },
  ],
  getTransitionTracks: async (): Promise<Array<{ id: string; engine_track_id: string }>> => [],
  getAllTransitionTrackEngineIds: async (): Promise<string[]> => [],
  getAllSceneTrackEngineIds: async (): Promise<string[]> => ['t1'],
  getCurrentProject: (): { activeSceneId: string | null; targetSceneId: string | null } => ({
    activeSceneId: 'scene-a',
    targetSceneId: null,
  }),
};

describe('PlaybackRuleEngine — one shared output', () => {
  let engine: PlaybackRuleEngine;
  let mock: ReturnType<typeof createMockEngine>;

  beforeEach(async () => {
    resetPlaybackRuleEngine();
    mock = createMockEngine();
    engine = getPlaybackRuleEngine();
    engine.initialize(
      mock as unknown as Parameters<PlaybackRuleEngine['initialize']>[0],
      projectBinding as unknown as Parameters<PlaybackRuleEngine['initialize']>[1]
    );
    await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: null });
    await engine.setActiveContent('loop-a', 'scene', 'scene-a');
    jest.clearAllMocks();
  });

  it('playing loop-a stops a playing loop-b via performanceDeckStopAndReset and mutes its bus', async () => {
    engine.syncPlayingState('loop-b', true);

    const result = await engine.prepareForPlayback('loop-a');

    expect(result.success).toBe(true);
    expect(result.stoppedDecks).toEqual(['loop-b']);
    expect(mock.performanceDeckStopAndReset).toHaveBeenCalledTimes(1);
    expect(mock.deckMute).toHaveBeenCalledWith('loop-b');
    expect(mock.deckUnmute).toHaveBeenCalledWith('loop-a');
    expect(engine.getAllDeckStates().get('loop-b')?.isPlaying).toBe(false);
  });

  it('playing loop-b stops a playing loop-a and mutes its bus', async () => {
    engine.syncPlayingState('loop-a', true);

    const result = await engine.prepareForPlayback('loop-b');

    expect(result.success).toBe(true);
    expect(result.stoppedDecks).toEqual(['loop-a']);
    expect(mock.deckStop).toHaveBeenCalledWith('loop-a');
    expect(mock.performanceDeckStopAndReset).not.toHaveBeenCalled();
    expect(mock.deckMute).toHaveBeenCalledWith('loop-a');
    expect(mock.deckUnmute).toHaveBeenCalledWith('loop-b');
    expect(engine.getAllDeckStates().get('loop-a')?.isPlaying).toBe(false);
  });

  it('mutes the idle deck bus even when nothing else is playing', async () => {
    const result = await engine.prepareForPlayback('loop-a');

    expect(result.stoppedDecks).toEqual([]);
    expect(mock.deckStop).not.toHaveBeenCalled();
    expect(mock.deckMute).toHaveBeenCalledWith('loop-b');
  });

  it('exposes no playback-mode API (the decks can never be made independent)', () => {
    const surface = engine as unknown as Record<string, unknown>;
    expect(surface.setPlaybackMode).toBeUndefined();
    expect(surface.getPlaybackMode).toBeUndefined();
    expect(surface.reconcileForSoloMode).toBeUndefined();
  });

  it("S-106: a deck start first lets the arrangement's bus FX changes reach the composition (the handoff hook)", async () => {
    const { registerBusFxHandoff } = await import('../arranger/bus-fx-handoff');
    const order: string[] = [];
    mock.deckUnmute.mockImplementation((): Promise<Ok> => {
      order.push('deckUnmute');
      return ok();
    });
    registerBusFxHandoff({
      beforeCompositionStart: async (): Promise<void> => {
        order.push('reconcile');
      },
      openOnArrangement: async (): Promise<boolean> => false,
      compositionEditorOpened: (): void => undefined,
    });
    try {
      const result = await engine.prepareForPlayback('loop-a');
      expect(result.success).toBe(true);
      expect(order[0]).toBe('reconcile');
      expect(order).toContain('deckUnmute');
    } finally {
      registerBusFxHandoff(null);
    }
  });
});
