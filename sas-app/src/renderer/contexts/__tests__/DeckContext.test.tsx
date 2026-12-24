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

      expect(result.current.leftDeck).toMatchObject({ deckId: 'left', loopBars: 4, bpm: 120, isMuted: false });
    });

    it('the running loop never redraws the page', async () => {
      let draws = 0;
      const { result } = renderHook(() => { draws++; return useDeck(); }, { wrapper });
      await waitFor(() => expect(mockElectronAPI.deck.list).toHaveBeenCalled());
      await act(async () => { await result.current.refreshDeckState(); });
      const before = draws;
      const { onPhaseUpdate, onLoopBoundary } = mockElectronAPI.deck;
      act(() => {
        for (const [listener] of onPhaseUpdate.mock.calls) listener({ deckId: 'loop-a', phase: 0.25, currentBar: 2, currentBeat: 1 });
        for (const [listener] of onLoopBoundary.mock.calls) listener({ deckId: 'loop-a', loopCount: 3 });
      });
      expect(draws).toBe(before);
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

  it.each([
    ['answered by the deck', { success: false, code: 'PROJECT_OPENING', error: 'x' }],
    ['refused after the wait', { success: false, error: 'PROJECT_CHANGED_WHILE_WAITING', message: 'x' }],
  ])('Play while a project was opening says so in plain words: %s', async (_how, reply) => {
    mockElectronAPI.deck.play.mockResolvedValueOnce(reply as never);
    const { result } = renderHook(() => useDeck(), { wrapper });
    await act(async () => {
      await result.current.playDeck('left');
    });
    expect(toast.info).toHaveBeenCalledWith('One moment', 'The project was still opening. Press Play again.', 4000);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('Play answers how many tracks need the synth', async () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    for (const [reply, count] of [[{ success: true, synthTracks: 2 }, 2], [{ success: true }, 0]] as const) {
      mockElectronAPI.deck.play.mockResolvedValueOnce(reply as never);
      await act(async () => { expect(await result.current.playDeck('left')).toBe(count); });
    }
  });

  it('a real failure still says so', async () => {
    mockElectronAPI.deck.play.mockResolvedValueOnce({ success: false, error: 'Engine not responding' } as never);
    const { result } = renderHook(() => useDeck(), { wrapper });
    await act(async () => {
      await result.current.playDeck('left');
    });
    expect(toast.error).toHaveBeenCalledWith('Playback Failed', 'Engine not responding', 5000);
  });

  function deferred() {
    let resolve!: (reply: { success: boolean; error?: string; code?: string; warning?: string }) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<Parameters<typeof resolve>[0]>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }

  it.each(['stop', 'stopAll', 'restart', 'reopen', 'stop-then-play', 'transport-refusal'])(
    'links the provider to core playback across %s', async action => {
      const { coreDeckPlay, coreDeckStop, defaultCoreDeckDeps } = await import('../../../main/services/core-deck-play');
      const { installFakeCore, uninstallFakeCore } = await import('../../../main/services/__tests__/fixtures/core-s4-fake-core');
      const { peekCoreDocumentStore } = await import('../../../main/services/core-document-runtime');
      const { snapshot, PROJECT_REF_ID } = await import('../../../main/services/__tests__/fixtures/core-s3-transcripts');
      const issued: string[] = [];
      let block!: () => void;
      let resume!: () => void;
      const reached = new Promise<void>(resolve => { block = resolve; });
      const release = new Promise<void>(resolve => { resume = resolve; });
      const pause = async () => { block(); await release; };
      const stopFirst = action === 'stop-then-play';
      const ok = async () => ({ ok: true });
      let first = true;
      const engine = {
        activateScene: ok,
        deckSetLoopBars: ok,
        deckPlay: async () => {
          issued.push('play');
          if (first && !stopFirst) { first = false; await pause(); }
          return ok();
        },
        deckStop: async () => { issued.push('stop'); if (stopFirst) await pause(); return ok(); },
        deckStopAll: async () => { issued.push('stopAll'); return ok(); },
        transportPlay: async () => {
          issued.push('startClock');
          return action === 'transport-refusal' ? { ok: false, error: 'clock refused' } : ok();
        },
        transportStop: async () => { issued.push('stopClock'); return ok(); },
      };
      installFakeCore();
      try {
        const deps = {
          ...defaultCoreDeckDeps(),
          engine: async () => engine,
          deckB: {
            play: async () => ({ success: true as const, sceneId: null }),
            stop: async () => { issued.push('reset'); return { success: true as const }; },
          },
        };
        const play = (deckId: string) => coreDeckPlay({ deckId }, deps);
        const stop = (deckId: string) => coreDeckStop(deckId, deps);
        mockElectronAPI.deck.play.mockImplementationOnce(play);
        if (action === 'restart') mockElectronAPI.deck.play.mockImplementationOnce(play);
        // D-674: the IPC Stop All maps to the one active scene deck.
        if (action === 'stopAll') mockElectronAPI.deck.stopAll.mockImplementationOnce(() => stop('loop-a'));
        if (['stop', 'restart', 'stop-then-play'].includes(action)) mockElectronAPI.deck.stop.mockImplementationOnce(stop);
        const { result } = renderHook(() => useDeck(), { wrapper });
        let pending!: Promise<unknown>;
        act(() => { pending = stopFirst ? result.current.stopDeck('left') : result.current.playDeck('left'); });
        await reached;
        await act(async () => {
          if (action === 'stop' || action === 'restart') await result.current.stopDeck('left');
          if (action === 'stopAll') await result.current.stopAllDecks();
          if (stopFirst || action === 'restart') await result.current.playDeck('left');
          if (action === 'reopen') {
            const store = peekCoreDocumentStore()!;
            store.beginOpen();
            expect(store.reset(snapshot({ seq: 3 }), PROJECT_REF_ID).ok).toBe(true);
          }
          resume();
          await pending;
        });
        const sequences: Record<string, string[]> = {
          stop: ['play', 'stop', 'stopClock'],
          stopAll: ['play', 'stop', 'stopClock'],
          restart: ['play', 'stop', 'stopClock', 'play', 'startClock'],
          reopen: ['play'],
          'stop-then-play': ['stop', 'play', 'startClock'],
          'transport-refusal': ['play', 'startClock', 'stop'],
        };
        expect(issued).toEqual(sequences[action]);
        expect(result.current.leftDeck).toMatchObject({ isPlaying: stopFirst || action === 'restart', isPlayLoading: false });
        if (action === 'transport-refusal') expect(toast.error).toHaveBeenCalledWith('Playback Failed', 'clock refused', 5000);
        else expect(toast.error).not.toHaveBeenCalled();
      } finally {
        resume();
        uninstallFakeCore();
      }
    }
  );

  it.each(['stop', 'stopAll'])('late Play cannot undo %s', async action => {
    const play = deferred();
    mockElectronAPI.deck.play.mockReturnValueOnce(play.promise);
    const { result } = renderHook(() => useDeck(), { wrapper });
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.playDeck('left'); });
    expect(result.current.leftDeck.isPlayLoading).toBe(true);
    await act(async () => { await (action === 'stop' ? result.current.stopDeck('left') : result.current.stopAllDecks()); });
    const loadingAtStop = result.current.leftDeck.isPlayLoading;
    await act(async () => { play.resolve({ success: true }); await pending; });
    expect(result.current.leftDeck.isPlaying).toBe(false);
    expect(loadingAtStop).toBe(false);
  });

  it.each(['busy', 'throw', 'refusal'])('old %s cannot clear a newer spinner or notify', async kind => {
    const old = deferred();
    const next = deferred();
    mockElectronAPI.deck.play.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const { result } = renderHook(() => useDeck(), { wrapper });
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    act(() => { first = result.current.playDeck('left'); });
    await act(async () => { await result.current.stopDeck('left'); });
    act(() => { second = result.current.playDeck('left'); });
    await act(async () => {
      if (kind === 'throw') old.reject(new Error('old failure'));
      else old.resolve({ success: false, error: 'old refusal', code: kind === 'busy' ? 'ENGINE_BUSY_HANDOFF' : undefined });
      await first;
    });
    const stillLoading = result.current.leftDeck.isPlayLoading;
    await act(async () => { next.resolve({ success: true }); await second; });
    expect([stillLoading, toast.error.mock.calls.length, toast.info.mock.calls.length]).toEqual([true, 0, 0]);
    expect(result.current.leftDeck).toMatchObject({ isPlaying: true, isPlayLoading: false });
  });

  it('a Play that came while the sounds still load is a quiet notice, no failure', async () => {
    const { result } = renderHook(() => useDeck(), { wrapper });
    const error = 'The sounds of this song are still loading. Try again in a moment.';
    mockElectronAPI.deck.play.mockResolvedValueOnce({ success: false, error, code: 'ENGINE_BUSY_SOUNDS_LOADING' });
    await act(async () => { await result.current.playDeck('left'); });
    expect(toast.info).toHaveBeenCalledWith('One moment', error, 4000);
    expect(toast.error).not.toHaveBeenCalled();
    expect(result.current.leftDeck).toMatchObject({ isPlaying: false, isPlayLoading: false });
  });

  it('late Stop warning cannot affect the next Play', async () => {
    const stop = deferred();
    mockElectronAPI.deck.stop.mockReturnValueOnce(stop.promise);
    const { result } = renderHook(() => useDeck(), { wrapper });
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.stopDeck('left'); });
    await act(async () => { await result.current.playDeck('left'); });
    await act(async () => { stop.resolve({ success: true, warning: 'stale' }); await pending; });
    expect(result.current.leftDeck.isPlaying).toBe(true);
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it.each(['stop', 'stopAll'])('a current partial %s surfaces the transport warning', async method => {
    mockElectronAPI.deck[method as 'stop' | 'stopAll'].mockResolvedValueOnce({ success: true, warning: 'transport busy' });
    const { result } = renderHook(() => useDeck(), { wrapper });
    await act(async () => { await (method === 'stop' ? result.current.stopDeck('left') : result.current.stopAllDecks()); });
    expect(toast.warning).toHaveBeenCalledWith(expect.any(String), 'transport busy', expect.any(Number));
  });

  it.each(['refusal', 'rejection'])('reconciles a Stop %s with current engine state', async failure => {
    const state = { isPlaying: true, loopBars: 4, bpm: 120, isMuted: false };
    const { result } = renderHook(() => useDeck(), { wrapper });
    await act(async () => { await result.current.playDeck('left'); });
    const host = mockElectronAPI as typeof mockElectronAPI & { system?: { getTransportState: jest.Mock } };
    host.system = { getTransportState: jest.fn().mockResolvedValue({ success: true, isPlaying: true }) };
    try {
      mockElectronAPI.deck.list.mockResolvedValueOnce({ success: true, data: { decks: [{ id: 'loop-a', state }] } });
      if (failure === 'refusal') mockElectronAPI.deck.stop.mockResolvedValueOnce({ success: false, error: 'cannot stop' });
      else mockElectronAPI.deck.stop.mockRejectedValueOnce(new Error('cannot stop'));
      await act(async () => { await result.current.stopDeck('left'); });
      expect(result.current.leftDeck.isPlaying).toBe(true);
      expect(toast.error).toHaveBeenCalledWith('Stop failed', 'cannot stop', 5000);
    } finally { delete host.system; }
  });

  it('does not notify for a failed request from an unmounted provider', async () => {
    const reply = deferred();
    mockElectronAPI.deck.play.mockReturnValueOnce(reply.promise);
    const { result, unmount } = renderHook(() => useDeck(), { wrapper });
    let pending!: Promise<unknown>;
    act(() => { pending = result.current.playDeck('left'); });
    unmount();
    await act(async () => { reply.reject(new Error('no longer current')); await pending; });
    expect(toast.error).not.toHaveBeenCalled();
  });
});
