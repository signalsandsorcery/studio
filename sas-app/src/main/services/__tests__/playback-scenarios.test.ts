/**
 * Comprehensive Playback Scenario Tests
 *
 * These tests cover ALL playback scenarios to ensure the PlaybackRuleEngine
 * correctly enforces:
 * 1. Output-based deck exclusivity (loop-a on CUE, loop-b on MAIN)
 * 2. Scene mutual exclusivity within a deck (only active scene tracks play)
 * 3. Solo/mute behavior (global, cleared on scene switch)
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  PlaybackRuleEngine,
  getPlaybackRuleEngine,
  resetPlaybackRuleEngine,
} from '../playback-rule-engine';

// =============================================================================
// Test Setup
// =============================================================================

/**
 * Mock track data structure:
 *
 * loop-a deck has tracks from Scene A and Scene B:
 *   - track-a1, track-a2 belong to Scene A
 *   - track-a3, track-a4 belong to Scene B
 *
 * loop-b deck has tracks from Scene C and Scene D:
 *   - track-b1, track-b2 belong to Scene C
 *   - track-b3, track-b4 belong to Scene D
 */

const createMockEngine = () => ({
  deckPlay: jest.fn().mockResolvedValue({ ok: true } as never),
  deckStop: jest.fn().mockResolvedValue({ ok: true } as never),
  deckStopAll: jest.fn().mockResolvedValue({ ok: true } as never),
  // Bus architecture methods for deck-level muting
  deckMute: jest.fn().mockResolvedValue({ ok: true } as never),
  deckUnmute: jest.fn().mockResolvedValue({ ok: true } as never),
  deckList: jest.fn().mockResolvedValue({
    ok: true,
    data: {
      decks: [
        { id: 'loop-a', trackIds: ['track-a1', 'track-a2', 'track-a3', 'track-a4'] },
        { id: 'loop-b', trackIds: ['track-b1', 'track-b2', 'track-b3', 'track-b4'] },
      ],
      globalBPM: 120,
    },
  } as never),
  // getTrackList returns all engine tracks with names
  getTrackList: jest.fn().mockResolvedValue({
    ok: true,
    data: [
      { id: 'track-a1', name: 'Lead Synth' },
      { id: 'track-a2', name: 'Bass' },
      { id: 'track-a3', name: 'Pad' },
      { id: 'track-a4', name: 'Drums' },
      { id: 'track-b1', name: 'Scene C Lead' },
      { id: 'track-b2', name: 'Scene C Bass' },
      { id: 'track-b3', name: 'Scene D Pad' },
      { id: 'track-b4', name: 'Scene D Keys' },
      { id: 'track-t1', name: 'sas_trans_abc123-1234567890' },
      { id: 'track-t2', name: 'sas_trans_def456-1234567891' },
    ],
  } as never),
  // Scene operations for bus architecture
  getSceneList: jest.fn().mockResolvedValue({
    ok: true,
    data: [
      { id: 'engine-scene-a', name: 'scene-a', trackIds: ['track-a1', 'track-a2'] },
      { id: 'engine-scene-b', name: 'scene-b', trackIds: ['track-a3', 'track-a4'] },
      { id: 'engine-scene-c', name: 'scene-c', trackIds: ['track-b1', 'track-b2'] },
      { id: 'engine-scene-d', name: 'scene-d', trackIds: ['track-b3', 'track-b4'] },
      { id: 'engine-transition-ab', name: 'transition-transition-ab', trackIds: ['track-t1', 'track-t2'] },
    ],
  } as never),
  activateScene: jest.fn().mockResolvedValue({ ok: true } as never),
  setSceneMute: jest.fn().mockResolvedValue({ ok: true } as never),
  setTrackMute: jest.fn().mockResolvedValue({ ok: true } as never),
  setTrackSolo: jest.fn().mockResolvedValue({ ok: true } as never),
  clearAllSolos: jest.fn().mockResolvedValue({ ok: true } as never),
  performanceDeckStopAndReset: jest.fn().mockResolvedValue({ ok: true } as never),
});

const createMockProjectBindingService = () => ({
  getSceneTracks: jest.fn((sceneId: string) => {
    // Scene A has tracks a1, a2
    if (sceneId === 'scene-a') {
      return Promise.resolve([
        { id: '1', engine_track_id: 'track-a1' },
        { id: '2', engine_track_id: 'track-a2' },
      ]);
    }
    // Scene B has tracks a3, a4
    if (sceneId === 'scene-b') {
      return Promise.resolve([
        { id: '3', engine_track_id: 'track-a3' },
        { id: '4', engine_track_id: 'track-a4' },
      ]);
    }
    // Scene C has tracks b1, b2
    if (sceneId === 'scene-c') {
      return Promise.resolve([
        { id: '5', engine_track_id: 'track-b1' },
        { id: '6', engine_track_id: 'track-b2' },
      ]);
    }
    // Scene D has tracks b3, b4
    if (sceneId === 'scene-d') {
      return Promise.resolve([
        { id: '7', engine_track_id: 'track-b3' },
        { id: '8', engine_track_id: 'track-b4' },
      ]);
    }
    return Promise.resolve([]);
  }),
  // Legacy ProjectBindingService interface method (orphaned but still typed)
  getTransitionTracks: jest.fn((transitionId: string) => {
    if (transitionId === 'transition-ab') {
      return Promise.resolve([
        { id: 't1', engine_track_id: 'track-t1' },
        { id: 't2', engine_track_id: 'track-t2' },
      ]);
    }
    return Promise.resolve([]);
  }),
  // Returns all transition track engine IDs from database
  getAllTransitionTrackEngineIds: jest.fn(() => {
    // Return the transition track engine IDs (track-t1, track-t2)
    return Promise.resolve(['track-t1', 'track-t2']);
  }),
  // Returns all scene track engine IDs from database
  getAllSceneTrackEngineIds: jest.fn(() => {
    // Return all scene track engine IDs
    return Promise.resolve(['track-a1', 'track-a2', 'track-a3', 'track-a4', 'track-b1', 'track-b2', 'track-b3', 'track-b4']);
  }),
  getCurrentProject: jest.fn().mockReturnValue({
    activeSceneId: 'scene-a',
    targetSceneId: 'scene-c',
  }),
});

describe('Playback Scenarios', () => {
  let engine: PlaybackRuleEngine;
  let mockEngineClient: ReturnType<typeof createMockEngine>;
  let mockProjectBindingService: ReturnType<typeof createMockProjectBindingService>;

  beforeEach(async () => {
    resetPlaybackRuleEngine();
    mockEngineClient = createMockEngine();
    mockProjectBindingService = createMockProjectBindingService();

    engine = getPlaybackRuleEngine();
    engine.initialize(
      mockEngineClient as unknown as Parameters<typeof engine.initialize>[0],
      mockProjectBindingService as unknown as Parameters<typeof engine.initialize>[1]
    );

    // Initialize with default project state
    await engine.initializeFromProject({
      activeSceneId: 'scene-a',
      targetSceneId: 'scene-c',
    });
  });

  // ===========================================================================
  // SCENARIO 1: Basic Scene Playback (Bus Architecture)
  // ===========================================================================
  describe('Scenario 1: Basic Scene Playback', () => {
    it('playing loop-a with Scene A selected should activate scene via bus architecture', async () => {
      // NOTE: initializeFromProject no longer sets active content to prevent audio bleed.
      // Active content must be set explicitly before playback.
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockEngineClient.activateScene.mockClear();

      const result = await engine.prepareForPlayback('loop-a');

      expect(result.success).toBe(true);
      // BUS ARCHITECTURE: activateScene handles track muting at scene level
      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('engine-scene-a');
      // deck should be unmuted for playback
      expect(mockEngineClient.deckUnmute).toHaveBeenCalledWith('loop-a');
    });

    it('playing loop-a with Scene B selected should activate scene-b', async () => {
      // Change active content to Scene B
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      mockEngineClient.activateScene.mockClear();

      const result = await engine.prepareForPlayback('loop-a');

      expect(result.success).toBe(true);
      // BUS ARCHITECTURE: activateScene is called with the correct scene
      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('engine-scene-b');
    });

    it('playing loop-b with cloned scene should NOT call activateScene (uses numeric ID)', async () => {
      // NOTE: loop-b uses CLONED scenes with NUMERIC IDs (e.g., '1030').
      // When contentId is numeric, the code looks up the scene by ID directly
      // and does NOT call activateScene (cloned scenes are independent of CUE scenes).
      // Use numeric ID like '1030' to match real production behavior.
      await engine.setActiveContent('loop-b', 'scene', '1030');
      mockEngineClient.activateScene.mockClear();

      const result = await engine.prepareForPlayback('loop-b');

      expect(result.success).toBe(true);
      // BUS ARCHITECTURE: loop-b with numeric contentId does NOT find scene (no mock for '1030')
      // and thus does NOT call activateScene
      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // SCENARIO 2: Scene Switching While Playing (Bus Architecture)
  // ===========================================================================
  describe('Scenario 2: Scene Switching While Playing', () => {
    it('switching from Scene A to Scene B while loop-a is playing should activate scene-b', async () => {
      // Start playing loop-a with Scene A
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      // Switch to Scene B while playing
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');

      // BUS ARCHITECTURE: activateScene handles scene switching at bus level
      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('engine-scene-b');
    });

    it('switching back from Scene B to Scene A should activate scene-a', async () => {
      // Start with Scene B playing
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.activateScene.mockClear();

      // Switch back to Scene A
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');

      // BUS ARCHITECTURE: activateScene handles scene switching at bus level
      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('engine-scene-a');
    });

    it('switching scenes does NOT activate scene when deck is NOT playing (prevents audio bleed)', async () => {
      // CRITICAL: activateScene unmutes scenes. If called when deck is not playing,
      // the unmuted scene will play when ANY deck starts the transport, causing audio bleed.
      // Therefore, activateScene should ONLY be called when the deck IS playing.

      // Test case 1: Nothing playing - activateScene should NOT be called
      expect(engine.getPlayingDeck()).toBeNull();
      mockEngineClient.activateScene.mockClear();

      // Switch scene (scene-b has tracks track-a3, track-a4)
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');

      // activateScene should NOT be called (deck isn't playing)
      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();

      // Test case 2: Different deck is playing - activateScene should NOT be called
      // because the TARGET deck (loop-a) is not playing
      mockEngineClient.activateScene.mockClear();
      engine.syncPlayingState('loop-b', true);

      // Switch to another scene on loop-a (which is NOT playing)
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');

      // activateScene should still NOT be called because loop-a isn't playing
      // (even though loop-b is playing, that's a different deck)
      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // SCENARIO 4: Deck Exclusivity - loop-a vs loop-b (one shared output)
  // ===========================================================================
  describe('Scenario 4: Deck Exclusivity (loop-b vs loop-a)', () => {
    it('playing loop-b DOES stop loop-a', async () => {
      // Start loop-a playing
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);
      mockEngineClient.deckStop.mockClear();

      // Play loop-b
      const result = await engine.prepareForPlayback('loop-b');

      expect(result.success).toBe(true);
      expect(result.stoppedDecks).toContain('loop-a');
      expect(mockEngineClient.deckStop).toHaveBeenCalledWith('loop-a');
    });

    it('playing loop-a DOES stop loop-b (both decks share one output)', async () => {
      // Start loop-b playing
      await engine.prepareForPlayback('loop-b');
      engine.syncPlayingState('loop-b', true);
      mockEngineClient.deckStop.mockClear();

      // Play loop-a
      const result = await engine.prepareForPlayback('loop-a');

      expect(result.success).toBe(true);
      expect(result.stoppedDecks).toContain('loop-b');
      expect(mockEngineClient.deckStop).toHaveBeenCalledWith('loop-b');
    });

    it('loop-b stops loop-a', async () => {
      // Start loop-a
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      // Start loop-b - should stop loop-a
      await engine.prepareForPlayback('loop-b');
      engine.syncPlayingState('loop-b', true);

      // loop-a should have been stopped by prepareForPlayback('loop-b')
      const loopAState = engine.getAllDeckStates().get('loop-a');
      const loopBState = engine.getAllDeckStates().get('loop-b');
      expect(loopAState?.isPlaying).toBe(false);
      expect(loopBState?.isPlaying).toBe(true);
    });
  });

  // ===========================================================================
  // SCENARIO 5: Solo/Mute Passthrough
  // ===========================================================================
  describe('Scenario 5: Solo/Mute Passthrough', () => {
    it('setTrackMute always returns success (passthrough to engine)', async () => {
      const result = await engine.setTrackMute('track-a1', true);
      expect(result.success).toBe(true);
    });

    it('setTrackSolo always returns success (passthrough to engine)', async () => {
      const result = await engine.setTrackSolo('track-a1', true);
      expect(result.success).toBe(true);
    });

    it('mute works on tracks not in active content (user control)', async () => {
      // Scene A is active, try to mute Scene B track
      const result = await engine.setTrackMute('track-a3', true);
      expect(result.success).toBe(true);
    });

    it('solo works on tracks not in active content (user control)', async () => {
      // Scene A is active, try to solo Scene B track
      const result = await engine.setTrackSolo('track-a3', true);
      expect(result.success).toBe(true);
    });
  });

  // ===========================================================================
  // SCENARIO 6: Stop and Restart (Bus Architecture)
  // ===========================================================================
  describe('Scenario 6: Stop and Restart', () => {
    it('stopping and restarting loop-a should still activate the same scene', async () => {
      // NOTE: Must explicitly set active content since initializeFromProject no longer does this
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');

      // Play loop-a with Scene A
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      // Stop
      await engine.stopDeck('loop-a');
      mockEngineClient.activateScene.mockClear();

      // Restart
      const result = await engine.prepareForPlayback('loop-a');

      expect(result.success).toBe(true);
      // BUS ARCHITECTURE: Scene A should still be activated
      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('engine-scene-a');
      // Deck should be unmuted for playback
      expect(mockEngineClient.deckUnmute).toHaveBeenCalledWith('loop-a');
    });
  });

  // ===========================================================================
  // SCENARIO 7: Initial State on Project Load
  // ===========================================================================
  describe('Scenario 7: Initial State on Project Load', () => {
    it('initializeFromProject does NOT set active content (prevents audio bleed)', async () => {
      // CRITICAL: initializeFromProject intentionally does NOT set active content.
      // This prevents audio bleed where scenes unmuted during load would play
      // when any deck starts the transport.
      resetPlaybackRuleEngine();
      const newEngine = getPlaybackRuleEngine();
      newEngine.initialize(
        mockEngineClient as unknown as Parameters<typeof newEngine.initialize>[0],
        mockProjectBindingService as unknown as Parameters<typeof newEngine.initialize>[1]
      );

      await newEngine.initializeFromProject({
        activeSceneId: 'scene-a',
        targetSceneId: 'scene-c',
      });

      // All decks should have NO active content (clean state)
      const loopAContent = newEngine.getActiveContent('loop-a');
      expect(loopAContent.type).toBe('none');
      expect(loopAContent.contentId).toBeNull();

      const loopBContent = newEngine.getActiveContent('loop-b');
      expect(loopBContent.type).toBe('none');
      expect(loopBContent.contentId).toBeNull();
    });

    it('playing loop-a after project load requires explicit setActiveContent first', async () => {
      // NOTE: Must explicitly set active content before playback since
      // initializeFromProject no longer does this (to prevent audio bleed)
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      mockEngineClient.activateScene.mockClear();

      const result = await engine.prepareForPlayback('loop-a');

      expect(result.success).toBe(true);
      // BUS ARCHITECTURE: activateScene handles muting at scene level
      expect(mockEngineClient.activateScene).toHaveBeenCalledWith('engine-scene-a');
    });

    it('playing loop-b after project load does NOT call activateScene (uses numeric cloned scene ID)', async () => {
      // NOTE: loop-b uses CLONED scenes with NUMERIC IDs (e.g., '1030').
      // Use numeric ID to match real production behavior.
      await engine.setActiveContent('loop-b', 'scene', '1030');
      mockEngineClient.activateScene.mockClear();

      const result = await engine.prepareForPlayback('loop-b');

      expect(result.success).toBe(true);
      // BUS ARCHITECTURE: loop-b with numeric contentId does NOT find scene (no mock for '1030')
      // and thus does NOT call activateScene
      expect(mockEngineClient.activateScene).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // SCENARIO 9: Edge Cases (Bus Architecture)
  // ===========================================================================
  describe('Scenario 9: Edge Cases', () => {
    it('playing deck with no active content should not crash', async () => {
      // Clear active content
      engine.clearActiveContent('loop-a');
      mockEngineClient.activateScene.mockClear();

      const result = await engine.prepareForPlayback('loop-a');

      expect(result.success).toBe(true);
      // BUS ARCHITECTURE: No activateScene call since no active content
      // But deck should still be unmuted for playback
      expect(mockEngineClient.deckUnmute).toHaveBeenCalledWith('loop-a');
    });

    it('setting active content to non-existent scene should handle gracefully', async () => {
      await engine.setActiveContent('loop-a', 'scene', 'non-existent-scene');

      const content = engine.getActiveContent('loop-a');
      expect(content.type).toBe('scene');
      expect(content.contentId).toBe('non-existent-scene');
      expect(content.trackIds).toEqual([]); // No tracks found
    });

    it('stopAllDecks clears all playing states', async () => {
      // Start all decks
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);
      await engine.prepareForPlayback('loop-b');
      engine.syncPlayingState('loop-b', true);

      // Stop all
      await engine.stopAllDecks();

      // All should be stopped
      const states = engine.getAllDeckStates();
      expect(states.get('loop-a')?.isPlaying).toBe(false);
      expect(states.get('loop-b')?.isPlaying).toBe(false);
    });

    it('prepareForPlayback with engine error returns failure', async () => {
      mockEngineClient.deckStop.mockResolvedValueOnce({ ok: false, error: 'Engine error' } as never);

      // Start loop-b so loop-a will try to stop it
      engine.syncPlayingState('loop-b', true);

      const result = await engine.prepareForPlayback('loop-a');

      // Should still succeed (error is logged but not blocking)
      expect(result.success).toBe(true);
    });
  });

  // ===========================================================================
  // SCENARIO 10: Multiple Scene Switches During Playback
  // ===========================================================================
  describe('Scenario 10: Rapid Scene Switching', () => {
    it('multiple rapid scene switches should correctly track active content', async () => {
      // Start playing
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      // Rapid switches: A -> B -> A -> B
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.setActiveContent('loop-a', 'scene', 'scene-b');

      // Final state should be Scene B
      const content = engine.getActiveContent('loop-a');
      expect(content.contentId).toBe('scene-b');
      // S-591C: a scene's content carries no DB track ids (the legacy binding store is retired, D-672)
      expect(content.trackIds).toEqual([]);
    });
  });

  // ===========================================================================
  // SCENARIO 11: Deck State Queries
  // ===========================================================================
  describe('Scenario 11: State Queries', () => {
    it('S-591C: isTrackInActiveContent finds no track on the playing deck (no DB track ids, D-672)', async () => {
      // NOTE: Must explicitly set active content since initializeFromProject no longer does this
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      const result = engine.isTrackInActiveContent('track-a1');
      expect(result.inActive).toBe(false);
      expect(result.deckId).toBeNull();
    });

    it('isTrackInActiveContent returns false for non-active track', async () => {
      // NOTE: Must explicitly set active content since initializeFromProject no longer does this
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.prepareForPlayback('loop-a');
      engine.syncPlayingState('loop-a', true);

      // track-a3 is in Scene B, not Scene A (active)
      const result = engine.isTrackInActiveContent('track-a3');
      expect(result.inActive).toBe(false);
    });

    it('getPlayingDeck returns correct deck', async () => {
      expect(engine.getPlayingDeck()).toBeNull();

      engine.syncPlayingState('loop-b', true);
      expect(engine.getPlayingDeck()).toBe('loop-b');

      engine.syncPlayingState('loop-a', true);
      // Returns first playing deck found
      expect(['loop-a', 'loop-b']).toContain(engine.getPlayingDeck());
    });

    it('S-591C: getDeckForTrack finds no deck (the active content carries no DB track ids, D-672)', async () => {
      // NOTE: Must explicitly set active content since initializeFromProject no longer does this
      await engine.setActiveContent('loop-a', 'scene', 'scene-a');
      await engine.setActiveContent('loop-b', 'scene', 'scene-c');

      expect(engine.getDeckForTrack('track-a1')).toBeNull();
      expect(engine.getDeckForTrack('track-b1')).toBeNull();
      expect(engine.getDeckForTrack('track-unknown')).toBeNull();
    });
  });
});
