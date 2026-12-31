/**
 * Tests for EngineContext
 *
 * Tests the event-driven state management for the engine.
 * Verifies that:
 * - State updates come from engine events
 * - Commands dispatch to IPC handlers
 * - Hooks provide correct state access
 */

import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import {
  EngineProvider,
  useEngine,
  useTrackState,
  useDeckState,
  EngineState,
  EngineTrackState,
  EngineDeckState,
} from '../EngineContext';

// Event callback storage for simulating engine events
type EventCallback<T> = (data: T) => void;
const eventCallbacks: {
  stateChanged: EventCallback<EngineState> | null;
  trackStateChanged: EventCallback<{
    trackId: string;
    property: string;
    value: unknown;
    track: EngineTrackState;
  }> | null;
  deckStateChanged: EventCallback<{
    deckId: string;
    property: string;
    value: unknown;
    deck: EngineDeckState;
  }> | null;
  projectLoaded: EventCallback<EngineState> | null;
  projectLoadingState: EventCallback<{ loading: boolean; saving?: true; progress?: { doneBytes: number; totalBytes: number } }> | null;
} = {
  stateChanged: null,
  trackStateChanged: null,
  deckStateChanged: null,
  projectLoaded: null,
  projectLoadingState: null,
};

// Mock window.electronAPI
const mockElectronAPI = {
  engineState: {
    getState: jest.fn().mockResolvedValue({
      success: true,
      state: {
        connected: true,
        projectPath: '/test/project.sas',
        tracks: {},
        decks: {},
      },
    }),
    refreshState: jest.fn().mockResolvedValue({
      success: true,
      state: {
        connected: true,
        projectPath: '/test/project.sas',
        tracks: {},
        decks: {},
      },
    }),
    onStateChanged: jest.fn((callback: EventCallback<EngineState>) => {
      eventCallbacks.stateChanged = callback;
      return jest.fn(); // Return unsubscribe function
    }),
    onTrackStateChanged: jest.fn(
      (
        callback: EventCallback<{
          trackId: string;
          property: string;
          value: unknown;
          track: EngineTrackState;
        }>
      ) => {
        eventCallbacks.trackStateChanged = callback;
        return jest.fn();
      }
    ),
    onDeckStateChanged: jest.fn(
      (
        callback: EventCallback<{
          deckId: string;
          property: string;
          value: unknown;
          deck: EngineDeckState;
        }>
      ) => {
        eventCallbacks.deckStateChanged = callback;
        return jest.fn();
      }
    ),
    onProjectLoaded: jest.fn((callback: EventCallback<EngineState>) => {
      eventCallbacks.projectLoaded = callback;
      return jest.fn();
    }),
    onProjectLoadingState: jest.fn((callback: EventCallback<{ loading: boolean; saving?: true; progress?: { doneBytes: number; totalBytes: number } }>) => {
      eventCallbacks.projectLoadingState = callback;
      return jest.fn();
    }),
  },
  trackControl: {
    setMute: jest.fn().mockResolvedValue({ success: true }),
    setSolo: jest.fn().mockResolvedValue({ success: true }),
    setVolume: jest.fn().mockResolvedValue({ success: true }),
    setPan: jest.fn().mockResolvedValue({ success: true }),
  },
  deck: {
    play: jest.fn().mockResolvedValue({ success: true }),
    stop: jest.fn().mockResolvedValue({ success: true }),
    stopAll: jest.fn().mockResolvedValue({ success: true }),
    setBPM: jest.fn().mockResolvedValue({ success: true }),
  },
};

beforeAll(() => {
  (window as unknown as { electronAPI: typeof mockElectronAPI }).electronAPI = mockElectronAPI;
});

afterEach(() => {
  jest.clearAllMocks();
  eventCallbacks.stateChanged = null;
  eventCallbacks.trackStateChanged = null;
  eventCallbacks.deckStateChanged = null;
  eventCallbacks.projectLoaded = null;
  eventCallbacks.projectLoadingState = null;
});

describe('EngineContext', () => {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <EngineProvider>{children}</EngineProvider>
  );

  describe('useEngine hook', () => {
    it('should throw error when used outside provider', () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      expect(() => {
        renderHook(() => useEngine());
      }).toThrow('useEngine must be used within an EngineProvider');

      consoleSpy.mockRestore();
    });

    it('should return context value when used within provider', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      expect(result.current.state).toBeDefined();
      expect(result.current.setTrackMute).toBeDefined();
      expect(result.current.setTrackSolo).toBeDefined();
      expect(result.current.setTrackVolume).toBeDefined();
      expect(result.current.setTrackPan).toBeDefined();
      expect(result.current.playDeck).toBeDefined();
      expect(result.current.stopDeck).toBeDefined();
    });
  });

  describe('State Management', () => {
    it('should fetch initial state on mount', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(mockElectronAPI.engineState.getState).toHaveBeenCalled();
        // The answer comes a moment after the question.
        expect(result.current.state.connected).toBe(true);
      });

      expect(result.current.state.projectPath).toBe('/test/project.sas');
    });

    it('should subscribe to engine events on mount', async () => {
      renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(mockElectronAPI.engineState.onStateChanged).toHaveBeenCalled();
        expect(mockElectronAPI.engineState.onTrackStateChanged).toHaveBeenCalled();
        expect(mockElectronAPI.engineState.onDeckStateChanged).toHaveBeenCalled();
        expect(mockElectronAPI.engineState.onProjectLoaded).toHaveBeenCalled();
      });
    });

    it('should update state on engine:stateChanged event', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.stateChanged).toBeDefined();
      });

      const newState: EngineState = {
        connected: true,
        projectPath: '/updated/project.sas',
        tracks: {
          'track-1': {
            id: 'track-1',
            name: 'Bass',
            muted: true,
            solo: false,
            volume: 0.8,
            pan: 0,
          },
        },
        decks: {},
      };

      act(() => {
        eventCallbacks.stateChanged!(newState);
      });

      expect(result.current.state.projectPath).toBe('/updated/project.sas');
      expect(result.current.state.tracks['track-1'].muted).toBe(true);
    });

    it('should update single track on engine:trackStateChanged event', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.trackStateChanged).toBeDefined();
      });

      const trackUpdate: EngineTrackState = {
        id: 'track-abc',
        name: 'Drums',
        muted: true,
        solo: false,
        volume: 0.9,
        pan: 0.2,
      };

      act(() => {
        eventCallbacks.trackStateChanged!({
          trackId: 'track-abc',
          property: 'muted',
          value: true,
          track: trackUpdate,
        });
      });

      expect(result.current.state.tracks['track-abc']).toBeDefined();
      expect(result.current.state.tracks['track-abc'].muted).toBe(true);
      expect(result.current.state.tracks['track-abc'].volume).toBe(0.9);
    });

    it('should update single deck on engine:deckStateChanged event', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.deckStateChanged).toBeDefined();
      });

      const deckUpdate: EngineDeckState = {
        id: 'deck-left',
        playing: true,
        muted: false,
        bpm: 128,
        loopBars: 4,
        trackIds: ['track-1', 'track-2'],
      };

      act(() => {
        eventCallbacks.deckStateChanged!({
          deckId: 'deck-left',
          property: 'playing',
          value: true,
          deck: deckUpdate,
        });
      });

      expect(result.current.state.decks['deck-left']).toBeDefined();
      expect(result.current.state.decks['deck-left'].playing).toBe(true);
      expect(result.current.state.decks['deck-left'].bpm).toBe(128);
    });

    it('should full state refresh on engine:projectLoaded event', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.projectLoaded).toBeDefined();
      });

      const loadedState: EngineState = {
        connected: true,
        projectPath: '/new/project.sas',
        tracks: {
          'new-track': {
            id: 'new-track',
            name: 'Lead',
            muted: false,
            solo: true,
            volume: 0.7,
            pan: -0.3,
          },
        },
        decks: {
          left: {
            id: 'left',
            playing: false,
            muted: false,
            bpm: 140,
            loopBars: 8,
            trackIds: ['new-track'],
          },
        },
      };

      act(() => {
        eventCallbacks.projectLoaded!(loadedState);
      });

      expect(result.current.state.projectPath).toBe('/new/project.sas');
      expect(result.current.state.tracks['new-track'].solo).toBe(true);
      expect(result.current.state.decks['left'].bpm).toBe(140);
    });
  });

  describe('Track Commands', () => {
    it('setTrackMute calls IPC handler', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.setTrackMute('track-1', true);
      });

      expect(mockElectronAPI.trackControl.setMute).toHaveBeenCalledWith({
        trackId: 'track-1',
        muted: true,
      });
    });

    it('setTrackMute applies optimistic update immediately', async () => {
      // Use a deferred promise so the IPC call doesn't resolve instantly
      let resolveIpc!: (value: { success: boolean }) => void;
      mockElectronAPI.trackControl.setMute.mockReturnValueOnce(
        new Promise<{ success: boolean }>((resolve) => {
          resolveIpc = resolve;
        })
      );

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      // Start the mute call but don't await — check state before IPC resolves
      let mutePromise: Promise<void>;
      act(() => {
        mutePromise = result.current.setTrackMute('track-opt', true);
      });

      // Optimistic update should already be in state
      expect(result.current.state.tracks['track-opt']).toBeDefined();
      expect(result.current.state.tracks['track-opt'].muted).toBe(true);

      // Now resolve the IPC call
      await act(async () => {
        resolveIpc({ success: true });
        await mutePromise!;
      });

      // State should remain muted
      expect(result.current.state.tracks['track-opt'].muted).toBe(true);
    });

    it('setTrackMute reverts on blocked response', async () => {
      mockElectronAPI.trackControl.setMute.mockResolvedValueOnce({
        success: true,
        blocked: true,
        reason: 'deck not playing',
      });

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.setTrackMute('track-blk', true);
      });

      // Should have reverted: muted was true optimistically, reverted to false
      expect(result.current.state.tracks['track-blk'].muted).toBe(false);
    });

    it('setTrackMute reverts on IPC exception', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockElectronAPI.trackControl.setMute.mockRejectedValueOnce(new Error('IPC failed'));

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.setTrackMute('track-err', true);
      });

      // Should have reverted
      expect(result.current.state.tracks['track-err'].muted).toBe(false);
      consoleSpy.mockRestore();
    });

    it('setTrackSolo calls IPC handler', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.setTrackSolo('track-2', true);
      });

      expect(mockElectronAPI.trackControl.setSolo).toHaveBeenCalledWith({
        trackId: 'track-2',
        solo: true,
      });
    });

    it('setTrackSolo applies optimistic update immediately', async () => {
      let resolveIpc!: (value: { success: boolean }) => void;
      mockElectronAPI.trackControl.setSolo.mockReturnValueOnce(
        new Promise<{ success: boolean }>((resolve) => {
          resolveIpc = resolve;
        })
      );

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      let soloPromise: Promise<void>;
      act(() => {
        soloPromise = result.current.setTrackSolo('track-sol', true);
      });

      // Optimistic update should already be in state
      expect(result.current.state.tracks['track-sol']).toBeDefined();
      expect(result.current.state.tracks['track-sol'].solo).toBe(true);

      await act(async () => {
        resolveIpc({ success: true });
        await soloPromise!;
      });

      expect(result.current.state.tracks['track-sol'].solo).toBe(true);
    });

    it('setTrackSolo reverts on blocked response', async () => {
      mockElectronAPI.trackControl.setSolo.mockResolvedValueOnce({
        success: true,
        blocked: true,
        reason: 'deck not playing',
      });

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.setTrackSolo('track-sblk', true);
      });

      expect(result.current.state.tracks['track-sblk'].solo).toBe(false);
    });

    it('setTrackSolo reverts on IPC exception', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockElectronAPI.trackControl.setSolo.mockRejectedValueOnce(new Error('IPC failed'));

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.setTrackSolo('track-serr', true);
      });

      expect(result.current.state.tracks['track-serr'].solo).toBe(false);
      consoleSpy.mockRestore();
    });

    it('engine event after optimistic update does not cause flicker', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.trackStateChanged).toBeDefined();
      });

      // Optimistic mute
      await act(async () => {
        await result.current.setTrackMute('track-flk', true);
      });

      expect(result.current.state.tracks['track-flk'].muted).toBe(true);

      // Engine event confirms the same value
      act(() => {
        eventCallbacks.trackStateChanged!({
          trackId: 'track-flk',
          property: 'muted',
          value: true,
          track: {
            id: 'track-flk',
            name: '',
            muted: true,
            solo: false,
            volume: 0.75,
            pan: 0,
          },
        });
      });

      // State should still be muted (no flicker to false and back)
      expect(result.current.state.tracks['track-flk'].muted).toBe(true);
    });

    it('setTrackVolume calls IPC handler', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.setTrackVolume('track-3', 0.75);
      });

      expect(mockElectronAPI.trackControl.setVolume).toHaveBeenCalledWith({
        trackId: 'track-3',
        volume: 0.75,
      });
    });

    it('setTrackPan calls IPC handler', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.setTrackPan('track-4', -0.5);
      });

      expect(mockElectronAPI.trackControl.setPan).toHaveBeenCalledWith({
        trackId: 'track-4',
        pan: -0.5,
      });
    });
  });

  describe('Deck Commands', () => {
    it('playDeck calls IPC handler', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.playDeck('left');
      });

      expect(mockElectronAPI.deck.play).toHaveBeenCalledWith('left');
    });

    it('stopDeck calls IPC handler', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.stopDeck('right');
      });

      expect(mockElectronAPI.deck.stop).toHaveBeenCalledWith('right');
    });

    it('stopAllDecks calls IPC handler', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.stopAllDecks();
      });

      expect(mockElectronAPI.deck.stopAll).toHaveBeenCalled();
    });

    it('setDeckBPM calls IPC handler', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.setDeckBPM('transition', 135);
      });

      expect(mockElectronAPI.deck.setBPM).toHaveBeenCalledWith('transition', 135);
    });
  });

  describe('refreshState', () => {
    it('should call IPC refreshState and update state', async () => {
      const refreshedState: EngineState = {
        connected: true,
        projectPath: '/refreshed/project.sas',
        tracks: {},
        decks: {},
      };

      mockElectronAPI.engineState.refreshState.mockResolvedValueOnce({
        success: true,
        state: refreshedState,
      });

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      await act(async () => {
        await result.current.refreshState();
      });

      expect(mockElectronAPI.engineState.refreshState).toHaveBeenCalled();
      expect(result.current.state.projectPath).toBe('/refreshed/project.sas');
    });
  });

  describe('getTrackState', () => {
    it('should return track state by ID', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.stateChanged).toBeDefined();
      });

      // Add a track via state change
      const stateWithTrack: EngineState = {
        connected: true,
        projectPath: '/test/project.sas',
        tracks: {
          'my-track': {
            id: 'my-track',
            name: 'My Track',
            muted: false,
            solo: false,
            volume: 1.0,
            pan: 0,
          },
        },
        decks: {},
      };

      act(() => {
        eventCallbacks.stateChanged!(stateWithTrack);
      });

      const trackState = result.current.getTrackState('my-track');
      expect(trackState).toBeDefined();
      expect(trackState?.name).toBe('My Track');
      expect(trackState?.volume).toBe(1.0);
    });

    it('should return undefined for unknown track', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      const trackState = result.current.getTrackState('nonexistent-track');
      expect(trackState).toBeUndefined();
    });
  });

  describe('useTrackState hook', () => {
    it('should return track state by ID', async () => {
      // Setup state with a track
      mockElectronAPI.engineState.getState.mockResolvedValueOnce({
        success: true,
        state: {
          connected: true,
          projectPath: '/test/project.sas',
          tracks: {
            'track-123': {
              id: 'track-123',
              name: 'Synth',
              muted: true,
              solo: false,
              volume: 0.6,
              pan: 0.1,
            },
          },
          decks: {},
        },
      });

      const { result } = renderHook(() => useTrackState('track-123'), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      expect(result.current?.id).toBe('track-123');
      expect(result.current?.name).toBe('Synth');
      expect(result.current?.muted).toBe(true);
    });

    it('should return undefined for unknown track', async () => {
      const { result } = renderHook(() => useTrackState('unknown-id'), { wrapper });

      await waitFor(() => {
        // Wait for initial state load
        expect(mockElectronAPI.engineState.getState).toHaveBeenCalled();
      });

      expect(result.current).toBeUndefined();
    });
  });

  describe('useDeckState hook', () => {
    it('should return deck state by ID', async () => {
      // Setup state with a deck
      mockElectronAPI.engineState.getState.mockResolvedValueOnce({
        success: true,
        state: {
          connected: true,
          projectPath: '/test/project.sas',
          tracks: {},
          decks: {
            left: {
              id: 'left',
              playing: true,
              muted: false,
              bpm: 120,
              loopBars: 4,
              trackIds: [],
            },
          },
        },
      });

      const { result } = renderHook(() => useDeckState('left'), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      expect(result.current?.id).toBe('left');
      expect(result.current?.playing).toBe(true);
      expect(result.current?.bpm).toBe(120);
    });

    it('should return undefined for unknown deck', async () => {
      const { result } = renderHook(() => useDeckState('nonexistent'), { wrapper });

      await waitFor(() => {
        expect(mockElectronAPI.engineState.getState).toHaveBeenCalled();
      });

      expect(result.current).toBeUndefined();
    });
  });

  describe('projectLoading state', () => {
    it('should subscribe to onProjectLoadingState on mount', async () => {
      renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(mockElectronAPI.engineState.onProjectLoadingState).toHaveBeenCalled();
      });
    });

    it('should set projectLoading to true when loading event received', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.projectLoadingState).toBeDefined();
      });

      expect(result.current.projectLoading).toBe(false);

      act(() => {
        eventCallbacks.projectLoadingState!({ loading: true });
      });

      expect(result.current.projectLoading).toBe(true);
    });

    it('should set projectLoading to false when loading complete event received', async () => {
      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.projectLoadingState).toBeDefined();
      });

      act(() => {
        eventCallbacks.projectLoadingState!({ loading: true });
      });
      expect(result.current.projectLoading).toBe(true);

      act(() => {
        eventCallbacks.projectLoadingState!({ loading: false });
      });
      expect(result.current.projectLoading).toBe(false);
    });

    it('should auto-hide spinner after safety timeout', async () => {
      jest.useFakeTimers();

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(eventCallbacks.projectLoadingState).toBeDefined();
      });

      act(() => {
        eventCallbacks.projectLoadingState!({ loading: true });
      });
      expect(result.current.projectLoading).toBe(true);

      // Advance past the 30s safety timeout
      act(() => {
        jest.advanceTimersByTime(30000);
      });

      expect(result.current.projectLoading).toBe(false);

      // A Save As from a slow drive takes minutes, and nothing can be changed meanwhile: it stays until the end is said.
      act(() => {
        eventCallbacks.projectLoadingState!({ loading: true, saving: true });
      });
      act(() => {
        jest.advanceTimersByTime(10 * 60_000);
      });
      expect([result.current.projectLoading, result.current.projectSaving]).toEqual([true, true]);
      // As long as it goes on, however long that is.
      const progress = { doneBytes: 1, totalBytes: 2 };
      act(() => {
        eventCallbacks.projectLoadingState!({ loading: true, saving: true, progress });
      });
      act(() => {
        jest.advanceTimersByTime(10 * 60_000);
      });
      expect([result.current.projectLoading, result.current.projectSaving, result.current.projectSavingProgress]).toEqual([true, true, progress]);
      act(() => {
        eventCallbacks.projectLoadingState!({ loading: false });
      });
      expect([result.current.projectLoading, result.current.projectSaving]).toEqual([false, false]);

      jest.useRealTimers();
    });
  });

  describe('Error Handling', () => {
    it('should handle getState failure gracefully', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockElectronAPI.engineState.getState.mockRejectedValueOnce(new Error('Connection failed'));

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(consoleSpy).toHaveBeenCalledWith(
          '[EngineContext] Failed to get initial state:',
          expect.any(Error)
        );
      });

      // Should still have empty state
      expect(result.current.state.connected).toBe(false);
      expect(result.current.state.tracks).toEqual({});

      consoleSpy.mockRestore();
    });

    it('should handle command failure gracefully and revert optimistic state', async () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockElectronAPI.trackControl.setMute.mockRejectedValueOnce(new Error('IPC failed'));

      const { result } = renderHook(() => useEngine(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      // Should not throw
      await act(async () => {
        await result.current.setTrackMute('track-1', true);
      });

      expect(consoleSpy).toHaveBeenCalledWith(
        '[EngineContext] setTrackMute failed:',
        expect.any(Error)
      );

      // Optimistic update should be reverted
      expect(result.current.state.tracks['track-1'].muted).toBe(false);

      consoleSpy.mockRestore();
    });
  });
});
