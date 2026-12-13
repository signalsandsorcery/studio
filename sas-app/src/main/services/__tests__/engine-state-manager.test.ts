/**
 * Tests for EngineStateManager
 *
 * Tests the central state manager for the legacy engine including:
 * - Event handling (trackStateChanged, deckStateChanged, projectLoaded)
 * - State caching (getState, refreshState)
 * - IPC broadcasting to renderer
 * - Singleton pattern
 */

// Mock electron BEFORE any imports
jest.mock('electron', () => ({
  app: {
    getPath: jest.fn().mockReturnValue('/mock/user/data'),
    isPackaged: false,
    getAppPath: jest.fn().mockReturnValue('/mock/app'),
  },
  BrowserWindow: jest.fn(),
}));

// Mock the ipc module to avoid pulling in index.ts dependencies
jest.mock('../../ipc', () => ({
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getDbUuidForEngineTrackId: jest.fn().mockImplementation(((id: string) => id) as any),
}));

// Mock PlaybackRuleEngine for state sync testing
const mockSyncPlayingState = jest.fn();
jest.mock('../playback-rule-engine', () => ({
  getPlaybackRuleEngine: jest.fn().mockReturnValue({
    syncPlayingState: mockSyncPlayingState,
  }),
}));

// Mock the render lock so the transport→deck playing bridge is testable in
// both the "free" and "render in progress" states.
const mockIsTransitionRenderInProgress = jest.fn().mockReturnValue(false);
jest.mock('../transition-render-lock', () => ({
  isTransitionRenderInProgress: (): boolean => mockIsTransitionRenderInProgress() as boolean,
}));

// Mock electron-log
jest.mock('electron-log', () => ({
  transports: {
    file: {
      resolvePathFn: null,
    },
    console: {
      format: null,
    },
  },
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type { BrowserWindow } from 'electron';
import type { EngineClient, EngineEvent } from '../../../audio-engine/engine-client';
import type { TrackInfo } from '../../../audio-engine/bridge-interface';
import type { DeckInfo } from '../../../shared/types/deck.types';

// Import after mocks are set up
import { EngineStateManager, getEngineStateManager, type EngineState } from '../engine-state-manager';

// Mock event listener callback
type EngineEventListener = (event: EngineEvent) => void;
let eventListener: EngineEventListener | null = null;

// Mock EngineClient
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockEngine: Record<string, any> = {
  onEvent: jest.fn((listener: EngineEventListener) => {
    eventListener = listener;
    return () => {
      eventListener = null;
    };
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getTrackList: jest.fn<any>().mockResolvedValue({
    ok: true,
    data: [] as TrackInfo[],
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  deckList: jest.fn<any>().mockResolvedValue({
    ok: true,
    data: {
      decks: [] as DeckInfo[],
    },
  }),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  projectGetInfo: jest.fn<any>().mockResolvedValue({
    ok: true,
    data: {
      filePath: '/test/project.sas',
    },
  }),
};

// Mock BrowserWindow
const mockWebContents = {
  send: jest.fn(),
};

const mockMainWindow = {
  webContents: mockWebContents,
  isDestroyed: jest.fn().mockReturnValue(false),
} as unknown as BrowserWindow;

describe('EngineStateManager', () => {
  beforeEach(() => {
    // Reset mocks before each test
    jest.clearAllMocks();
    eventListener = null;

    // Reset singleton state
    const manager = getEngineStateManager();
    manager.shutdown();
  });

  afterEach(() => {
    // Clean up singleton
    const manager = getEngineStateManager();
    manager.shutdown();
  });

  describe('Singleton Pattern', () => {
    it('should return the same instance', () => {
      const instance1 = getEngineStateManager();
      const instance2 = getEngineStateManager();
      expect(instance1).toBe(instance2);
    });

    it('should return the same instance via static method', () => {
      const instance1 = EngineStateManager.getInstance();
      const instance2 = EngineStateManager.getInstance();
      expect(instance1).toBe(instance2);
    });
  });

  describe('Initialization', () => {
    it('should subscribe to engine events on initialize', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      expect(mockEngine.onEvent).toHaveBeenCalled();
      expect(eventListener).not.toBeNull();
    });

    it('should fetch initial state on initialize', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      expect(mockEngine.getTrackList).toHaveBeenCalled();
      expect(mockEngine.deckList).toHaveBeenCalled();
      expect(mockEngine.projectGetInfo).toHaveBeenCalled();
    });
  });

  describe('State Caching', () => {
    it('getState returns empty state before initialization', () => {
      const manager = getEngineStateManager();
      const state = manager.getState();

      expect(state.connected).toBe(false);
      expect(state.projectPath).toBeNull();
      expect(state.tracks).toEqual({});
      expect(state.decks).toEqual({});
    });

    it('getState returns cached state after initialization', async () => {
      // Engine returns volume in dB - 0dB = unity gain (linear 1.0)
      (mockEngine.getTrackList as jest.Mock<() => Promise<unknown>>).mockResolvedValueOnce({
        ok: true,
        data: [
          { id: 'track-1', name: 'Bass', muted: false, solo: false, volume: 0, pan: 0 }, // 0dB = 1.0 linear
        ],
      });

      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);
      const state = manager.getState();

      expect(state.connected).toBe(true);
      expect(state.tracks['track-1']).toBeDefined();
      expect(state.tracks['track-1'].name).toBe('Bass');
    });
  });

  describe('Event Handling - trackStateChanged', () => {
    it('handles trackStateChanged event - muted', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // Simulate engine event
      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'track-abc',
          property: 'muted',
          value: true,
        },
      };

      eventListener!(event);

      const state = manager.getState();
      expect(state.tracks['track-abc'].muted).toBe(true);
    });

    it('handles trackStateChanged event - solo', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'track-abc',
          property: 'solo',
          value: true,
        },
      };

      eventListener!(event);

      const state = manager.getState();
      expect(state.tracks['track-abc'].solo).toBe(true);
    });

    it('handles trackStateChanged event - volume (dB to slider conversion)', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // trackStateChanged events broadcast raw dB (not slider position)
      // The EngineStateManager must convert dB → slider position (0-1)
      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'track-abc',
          property: 'volume',
          value: -6, // -6 dB from engine event
        },
      };

      eventListener!(event);

      const state = manager.getState();
      // -6 dB → dbToSlider(-6) ≈ 0.563 (power curve mapping)
      const { dbToSlider } = require('../../../shared/utils/volume-conversion');
      expect(state.tracks['track-abc'].volume).toBeCloseTo(dbToSlider(-6), 2);
    });

    it('handles trackStateChanged event - volume 0 dB (unity)', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'track-abc',
          property: 'volume',
          value: 0, // 0 dB = unity gain
        },
      };

      eventListener!(event);

      const state = manager.getState();
      // 0 dB → slider 0.75 (SLIDER_UNITY)
      expect(state.tracks['track-abc'].volume).toBeCloseTo(0.75, 2);
    });

    it('handles trackStateChanged event - volume -60 dB (silence)', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'track-abc',
          property: 'volume',
          value: -60, // -60 dB = silence
        },
      };

      eventListener!(event);

      const state = manager.getState();
      // -60 dB → 0 (silence)
      expect(state.tracks['track-abc'].volume).toBe(0);
    });

    it('handles trackStateChanged event - pan', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'track-abc',
          property: 'pan',
          value: -0.5,
        },
      };

      eventListener!(event);

      const state = manager.getState();
      expect(state.tracks['track-abc'].pan).toBe(-0.5);
    });

    it('creates track entry if not exists', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // Initially no tracks
      expect(manager.getState().tracks['new-track']).toBeUndefined();

      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'new-track',
          property: 'muted',
          value: true,
        },
      };

      eventListener!(event);

      expect(manager.getState().tracks['new-track']).toBeDefined();
      expect(manager.getState().tracks['new-track'].muted).toBe(true);
    });
  });

  describe('Event Handling - deckStateChanged', () => {
    it('handles deckStateChanged event - playing', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'left',
          property: 'playing',
          value: true,
        },
      };

      eventListener!(event);

      const state = manager.getState();
      expect(state.decks['left'].playing).toBe(true);
    });

    it('syncs playing state to PlaybackRuleEngine when property is playing', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // Clear previous calls from initialization
      mockSyncPlayingState.mockClear();

      // Send playing=true event
      const playEvent: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'loop-a',
          property: 'playing',
          value: true,
        },
      };

      eventListener!(playEvent);

      expect(mockSyncPlayingState).toHaveBeenCalledWith('loop-a', true);

      // Clear and test playing=false
      mockSyncPlayingState.mockClear();

      const stopEvent: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'loop-a',
          property: 'playing',
          value: false,
        },
      };

      eventListener!(stopEvent);

      expect(mockSyncPlayingState).toHaveBeenCalledWith('loop-a', false);
    });

    it('does NOT sync to PlaybackRuleEngine for non-playing properties', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // Clear previous calls
      mockSyncPlayingState.mockClear();

      // Send muted event (should NOT trigger sync)
      const mutedEvent: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'loop-a',
          property: 'muted',
          value: true,
        },
      };

      eventListener!(mutedEvent);

      expect(mockSyncPlayingState).not.toHaveBeenCalled();

      // Send bpm event (should NOT trigger sync)
      const bpmEvent: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'loop-a',
          property: 'bpm',
          value: 140,
        },
      };

      eventListener!(bpmEvent);

      expect(mockSyncPlayingState).not.toHaveBeenCalled();
    });

    it('handles deckStateChanged event - muted', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'right',
          property: 'muted',
          value: true,
        },
      };

      eventListener!(event);

      const state = manager.getState();
      expect(state.decks['right'].muted).toBe(true);
    });

    it('handles deckStateChanged event - bpm', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'transition',
          property: 'bpm',
          value: 140,
        },
      };

      eventListener!(event);

      const state = manager.getState();
      expect(state.decks['transition'].bpm).toBe(140);
    });

    it('creates deck entry if not exists', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      expect(manager.getState().decks['new-deck']).toBeUndefined();

      const event: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'new-deck',
          property: 'playing',
          value: true,
        },
      };

      eventListener!(event);

      expect(manager.getState().decks['new-deck']).toBeDefined();
      expect(manager.getState().decks['new-deck'].playing).toBe(true);
    });
  });

  describe('Event Handling - transportStateChanged playing bridge (loop-a)', () => {
    // The play button is driven by engine:deckStateChanged{playing}. The C++
    // DeckManager's flag and the legacy-engine transport are set by separate RPCs
    // with nothing reconciling them, so transport events — engine truth — are
    // bridged to loop-a deck state. These tests pin that binding.

    const transportPlayingEvent = (value: boolean): EngineEvent => ({
      eventName: 'transportStateChanged',
      params: { position: 0, property: 'playing', value },
    });

    beforeEach(() => {
      mockIsTransitionRenderInProgress.mockReturnValue(false);
    });

    it('bridges transport playing=true to loop-a deck state, rule engine, and renderer', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);
      mockSyncPlayingState.mockClear();
      mockWebContents.send.mockClear();

      eventListener!(transportPlayingEvent(true));

      expect(manager.getState().decks['loop-a'].playing).toBe(true);
      expect(mockSyncPlayingState).toHaveBeenCalledWith('loop-a', true);
      expect(mockWebContents.send).toHaveBeenCalledWith(
        'engine:deckStateChanged',
        expect.objectContaining({ deckId: 'loop-a', property: 'playing', value: true })
      );
    });

    it('bridges transport playing=false when the deck flag still says playing', async () => {
      // The desync case: deck flag stuck true, transport actually stopped.
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      eventListener!({
        eventName: 'deckStateChanged',
        params: { deckId: 'loop-a', property: 'playing', value: true },
      });
      expect(manager.getState().decks['loop-a'].playing).toBe(true);
      mockSyncPlayingState.mockClear();
      mockWebContents.send.mockClear();

      eventListener!(transportPlayingEvent(false));

      expect(manager.getState().decks['loop-a'].playing).toBe(false);
      expect(mockSyncPlayingState).toHaveBeenCalledWith('loop-a', false);
      expect(mockWebContents.send).toHaveBeenCalledWith(
        'engine:deckStateChanged',
        expect.objectContaining({ deckId: 'loop-a', property: 'playing', value: false })
      );
    });

    it('is a no-op when the deck flag already agrees (normal deckPlay flow)', async () => {
      // deckPlay() emits deckStateChanged BEFORE transportPlay() — the bridge
      // must not double-broadcast on the second, agreeing event.
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      eventListener!({
        eventName: 'deckStateChanged',
        params: { deckId: 'loop-a', property: 'playing', value: true },
      });
      mockSyncPlayingState.mockClear();
      mockWebContents.send.mockClear();

      eventListener!(transportPlayingEvent(true));

      expect(mockSyncPlayingState).not.toHaveBeenCalled();
      const deckBroadcasts = mockWebContents.send.mock.calls.filter(
        ([channel]) => channel === 'engine:deckStateChanged'
      );
      expect(deckBroadcasts).toEqual([]);
    });

    it('never touches loop-b (SimpleLoopPlayer, not the transport)', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      eventListener!({
        eventName: 'deckStateChanged',
        params: { deckId: 'loop-b', property: 'playing', value: true },
      });
      mockSyncPlayingState.mockClear();

      eventListener!(transportPlayingEvent(false));

      expect(manager.getState().decks['loop-b'].playing).toBe(true);
      expect(mockSyncPlayingState).not.toHaveBeenCalledWith('loop-b', false);
    });

    it('ignores transport playing events while the render lock is held', async () => {
      // Renders drive the transport without any deck logically playing;
      // bridging those events would flash the play button on every bounce.
      mockIsTransitionRenderInProgress.mockReturnValue(true);

      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);
      mockSyncPlayingState.mockClear();
      mockWebContents.send.mockClear();

      eventListener!(transportPlayingEvent(true));

      expect(manager.getState().decks['loop-a']?.playing ?? false).toBe(false);
      expect(mockSyncPlayingState).not.toHaveBeenCalled();
      const deckBroadcasts = mockWebContents.send.mock.calls.filter(
        ([channel]) => channel === 'engine:deckStateChanged'
      );
      expect(deckBroadcasts).toEqual([]);
    });

    it('creates the loop-a deck entry when the transport starts before any deck event', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);
      expect(manager.getState().decks['loop-a']).toBeUndefined();

      eventListener!(transportPlayingEvent(true));

      expect(manager.getState().decks['loop-a']).toBeDefined();
      expect(manager.getState().decks['loop-a'].playing).toBe(true);
    });

    it('leaves graphReady handling untouched', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);
      mockWebContents.send.mockClear();

      eventListener!({
        eventName: 'transportStateChanged',
        params: { property: 'graphReady', value: true },
      });

      expect(manager.getState().graphReady).toBe(true);
      expect(mockWebContents.send).toHaveBeenCalledWith('engine:graphReady', { graphReady: true });
    });
  });

  describe('Event Handling - performanceDeckStateChanged (Phase 3 #1)', () => {
    it('caches loop-b playing state from playing=true event', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      eventListener!({
        eventName: 'performanceDeckStateChanged',
        params: { property: 'playing', value: true },
      });

      expect(manager.getState().decks['loop-b']?.playing).toBe(true);
    });

    it('caches loop-b playing=false', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      eventListener!({
        eventName: 'performanceDeckStateChanged',
        params: { property: 'playing', value: true },
      });
      eventListener!({
        eventName: 'performanceDeckStateChanged',
        params: { property: 'playing', value: false },
      });

      expect(manager.getState().decks['loop-b']?.playing).toBe(false);
    });

    it('syncs loop-b playing state to PlaybackRuleEngine on play/stop', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      mockSyncPlayingState.mockClear();

      eventListener!({
        eventName: 'performanceDeckStateChanged',
        params: { property: 'playing', value: true },
      });
      expect(mockSyncPlayingState).toHaveBeenCalledWith('loop-b', true);

      mockSyncPlayingState.mockClear();
      eventListener!({
        eventName: 'performanceDeckStateChanged',
        params: { property: 'playing', value: false },
      });
      expect(mockSyncPlayingState).toHaveBeenCalledWith('loop-b', false);
    });

    it('does NOT sync to PlaybackRuleEngine on queuedLoop changes', async () => {
      // queuedLoop is a UI hint, not a deck-state truth. Routing it into
      // syncPlayingState would flip the rule engine's `isPlaying` flag and
      // break exclusivity decisions.
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      mockSyncPlayingState.mockClear();
      eventListener!({
        eventName: 'performanceDeckStateChanged',
        params: { property: 'queuedLoop', value: true, sceneId: 'scene-x' },
      });
      expect(mockSyncPlayingState).not.toHaveBeenCalled();
    });

    it('rebroadcasts to renderer via engine:performanceDeckStateChanged', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      mockWebContents.send.mockClear();
      eventListener!({
        eventName: 'performanceDeckStateChanged',
        params: { property: 'playing', value: true },
      });

      expect(mockWebContents.send).toHaveBeenCalledWith(
        'engine:performanceDeckStateChanged',
        expect.objectContaining({ property: 'playing', value: true }),
      );
    });

    it('creates the loop-b deck cache on first event (defensive — no project loaded yet)', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      expect(manager.getState().decks['loop-b']).toBeUndefined();

      eventListener!({
        eventName: 'performanceDeckStateChanged',
        params: { property: 'playing', value: true },
      });

      expect(manager.getState().decks['loop-b']).toBeDefined();
      expect(manager.getState().decks['loop-b'].playing).toBe(true);
    });

    it('ignores events with no `property` field (malformed)', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      mockWebContents.send.mockClear();
      mockSyncPlayingState.mockClear();
      eventListener!({
        eventName: 'performanceDeckStateChanged',
        params: { value: true },
      });

      expect(mockSyncPlayingState).not.toHaveBeenCalled();
      // No re-broadcast either — the bridge bails before broadcasting.
      const performanceCalls = mockWebContents.send.mock.calls.filter(
        (c) => c[0] === 'engine:performanceDeckStateChanged'
      );
      expect(performanceCalls).toHaveLength(0);
    });
  });

  describe('Event Handling - projectLoaded', () => {
    it('handles projectLoaded event with full state', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // Engine sends volume as linear 0-1 (via getSliderPos())
      const event: EngineEvent = {
        eventName: 'projectLoaded',
        params: {
          filePath: '/new/project.sas',
          tracks: [
            { id: 'track-1', name: 'Bass', muted: false, solo: false, volume: 0.75, pan: 0 }, // Linear 0-1
            { id: 'track-2', name: 'Drums', muted: true, solo: false, volume: 0.5, pan: 0.2 }, // Linear 0-1
          ],
          decks: {
            decks: [
              {
                id: 'left',
                trackIds: ['track-1'],
                state: { isPlaying: true, isMuted: false, bpm: 128, loopBars: 4 },
              },
            ],
          },
        },
      };

      eventListener!(event);

      const state = manager.getState();
      expect(state.projectPath).toBe('/new/project.sas');
      expect(state.connected).toBe(true);
      expect(Object.keys(state.tracks).length).toBe(2);
      expect(state.tracks['track-1'].name).toBe('Bass');
      expect(state.tracks['track-2'].muted).toBe(true);
      expect(state.decks['left'].playing).toBe(true);
      expect(state.decks['left'].bpm).toBe(128);
    });
  });

  describe('Event Handling - trackAssignedToDeck', () => {
    it('adds track to deck', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // First create the deck
      const deckEvent: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'left',
          property: 'playing',
          value: false,
        },
      };
      eventListener!(deckEvent);

      // Then assign track
      const event: EngineEvent = {
        eventName: 'trackAssignedToDeck',
        params: {
          trackId: 'track-1',
          deckId: 'left',
        },
      };

      eventListener!(event);

      const state = manager.getState();
      expect(state.decks['left'].trackIds).toContain('track-1');
    });

    it('removes track from previous deck when reassigned', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // Setup initial state with track on left deck (volume in dB: 0dB = 1.0 linear)
      const projectEvent: EngineEvent = {
        eventName: 'projectLoaded',
        params: {
          filePath: '/test.sas',
          tracks: [{ id: 'track-1', name: 'Track', muted: false, solo: false, volume: 0, pan: 0 }], // 0dB = 1.0 linear
          decks: {
            decks: [
              { id: 'left', trackIds: ['track-1'], state: { isPlaying: false, isMuted: false, bpm: 120, loopBars: 4 } },
              { id: 'right', trackIds: [], state: { isPlaying: false, isMuted: false, bpm: 120, loopBars: 4 } },
            ],
          },
        },
      };
      eventListener!(projectEvent);

      // Reassign track to right deck
      const event: EngineEvent = {
        eventName: 'trackAssignedToDeck',
        params: {
          trackId: 'track-1',
          deckId: 'right',
        },
      };

      eventListener!(event);

      const state = manager.getState();
      expect(state.decks['left'].trackIds).not.toContain('track-1');
      expect(state.decks['right'].trackIds).toContain('track-1');
    });
  });

  describe('Event Handling - allDecksStopped', () => {
    it('sets all decks to not playing', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // Setup playing decks
      const projectEvent: EngineEvent = {
        eventName: 'projectLoaded',
        params: {
          filePath: '/test.sas',
          tracks: [],
          decks: {
            decks: [
              { id: 'left', trackIds: [], state: { isPlaying: true, isMuted: false, bpm: 120, loopBars: 4 } },
              { id: 'right', trackIds: [], state: { isPlaying: true, isMuted: false, bpm: 120, loopBars: 4 } },
            ],
          },
        },
      };
      eventListener!(projectEvent);

      expect(manager.getState().decks['left'].playing).toBe(true);
      expect(manager.getState().decks['right'].playing).toBe(true);

      // Stop all decks
      const event: EngineEvent = {
        eventName: 'allDecksStopped',
        params: {},
      };

      eventListener!(event);

      expect(manager.getState().decks['left'].playing).toBe(false);
      expect(manager.getState().decks['right'].playing).toBe(false);
    });
  });

  describe('IPC Broadcasting', () => {
    it('broadcasts to renderer on state change', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'track-1',
          property: 'muted',
          value: true,
        },
      };

      eventListener!(event);

      // Per-track update fires IMMEDIATELY (un-coalesced) for instant reactivity
      expect(mockWebContents.send).toHaveBeenCalledWith(
        'engine:trackStateChanged',
        expect.objectContaining({
          trackId: 'track-1',
          property: 'muted',
          value: true,
        })
      );

      // The full-state snapshot is now COALESCED (debounced ~16ms) to collapse
      // bulk-mute storms — it has not fired synchronously...
      expect(mockWebContents.send).not.toHaveBeenCalledWith('engine:stateChanged', expect.any(Object));
      // ...but it does fire once the coalesce window elapses.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(mockWebContents.send).toHaveBeenCalledWith('engine:stateChanged', expect.any(Object));
    });

    it('does not broadcast if window is destroyed', async () => {
      const destroyedWindow = {
        webContents: mockWebContents,
        isDestroyed: jest.fn().mockReturnValue(true),
      } as unknown as BrowserWindow;

      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, destroyedWindow);

      // Clear mocks from initialization
      jest.clearAllMocks();

      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'track-1',
          property: 'muted',
          value: true,
        },
      };

      eventListener!(event);

      // Should not have called send since window is destroyed
      expect(mockWebContents.send).not.toHaveBeenCalled();
    });

    it('broadcasts deck changes via specific channel', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'deckStateChanged',
        params: {
          deckId: 'left',
          property: 'playing',
          value: true,
        },
      };

      eventListener!(event);

      expect(mockWebContents.send).toHaveBeenCalledWith(
        'engine:deckStateChanged',
        expect.objectContaining({
          deckId: 'left',
          property: 'playing',
          value: true,
        })
      );
    });

    it('broadcasts project loaded via specific channel', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const event: EngineEvent = {
        eventName: 'projectLoaded',
        params: {
          filePath: '/test.sas',
          tracks: [],
          decks: { decks: [] },
        },
      };

      eventListener!(event);

      expect(mockWebContents.send).toHaveBeenCalledWith('engine:projectLoaded', expect.any(Object));
    });
  });

  // ==========================================================================
  // Coalesced full-state broadcast — the translation/broadcast STORM fix.
  // Pre-fix: every engine event synchronously rebuilt + broadcast the full state
  // snapshot, and the rebuild (getState) re-translates EVERY track id. A scene
  // activation that mutes every non-active scene fired one event per track, so a
  // project with N tracks paid O(events × N) translations per play (observed:
  // 869,177 getDbUuidForEngineTrackId calls in one session; 137MB log).
  // Post-fix: per-track `engine:trackStateChanged` stays immediate, but the full
  // `engine:stateChanged` snapshot is coalesced to one broadcast per frame.
  // ==========================================================================
  describe('Coalesced full-state broadcast (storm fix)', () => {
    const seedTracks = (n: number): EngineEvent => ({
      eventName: 'projectLoaded',
      params: {
        filePath: '/p.sas',
        tracks: Array.from({ length: n }, (_, i) => ({
          id: `t${i}`, name: `T${i}`, muted: false, solo: false, volume: 0.75, pan: 0,
        })),
        decks: { decks: [] },
      },
    });
    const muteEvent = (trackId: string, value: boolean): EngineEvent => ({
      eventName: 'trackStateChanged',
      params: { trackId, property: 'muted', value },
    });
    const sends = (channel: string): unknown[] =>
      mockWebContents.send.mock.calls.filter((c) => c[0] === channel);

    it('collapses a 50-event bulk-mute burst into ONE full-state broadcast', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);
      eventListener!(seedTracks(10));
      mockWebContents.send.mockClear();

      // Simulate the scene-activation mute storm: 50 toggles across 10 tracks.
      for (let i = 0; i < 50; i++) eventListener!(muteEvent(`t${i % 10}`, i % 2 === 0));

      // Each event still pushes its own immediate per-track message...
      expect(sends('engine:trackStateChanged')).toHaveLength(50);
      // ...but NOT one full snapshot per event — they coalesce into a single
      // pending broadcast that has not fired yet.
      expect(sends('engine:stateChanged')).toHaveLength(0);

      await new Promise((r) => setTimeout(r, 40));
      expect(sends('engine:stateChanged')).toHaveLength(1);
    });

    it('translates O(events + tracks), NOT O(events × tracks)', async () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getDbUuidForEngineTrackId } = require('../../ipc') as { getDbUuidForEngineTrackId: jest.Mock };
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);
      eventListener!(seedTracks(10));
      getDbUuidForEngineTrackId.mockClear();

      for (let i = 0; i < 50; i++) eventListener!(muteEvent(`t${i % 10}`, i % 2 === 0));

      // Before the coalesce window: exactly one translation per event (for the
      // targeted message) — the full re-translation has NOT run per event.
      const duringBurst = getDbUuidForEngineTrackId.mock.calls.length;
      expect(duringBurst).toBe(50); // pre-fix the storm would already be climbing toward 50×10

      await new Promise((r) => setTimeout(r, 40));
      // The single coalesced getState() re-translates the 10 tracks exactly once.
      const total = getDbUuidForEngineTrackId.mock.calls.length;
      expect(total - duringBurst).toBe(10);
      expect(total).toBeLessThan(100); // pre-fix: 50 + 50×10 = 550
    });

    it('the coalesced snapshot reflects the FINAL state of the burst (last write wins)', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);
      eventListener!(seedTracks(1));
      mockWebContents.send.mockClear();

      eventListener!(muteEvent('t0', true));
      eventListener!(muteEvent('t0', false)); // final value

      await new Promise((r) => setTimeout(r, 40));
      const snapshots = sends('engine:stateChanged') as Array<[string, EngineState]>;
      expect(snapshots).toHaveLength(1);
      expect(snapshots[0][1].tracks['t0'].muted).toBe(false);
    });

    it('does not leak a pending broadcast after shutdown', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);
      eventListener!(muteEvent('t0', true)); // arms the coalesce timer
      mockWebContents.send.mockClear();

      manager.shutdown(); // must cancel the pending timer

      await new Promise((r) => setTimeout(r, 40));
      expect(sends('engine:stateChanged')).toHaveLength(0);
    });
  });

  describe('refreshState', () => {
    it('fetches current state from engine', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      // Clear mocks from initialization
      jest.clearAllMocks();

      // Engine returns volume as linear 0-1
      (mockEngine.getTrackList as jest.Mock<() => Promise<unknown>>).mockResolvedValueOnce({
        ok: true,
        data: [
          { id: 'refreshed-track', name: 'Refreshed', muted: false, solo: true, volume: 0.75, pan: 0.1 }, // Linear 0-1
        ],
      });

      await manager.refreshState();

      expect(mockEngine.getTrackList).toHaveBeenCalled();
      expect(mockEngine.deckList).toHaveBeenCalled();
      expect(mockEngine.projectGetInfo).toHaveBeenCalled();

      const state = manager.getState();
      expect(state.tracks['refreshed-track']).toBeDefined();
      expect(state.tracks['refreshed-track'].solo).toBe(true);
    });
  });

  describe('setMainWindow', () => {
    it('updates the main window reference', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      const newWebContents = { send: jest.fn() };
      const newWindow = {
        webContents: newWebContents,
        isDestroyed: jest.fn().mockReturnValue(false),
      } as unknown as BrowserWindow;

      manager.setMainWindow(newWindow);

      // Trigger an event
      const event: EngineEvent = {
        eventName: 'trackStateChanged',
        params: {
          trackId: 'track-1',
          property: 'muted',
          value: true,
        },
      };

      eventListener!(event);

      // Should broadcast to new window
      expect(newWebContents.send).toHaveBeenCalled();
    });
  });

  describe('shutdown', () => {
    it('cleans up subscriptions and resets state', async () => {
      const manager = getEngineStateManager();
      await manager.initialize(mockEngine as EngineClient, mockMainWindow);

      manager.shutdown();

      const state = manager.getState();
      expect(state.connected).toBe(false);
      expect(state.projectPath).toBeNull();
      expect(state.tracks).toEqual({});
      expect(state.decks).toEqual({});
    });
  });
});
