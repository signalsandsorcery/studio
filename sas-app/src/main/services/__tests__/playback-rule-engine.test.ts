/**
 * PlaybackRuleEngine Tests
 *
 * Tests for the centralized playback rule engine that manages:
 * - Output-based deck mutual exclusivity
 * - Scene/transition mutual exclusivity per deck
 * - Solo/mute deck context gating
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  PlaybackRuleEngine,
  getPlaybackRuleEngine,
  resetPlaybackRuleEngine,
} from '../playback-rule-engine';

// Mock deck-operation-manager so initializeFromProject falls through to the local
// anyDeckPlaying fallback (the DeckOperationManager guard uses require() which
// would load the real module in unit tests and return an idle manager).
jest.mock('../deck-operation-manager', () => {
  throw new Error('DeckOperationManager not available in unit tests');
});
// Mock EngineClient
const createMockEngine = () => ({
  deckPlay: jest.fn().mockResolvedValue({ ok: true } as never),
  deckStop: jest.fn().mockResolvedValue({ ok: true } as never),
  deckStopAll: jest.fn().mockResolvedValue({ ok: true } as never),
  deckList: jest.fn().mockResolvedValue({
    ok: true,
    data: {
      decks: [
        { id: 'loop-a', trackIds: ['track-a1', 'track-a2', 'track-a3'] },
        { id: 'loop-b', trackIds: ['track-b1', 'track-b2'] },
      ],
      globalBPM: 120,
    },
  } as never),
  // getTrackList returns ALL engine tracks (for muting scene tracks when playing transition)
  getTrackList: jest.fn().mockResolvedValue({
    ok: true,
    data: [
      { id: 'track-a1', name: 'Lead Synth' },
      { id: 'track-a2', name: 'Bass Synth' },
      { id: 'track-a3', name: 'Pad Synth' },
      { id: 'track-b1', name: 'Loop B Track 1' },
      { id: 'track-b2', name: 'Loop B Track 2' },
    ],
  } as never),
  setTrackMute: jest.fn().mockResolvedValue({ ok: true } as never),
  setTrackSolo: jest.fn().mockResolvedValue({ ok: true } as never),
  clearAllSolos: jest.fn().mockResolvedValue({ ok: true } as never),
  // BUS ARCHITECTURE: Deck-level muting methods
  deckMute: jest.fn().mockResolvedValue({ ok: true } as never),
  deckUnmute: jest.fn().mockResolvedValue({ ok: true } as never),
  // BUS ARCHITECTURE: Scene-level muting methods
  // IMPORTANT: Scene names must match DB scene IDs for matching to work
  // The engine scene name IS the DB scene UUID
  getSceneList: jest.fn().mockResolvedValue({
    ok: true,
    data: [
      { id: 'scene-engine-a', name: 'scene-a', trackIds: ['track-a1', 'track-a2'] },
      { id: 'scene-engine-b', name: 'scene-b', trackIds: ['track-a3'] },
      { id: 'scene-engine-c', name: 'scene-c', trackIds: ['track-b1', 'track-b2'] },
      { id: 'transition-transition-ab', name: 'transition-transition-ab', trackIds: ['track-t1', 'track-t2'] },
    ],
  } as never),
  setSceneMute: jest.fn().mockResolvedValue({ ok: true } as never),
  activateScene: jest.fn().mockResolvedValue({ ok: true } as never),
  midiPanic: jest.fn().mockResolvedValue({ ok: true, data: { success: true, pluginsReset: 0 } } as never),
  performanceDeckStopAndReset: jest.fn().mockResolvedValue({ ok: true, data: { success: true } } as never),
  performanceDeckClearQueue: jest.fn().mockResolvedValue({ ok: true, data: { success: true, clearedSceneId: '' } } as never),
  performanceDeckGetState: jest.fn().mockResolvedValue({
    ok: true,
    data: { isPlaying: false, playPositionSeconds: 0, hasAudioLoaded: false },
  } as never),
});

// Mock ProjectBindingService
const mockGetSceneTracks = (sceneId: string): Promise<{ id: string; engine_track_id: string }[]> => {
  // Return different tracks for different scenes
  if (sceneId === 'scene-a') {
    return Promise.resolve([
      { id: '1', engine_track_id: 'track-a1' },
      { id: '2', engine_track_id: 'track-a2' },
    ]);
  } else if (sceneId === 'scene-b') {
    return Promise.resolve([
      { id: '3', engine_track_id: 'track-a3' },
    ]);
  } else if (sceneId === 'scene-c') {
    return Promise.resolve([
      { id: '4', engine_track_id: 'track-b1' },
      { id: '5', engine_track_id: 'track-b2' },
    ]);
  }
  return Promise.resolve([]);
};

// Mock getTransitionTracks for ProjectBindingService
const mockGetTransitionTracksFromDb = (transitionId: string): Promise<{ id: string; engine_track_id: string }[]> => {
  if (transitionId === 'transition-ab') {
    return Promise.resolve([
      { id: 't1', engine_track_id: 'track-t1' },
      { id: 't2', engine_track_id: 'track-t2' },
    ]);
  }
  return Promise.resolve([]);
};

// Mock getAllTransitionTrackEngineIds - returns engine track IDs for all transition tracks
const mockGetAllTransitionTrackEngineIds = (): Promise<string[]> => {
  // Return the transition track engine IDs (track-t1, track-t2)
  return Promise.resolve(['track-t1', 'track-t2']);
};

// Mock getAllSceneTrackEngineIds - returns engine track IDs for all scene tracks
const mockGetAllSceneTrackEngineIds = (): Promise<string[]> => {
  // Return all scene track engine IDs (scene-a: track-a1, track-a2; scene-b: track-a3, track-a4)
  return Promise.resolve(['track-a1', 'track-a2', 'track-a3', 'track-a4', 'track-b1', 'track-b2']);
};

const createMockProjectBindingService = () => ({
  getSceneTracks: jest.fn(mockGetSceneTracks),
  getTransitionTracks: jest.fn(mockGetTransitionTracksFromDb),
  getAllTransitionTrackEngineIds: jest.fn(mockGetAllTransitionTrackEngineIds),
  getAllSceneTrackEngineIds: jest.fn(mockGetAllSceneTrackEngineIds),
  getCurrentProject: jest.fn().mockReturnValue({
    activeSceneId: 'scene-a',
    targetSceneId: 'scene-c',
  }),
});

describe('PlaybackRuleEngine', () => {
  let engine: PlaybackRuleEngine;
  let mockEngineClient: ReturnType<typeof createMockEngine>;
  let mockProjectBindingService: ReturnType<typeof createMockProjectBindingService>;

  beforeEach(() => {
    // Reset singleton
    resetPlaybackRuleEngine();

    // Create fresh mocks
    mockEngineClient = createMockEngine();
    mockProjectBindingService = createMockProjectBindingService();

    // Get singleton and initialize
    engine = getPlaybackRuleEngine();
    engine.initialize(
      mockEngineClient as unknown as Parameters<typeof engine.initialize>[0],
      mockProjectBindingService as unknown as Parameters<typeof engine.initialize>[1]
    );
  });

  // ===========================================================================
  // Initialization Tests
  // ===========================================================================

  describe('Initialization', () => {
    it('initializes all decks to clean state (no active content)', async () => {
      // IMPORTANT: initializeFromProject does NOT restore playback state
      // to prevent audio bleed issues. All decks start clean.
      await engine.initializeFromProject({
        activeSceneId: 'scene-a',
        targetSceneId: 'scene-c',
      });

      const loopAContent = engine.getActiveContent('loop-a');
      const loopBContent = engine.getActiveContent('loop-b');

      // All decks should have NO active content (clean state)
      expect(loopAContent.type).toBe('none');
      expect(loopAContent.contentId).toBeNull();
      expect(loopBContent.type).toBe('none');
      expect(loopBContent.contentId).toBeNull();
    });

    it('initializes with null scenes when project has no active scenes', async () => {
      await engine.initializeFromProject({
        activeSceneId: null,
        targetSceneId: null,
      });

      const loopAContent = engine.getActiveContent('loop-a');
      const loopBContent = engine.getActiveContent('loop-b');

      expect(loopAContent.type).toBe('none');
      expect(loopBContent.type).toBe('none');
    });

    it('skips initialization when a deck operation is in progress (race condition fix)', async () => {
      // Set up active content
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');

      // Clear the setSceneMute mock calls from initialization and setActiveContent
      mockEngineClient.setSceneMute.mockClear();

      // Simulate the DeckOperationManager being in PREPARING state.
      // The initializeFromProject guard uses require('./deck-operation-manager')
      // which falls back to anyDeckPlaying check in unit tests. So we use
      // syncPlayingState to mark the deck as playing (the fallback path).
      engine.syncPlayingState('loop-a', true);

      // initializeFromProject should skip because a deck is playing
      await engine.initializeFromProject({
        activeSceneId: null,
        targetSceneId: null,
      });

      const setSceneMuteCalls = mockEngineClient.setSceneMute.mock.calls;

      // initializeFromProject should NOT have muted any scenes
      const muteAllScenesCalls = setSceneMuteCalls.filter(
        (call: unknown[]) => call[1] === true
      );

      expect(muteAllScenesCalls.length).toBe(0);

      // Clean up
      engine.syncPlayingState('loop-a', false);
    });
  });

  // ===========================================================================
  // Deck Exclusivity Tests (both decks share ONE stereo output)
  // ===========================================================================

  describe('Deck Exclusivity (one shared output)', () => {
    beforeEach(async () => {
      await engine.initializeFromProject({
        activeSceneId: 'scene-a',
        targetSceneId: 'scene-c',
      });
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.setActiveContent('loop-b', 'scene', 'scene-c');
    });

    it('DOES stop loop-b when playing loop-a (both decks share one output)', async () => {
      engine.syncPlayingState('loop-b', true);

      const result = await engine.playDeck('loop-a');

      expect(result.success).toBe(true);
      expect(result.stoppedDecks).toContain('loop-b');
      expect(mockEngineClient.performanceDeckStopAndReset).toHaveBeenCalled();
    });

    it('DOES stop loop-a when playing loop-b', async () => {
      engine.syncPlayingState('loop-a', true);

      const result = await engine.playDeck('loop-b');

      expect(result.success).toBe(true);
      expect(result.stoppedDecks).toContain('loop-a');
    });
  });

  // ===========================================================================
  // Scene/Transition Mutual Exclusivity Tests
  // ===========================================================================

  describe('Scene/Transition Mutual Exclusivity', () => {
    beforeEach(async () => {
      await engine.initializeFromProject({
        activeSceneId: 'scene-a',
        targetSceneId: 'scene-c',
      });
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.setActiveContent('loop-b', 'scene', 'scene-c');
    });

    it('prepareForPlayback applies bus-level deck muting for exclusivity', async () => {
      const result = await engine.prepareForPlayback('loop-a');

      expect(result.success).toBe(true);
      expect(mockEngineClient.deckUnmute).toHaveBeenCalledWith('loop-a');
      expect(mockEngineClient.activateScene).toHaveBeenCalled();
    });

    it('switching active content activates scenes when deck is playing', async () => {
      await engine.playDeck('loop-a');
      engine.syncPlayingState('loop-a', true);

      mockEngineClient.setSceneMute.mockClear();
      mockEngineClient.activateScene.mockClear();

      await engine.setActiveContent('loop-a', 'scene', 'scene-b');

      const sceneMuteCalls = mockEngineClient.setSceneMute.mock.calls.length;
      const activateSceneCalls = mockEngineClient.activateScene.mock.calls.length;
      expect(sceneMuteCalls + activateSceneCalls).toBeGreaterThan(0);
    });
  });

  // ===========================================================================
  // Scene Activation Tests
  // ===========================================================================

  describe('Scene Activation Behavior', () => {
    beforeEach(async () => {
      await engine.initializeFromProject({
        activeSceneId: 'scene-a',
        targetSceneId: 'scene-b',
      });
    });

    it('activateScene is NOT called when deck is not playing', async () => {
      expect(engine.getPlayingDeck()).toBeNull();
      mockEngineClient.activateScene.mockClear();

      await engine.setActiveContent('loop-a', 'scene', 'scene-a');

      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
    });

    it('activateScene is called when internal isPlaying is true', async () => {
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      await engine.setActiveContent('loop-a', 'scene', 'scene-b');

      expect(mockEngineClient.activateScene).toHaveBeenCalled();
    });

    it('consecutive scene switches (A->B->A) all call activateScene when deck is playing', async () => {
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      expect(mockEngineClient.activateScene).toHaveBeenCalled();
      const firstCallCount = mockEngineClient.activateScene.mock.calls.length;

      await engine.setActiveContent('loop-a', 'scene', 'scene-a');

      expect(mockEngineClient.activateScene.mock.calls.length).toBeGreaterThan(firstCallCount);
    });

    it('setActiveContent does NOT call activateScene when deck is not playing', async () => {
      const sceneA = 'scene-a';
      const sceneB = 'scene-b';

      expect(engine.getPlayingDeck()).toBeNull();
      mockEngineClient.activateScene.mockClear();

      await engine.setActiveContent('loop-a', 'scene', sceneA);

      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();

      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      await engine.setActiveContent('loop-a', 'scene', sceneB);

      expect(mockEngineClient.activateScene).toHaveBeenCalled();
    });

    it('loop-b does NOT call activateScene (baked loop deck)', async () => {
      mockEngineClient.activateScene.mockClear();

      await engine.setActiveContent('loop-b', 'scene', '1030');

      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
    });

    it('loop-a DOES call activateScene when playing (live-scene deck)', async () => {
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      await engine.setActiveContent('loop-a', 'scene', 'scene-a');

      expect(mockEngineClient.activateScene).toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // Solo/Mute Passthrough Tests
  // ===========================================================================

  describe('Solo/Mute Passthrough', () => {
    beforeEach(async () => {
      await engine.initializeFromProject({
        activeSceneId: 'scene-a',
        targetSceneId: 'scene-c',
      });
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.setActiveContent('loop-b', 'scene', 'scene-c');
    });

    it('allows mute on any track (passthrough)', async () => {
      const result = await engine.setTrackMute('track-a1', true);
      expect(result.success).toBe(true);
      expect(result.blocked).toBeFalsy();
    });

    it('allows mute on track not in active content (passthrough)', async () => {
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      const result = await engine.setTrackMute('track-b1', true);
      expect(result.success).toBe(true);
      expect(result.blocked).toBeFalsy();
    });

    it('allows solo on any track (passthrough)', async () => {
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      const result = await engine.setTrackSolo('track-a3', true);
      expect(result.success).toBe(true);
      expect(result.blocked).toBeFalsy();
    });

    it('allows mute with any deckContext (passthrough)', async () => {
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      const result = await engine.setTrackMute('track-a1', true, 'loop-b');
      expect(result.success).toBe(true);
      expect(result.blocked).toBeFalsy();
    });

    it('allows mute even when no deck is playing (passthrough)', async () => {
      const result = await engine.setTrackMute('track-a1', true, 'loop-a');
      expect(result.success).toBe(true);
      expect(result.blocked).toBeFalsy();
    });

    it('allows solo/mute on loop-b tracks independently of loop-a state', async () => {
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);
      await engine.prepareForPlayback('loop-b');
      engine.syncPlayingState('loop-b', true);

      const result = await engine.setTrackSolo('track-b1', true);
      expect(result.success).toBe(true);
      expect(result.blocked).toBeFalsy();
    });

    it('allows any track solo even when not in active content (passthrough)', async () => {
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      const result = await engine.setTrackSolo('track-b1', true);
      expect(result.success).toBe(true);
      expect(result.blocked).toBeFalsy();
    });
  });

  // ===========================================================================
  // Query Methods Tests
  // ===========================================================================

  describe('Query Methods', () => {
    beforeEach(async () => {
      await engine.initializeFromProject({
        activeSceneId: 'scene-a',
        targetSceneId: 'scene-c',
      });
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.setActiveContent('loop-b', 'scene', 'scene-c');
    });

    it('S-591C: isTrackInActiveContent finds no track even on the playing deck (a scene has no DB track ids, D-672)', async () => {
      engine.syncPlayingState('loop-a', true);
      await engine.prepareForPlayback('loop-a');

      const { inActive, deckId } = engine.isTrackInActiveContent('track-a1');
      expect(inActive).toBe(false);
      expect(deckId).toBeNull();
      expect(mockProjectBindingService.getSceneTracks).not.toHaveBeenCalled();
    });

    it('isTrackInActiveContent returns false for non-playing deck', async () => {
      const { inActive, deckId } = engine.isTrackInActiveContent('track-a1');
      expect(inActive).toBe(false);
      expect(deckId).toBeNull();
    });

    it('getPlayingDeck returns the currently playing deck', async () => {
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);
      expect(engine.getPlayingDeck()).toBe('loop-a');
    });

    it('getPlayingDeck returns null when no deck is playing', () => {
      expect(engine.getPlayingDeck()).toBeNull();
    });

    it('S-591C: getDeckForTrack finds no deck (the active content carries no DB track ids, D-672)', async () => {
      expect(engine.getDeckForTrack('track-a1')).toBeNull();
      expect(engine.getDeckForTrack('track-b1')).toBeNull();
      expect(engine.getDeckForTrack('unknown-track')).toBeNull();
    });
  });

  // ===========================================================================
  // Scene Matching by Name (UUID) Tests
  // ===========================================================================

  describe('Scene Matching by Name (UUID)', () => {
    it('matches scene by name (UUID) instead of track IDs', async () => {
      mockEngineClient.getSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: 'engine-scene-1045', name: 'scene-a', trackIds: ['track-new-1', 'track-new-2'] },
          { id: 'engine-scene-1019', name: 'scene-b', trackIds: ['track-new-3'] },
        ],
      } as never);

      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: null });
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockEngineClient.activateScene.mockClear();

      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('engine-scene-1045');
    });

    it('activates correct scene even when track IDs are stale (post-reload scenario)', async () => {
      mockEngineClient.getSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: 'engine-scene-1045', name: 'scene-a', trackIds: ['track-completely-different-1', 'track-completely-different-2'] },
          { id: 'engine-scene-1019', name: 'scene-b', trackIds: ['track-completely-different-3'] },
        ],
      } as never);

      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: null });
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockEngineClient.activateScene.mockClear();

      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('engine-scene-1045');
    });

    it('switches to second scene by name when changing active content', async () => {
      mockEngineClient.getSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: 'engine-scene-1045', name: 'scene-a', trackIds: ['track-1'] },
          { id: 'engine-scene-1019', name: 'scene-b', trackIds: ['track-2'] },
        ],
      } as never);

      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: null });
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      await engine.setActiveContent('loop-a', 'scene', 'scene-b');

      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('engine-scene-1019');
    });

    it('logs available scenes when scene not found', async () => {
      const consoleSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const consoleLogSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

      mockEngineClient.getSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: 'engine-scene-1045', name: 'scene-a', trackIds: [] },
          { id: 'engine-scene-1019', name: 'scene-b', trackIds: [] },
        ],
      } as never);

      await engine.setActiveContent('loop-a', 'scene', 'non-existent-scene');
      engine.syncPlayingState('loop-a', true);
      await engine.prepareForPlayback('loop-a');

      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('Could not find engine scene for contentId non-existent-scene')
      );

      consoleSpy.mockRestore();
      consoleLogSpy.mockRestore();
    });

    it('handles scene list with no matching scene gracefully', async () => {
      mockEngineClient.getSceneList.mockResolvedValue({
        ok: true,
        data: [{ id: 'engine-scene-other', name: 'completely-different-scene', trackIds: [] }],
      } as never);

      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: null });

      const result = await engine.prepareForPlayback('loop-a');
      expect(result.success).toBe(true);
      expect(mockEngineClient.activateScene).not.toHaveBeenCalledWith('engine-scene-1045');
    });

    it('handles empty scene list gracefully', async () => {
      mockEngineClient.getSceneList.mockResolvedValue({ ok: true, data: [] } as never);

      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: null });

      const result = await engine.prepareForPlayback('loop-a');
      expect(result.success).toBe(true);
      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // Scene Muting on Stop Tests
  // ===========================================================================

  describe('Scene Muting on Stop', () => {
    beforeEach(async () => {
      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: 'scene-c' });
    });

    it('stopDeck mutes scene content when stopping loop-a with scene', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.setSceneMute.mockClear();

      const result = await engine.stopDeck('loop-a');
      expect(result.success).toBe(true);
      expect(mockEngineClient.setSceneMute).toHaveBeenCalledWith('scene-a', true);
    });

    it('stopDeck does not call setSceneMute when no active content', async () => {
      engine.clearActiveContent('loop-a');
      mockEngineClient.setSceneMute.mockClear();

      const result = await engine.stopDeck('loop-a');
      expect(result.success).toBe(true);
      expect(mockEngineClient.setSceneMute).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // Queue Clearing on Stop (R10.4)
  //
  // Stop is a clean reset. A pending queued scene/transition on loop-b must be
  // cleared so that restarting playback begins from item 1, not from a stale
  // queue entry left over from the prior sequence run.
  //
  // Regression: prior to this rule, "stop sequence then play individual transition"
  // could fire the queued first scene at the next bar boundary instead of the
  // clicked transition.
  // ===========================================================================

  describe('Queue Clearing on Stop (R10.4)', () => {
    beforeEach(async () => {
      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: 'scene-c' });
    });

    it('stopDeck("loop-b") clears the loop-b queue', async () => {
      await engine.setActiveContent('loop-b', 'scene', 'scene-c');
      engine.syncPlayingState('loop-b', true);
      mockEngineClient.performanceDeckClearQueue.mockClear();

      const result = await engine.stopDeck('loop-b');
      expect(result.success).toBe(true);
      expect(mockEngineClient.performanceDeckClearQueue).toHaveBeenCalledTimes(1);
    });

    it('stopDeck("loop-a") does NOT call performanceDeckClearQueue (loop-a has no queue)', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.performanceDeckClearQueue.mockClear();

      const result = await engine.stopDeck('loop-a');
      expect(result.success).toBe(true);
      expect(mockEngineClient.performanceDeckClearQueue).not.toHaveBeenCalled();
    });

    it('stopAllDecks clears the loop-b queue', async () => {
      await engine.setActiveContent('loop-b', 'scene', 'scene-c');
      engine.syncPlayingState('loop-b', true);
      mockEngineClient.performanceDeckClearQueue.mockClear();

      const result = await engine.stopAllDecks();
      expect(result.success).toBe(true);
      expect(mockEngineClient.performanceDeckClearQueue).toHaveBeenCalledTimes(1);
    });

    it('stopDeck("loop-b") clears queue even when no active content', async () => {
      // Defensive: queue may exist independently of TS-tracked active content
      // (e.g. queue set via direct IPC call, or active content cleared mid-flight).
      engine.clearActiveContent('loop-b');
      mockEngineClient.performanceDeckClearQueue.mockClear();

      const result = await engine.stopDeck('loop-b');
      expect(result.success).toBe(true);
      expect(mockEngineClient.performanceDeckClearQueue).toHaveBeenCalledTimes(1);
    });
  });

  // ===========================================================================
  // Concurrent setActiveContent — Supersession + Serialization (R5.4 / R5.5)
  //
  // When the user clicks rapidly between scenes, two setActiveContent() calls
  // can be in flight at once. The version counter ensures only the LATEST call
  // wins; the loser silently aborts before mutating state or hitting the engine.
  // The per-deck activation lock additionally serializes engine calls so that
  // activateScene() never overlaps with itself for the same deck.
  // ===========================================================================

  describe('Concurrent setActiveContent (R5.4 / R5.5)', () => {
    beforeEach(async () => {
      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: 'scene-c' });
    });

    it('only the latest setActiveContent wins when two are fired without awaiting (R5.5)', async () => {
      engine.syncPlayingState('loop-a', true);

      const promiseA = engine.setActiveContent('loop-a', 'scene', 'scene-a');
      const promiseB = engine.setActiveContent('loop-a', 'scene', 'scene-b');

      await Promise.all([promiseA, promiseB]);

      expect(engine.getActiveContent('loop-a').contentId).toBe('scene-b');
    });

    it('superseded setActiveContent does NOT call engine.activateScene for the loser (R5.5)', async () => {
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      const promiseA = engine.setActiveContent('loop-a', 'scene', 'scene-a');
      const promiseB = engine.setActiveContent('loop-a', 'scene', 'scene-b');
      await Promise.all([promiseA, promiseB]);

      const activatedIds = mockEngineClient.activateScene.mock.calls.map(
        (c: unknown[]) => c[0]
      );
      // scene-b → engine 'scene-engine-b' should be activated
      expect(activatedIds).toContain('scene-engine-b');
      // scene-a → engine 'scene-engine-a' should NOT be activated (superseded)
      expect(activatedIds).not.toContain('scene-engine-a');
    });

    it('superseded setActiveContent resolves cleanly without throwing (R5.5)', async () => {
      engine.syncPlayingState('loop-a', true);

      const promiseA = engine.setActiveContent('loop-a', 'scene', 'scene-a');
      const promiseB = engine.setActiveContent('loop-a', 'scene', 'scene-b');

      // Neither promise should reject — supersession is silent.
      await expect(Promise.all([promiseA, promiseB])).resolves.toBeDefined();
    });

    it('three rapid setActiveContent calls — only the last survives (R5.5)', async () => {
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      // A → B → A — should activate A's engine scene only, since A is the latest.
      const p1 = engine.setActiveContent('loop-a', 'scene', 'scene-a');
      const p2 = engine.setActiveContent('loop-a', 'scene', 'scene-b');
      const p3 = engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await Promise.all([p1, p2, p3]);

      expect(engine.getActiveContent('loop-a').contentId).toBe('scene-a');
      const activatedIds = mockEngineClient.activateScene.mock.calls.map(
        (c: unknown[]) => c[0]
      );
      // Final state — A's engine scene activated. The intermediate B activation
      // must NOT have happened because B was superseded by the third A call.
      expect(activatedIds).toContain('scene-engine-a');
      expect(activatedIds).not.toContain('scene-engine-b');
    });

    it('setActiveContent on different decks runs independently (R5.4)', async () => {
      engine.syncPlayingState('loop-a', true);
      engine.syncPlayingState('loop-b', true);

      // Concurrent calls on different decks share no version counter or lock.
      // Both should land — neither supersedes the other.
      await Promise.all([
        engine.setActiveContent('loop-a', 'scene', 'scene-a'),
        engine.setActiveContent('loop-b', 'scene', 'scene-c'),
      ]);

      expect(engine.getActiveContent('loop-a').contentId).toBe('scene-a');
      expect(engine.getActiveContent('loop-b').contentId).toBe('scene-c');
    });

    it('does not call activateScene for non-playing deck even on rapid switches (R8.1)', async () => {
      // Deck NOT playing — supersession should still happen, but activateScene
      // should not be called at all (deferred to prepareForPlayback).
      mockEngineClient.activateScene.mockClear();

      const promiseA = engine.setActiveContent('loop-a', 'scene', 'scene-a');
      const promiseB = engine.setActiveContent('loop-a', 'scene', 'scene-b');
      await Promise.all([promiseA, promiseB]);

      expect(engine.getActiveContent('loop-a').contentId).toBe('scene-b');
      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // PLAYBACK STATE INVARIANTS
  // ===========================================================================

  describe('Playback State Invariants', () => {
    let sceneMuteTracker: Map<string, boolean>;

    beforeEach(async () => {
      sceneMuteTracker = new Map();

      mockEngineClient.setSceneMute.mockImplementation(((sceneId: string, muted: boolean) => {
        sceneMuteTracker.set(sceneId, muted);
        return Promise.resolve({ ok: true });
      }) as unknown as jest.Mock);

      mockEngineClient.activateScene.mockImplementation(((sceneId: string) => {
        const scenes = ['scene-engine-a', 'scene-engine-b', 'scene-engine-c'];
        for (const s of scenes) {
          sceneMuteTracker.set(s, s !== sceneId);
        }
        return Promise.resolve({ ok: true });
      }) as unknown as jest.Mock);

      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: 'scene-c' });
    });

    describe('Invariant 1: Clean Start', () => {
      it('initializeFromProject mutes ALL scenes', async () => {
        expect(mockEngineClient.setSceneMute).toHaveBeenCalled();

        const muteCalls = mockEngineClient.setSceneMute.mock.calls;
        const mutedSceneIds = muteCalls
          .filter((call: unknown[]) => call[1] === true)
          .map((call: unknown[]) => call[0]);

        expect(mutedSceneIds.length).toBeGreaterThan(0);

        muteCalls.forEach((call: unknown[]) => {
          expect(call[1]).toBe(true);
        });
      });

      it('no scene is unmuted after initializeFromProject', async () => {
        for (const [, isMuted] of sceneMuteTracker) {
          expect(isMuted).toBe(true);
        }
      });
    });

    describe('Invariant 2: Before Play - Only Target Unmuted', () => {
      it('prepareForPlayback unmutes ONLY the target scene', async () => {
        sceneMuteTracker.clear();
        mockEngineClient.activateScene.mockClear();

        await engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await engine.prepareForPlayback('loop-a');

        expect(mockEngineClient.activateScene).toHaveBeenCalled();
        expect(sceneMuteTracker.get('scene-engine-a')).toBe(false);
        expect(sceneMuteTracker.get('scene-engine-b')).toBe(true);
        expect(sceneMuteTracker.get('scene-engine-c')).toBe(true);
      });

      it('playing loop-b does NOT unmute any CUE deck scenes', async () => {
        sceneMuteTracker.clear();
        mockEngineClient.activateScene.mockClear();
        mockEngineClient.setSceneMute.mockClear();

        await engine.setActiveContent('loop-b', 'scene', '1030');
        await engine.prepareForPlayback('loop-b');
        engine.syncPlayingState('loop-b', true);

        expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
      });
    });

    describe('Invariant 3: one shared output — loop-a bus-mutes loop-b', () => {
      it('playing loop-a DOES mute the loop-b bus', async () => {
        engine.syncPlayingState('loop-b', true);
        await engine.setActiveContent('loop-b', 'scene', 'scene-c');

        sceneMuteTracker.clear();
        mockEngineClient.deckMute.mockClear();

        await engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await engine.prepareForPlayback('loop-a');

        expect(mockEngineClient.deckMute).toHaveBeenCalledWith('loop-b');
      });
    });

    describe('Invariant 4: the decks stop each other (symmetric)', () => {
      it('playing loop-b DOES call deckStop on loop-a', async () => {
        engine.syncPlayingState('loop-a', true);
        await engine.setActiveContent('loop-a', 'scene', 'scene-a');

        mockEngineClient.deckMute.mockClear();
        mockEngineClient.deckStop.mockClear();

        await engine.setActiveContent('loop-b', 'scene', 'scene-c');
        await engine.prepareForPlayback('loop-b');

        expect(mockEngineClient.deckStop).toHaveBeenCalledWith('loop-a');
      });

      it('playing loop-a DOES stop and bus-mute loop-b', async () => {
        engine.syncPlayingState('loop-b', true);
        await engine.setActiveContent('loop-b', 'scene', 'scene-c');

        mockEngineClient.deckMute.mockClear();
        mockEngineClient.deckStop.mockClear();

        await engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await engine.prepareForPlayback('loop-a');

        expect(mockEngineClient.deckMute).toHaveBeenCalledWith('loop-b');
        expect(mockEngineClient.performanceDeckStopAndReset).toHaveBeenCalled();
      });
    });

    describe('Invariant 5: Scene Switching Only Unmutes When Playing', () => {
      it('setActiveContent does NOT call activateScene when deck is stopped', async () => {
        expect(engine.getPlayingDeck()).toBeNull();
        mockEngineClient.activateScene.mockClear();
        mockEngineClient.setSceneMute.mockClear();

        await engine.setActiveContent('loop-a', 'scene', 'scene-b');

        expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
        expect(mockEngineClient.setSceneMute).not.toHaveBeenCalled();
      });

      it('setActiveContent calls activateScene when deck IS playing', async () => {
        await engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await engine.prepareForPlayback('loop-a');
        engine.syncPlayingState('loop-a', true);

        mockEngineClient.activateScene.mockClear();

        await engine.setActiveContent('loop-a', 'scene', 'scene-b');

        expect(mockEngineClient.activateScene).toHaveBeenCalled();
      });

      it('the actual mute state is correct after scene switch while playing', async () => {
        await engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await engine.prepareForPlayback('loop-a');
        engine.syncPlayingState('loop-a', true);

        expect(sceneMuteTracker.get('scene-engine-a')).toBe(false);

        await engine.setActiveContent('loop-a', 'scene', 'scene-b');

        expect(sceneMuteTracker.get('scene-engine-b')).toBe(false);
        expect(sceneMuteTracker.get('scene-engine-a')).toBe(true);
      });
    });

    describe('Critical Bug Prevention: Audio Bleed', () => {
      it('pressing play on loop-b does NOT cause audio on channels 1-2', async () => {
        sceneMuteTracker.clear();
        mockEngineClient.activateScene.mockClear();
        mockEngineClient.setSceneMute.mockClear();
        mockEngineClient.deckUnmute.mockClear();

        await engine.setActiveContent('loop-b', 'scene', '1030');
        await engine.prepareForPlayback('loop-b');
        engine.syncPlayingState('loop-b', true);

        expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
        expect(mockEngineClient.deckUnmute).not.toHaveBeenCalledWith('loop-a');
      });

      it('consecutive scene switches A->B->A while stopped do NOT unmute scenes', async () => {
        expect(engine.getPlayingDeck()).toBeNull();

        mockEngineClient.activateScene.mockClear();
        mockEngineClient.setSceneMute.mockClear();

        await engine.setActiveContent('loop-a', 'scene', 'scene-a');
        await engine.setActiveContent('loop-a', 'scene', 'scene-b');
        await engine.setActiveContent('loop-a', 'scene', 'scene-a');

        expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
        const unmuteCalls = mockEngineClient.setSceneMute.mock.calls.filter(
          (call: unknown[]) => call[1] === false
        );
        expect(unmuteCalls.length).toBe(0);
      });
    });
  });

  // ===========================================================================
  // Deck exclusivity — every deck stops every other deck (one shared output)
  // ===========================================================================

  describe('Deck Exclusivity (both directions)', () => {
    beforeEach(async () => {
      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: 'scene-c' });
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.setActiveContent('loop-b', 'scene', 'scene-c');
    });

    it('loop-b stops loop-a', async () => {
      engine.syncPlayingState('loop-a', true);
      const result = await engine.prepareForPlayback('loop-b');
      expect(result.success).toBe(true);
      expect(result.stoppedDecks).toContain('loop-a');
      expect(mockEngineClient.deckStop).toHaveBeenCalledWith('loop-a');
      expect(mockEngineClient.deckMute).toHaveBeenCalledWith('loop-a');
    });

    it('loop-a stops loop-b', async () => {
      engine.syncPlayingState('loop-b', true);
      const result = await engine.prepareForPlayback('loop-a');
      expect(result.success).toBe(true);
      expect(result.stoppedDecks).toContain('loop-b');
      expect(mockEngineClient.deckStop).toHaveBeenCalledWith('loop-b');
      expect(mockEngineClient.deckMute).toHaveBeenCalledWith('loop-b');
    });

    it('all decks stop each other', async () => {
      engine.syncPlayingState('loop-a', true);
      engine.syncPlayingState('loop-b', true);
      const result = await engine.prepareForPlayback('loop-a');
      expect(result.success).toBe(true);
      expect(result.stoppedDecks).toContain('loop-b');
      expect(result.stoppedDecks).not.toContain('loop-a');
    });

    it('unmutes only the playing deck', async () => {
      mockEngineClient.deckUnmute.mockClear();
      mockEngineClient.deckMute.mockClear();
      await engine.prepareForPlayback('loop-a');
      expect(mockEngineClient.deckUnmute).toHaveBeenCalledWith('loop-a');
      expect(mockEngineClient.deckMute).toHaveBeenCalledWith('loop-b');
    });
  });

  // ===========================================================================
  // Edge Cases
  // ===========================================================================

  describe('Edge Cases', () => {
    it('handles no active content gracefully when preparing for playback', async () => {
      const result = await engine.prepareForPlayback('loop-a');
      expect(result.success).toBe(true);
    });

    it('continues with playback prep even if deckStop fails', async () => {
      engine.syncPlayingState('loop-a', true);
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockEngineClient.deckStop.mockResolvedValueOnce({ ok: false, error: 'Engine error' } as never);

      const result = await engine.prepareForPlayback('loop-b');
      expect(result.success).toBe(true);
      expect(mockEngineClient.deckStop).toHaveBeenCalledWith('loop-a');
    });

    it('stopAllDecks clears all playing states', async () => {
      engine.syncPlayingState('loop-a', true);
      engine.syncPlayingState('loop-b', true);
      await engine.stopAllDecks();
      expect(engine.getPlayingDeck()).toBeNull();
    });
  });

  // ===========================================================================
  // Singleton Tests
  // ===========================================================================

  describe('Singleton', () => {
    it('getPlaybackRuleEngine returns same instance', () => {
      const instance1 = getPlaybackRuleEngine();
      const instance2 = getPlaybackRuleEngine();
      expect(instance1).toBe(instance2);
    });

    it('resetPlaybackRuleEngine creates new instance', () => {
      const instance1 = getPlaybackRuleEngine();
      resetPlaybackRuleEngine();
      const instance2 = getPlaybackRuleEngine();
      expect(instance1).not.toBe(instance2);
    });
  });

  // ===========================================================================
  // syncPlayingState allows initializeFromProject when deck is stopped
  // ===========================================================================

  describe('syncPlayingState allows initializeFromProject when stopped', () => {
    it('after prepareForPlayback + syncPlayingState(false), initializeFromProject runs', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', false);

      mockEngineClient.setSceneMute.mockClear();
      await engine.initializeFromProject({ activeSceneId: null, targetSceneId: null });
      expect(mockEngineClient.setSceneMute).toHaveBeenCalled();
    });

    it('after play-stop cycle, initializeFromProject mutes scenes', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', false);

      mockEngineClient.setSceneMute.mockClear();
      await engine.initializeFromProject({ activeSceneId: 'scene-b', targetSceneId: null });
      expect(mockEngineClient.setSceneMute).toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // Fix #2: Content versioning prevents stale setActiveContent results
  // ===========================================================================

  describe('Content Version Counter (Fix #2)', () => {
    it('rapid setActiveContent calls only apply the latest', async () => {
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      const originalGetSceneTracks = mockProjectBindingService.getSceneTracks;
      let resolveFirstCall: ((value: { id: string; engine_track_id: string }[]) => void) | null = null;

      mockProjectBindingService.getSceneTracks.mockImplementationOnce(
        () => new Promise<{ id: string; engine_track_id: string }[]>(resolve => {
          resolveFirstCall = resolve;
        })
      );

      const firstPromise = engine.setActiveContent('loop-a', 'scene', 'scene-a');
      const secondPromise = engine.setActiveContent('loop-a', 'scene', 'scene-b');

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const resolver = resolveFirstCall as any;
      if (resolver) {
        resolver([
          { id: '1', engine_track_id: 'track-a1' },
          { id: '2', engine_track_id: 'track-a2' },
        ]);
      }

      await Promise.all([firstPromise, secondPromise]);

      const activeContent = engine.getActiveContent('loop-a');
      expect(activeContent.contentId).toBe('scene-b');

      mockProjectBindingService.getSceneTracks.mockImplementation(originalGetSceneTracks);
    });

    it('single setActiveContent call proceeds normally', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      const activeContent = engine.getActiveContent('loop-a');
      expect(activeContent.contentId).toBe('scene-a');
      expect(activeContent.type).toBe('scene');
    });
  });

  // ===========================================================================
  // Scene List Caching Tests
  // ===========================================================================

  describe('Scene list caching optimization', () => {
    it('calls getSceneList only once per prepareForPlayback invocation (scene on cue deck)', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockEngineClient.getSceneList.mockClear();
      await engine.prepareForPlayback('loop-a');
      expect(mockEngineClient.getSceneList).toHaveBeenCalledTimes(1);
    });

    it('calls getSceneList only once per setActiveContent when deck is playing', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.getSceneList.mockClear();
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      expect(mockEngineClient.getSceneList).toHaveBeenCalledTimes(1);
    });

    it('numeric scene ID lookup uses engine scene id, not name', async () => {
      mockEngineClient.getSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: '42', name: 'scene-a', trackIds: ['track-a1'] },
          { id: 'scene-engine-b', name: 'scene-b', trackIds: ['track-a3'] },
        ],
      } as never);

      await engine.setActiveContent('loop-a', 'scene', '42');
      mockEngineClient.getSceneList.mockClear();
      mockEngineClient.activateScene.mockClear();
      await engine.prepareForPlayback('loop-a');
      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('42');
    });

    it('scene not found does not crash and activateScene is not called', async () => {
      mockEngineClient.getSceneList.mockResolvedValue({
        ok: true,
        data: [{ id: 'engine-1', name: 'scene-a', trackIds: [] }],
      } as never);

      await engine.setActiveContent('loop-a', 'scene', 'non-existent-id');
      mockEngineClient.activateScene.mockClear();
      const result = await engine.prepareForPlayback('loop-a');
      expect(result.success).toBe(true);
      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
    });

    it('getSceneList failure does not crash and activateScene is not called', async () => {
      mockEngineClient.getSceneList.mockResolvedValue({ ok: false, error: 'Engine disconnected' } as never);

      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockEngineClient.activateScene.mockClear();
      const result = await engine.prepareForPlayback('loop-a');
      expect(result.success).toBe(true);
      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // Solo Clearing on Scene/Transition Switch
  // ===========================================================================

  describe('Solo clearing across scene/transition switches', () => {
    function mockSoloedTracks(soloedIds: string[]): void {
      mockEngineClient.getTrackList.mockResolvedValue({
        ok: true,
        data: [
          { id: 'track-a1', name: 'Lead Synth', solo: soloedIds.includes('track-a1') },
          { id: 'track-a2', name: 'Bass Synth', solo: soloedIds.includes('track-a2') },
          { id: 'track-a3', name: 'Pad Synth', solo: soloedIds.includes('track-a3') },
          { id: 'track-b1', name: 'Loop B Track 1', solo: soloedIds.includes('track-b1') },
          { id: 'track-b2', name: 'Loop B Track 2', solo: soloedIds.includes('track-b2') },
        ],
      } as never);
    }

    it('clears all solos when switching scenes via prepareForPlayback on loop-a', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockSoloedTracks(['track-a1']);
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      await engine.prepareForPlayback('loop-a');
      expect(mockEngineClient.clearAllSolos).toHaveBeenCalledWith('');
    });

    it('calls clearAllSolos when switching scenes even with no soloed tracks', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockSoloedTracks([]);
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      await engine.prepareForPlayback('loop-a');
      expect(mockEngineClient.clearAllSolos).toHaveBeenCalledWith('');
    });

    it('clears all solos when switching scenes (handles multiple soloed tracks)', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockSoloedTracks(['track-a1', 'track-a2']);
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      await engine.prepareForPlayback('loop-a');
      expect(mockEngineClient.clearAllSolos).toHaveBeenCalledWith('');
    });

    it('clears all solos when switching scenes while loop-a is playing', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      mockEngineClient.clearAllSolos.mockClear();
      mockSoloedTracks(['track-a1']);

      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      expect(mockEngineClient.clearAllSolos).toHaveBeenCalledWith('');
    });

    it('preserves soloed tracks when stopping loop-a (same scene replay)', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      mockEngineClient.clearAllSolos.mockClear();
      mockSoloedTracks(['track-a2']);
      await engine.stopDeck('loop-a');
      expect(mockEngineClient.clearAllSolos).not.toHaveBeenCalled();
    });

    it('preserves soloed tracks when stopping all decks', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      mockEngineClient.clearAllSolos.mockClear();
      mockSoloedTracks(['track-a1', 'track-b1']);
      await engine.stopAllDecks();
      expect(mockEngineClient.clearAllSolos).not.toHaveBeenCalled();
    });

    it('full workflow: solo in scene-a, stop, switch to scene-b, play clears solos', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      mockEngineClient.clearAllSolos.mockClear();
      mockSoloedTracks(['track-a1']);
      await engine.stopDeck('loop-a');
      expect(mockEngineClient.clearAllSolos).not.toHaveBeenCalled();

      mockEngineClient.clearAllSolos.mockClear();
      mockSoloedTracks(['track-a1']);
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      await engine.prepareForPlayback('loop-a');
      expect(mockEngineClient.clearAllSolos).toHaveBeenCalledWith('');
      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('scene-engine-b');
    });

    it('full workflow: solo in loop-b scene, stop, switch scene, play clears solos', async () => {
      await engine.setActiveContent('loop-b', 'scene', 'scene-c');
      await engine.prepareForPlayback('loop-b');
      engine.syncPlayingState('loop-b', true);

      mockEngineClient.clearAllSolos.mockClear();
      mockSoloedTracks(['track-b1']);
      await engine.stopDeck('loop-b');
      expect(mockEngineClient.clearAllSolos).not.toHaveBeenCalled();

      mockEngineClient.clearAllSolos.mockClear();
      mockSoloedTracks(['track-b1']);
      await engine.setActiveContent('loop-b', 'scene', '1030');
      await engine.prepareForPlayback('loop-b');
      expect(mockEngineClient.clearAllSolos).toHaveBeenCalledWith('');
    });

    it('preserves solos when replaying the same scene (stop -> play)', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      await engine.stopDeck('loop-a');
      engine.syncPlayingState('loop-a', false);

      mockEngineClient.clearAllSolos.mockClear();
      mockSoloedTracks(['track-a1']);
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      expect(mockEngineClient.clearAllSolos).not.toHaveBeenCalled();
    });

  });

  // ===========================================================================
  // SimpleLoopPlayer (loop-b) stop method correctness
  // ===========================================================================
  describe('SimpleLoopPlayer stop correctness', () => {
    describe('prepareForPlayback', () => {
      it('calls performanceDeckStopAndReset when stopping loop-b for deck exclusivity', async () => {
        engine.syncPlayingState('loop-b', true);
        await engine.prepareForPlayback('loop-a');
        expect(mockEngineClient.deckStop).toHaveBeenCalledWith('loop-b');
        expect(mockEngineClient.performanceDeckStopAndReset).toHaveBeenCalled();
      });

      it('does NOT call performanceDeckStopAndReset when stopping non-loop-b decks', async () => {
        engine.syncPlayingState('loop-a', true);
        await engine.prepareForPlayback('loop-b');
        expect(mockEngineClient.deckStop).toHaveBeenCalledWith('loop-a');
        expect(mockEngineClient.performanceDeckStopAndReset).not.toHaveBeenCalled();
      });
    });

    describe('stopDeck uses correct stop method', () => {
      it('stopDeck(loop-b) calls performanceDeckStopAndReset instead of deckStop', async () => {
        engine.syncPlayingState('loop-b', true);
        await engine.stopDeck('loop-b');
        expect(mockEngineClient.performanceDeckStopAndReset).toHaveBeenCalled();
        expect(mockEngineClient.deckStop).not.toHaveBeenCalledWith('loop-b');
      });

      it('stopDeck(loop-a) calls deckStop not performanceDeckStopAndReset', async () => {
        engine.syncPlayingState('loop-a', true);
        await engine.stopDeck('loop-a');
        expect(mockEngineClient.deckStop).toHaveBeenCalledWith('loop-a');
        expect(mockEngineClient.performanceDeckStopAndReset).not.toHaveBeenCalled();
      });
    });

    describe('stopAllDecks stops SimpleLoopPlayer', () => {
      it('calls performanceDeckStopAndReset in addition to deckStopAll', async () => {
        engine.syncPlayingState('loop-a', true);
        engine.syncPlayingState('loop-b', true);
        await engine.stopAllDecks();
        expect(mockEngineClient.performanceDeckStopAndReset).toHaveBeenCalled();
        expect(mockEngineClient.deckStopAll).toHaveBeenCalled();
      });
    });
  });

  // ===========================================================================
  // Stuck Flag Timeout Tests
  // ===========================================================================

  describe('initializeFromProject guard via deck playing state', () => {
    it('initializeFromProject skips when deck is marked as playing', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      // initializeFromProject should skip because a deck is playing
      mockEngineClient.setSceneMute.mockClear();
      await engine.initializeFromProject({
        activeSceneId: null,
        targetSceneId: null,
      });

      // Should NOT have muted scenes (initialization was skipped)
      expect(mockEngineClient.setSceneMute).not.toHaveBeenCalled();

      // Clean up
      engine.syncPlayingState('loop-a', false);
    });

    it('initializeFromProject runs after deck stops', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);
      engine.syncPlayingState('loop-a', false);

      // Now initializeFromProject should work (deck stopped)
      mockEngineClient.setSceneMute.mockClear();
      await engine.initializeFromProject({
        activeSceneId: null,
        targetSceneId: null,
      });

      expect(mockEngineClient.setSceneMute).toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // isDeckCurrentlyPlaying Tests
  // ===========================================================================

  describe('isDeckCurrentlyPlaying', () => {
    it('returns false when deck is not playing', () => {
      expect(engine.isDeckCurrentlyPlaying('loop-a')).toBe(false);
      expect(engine.isDeckCurrentlyPlaying('loop-b')).toBe(false);
    });

    it('returns true when deck is playing', () => {
      engine.syncPlayingState('loop-a', true);
      expect(engine.isDeckCurrentlyPlaying('loop-a')).toBe(true);
      expect(engine.isDeckCurrentlyPlaying('loop-b')).toBe(false);
    });

    it('returns false after deck is stopped', () => {
      engine.syncPlayingState('loop-a', true);
      engine.syncPlayingState('loop-a', false);
      expect(engine.isDeckCurrentlyPlaying('loop-a')).toBe(false);
    });
  });

  // ===========================================================================
  // setOnPlaybackStalled Callback Tests
  // ===========================================================================

  describe('setOnPlaybackStalled', () => {
    it('accepts a callback without error', () => {
      expect(() => {
        engine.setOnPlaybackStalled((_deckId: string, _reason: string) => {});
      }).not.toThrow();
    });
  });

  // ===========================================================================
  // Watchdog Tests
  // ===========================================================================

  describe('Playback Watchdog', () => {
    // The watchdog has a 10-second grace period after starting. All tests must
    // advance past this grace period before expecting the watchdog to act.
    const GRACE_MS = 10000;

    /** Advance past the grace period so watchdog ticks become active */
    async function advancePastGrace(): Promise<void> {
      jest.advanceTimersByTime(GRACE_MS);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }

    beforeEach(() => {
      jest.useFakeTimers();
      // Add transportGetState to mock engine
      (mockEngineClient as any).transportGetState = jest.fn().mockResolvedValue({
        ok: true,
        data: { isPlaying: true, position: 0 },
      } as never);
    });

    afterEach(() => {
      // Stop any active watchdogs by syncing all decks to stopped
      engine.syncPlayingState('loop-a', false);
      engine.syncPlayingState('loop-b', false);
      jest.useRealTimers();
    });

    it('skips checks during the 10-second grace period', async () => {
      engine.syncPlayingState('loop-a', true);

      // Engine reports not playing — but we're in the grace period
      (mockEngineClient as any).transportGetState.mockResolvedValue({
        ok: true,
        data: { isPlaying: false, position: 0 },
      } as never);

      const stalledCallback = jest.fn();
      engine.setOnPlaybackStalled(stalledCallback);

      // Advance just 2 seconds — still in grace
      jest.advanceTimersByTime(2000);
      await Promise.resolve();
      await Promise.resolve();

      // Should NOT have triggered a stall
      expect(stalledCallback).not.toHaveBeenCalled();
    });

    it('starts watchdog when syncPlayingState(deckId, true) is called', async () => {
      engine.syncPlayingState('loop-a', true);

      (mockEngineClient as any).transportGetState.mockResolvedValue({
        ok: true,
        data: { isPlaying: true, position: 1.0 },
      } as never);

      // Advance past grace then trigger a tick
      await advancePastGrace();
      jest.advanceTimersByTime(2000);
      await Promise.resolve();
      await Promise.resolve();

      expect((mockEngineClient as any).transportGetState).toHaveBeenCalled();
    });

    it('stops watchdog when syncPlayingState(deckId, false) is called', async () => {
      engine.syncPlayingState('loop-a', true);
      engine.syncPlayingState('loop-a', false);

      (mockEngineClient as any).transportGetState.mockClear();

      jest.advanceTimersByTime(GRACE_MS + 4000);
      await Promise.resolve();
      await Promise.resolve();

      // Should NOT have polled after stopping
      expect((mockEngineClient as any).transportGetState).not.toHaveBeenCalled();
    });

    it('auto-stops deck when position stalls for 2 consecutive checks', async () => {
      const stalledCallback = jest.fn();
      engine.setOnPlaybackStalled(stalledCallback);

      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      engine.syncPlayingState('loop-a', true);

      // Position stalled at 0 for all checks
      (mockEngineClient as any).transportGetState.mockResolvedValue({
        ok: true,
        data: { isPlaying: true, position: 0 },
      } as never);

      // Advance past grace period
      await advancePastGrace();

      // First tick: establishes baseline position (0)
      jest.advanceTimersByTime(2000);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

      // Second tick: stall count = 1
      jest.advanceTimersByTime(2000);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

      // Third tick: stall count = 2 → auto-stop triggered
      jest.advanceTimersByTime(2000);
      await Promise.resolve(); await Promise.resolve();
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

      // Should have called the stall callback
      expect(stalledCallback).toHaveBeenCalledWith('loop-a', 'position_stalled');
    });

    it('does NOT auto-stop when position is advancing', async () => {
      const stalledCallback = jest.fn();
      engine.setOnPlaybackStalled(stalledCallback);

      engine.syncPlayingState('loop-a', true);

      let position = 0;
      (mockEngineClient as any).transportGetState.mockImplementation(() => {
        position += 1.0;
        return Promise.resolve({
          ok: true,
          data: { isPlaying: true, position },
        });
      });

      // Advance past grace then check
      await advancePastGrace();

      // Multiple ticks with advancing position
      for (let i = 0; i < 5; i++) {
        jest.advanceTimersByTime(2000);
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      }

      // Should NOT have triggered stall
      expect(stalledCallback).not.toHaveBeenCalled();
    });

    it('syncs state to stopped when engine reports not playing', async () => {
      const stalledCallback = jest.fn();
      engine.setOnPlaybackStalled(stalledCallback);

      engine.syncPlayingState('loop-a', true);

      // Engine reports not playing
      (mockEngineClient as any).transportGetState.mockResolvedValue({
        ok: true,
        data: { isPlaying: false, position: 5.0 },
      } as never);

      // Advance past grace then check
      await advancePastGrace();
      jest.advanceTimersByTime(2000);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

      expect(stalledCallback).toHaveBeenCalledWith('loop-a', 'engine_stopped');
      expect(engine.isDeckCurrentlyPlaying('loop-a')).toBe(false);
    });
  });

  describe('Playback Watchdog - loop-b (SimpleLoopPlayer)', () => {
    const GRACE_MS = 10000;

    async function advancePastGrace(): Promise<void> {
      jest.advanceTimersByTime(GRACE_MS);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    }

    beforeEach(() => {
      jest.useFakeTimers();
      (mockEngineClient as any).performanceDeckGetState = jest.fn().mockResolvedValue({
        ok: true,
        data: { isPlaying: true, playPositionSeconds: 0, hasAudioLoaded: true },
      } as never);
    });

    afterEach(() => {
      engine.syncPlayingState('loop-a', false);
      engine.syncPlayingState('loop-b', false);
      jest.useRealTimers();
    });

    it('uses performanceDeckGetState for loop-b (not transportGetState)', async () => {
      (mockEngineClient as any).transportGetState = jest.fn().mockResolvedValue({
        ok: true,
        data: { isPlaying: true, position: 0 },
      } as never);

      engine.syncPlayingState('loop-b', true);

      await advancePastGrace();
      jest.advanceTimersByTime(2000);
      await Promise.resolve(); await Promise.resolve();

      expect((mockEngineClient as any).performanceDeckGetState).toHaveBeenCalled();
      expect((mockEngineClient as any).transportGetState).not.toHaveBeenCalled();
    });

    it('auto-stops loop-b when position stalls', async () => {
      const stalledCallback = jest.fn();
      engine.setOnPlaybackStalled(stalledCallback);

      engine.syncPlayingState('loop-b', true);

      (mockEngineClient as any).performanceDeckGetState.mockResolvedValue({
        ok: true,
        data: { isPlaying: true, playPositionSeconds: 0, hasAudioLoaded: true },
      } as never);

      await advancePastGrace();

      // 3 ticks: baseline, stall 1, stall 2 → auto-stop
      for (let i = 0; i < 3; i++) {
        jest.advanceTimersByTime(2000);
        await Promise.resolve(); await Promise.resolve();
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      }

      expect(stalledCallback).toHaveBeenCalledWith('loop-b', 'position_stalled');
    });

    it('does NOT auto-stop loop-b when position is advancing', async () => {
      const stalledCallback = jest.fn();
      engine.setOnPlaybackStalled(stalledCallback);

      engine.syncPlayingState('loop-b', true);

      let position = 0;
      (mockEngineClient as any).performanceDeckGetState.mockImplementation(() => {
        position += 1.0;
        return Promise.resolve({
          ok: true,
          data: { isPlaying: true, playPositionSeconds: position, hasAudioLoaded: true },
        });
      });

      await advancePastGrace();
      for (let i = 0; i < 5; i++) {
        jest.advanceTimersByTime(2000);
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      }

      expect(stalledCallback).not.toHaveBeenCalled();
    });

    it('syncs loop-b state when engine reports not playing', async () => {
      const stalledCallback = jest.fn();
      engine.setOnPlaybackStalled(stalledCallback);

      engine.syncPlayingState('loop-b', true);

      (mockEngineClient as any).performanceDeckGetState.mockResolvedValue({
        ok: true,
        data: { isPlaying: false, playPositionSeconds: 5.0, hasAudioLoaded: true },
      } as never);

      await advancePastGrace();
      jest.advanceTimersByTime(2000);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

      expect(stalledCallback).toHaveBeenCalledWith('loop-b', 'engine_stopped');
      expect(engine.isDeckCurrentlyPlaying('loop-b')).toBe(false);
    });
  });

  describe('Project Switch Integration', () => {
    it('stopAllDecks clears isPlaying so initializeFromProject proceeds', async () => {
      // Simulate a deck playing (as it would be during normal playback)
      engine.syncPlayingState('loop-a', true);
      expect(engine.isDeckCurrentlyPlaying('loop-a')).toBe(true);

      // Stop all decks (as would happen on project switch)
      await engine.stopAllDecks();

      // isPlaying should now be false
      expect(engine.isDeckCurrentlyPlaying('loop-a')).toBe(false);
      expect(engine.isDeckCurrentlyPlaying('loop-b')).toBe(false);

      // initializeFromProject should now proceed (not bail out due to anyDeckPlaying guard)
      await engine.initializeFromProject({ activeSceneId: 'scene-1', targetSceneId: null });

      // Verify decks are in clean state
      expect(engine.getPlayingDeck()).toBeNull();
    });

    it('stopAllDecks clears both decks even when both are playing', async () => {
      engine.syncPlayingState('loop-a', true);
      engine.syncPlayingState('loop-b', true);

      await engine.stopAllDecks();

      expect(engine.isDeckCurrentlyPlaying('loop-a')).toBe(false);
      expect(engine.isDeckCurrentlyPlaying('loop-b')).toBe(false);

      // initializeFromProject should proceed
      await engine.initializeFromProject({ activeSceneId: 'scene-2', targetSceneId: null });
      expect(engine.getPlayingDeck()).toBeNull();
    });
  });
});
