/**
 * Tests for DeckContext
 */

import React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { DeckProvider, useDeck, useDeckState } from '../DeckContext';

// Mock window.electronAPI
const mockElectronAPI = {
  deck: {
    setOutputDevice: jest.fn().mockResolvedValue({ success: true }),
    setLoopBars: jest.fn().mockResolvedValue({ success: true }),
    play: jest.fn().mockResolvedValue({ success: true }),
    stop: jest.fn().mockResolvedValue({ success: true }),
    stopAll: jest.fn().mockResolvedValue({ success: true }),
    setBPM: jest.fn().mockResolvedValue({ success: true }),
    setGlobalBPM: jest.fn().mockResolvedValue({ success: true }),
    mute: jest.fn().mockResolvedValue({ success: true }),
    unmute: jest.fn().mockResolvedValue({ success: true }),
    triggerTransition: jest.fn().mockResolvedValue({ success: true }),
    list: jest.fn().mockResolvedValue({ success: true, data: { decks: [], globalBPM: 120 } }),
    onPhaseUpdate: jest.fn().mockReturnValue(jest.fn()),
    onLoopBoundary: jest.fn().mockReturnValue(jest.fn()),
  },
  transition: {
    findWithTracks: jest.fn().mockResolvedValue({ success: false }),
  },
  projectBinding: {
    saveTargetScene: jest.fn().mockResolvedValue({ success: true }),
  },
};

beforeAll(() => {
  (window as unknown as { electronAPI: typeof mockElectronAPI }).electronAPI = mockElectronAPI;
});

afterEach(() => {
  jest.clearAllMocks();
});

describe('DeckContext', () => {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => (
    <DeckProvider>{children}</DeckProvider>
  );

  describe('useDeck hook', () => {
    it('should throw error when used outside provider', () => {
      const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

      expect(() => {
        renderHook(() => useDeck());
      }).toThrow('useDeck must be used within a DeckProvider');

      consoleSpy.mockRestore();
    });

    it('should return context value when used within provider', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      expect(result.current.leftDeck).toBeDefined();
      // D-674: Deck B (the right deck) is retired: the context holds the scene deck only.
      expect('rightDeck' in result.current).toBe(false);
    });
  });

  describe('default deck state', () => {
    it('should have correct default values for left deck', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current.leftDeck.deckId).toBe('left');
      });

      expect(result.current.leftDeck.selectedSceneId).toBeNull();
      expect(result.current.leftDeck.isPlaying).toBe(false);
      expect(result.current.leftDeck.loopBars).toBe(4);
      expect(result.current.leftDeck.bpm).toBe(120);
    });

    it('should have global BPM of 120 by default', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current.globalBPM).toBe(120);
      });
    });
  });

  describe('getDeck', () => {
    it('should return correct deck state by ID', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current.getDeck('left').deckId).toBe('left');
      });
    });
  });

  describe('setDeckScene', () => {
    it('should update scene for left deck', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      act(() => {
        result.current.setDeckScene('left', 'scene-1');
      });

      expect(result.current.leftDeck.selectedSceneId).toBe('scene-1');
    });

    it('should deselect scene when passing null to left deck', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      // First select a scene
      act(() => {
        result.current.setDeckScene('left', 'scene-1');
      });
      expect(result.current.leftDeck.selectedSceneId).toBe('scene-1');

      // Then deselect it by passing null
      act(() => {
        result.current.setDeckScene('left', null);
      });
      expect(result.current.leftDeck.selectedSceneId).toBeNull();
    });

    it('should allow reselecting a different scene after deselection', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      // Select scene-1
      act(() => {
        result.current.setDeckScene('left', 'scene-1');
      });
      expect(result.current.leftDeck.selectedSceneId).toBe('scene-1');

      // Deselect
      act(() => {
        result.current.setDeckScene('left', null);
      });
      expect(result.current.leftDeck.selectedSceneId).toBeNull();

      // Select a different scene
      act(() => {
        result.current.setDeckScene('left', 'scene-3');
      });
      expect(result.current.leftDeck.selectedSceneId).toBe('scene-3');
    });
  });

  describe('isSceneOnDeck', () => {
    it('should return deck ID when scene is on that deck', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      act(() => {
        result.current.setDeckScene('left', 'scene-abc');
      });

      expect(result.current.isSceneOnDeck('scene-abc')).toBe('left');
    });

    it('should return null when scene is not on any deck', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      expect(result.current.isSceneOnDeck('unknown-scene')).toBeNull();
    });

    it('should return null after scene is deselected from deck', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      // Select a scene
      act(() => {
        result.current.setDeckScene('left', 'scene-abc');
      });
      expect(result.current.isSceneOnDeck('scene-abc')).toBe('left');

      // Deselect it
      act(() => {
        result.current.setDeckScene('left', null);
      });
      expect(result.current.isSceneOnDeck('scene-abc')).toBeNull();
    });
  });


  describe('initializeDeckScenes', () => {
    it('should keep scenes null when no prior selection exists', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      act(() => {
        result.current.initializeDeckScenes([
          { id: 'scene-1' },
          { id: 'scene-2' },
        ]);
      });

      // No auto-selection on load - user must explicitly select a scene
      expect(result.current.leftDeck.selectedSceneId).toBeNull();
    });

    it('should preserve existing valid scene selections', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      // First, set scenes manually
      act(() => {
        result.current.setDeckScene('left', 'scene-1');
      });

      // Now call initializeDeckScenes - should preserve valid selections
      act(() => {
        result.current.initializeDeckScenes([{ id: 'scene-1' }, { id: 'scene-2' }, { id: 'scene-3' }]);
      });

      expect(result.current.leftDeck.selectedSceneId).toBe('scene-1');
    });

    it('should clear stale scene selections when scenes change to a different set', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      // Simulate a placeholder scene being selected (from createLoopProject)
      act(() => {
        result.current.setDeckScene('left', 'placeholder-scene-id');
      });

      expect(result.current.leftDeck.selectedSceneId).toBe('placeholder-scene-id');

      // Real project loads with different scene IDs - stale selections should be cleared
      act(() => {
        result.current.initializeDeckScenes([
          { id: 'real-scene-1' },
          { id: 'real-scene-2' },
        ]);
      });

      // Stale selections should be nulled out since placeholder-scene-id is not in the new scenes
      expect(result.current.leftDeck.selectedSceneId).toBeNull();
    });
  });

  describe('D-674: Deck B (loop-b) is retired', () => {
    it("the engine's loop-b deck state never reaches the scene deck", async () => {
      mockElectronAPI.deck.list.mockResolvedValueOnce({
        success: true,
        data: {
          decks: [{ id: 'loop-b', state: { isPlaying: true, loopBars: 8, bpm: 90, isMuted: true, phase: 0.5, currentBar: 2, currentBeat: 1, loopCount: 3 } }],
          globalBPM: 120,
        },
      });
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(mockElectronAPI.deck.list).toHaveBeenCalled();
      });
      await act(async () => {
        await result.current.refreshDeckState();
      });

      expect(result.current.leftDeck).toMatchObject({ deckId: 'left', loopBars: 4, bpm: 120, isMuted: false, phase: null });
    });

    it('a loop-b phase update moves nothing; a loop-a one moves the scene deck', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });
      await waitFor(() => {
        expect(mockElectronAPI.deck.onPhaseUpdate).toHaveBeenCalled();
      });
      const onPhase = mockElectronAPI.deck.onPhaseUpdate.mock.calls[0][0] as (d: { deckId: string; phase: number; currentBar: number; currentBeat: number }) => void;

      act(() => onPhase({ deckId: 'loop-b', phase: 0.5, currentBar: 3, currentBeat: 2 }));
      expect(result.current.leftDeck.phase).toBeNull();

      act(() => onPhase({ deckId: 'loop-a', phase: 0.25, currentBar: 2, currentBeat: 1 }));
      expect(result.current.leftDeck.phase).toMatchObject({ phase: 0.25, currentBar: 2, currentBeat: 1 });
    });
  });

  describe('setDeckPlaying', () => {
    it('should update playing state', async () => {
      const { result } = renderHook(() => useDeck(), { wrapper });

      await waitFor(() => {
        expect(result.current).toBeDefined();
      });

      act(() => {
        result.current.setDeckPlaying('left', true);
      });

      expect(result.current.leftDeck.isPlaying).toBe(true);
    });
  });

});

describe('DeckContext — waiting for a render is not a failure (S-115)', () => {
  const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) => <DeckProvider>{children}</DeckProvider>;
  const toast = { info: jest.fn(), error: jest.fn(), warning: jest.fn(), success: jest.fn() };
  beforeEach(() => {
    (window as unknown as { toast: typeof toast }).toast = toast;
  });
  afterEach(() => {
    delete (window as unknown as { toast?: unknown }).toast;
  });

  it('a render the user started (background prep already stepped aside) → a calm info toast, never "Playback Failed"', async () => {
    mockElectronAPI.deck.play.mockResolvedValueOnce({
      success: false,
      code: 'TRANSITION_RENDER_IN_PROGRESS',
      error: 'Track freeze render in progress — playback starts once it finishes',
    } as never);
    const { result } = renderHook(() => useDeck(), { wrapper });
    await act(async () => {
      await result.current.playDeck('left');
    });
    expect(toast.info).toHaveBeenCalledWith('One moment', 'Track freeze render in progress — playback starts once it finishes', 4000);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('a real failure still says so', async () => {
    mockElectronAPI.deck.play.mockResolvedValueOnce({ success: false, error: 'Engine not responding' } as never);
    const { result } = renderHook(() => useDeck(), { wrapper });
    await act(async () => {
      await result.current.playDeck('left');
    });
    expect(toast.error).toHaveBeenCalledWith('Playback Failed', 'Engine not responding', 5000);
  });
});
