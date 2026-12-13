/**
 * PlaybackRuleEngine Integration Tests
 *
 * CRITICAL: These tests use the REAL PlaybackRuleEngine with spies on the engine.
 * Unlike unit tests that mock the rule engine, these tests verify the actual
 * behavior of the rule engine with the actual code paths.
 *
 * These tests will FAIL if someone breaks deck exclusivity.
 *
 * Deck Exclusivity Rule: both decks (loop-a composition, loop-b baked loop
 * player) share ONE stereo output, so they are always mutually exclusive —
 * starting either deck stops the other.
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';
import type { Mock } from 'jest-mock';
import {
  PlaybackRuleEngine,
  getPlaybackRuleEngine,
  resetPlaybackRuleEngine,
} from '../playback-rule-engine';

// Type for our spy-enabled mock engine
interface SpyMockEngine {
  deckPlay: Mock<() => Promise<{ ok: boolean }>>;
  deckStop: Mock<(deckId: string) => Promise<{ ok: boolean }>>;
  deckStopAll: Mock<() => Promise<{ ok: boolean }>>;
  deckList: Mock<() => Promise<{ ok: boolean; data?: { decks: Array<{ id: string; trackIds: string[] }>; globalBPM: number } }>>;
  getTrackList: Mock<() => Promise<{ ok: boolean; data?: Array<{ id: string; name: string }> }>>;
  setTrackMute: Mock<(trackId: string, muted: boolean) => Promise<{ ok: boolean }>>;
  setTrackSolo: Mock<(trackId: string, solo: boolean) => Promise<{ ok: boolean }>>;
  clearAllSolos: Mock<(deckId: string) => Promise<{ ok: boolean }>>;
  deckMute: Mock<(deckId: string) => Promise<{ ok: boolean }>>;
  deckUnmute: Mock<(deckId: string) => Promise<{ ok: boolean }>>;
  getSceneList: Mock<() => Promise<{ ok: boolean; data?: Array<{ id: string; name: string; trackIds: string[] }> }>>;
  setSceneMute: Mock<(sceneId: string, muted: boolean) => Promise<{ ok: boolean }>>;
  activateScene: Mock<(sceneId: string) => Promise<{ ok: boolean }>>;
}

// Type for mock project binding service
interface MockProjectBindingService {
  getSceneTracks: Mock<(sceneId: string) => Promise<Array<{ id: string; engine_track_id: string }>>>;
  getTransitionTracks: Mock<(transitionId: string) => Promise<Array<{ id: string; engine_track_id: string }>>>;
  getAllTransitionTrackEngineIds: Mock<() => Promise<string[]>>;
  getAllSceneTrackEngineIds: Mock<() => Promise<string[]>>;
  getCurrentProject: Mock<() => { activeSceneId: string | null; targetSceneId: string | null } | null>;
}

/**
 * Create a spy-enabled mock engine that records all calls
 */
function createSpyMockEngine(): SpyMockEngine {
  return {
    deckPlay: jest.fn<() => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
    deckStop: jest.fn<(deckId: string) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
    deckStopAll: jest.fn<() => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
    deckList: jest.fn<() => Promise<{ ok: boolean; data?: { decks: Array<{ id: string; trackIds: string[] }>; globalBPM: number } }>>().mockResolvedValue({
      ok: true,
      data: {
        decks: [
          { id: 'loop-a', trackIds: ['track-a1', 'track-a2'] },
          { id: 'loop-b', trackIds: ['track-b1', 'track-b2'] },
        ],
        globalBPM: 120,
      },
    }),
    getTrackList: jest.fn<() => Promise<{ ok: boolean; data?: Array<{ id: string; name: string }> }>>().mockResolvedValue({
      ok: true,
      data: [
        { id: 'track-a1', name: 'Scene A Track 1' },
        { id: 'track-a2', name: 'Scene A Track 2' },
        { id: 'track-b1', name: 'Scene B Track 1' },
        { id: 'track-b2', name: 'Scene B Track 2' },
      ],
    }),
    setTrackMute: jest.fn<(trackId: string, muted: boolean) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
    setTrackSolo: jest.fn<(trackId: string, solo: boolean) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
    clearAllSolos: jest.fn<(deckId: string) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
    deckMute: jest.fn<(deckId: string) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
    deckUnmute: jest.fn<(deckId: string) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
    getSceneList: jest.fn<() => Promise<{ ok: boolean; data?: Array<{ id: string; name: string; trackIds: string[] }> }>>().mockResolvedValue({
      ok: true,
      data: [
        { id: 'scene-engine-a', name: 'scene-a', trackIds: ['track-a1', 'track-a2'] },
        { id: 'scene-engine-b', name: 'scene-b', trackIds: ['track-b1', 'track-b2'] },
      ],
    }),
    setSceneMute: jest.fn<(sceneId: string, muted: boolean) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
    activateScene: jest.fn<(sceneId: string) => Promise<{ ok: boolean }>>().mockResolvedValue({ ok: true }),
  };
}

/**
 * Create a mock project binding service
 */
function createMockProjectBindingService(): MockProjectBindingService {
  return {
    getSceneTracks: jest.fn<(sceneId: string) => Promise<Array<{ id: string; engine_track_id: string }>>>().mockImplementation(async (sceneId: string) => {
      if (sceneId === 'scene-a') {
        return [{ id: '1', engine_track_id: 'track-a1' }, { id: '2', engine_track_id: 'track-a2' }];
      }
      if (sceneId === 'scene-b') {
        return [{ id: '3', engine_track_id: 'track-b1' }, { id: '4', engine_track_id: 'track-b2' }];
      }
      return [];
    }),
    getTransitionTracks: jest.fn<(transitionId: string) => Promise<Array<{ id: string; engine_track_id: string }>>>().mockResolvedValue([]),
    getAllTransitionTrackEngineIds: jest.fn<() => Promise<string[]>>().mockResolvedValue([]),
    getAllSceneTrackEngineIds: jest.fn<() => Promise<string[]>>().mockResolvedValue(['track-a1', 'track-a2', 'track-b1', 'track-b2']),
    getCurrentProject: jest.fn<() => { activeSceneId: string | null; targetSceneId: string | null } | null>().mockReturnValue({
      activeSceneId: 'scene-a',
      targetSceneId: 'scene-b',
    }),
  };
}

describe('PlaybackRuleEngine Integration Tests - Deck Independence', () => {
  let engine: PlaybackRuleEngine;
  let spyMockEngine: SpyMockEngine;
  let mockProjectBindingService: MockProjectBindingService;

  beforeEach(() => {
    // Reset singleton to get fresh instance
    resetPlaybackRuleEngine();

    // Create spy-enabled mocks
    spyMockEngine = createSpyMockEngine();
    mockProjectBindingService = createMockProjectBindingService();

    // Get REAL PlaybackRuleEngine (not mocked!)
    engine = getPlaybackRuleEngine();

    // Initialize with our spy-enabled mocks
    engine.initialize(
      spyMockEngine as unknown as Parameters<typeof engine.initialize>[0],
      mockProjectBindingService as unknown as Parameters<typeof engine.initialize>[1]
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  // ===========================================================================
  // CRITICAL: Both decks stop each other (one shared output)
  // ===========================================================================

  describe('CRITICAL: Both decks are mutually exclusive', () => {
    it('playDeck("loop-b") MUST call deckStop("loop-a")', async () => {
      // Setup: loop-a is playing
      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: 'scene-b' });
      engine.syncPlayingState('loop-a', true);

      // Clear spy history
      spyMockEngine.deckStop.mockClear();

      // Action: Play loop-b
      await engine.playDeck('loop-b');

      // CRITICAL ASSERTION: deckStop MUST be called with 'loop-a'
      const deckStopCalls = spyMockEngine.deckStop.mock.calls;
      const stoppedLoopA = deckStopCalls.some((call: [string]) => call[0] === 'loop-a');

      expect(stoppedLoopA).toBe(true);
    });

    it('playDeck("loop-a") MUST call deckStop("loop-b")', async () => {
      // Setup: loop-b is playing
      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: 'scene-b' });
      engine.syncPlayingState('loop-b', true);

      // Clear spy history
      spyMockEngine.deckStop.mockClear();

      // Action: Play loop-a
      await engine.playDeck('loop-a');

      // CRITICAL ASSERTION: deckStop MUST be called with 'loop-b'
      const deckStopCalls = spyMockEngine.deckStop.mock.calls;
      const stoppedLoopB = deckStopCalls.some((call: [string]) => call[0] === 'loop-b');

      expect(stoppedLoopB).toBe(true);
    });

    it('prepareForPlayback("loop-b") MUST call deckStop on playing loop-a', async () => {
      // Setup: loop-a is "playing"
      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: 'scene-b' });
      engine.syncPlayingState('loop-a', true);

      // Clear spy history
      spyMockEngine.deckStop.mockClear();

      // Action: Prepare loop-b for playback
      await engine.prepareForPlayback('loop-b');

      // CRITICAL ASSERTION: deckStop MUST be called for playing loop-a
      const deckStopCalls = spyMockEngine.deckStop.mock.calls;
      const stoppedLoopA = deckStopCalls.some(
        (call: [string]) => call[0] === 'loop-a'
      );

      expect(stoppedLoopA).toBe(true);
    });
  });

  // ===========================================================================
  // Comprehensive Both-Decks Scenario Test
  // ===========================================================================

  describe('Comprehensive scenario: Both decks playing', () => {
    it('both decks stop each other', async () => {
      await engine.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: 'scene-b' });

      // Test 1: loop-a playing, play loop-b - should stop loop-a
      engine.syncPlayingState('loop-a', true);
      spyMockEngine.deckStop.mockClear();
      await engine.playDeck('loop-b');

      let deckStopCalls = spyMockEngine.deckStop.mock.calls;
      expect(deckStopCalls.some((call: [string]) => call[0] === 'loop-a')).toBe(true);

      // Test 2: loop-b playing, play loop-a - should stop loop-b
      engine.syncPlayingState('loop-b', true);
      engine.syncPlayingState('loop-a', false);
      spyMockEngine.deckStop.mockClear();
      await engine.playDeck('loop-a');

      deckStopCalls = spyMockEngine.deckStop.mock.calls;
      expect(deckStopCalls.some((call: [string]) => call[0] === 'loop-b')).toBe(true);
    });
  });
});
