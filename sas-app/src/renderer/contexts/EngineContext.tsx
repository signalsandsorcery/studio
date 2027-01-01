/**
 * EngineContext - React context for the engine state
 *
 * Provides event-driven state sync between UI and audio engine.
 * The engine is the single source of truth for:
 * - Track state (mute, solo, volume, pan)
 * - Deck state (playing, muted, bpm)
 * - Project state
 *
 * Components read from this context and dispatch commands to the engine.
 * State updates come FROM the engine via IPC events, never from local state.
 */

import React, { createContext, useContext, useEffect, useState, useCallback, useRef, ReactNode } from 'react';

/**
 * Track state from engine
 */
export interface EngineTrackState {
  id: string;
  name: string;
  muted: boolean;
  solo: boolean;
  volume: number;
  pan: number;
}

/**
 * Deck state from engine
 */
export interface EngineDeckState {
  id: string;
  playing: boolean;
  muted: boolean;
  bpm: number;
  loopBars: number;
  trackIds: string[];
}

/**
 * Full engine state
 */
export interface EngineState {
  connected: boolean;
  projectPath: string | null;
  tracks: Record<string, EngineTrackState>;
  decks: Record<string, EngineDeckState>;
}

/**
 * Empty initial state
 */
const EMPTY_STATE: EngineState = {
  connected: false,
  projectPath: null,
  tracks: {},
  decks: {},
};

/**
 * Deck ID type for deck context parameter
 */
type DeckId = 'loop-a' | 'loop-b';

/** Bytes of a copy. */
export interface SavingProgress { doneBytes: number; totalBytes: number }

/**
 * Context value interface - includes state and command methods
 */
interface EngineContextValue {
  // Current engine state (read-only view)
  state: EngineState;

  // Project loading state (true while engine is loading a project)
  projectLoading: boolean;
  /** It waits for a Save As, not for a project to open. */
  projectSaving: boolean;
  /** That copy is one of a project in a cloud folder, made on this computer to be opened. */
  projectCopyingHere: boolean;
  /** How far that Save As is, once the engine has said so. */
  projectSavingProgress: SavingProgress | null;

  // Track commands
  // deckContext is optional - when provided, mute/solo is gated by PlaybackRuleEngine
  setTrackMute: (trackId: string, muted: boolean, deckContext?: DeckId) => Promise<void>;
  setTrackSolo: (trackId: string, solo: boolean, deckContext?: DeckId) => Promise<void>;
  setTrackVolume: (trackId: string, volume: number) => Promise<void>;
  setTrackPan: (trackId: string, pan: number) => Promise<void>;

  // Deck commands
  playDeck: (deckId: string) => Promise<void>;
  stopDeck: (deckId: string) => Promise<void>;
  stopAllDecks: () => Promise<void>;
  setDeckBPM: (deckId: string, bpm: number) => Promise<void>;

  // State refresh
  refreshState: () => Promise<void>;

  // Track state getter (convenience)
  getTrackState: (trackId: string) => EngineTrackState | undefined;
}

const EngineContext = createContext<EngineContextValue | undefined>(undefined);

interface EngineProviderProps {
  children: ReactNode;
}

/** Safety timeout for project loading spinner (30 seconds) */
const PROJECT_LOADING_TIMEOUT_MS = 30000;
/** A Save As copies every sound, from a slow drive for minutes: the engine is given up ten and a half after its last word. */
const PROJECT_SAVING_TIMEOUT_MS = 11 * 60_000;

export function EngineProvider({ children }: EngineProviderProps): React.ReactElement {
  const [state, setState] = useState<EngineState>(EMPTY_STATE);
  const [projectLoading, setProjectLoading] = useState<boolean>(false);
  const [projectSaving, setProjectSaving] = useState<boolean>(false);
  const [projectCopyingHere, setProjectCopyingHere] = useState<boolean>(false);
  const [projectSavingProgress, setProjectSavingProgress] = useState<SavingProgress | null>(null);
  const loadingTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Safety timeout: auto-hide spinner if loading:false is never received
  useEffect(() => {
    if (projectLoading) {
      loadingTimeoutRef.current = setTimeout(() => {
        console.warn('[EngineContext] Project loading safety timeout reached, hiding spinner');
        setProjectLoading(false);
      }, projectSaving ? PROJECT_SAVING_TIMEOUT_MS : PROJECT_LOADING_TIMEOUT_MS);
    } else {
      if (loadingTimeoutRef.current) {
        clearTimeout(loadingTimeoutRef.current);
        loadingTimeoutRef.current = null;
      }
    }
    return () => {
      if (loadingTimeoutRef.current) {
        clearTimeout(loadingTimeoutRef.current);
      }
    };
  }, [projectLoading, projectSaving, projectSavingProgress]);

  // Subscribe to engine events on mount
  useEffect(() => {
    // Fetch initial state
    window.electronAPI.engineState.getState().then((result) => {
      if (result.success && result.state) {
        console.log('[EngineContext] Initial state loaded:', Object.keys(result.state.tracks).length, 'tracks');
        setState(result.state);
      }
    }).catch((error: Error) => {
      console.error('[EngineContext] Failed to get initial state:', error);
    });

    // Subscribe to full state changes
    const unsubStateChanged = window.electronAPI.engineState.onStateChanged((newState) => {
      console.log('[EngineContext] State changed event received');
      setState(newState);
    });

    // Subscribe to track state changes (efficient partial updates)
    const unsubTrackChanged = window.electronAPI.engineState.onTrackStateChanged((data) => {
      console.log(`[EngineContext] Track ${data.trackId} ${data.property} changed to ${data.value}`);
      setState((prev) => ({
        ...prev,
        tracks: {
          ...prev.tracks,
          [data.trackId]: data.track,
        },
      }));
    });

    // Subscribe to deck state changes
    const unsubDeckChanged = window.electronAPI.engineState.onDeckStateChanged((data) => {
      console.log(`[EngineContext] Deck ${data.deckId} ${data.property} changed to ${data.value}`);
      setState((prev) => ({
        ...prev,
        decks: {
          ...prev.decks,
          [data.deckId]: data.deck,
        },
      }));
    });

    // Subscribe to project loaded events (full state refresh)
    const unsubProjectLoaded = window.electronAPI.engineState.onProjectLoaded((newState) => {
      console.log('[EngineContext] Project loaded, full state refresh');
      setState(newState);
    });

    // Subscribe to project loading state changes (spinner overlay)
    const unsubProjectLoading = window.electronAPI.engineState.onProjectLoadingState((data) => {
      if (!data.progress) console.log('[EngineContext] Project loading state:', data.loading);
      setProjectLoading(data.loading);
      setProjectSaving(data.loading && data.saving === true);
      setProjectCopyingHere(data.loading && data.here === true);
      setProjectSavingProgress(data.progress ?? null);
    });

    // Cleanup subscriptions on unmount
    return () => {
      unsubStateChanged();
      unsubTrackChanged();
      unsubDeckChanged();
      unsubProjectLoaded();
      unsubProjectLoading();
    };
  }, []);

  // Track commands - dispatch to engine, wait for event to update state
  // deckContext is optional - when provided, mute/solo is gated by PlaybackRuleEngine
  const setTrackMute = useCallback(async (trackId: string, muted: boolean, deckContext?: DeckId) => {
    // Optimistic update — immediate visual feedback
    setState((prev) => {
      const existing = prev.tracks[trackId];
      return {
        ...prev,
        tracks: {
          ...prev.tracks,
          [trackId]: existing
            ? { ...existing, muted }
            : { id: trackId, name: '', solo: false, volume: 0.75, pan: 0, muted },
        },
      };
    });

    try {
      const result = await window.electronAPI.trackControl.setMute({ trackId, muted, deckContext });
      if (result.blocked || !result.success) {
        if (result.blocked) {
          console.log(`[EngineContext] setTrackMute blocked: ${result.reason}`);
        }
        // Revert optimistic update
        setState((prev) => {
          const track = prev.tracks[trackId];
          if (!track) return prev;
          return { ...prev, tracks: { ...prev.tracks, [trackId]: { ...track, muted: !muted } } };
        });
      }
    } catch (error) {
      console.error('[EngineContext] setTrackMute failed:', error);
      // Revert optimistic update
      setState((prev) => {
        const track = prev.tracks[trackId];
        if (!track) return prev;
        return { ...prev, tracks: { ...prev.tracks, [trackId]: { ...track, muted: !muted } } };
      });
    }
  }, []);

  const setTrackSolo = useCallback(async (trackId: string, solo: boolean, deckContext?: DeckId) => {
    // Optimistic update — immediate visual feedback
    setState((prev) => {
      const existing = prev.tracks[trackId];
      return {
        ...prev,
        tracks: {
          ...prev.tracks,
          [trackId]: existing
            ? { ...existing, solo }
            : { id: trackId, name: '', muted: false, volume: 0.75, pan: 0, solo },
        },
      };
    });

    try {
      const result = await window.electronAPI.trackControl.setSolo({ trackId, solo, deckContext });
      if (result.blocked || !result.success) {
        if (result.blocked) {
          console.log(`[EngineContext] setTrackSolo blocked: ${result.reason}`);
        }
        // Revert optimistic update
        setState((prev) => {
          const track = prev.tracks[trackId];
          if (!track) return prev;
          return { ...prev, tracks: { ...prev.tracks, [trackId]: { ...track, solo: !solo } } };
        });
      }
    } catch (error) {
      console.error('[EngineContext] setTrackSolo failed:', error);
      // Revert optimistic update
      setState((prev) => {
        const track = prev.tracks[trackId];
        if (!track) return prev;
        return { ...prev, tracks: { ...prev.tracks, [trackId]: { ...track, solo: !solo } } };
      });
    }
  }, []);

  const setTrackVolume = useCallback(async (trackId: string, volume: number) => {
    try {
      await window.electronAPI.trackControl.setVolume({ trackId, volume });
    } catch (error) {
      console.error('[EngineContext] setTrackVolume failed:', error);
    }
  }, []);

  const setTrackPan = useCallback(async (trackId: string, pan: number) => {
    try {
      await window.electronAPI.trackControl.setPan({ trackId, pan });
    } catch (error) {
      console.error('[EngineContext] setTrackPan failed:', error);
    }
  }, []);

  // Deck commands
  const playDeck = useCallback(async (deckId: string) => {
    try {
      await window.electronAPI.deck.play(deckId);
    } catch (error) {
      console.error('[EngineContext] playDeck failed:', error);
    }
  }, []);

  const stopDeck = useCallback(async (deckId: string) => {
    try {
      await window.electronAPI.deck.stop(deckId);
    } catch (error) {
      console.error('[EngineContext] stopDeck failed:', error);
    }
  }, []);

  const stopAllDecks = useCallback(async () => {
    try {
      await window.electronAPI.deck.stopAll();
    } catch (error) {
      console.error('[EngineContext] stopAllDecks failed:', error);
    }
  }, []);

  const setDeckBPM = useCallback(async (deckId: string, bpm: number) => {
    try {
      await window.electronAPI.deck.setBPM(deckId, bpm);
    } catch (error) {
      console.error('[EngineContext] setDeckBPM failed:', error);
    }
  }, []);

  // Force refresh state from engine
  const refreshState = useCallback(async () => {
    try {
      const result = await window.electronAPI.engineState.refreshState();
      if (result.success && result.state) {
        setState(result.state);
      }
    } catch (error) {
      console.error('[EngineContext] refreshState failed:', error);
    }
  }, []);

  // Convenience getter for track state
  const getTrackState = useCallback(
    (trackId: string): EngineTrackState | undefined => {
      return state.tracks[trackId];
    },
    [state.tracks]
  );

  const value: EngineContextValue = {
    state,
    projectLoading,
    projectSaving,
    projectCopyingHere,
    projectSavingProgress,
    setTrackMute,
    setTrackSolo,
    setTrackVolume,
    setTrackPan,
    playDeck,
    stopDeck,
    stopAllDecks,
    setDeckBPM,
    refreshState,
    getTrackState,
  };

  return <EngineContext.Provider value={value}>{children}</EngineContext.Provider>;
}

/**
 * Hook to access engine context
 */
export function useEngine(): EngineContextValue {
  const context = useContext(EngineContext);
  if (!context) {
    throw new Error('useEngine must be used within an EngineProvider');
  }
  return context;
}

/**
 * Hook to get a specific track's state with automatic updates
 */
export function useTrackState(trackId: string): EngineTrackState | undefined {
  const { state } = useEngine();
  return state.tracks[trackId];
}

/**
 * Hook: whether ANY track in the project is currently soloed (across all panels).
 * Lets a row dim itself when it's silenced by another track's solo (the engine's
 * effective-mute model silences it without lighting its own Mute button).
 */
export function useAnyTrackSoloed(): boolean {
  const { state } = useEngine();
  return Object.values(state.tracks).some((t) => t.solo);
}

/**
 * Hook to get a specific deck's state with automatic updates
 */
export function useDeckState(deckId: string): EngineDeckState | undefined {
  const { state } = useEngine();
  return state.decks[deckId];
}
