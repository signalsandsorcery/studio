/**
 * Tests for deck mutual exclusivity in deck:play
 *
 * Core Rules - Two-Deck System:
 * DeckId is 'loop-a' | 'loop-b' only. Transition is a content type, not a deck.
 *
 * Both decks play on ONE stereo output, so they are always mutually
 * exclusive (there is no Solo/Performance mode any more):
 *
 * When playing loop-a:
 *   - stop a playing loop-b
 *   - Unmute only active scene tracks in loop-a
 *
 * When playing loop-b:
 *   - stop a playing loop-a
 *   - Only manage loop-b's own content
 */

import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import type { Mock } from 'jest-mock';

// Mock engine interface
interface MockEngine {
  deckList: Mock<() => Promise<{
    ok: boolean;
    data?: {
      decks: Array<{
        id: string;
        state: { isPlaying: boolean };
        trackIds: string[];
      }>;
    };
  }>>;
  deckStop: Mock<(deckId: string) => Promise<{ ok: boolean }>>;
  deckPlay: Mock<() => Promise<{ ok: boolean }>>;
  setTrackMute: Mock<(trackId: string, muted: boolean) => Promise<{ ok: boolean }>>;
  transportIsGraphReady: Mock<() => Promise<{ ok: boolean; data?: { graphReady: boolean } }>>;
  transportPrepare: Mock<() => Promise<{ ok: boolean; data?: { graphReady: boolean } }>>;
  transportPlay: Mock<() => Promise<{ ok: boolean }>>;
  transportGetState: Mock<() => Promise<{
    ok: boolean;
    data?: { isPlaying: boolean; position: number };
  }>>;
  midiPanic: Mock<() => Promise<{ ok: boolean; data?: { success: boolean; pluginsReset: number } }>>;
}

// Mock project binding service interface
interface MockProjectBindingService {
  getCurrentProject: Mock<() => { id: string; activeSceneId?: string } | null>;
  getSceneTracks: Mock<(sceneId: string) => Promise<Array<{ id: string; engine_track_id: string | null }>>>;
}

// Create mock engine
const createMockEngine = (): MockEngine => ({
  deckList: jest.fn<() => Promise<{ ok: boolean; data?: { decks: Array<{ id: string; state: { isPlaying: boolean }; trackIds: string[] }> } }>>(),
  deckStop: jest.fn<(deckId: string) => Promise<{ ok: boolean }>>(),
  deckPlay: jest.fn<() => Promise<{ ok: boolean }>>(),
  setTrackMute: jest.fn<(trackId: string, muted: boolean) => Promise<{ ok: boolean }>>(),
  transportIsGraphReady: jest.fn<() => Promise<{ ok: boolean; data?: { graphReady: boolean } }>>(),
  transportPrepare: jest.fn<() => Promise<{ ok: boolean; data?: { graphReady: boolean } }>>(),
  transportPlay: jest.fn<() => Promise<{ ok: boolean }>>(),
  transportGetState: jest.fn<() => Promise<{ ok: boolean; data?: { isPlaying: boolean; position: number } }>>(),
  midiPanic: jest.fn<() => Promise<{ ok: boolean; data?: { success: boolean; pluginsReset: number } }>>(),
});

// Create mock project binding service
const createMockProjectBindingService = (): MockProjectBindingService => ({
  getCurrentProject: jest.fn<() => { id: string; activeSceneId?: string } | null>(),
  getSceneTracks: jest.fn<(sceneId: string) => Promise<Array<{ id: string; engine_track_id: string | null }>>>(),
});

let mockEngine: MockEngine;
let mockProjectBindingService: MockProjectBindingService;

// Mock the engine
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => Promise.resolve(mockEngine)),
}));

// Mock electron
jest.mock('electron', () => ({
  ipcMain: {
    handle: jest.fn(),
    removeHandler: jest.fn(),
  },
  app: {
    getPath: jest.fn().mockReturnValue('/mock/path'),
  },
}));

/**
 * Simulate the mutual exclusivity logic from deck:play
 * This mirrors the implementation in PlaybackRuleEngine
 *
 * KEY RULE: both decks share the one output — stop every other playing deck.
 */
async function simulateDeckPlay(
  deckId: string,
  engine: MockEngine,
  projectBindingService: MockProjectBindingService
): Promise<void> {
  const deckListResult = await engine.deckList();

  if (deckListResult.ok && deckListResult.data) {
    const decks = deckListResult.data.decks;

    // Step 1: Stop every other playing deck (one shared output)
    for (const deck of decks) {
      if (deck.id !== deckId && deck.state.isPlaying) {
        await engine.deckStop(deck.id);
      }
    }

    // Step 2: Handle track muting based on which deck we're playing
    const loopA = decks.find(d => d.id === 'loop-a');

    if (deckId === 'loop-a') {
      // Playing loop-a: Unmute only active scene tracks in loop-a
      if (loopA && loopA.trackIds.length > 0) {
        const currentProject = projectBindingService.getCurrentProject();
        const activeSceneId = currentProject?.activeSceneId;

        if (activeSceneId) {
          const activeSceneTracks = await projectBindingService.getSceneTracks(activeSceneId);
          const activeSceneEngineIds = new Set(
            activeSceneTracks
              .filter(t => t.engine_track_id)
              .map(t => t.engine_track_id as string)
          );

          for (const trackId of loopA.trackIds) {
            if (activeSceneEngineIds.has(trackId)) {
              await engine.setTrackMute(trackId, false);
            } else {
              await engine.setTrackMute(trackId, true);
            }
          }
        } else {
          // No active scene - mute all loop-a tracks (nothing to play)
          for (const trackId of loopA.trackIds) {
            await engine.setTrackMute(trackId, true);
          }
        }
      }
    } else if (deckId === 'loop-b') {
      // Playing loop-b: Only manage loop-b content (loop-a was stopped above)
      const loopB = decks.find(d => d.id === 'loop-b');
      if (loopB && loopB.trackIds.length > 0) {
        for (const trackId of loopB.trackIds) {
          await engine.setTrackMute(trackId, false);
        }
      }
    }
  }
}

describe('Deck Mutual Exclusivity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEngine = createMockEngine();
    mockProjectBindingService = createMockProjectBindingService();

    // Default mock responses
    mockEngine.deckStop.mockResolvedValue({ ok: true });
    mockEngine.deckPlay.mockResolvedValue({ ok: true });
    mockEngine.setTrackMute.mockResolvedValue({ ok: true });
    mockEngine.transportIsGraphReady.mockResolvedValue({ ok: true, data: { graphReady: true } });
    mockEngine.transportPrepare.mockResolvedValue({ ok: true, data: { graphReady: true } });
    mockEngine.transportPlay.mockResolvedValue({ ok: true });
    mockEngine.transportGetState.mockResolvedValue({
      ok: true,
      data: { isPlaying: true, position: 0.5 },
    });
    mockEngine.midiPanic.mockResolvedValue({ ok: true, data: { success: true, pluginsReset: 0 } });
  });

  describe('when playing loop-a deck', () => {
    it('should ONLY unmute active scene tracks, keep other scene tracks muted', async () => {
      mockEngine.deckList.mockResolvedValue({
        ok: true,
        data: {
          decks: [
            { id: 'loop-a', state: { isPlaying: false }, trackIds: ['1001', '1002', '1003', '1004'] },
            { id: 'loop-b', state: { isPlaying: false }, trackIds: [] },
          ],
        },
      });

      mockProjectBindingService.getCurrentProject.mockReturnValue({
        id: 'project-1',
        activeSceneId: 'scene-1',
      });
      mockProjectBindingService.getSceneTracks.mockResolvedValue([
        { id: 'db-track-1', engine_track_id: '1001' },
        { id: 'db-track-2', engine_track_id: '1002' },
      ]);

      await simulateDeckPlay('loop-a', mockEngine, mockProjectBindingService);

      // Active scene tracks (1001, 1002) are unmuted
      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('1001', false);
      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('1002', false);

      // Inactive scene tracks (1003, 1004) are muted
      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('1003', true);
      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('1004', true);
    });

    it('should mute all loop-a tracks when no active scene', async () => {
      mockEngine.deckList.mockResolvedValue({
        ok: true,
        data: {
          decks: [
            { id: 'loop-a', state: { isPlaying: false }, trackIds: ['1001', '1002', '1003'] },
            { id: 'loop-b', state: { isPlaying: false }, trackIds: [] },
          ],
        },
      });

      mockProjectBindingService.getCurrentProject.mockReturnValue({
        id: 'project-1',
        activeSceneId: undefined,
      });

      await simulateDeckPlay('loop-a', mockEngine, mockProjectBindingService);

      // All loop-a tracks should be muted when no active scene
      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('1001', true);
      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('1002', true);
      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('1003', true);
    });

    it('should stop a playing loop-b when playing loop-a (one shared output)', async () => {
      mockEngine.deckList.mockResolvedValue({
        ok: true,
        data: {
          decks: [
            { id: 'loop-a', state: { isPlaying: false }, trackIds: ['1001'] },
            { id: 'loop-b', state: { isPlaying: true }, trackIds: ['3001'] },
          ],
        },
      });

      mockProjectBindingService.getCurrentProject.mockReturnValue({
        id: 'project-1',
        activeSceneId: 'scene-1',
      });
      mockProjectBindingService.getSceneTracks.mockResolvedValue([
        { id: 'db-track-1', engine_track_id: '1001' },
      ]);

      await simulateDeckPlay('loop-a', mockEngine, mockProjectBindingService);

      expect(mockEngine.deckStop).toHaveBeenCalledWith('loop-b');
      expect(mockEngine.deckStop).toHaveBeenCalledTimes(1);
    });
  });

  describe('deck exclusivity (one shared output)', () => {
    it('should stop loop-a when playing loop-b', async () => {
      mockEngine.deckList.mockResolvedValue({
        ok: true,
        data: {
          decks: [
            { id: 'loop-a', state: { isPlaying: true }, trackIds: ['1001'] },
            { id: 'loop-b', state: { isPlaying: false }, trackIds: ['3001'] },
          ],
        },
      });

      await simulateDeckPlay('loop-b', mockEngine, mockProjectBindingService);

      expect(mockEngine.deckStop).toHaveBeenCalledWith('loop-a');
      expect(mockEngine.deckStop).toHaveBeenCalledTimes(1);
      // loop-b's own tracks are unmuted (it's playing)
      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('3001', false);
    });

    it('does not stop a deck that is not playing', async () => {
      mockEngine.deckList.mockResolvedValue({
        ok: true,
        data: {
          decks: [
            { id: 'loop-a', state: { isPlaying: false }, trackIds: ['1001'] },
            { id: 'loop-b', state: { isPlaying: false }, trackIds: ['3001'] },
          ],
        },
      });

      await simulateDeckPlay('loop-b', mockEngine, mockProjectBindingService);

      expect(mockEngine.deckStop).not.toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('should handle deckList failure gracefully', async () => {
      mockEngine.deckList.mockResolvedValue({
        ok: false,
        data: undefined,
      });

      await simulateDeckPlay('loop-a', mockEngine, mockProjectBindingService);

      expect(mockEngine.deckList).toHaveBeenCalled();
      expect(mockEngine.deckStop).not.toHaveBeenCalled();
      expect(mockEngine.setTrackMute).not.toHaveBeenCalled();
    });

    it('should handle empty track lists gracefully', async () => {
      mockEngine.deckList.mockResolvedValue({
        ok: true,
        data: {
          decks: [
            { id: 'loop-a', state: { isPlaying: false }, trackIds: [] },
            { id: 'loop-b', state: { isPlaying: false }, trackIds: [] },
          ],
        },
      });

      await simulateDeckPlay('loop-a', mockEngine, mockProjectBindingService);

      // No mute calls (empty track lists)
      expect(mockEngine.setTrackMute).not.toHaveBeenCalled();
    });
  });
});
