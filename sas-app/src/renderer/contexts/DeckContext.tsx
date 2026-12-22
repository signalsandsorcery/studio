/**
 * Deck Context
 *
 * React context for the scene deck's state (the left deck, engine `loop-a`): its scene, output device and loop
 * length, synced with the engine for playback and timing.
 *
 * D-674: Deck B (the right deck, engine `loop-b`, the performance deck) is retired. Its state is gone from the
 * renderer: the context holds one deck, every method takes `SceneDeckId` ('left'), and the engine's deck events and
 * the deck list are applied for loop-a only.
 */

import React, { createContext, useContext, useState, useCallback, ReactNode, useMemo, useEffect, useRef } from 'react';
import type { DeckId, UIDeckId, LoopBars, DeckPhase, QuantizeMode } from '../../shared/types/deck.types';
import { uiDeckIdToEngineId } from '../../shared/types/deck.types';
import type { IntentTrigger } from '../../shared/ui-commands/protocol';
import { SceneSelectionSupersededError } from '../../music-engine/services/loop-project-mixins/scene-chord';

// Re-export DeckId types for backwards compatibility
export type { DeckId, UIDeckId, LoopBars };

/** The one UI deck left (D-674: the right deck, Deck B, is retired). */
export type SceneDeckId = Extract<UIDeckId, 'left'>;

/** The UI deck of an engine deck id, or null for one the renderer keeps no state for (D-674: loop-b). */
function sceneDeckOf(engineDeckId: string): SceneDeckId | null {
  return engineDeckId === 'loop-a' ? 'left' : null;
}

/**
 * State for a single deck
 */
export interface DeckState {
  /** Which deck this is (UI identifier) */
  deckId: SceneDeckId;
  /** Currently selected scene ID for this deck */
  selectedSceneId: string | null;
  /** Selected audio output device ID for this deck */
  selectedOutputDeviceId: string | null;
  /** Whether this deck is currently playing */
  isPlaying: boolean;
  /** Whether a play request is in flight (tracks loading / engine initializing) */
  isPlayLoading: boolean;
  /** Loop length in bars */
  loopBars: LoopBars;
  /** Current phase within loop (0.0 to 1.0) */
  phase: DeckPhase | null;
  /** BPM for this deck */
  bpm: number;
  /** Quantize mode for clip launching */
  quantizeMode: QuantizeMode;
  /** Whether this deck is muted */
  isMuted: boolean;
  /** Currently playing scene ID */
  currentPlayingSceneId: string | null;
}

/**
 * Context value
 */
export interface DeckContextValue {
  /** Left deck state (the scene deck, loop-a) */
  leftDeck: DeckState;
  /** Global BPM */
  globalBPM: number;

  /** Set the selected scene for a deck */
  /** `trigger` (S-390): the intent a UIOrchestrator reaction answers — forwarded on the backend write. */
  setDeckScene: (deckId: SceneDeckId, sceneId: string | null, trigger?: IntentTrigger) => void;
  /**
   * The deck SHOWS a scene the project already has as its active scene (a project that opened, an agent's
   * activation). A projection is not an edit: nothing is sent to the engine. Only setDeckScene (a user's choice) sends.
   */
  followDeckScene: (deckId: SceneDeckId, sceneId: string | null) => void;
  /** The desktop binding owns the activation. Never send a second scene write. */
  selectBoundScene: (deckId: SceneDeckId, sceneId: string, activate: (owner?: number) => Promise<void>,
    ownsView: () => boolean) => Promise<boolean>;

  /** Set the current playing scene for a deck */
  setCurrentPlayingScene: (deckId: SceneDeckId, sceneId: string | null) => void;

  /** Set the output device for a deck */
  setDeckOutput: (deckId: SceneDeckId, deviceId: string | null) => Promise<void>;

  /** Set playing state for a deck */
  setDeckPlaying: (deckId: SceneDeckId, isPlaying: boolean) => void;

  /** Get deck state by ID */
  getDeck: (deckId: SceneDeckId) => DeckState;

  /** Check if a scene is selected on any deck */
  isSceneOnDeck: (sceneId: string) => SceneDeckId | null;

  /**
   * Initialize deck scenes from project scenes: a selection that is not a scene of this project is cleared (no
   * auto-selection on load).
   */
  initializeDeckScenes: (scenes: Array<{ id: string }>) => void;

  /** Set loop length in bars for a deck */
  setLoopBars: (deckId: SceneDeckId, bars: LoopBars) => Promise<void>;

  /** Start playback on a deck */
  playDeck: (deckId: SceneDeckId) => Promise<void>;

  /** Stop playback on a deck */
  stopDeck: (deckId: SceneDeckId) => Promise<void>;

  /** Stop all decks */
  stopAllDecks: () => Promise<void>;

  /** Set BPM for a specific deck */
  setDeckBPM: (deckId: SceneDeckId, bpm: number) => Promise<void>;

  /** Set global BPM (affects all decks) */
  setGlobalBPM: (bpm: number) => Promise<void>;

  /** Mute a deck */
  muteDeck: (deckId: SceneDeckId) => Promise<void>;

  /** Unmute a deck */
  unmuteDeck: (deckId: SceneDeckId) => Promise<void>;

  /** Refresh deck state from engine */
  refreshDeckState: () => Promise<void>;
}

const DeckContext = createContext<DeckContextValue | null>(null);

/**
 * Default deck state factory
 */
function createDefaultDeckState(deckId: SceneDeckId): DeckState {
  return {
    deckId,
    selectedSceneId: null,
    selectedOutputDeviceId: null,
    isPlaying: false,
    isPlayLoading: false,
    loopBars: 4,
    phase: null,
    bpm: 120,
    quantizeMode: 'bar',
    isMuted: false,
    currentPlayingSceneId: null,
  };
}

/**
 * Hook to use deck context
 */
export function useDeck(): DeckContextValue {
  const context = useContext(DeckContext);
  if (!context) {
    throw new Error('useDeck must be used within a DeckProvider');
  }
  return context;
}

/**
 * Hook to get a specific deck's state
 */
export function useDeckState(deckId: SceneDeckId): DeckState {
  const { getDeck } = useDeck();
  return getDeck(deckId);
}

/**
 * Props for DeckProvider
 */
interface DeckProviderProps {
  children: ReactNode;
  documentOwner?: string | null;
  playbackOwner?: number;
}

/**
 * Provider component for deck context
 */
export function DeckProvider({ children, documentOwner, playbackOwner }: DeckProviderProps): React.ReactElement {
  // Left deck state (the scene deck; D-674: the right deck is retired)
  const [leftDeck, setLeftDeck] = useState<DeckState>(createDefaultDeckState('left'));
  // One scene deck. A reply or timer from an older intent must not change the current controls.
  const playbackRequest = useRef(0);
  useEffect(() => () => { playbackRequest.current++; }, []);

  // Global BPM
  const [globalBPM, setGlobalBPMState] = useState<number>(120);

  // Refs for cleanup
  const phaseUpdateCleanupRef = useRef<(() => void) | null>(null);
  const loopBoundaryCleanupRef = useRef<(() => void) | null>(null);

  // Debounce timers for scene switch IPC calls (per engine deck ID).
  // React state updates immediately for instant UI feedback; the IPC call
  // is debounced so rapid A→B→C clicks only send the final scene to the backend.
  const sceneDebounceTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  /** S-390: the scene (+ the reaction trigger, if any) each deck's pending debounced write carries. */
  const pendingSceneWrites = useRef<Map<string, { sceneId: string; trigger?: IntentTrigger }>>(new Map());

  const sceneRequest = useRef(0);
  const stopNotice = useRef(0);
  const resumeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelResume = useCallback(() => {
    if (resumeTimer.current !== null) clearTimeout(resumeTimer.current);
    resumeTimer.current = null;
  }, []);
  const clearSceneWrites = useCallback(() => {
    sceneRequest.current++;
    cancelResume();
    for (const timer of sceneDebounceTimers.current.values()) clearTimeout(timer);
    sceneDebounceTimers.current.clear();
    pendingSceneWrites.current.clear();
  }, [cancelResume]);

  // Invalidate even when a reopened document has exactly the same scene IDs.
  React.useLayoutEffect(() => {
    const loaded = window.electronAPI?.engine?.onProjectLoaded?.(clearSceneWrites);
    const reset = window.electronAPI?.engine?.onProjectReset?.(clearSceneWrites);
    window.addEventListener('sas:project-switched', clearSceneWrites);
    window.addEventListener('projectSwitched', clearSceneWrites);
    return () => {
      clearSceneWrites();
      window.removeEventListener('sas:project-switched', clearSceneWrites);
      window.removeEventListener('projectSwitched', clearSceneWrites);
      loaded?.();
      reset?.();
    };
  }, [clearSceneWrites, documentOwner, playbackOwner]);

  /**
   * Get the setter function for a deck by ID
   */
  const getDeckSetter = useCallback((_deckId: SceneDeckId): React.Dispatch<React.SetStateAction<DeckState>> => setLeftDeck, []);

  /**
   * Set the selected scene for a deck
   * Updates active content in the backend - track muting only applied if deck is playing
   */
  const placeDeckScene = useCallback((deckId: SceneDeckId, sceneId: string | null, send: boolean, trigger?: IntentTrigger): void => {
    sceneRequest.current++;
    cancelResume();
    console.log(`[DeckContext] ${send ? 'Setting' : 'Following'} ${deckId} deck scene to:`, sceneId);
    const setter = getDeckSetter(deckId);
    setter(prev => ({ ...prev, selectedSceneId: sceneId }));

    // NOTE: We intentionally do NOT clear all solo/mute states here.
    // The PlaybackRuleEngine handles track muting based on which deck is actually playing.
    // Clearing all mutes would cause audio bleed (e.g., if transition is playing and user
    // clicks a scene on the non-playing left deck, clearing mutes would unmute scene tracks
    // and they would produce sound since the transport is already running).

    // SCENE MUTUAL EXCLUSIVITY: Always update active content in the backend.
    // The IPC call is debounced (150ms trailing edge) so rapid scene clicks
    // (A→B→C) only send the final selection to the backend. This prevents
    // flooding the engine with intermediate scene activations that race.
    // React state was already updated above for instant UI feedback.
    if (!sceneId || !window.electronAPI?.deck?.setActiveScene) {
      clearSceneWrites();
    } else if (!send) {
      // A follow shows what the project already has, so it sends nothing: sent late, it put the engine back on a
      // scene an agent had just left. A user's write still waiting for another scene is dropped, because the deck
      // no longer shows that scene; one waiting for this same scene is the user's and still goes, once.
      const pending = pendingSceneWrites.current.get(uiDeckIdToEngineId(deckId));
      if (pending && pending.sceneId !== sceneId) clearSceneWrites();
    } else {
      const engineDeckId = uiDeckIdToEngineId(deckId);

      // Cancel any pending debounce for this deck
      const existingTimer = sceneDebounceTimers.current.get(engineDeckId);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
      // S-390: a follow-up call for the SAME scene within the debounce (e.g. the deck-follows-active-scene hook
      // catching up after a UIOrchestrator reaction) is the same write — it keeps the reaction's trigger, so the
      // backend still attributes it to the intent that caused it. A different scene is a new write (no trigger).
      const pending = pendingSceneWrites.current.get(engineDeckId);
      const writeTrigger = trigger ?? (pending && pending.sceneId === sceneId ? pending.trigger : undefined);
      pendingSceneWrites.current.set(engineDeckId, { sceneId, ...(writeTrigger ? { trigger: writeTrigger } : {}) });

      const timer = setTimeout(() => {
        if (sceneDebounceTimers.current.get(engineDeckId) !== timer) return;
        sceneDebounceTimers.current.delete(engineDeckId);
        pendingSceneWrites.current.delete(engineDeckId);
        console.log(`[DeckContext] Updating active scene for ${deckId} to ${sceneId} (debounced)`);
        window.electronAPI.deck.setActiveScene(engineDeckId, sceneId, 'scene', writeTrigger, ...(playbackOwner === undefined ? [] : [playbackOwner]))
          .then((result) => {
            if (result.success) {
              console.log(`[DeckContext] Active scene updated for ${deckId}`);
            } else {
              console.warn('[DeckContext] Failed to update active scene:', result.error);
            }
          })
          .catch((error: Error) => {
            console.error('[DeckContext] Error updating active scene:', error);
          });
      }, 150);

      sceneDebounceTimers.current.set(engineDeckId, timer);
    }
  }, [getDeckSetter, clearSceneWrites, playbackOwner, cancelResume]);

  /** A user's choice: the deck shows the scene and tells the engine once (debounced). */
  const setDeckScene = useCallback((deckId: SceneDeckId, sceneId: string | null, trigger?: IntentTrigger): void => {
    placeDeckScene(deckId, sceneId, true, trigger);
  }, [placeDeckScene]);
  /** A projection of the project's active scene: the deck shows it and nothing is sent. */
  const followDeckScene = useCallback((deckId: SceneDeckId, sceneId: string | null): void => {
    placeDeckScene(deckId, sceneId, false);
  }, [placeDeckScene]);

  /**
   * Set the current playing scene for a deck
   */
  const setCurrentPlayingScene = useCallback((deckId: SceneDeckId, sceneId: string | null): void => {
    console.log(`[DeckContext] Setting ${deckId} deck current playing scene to:`, sceneId);
    const setter = getDeckSetter(deckId);
    setter(prev => ({ ...prev, currentPlayingSceneId: sceneId }));
  }, [getDeckSetter]);

  /**
   * Set the output device for a deck
   */
  const setDeckOutput = useCallback(async (deckId: SceneDeckId, deviceId: string | null): Promise<void> => {
    console.log(`[DeckContext] Setting ${deckId} deck output to:`, deviceId);
    const setter = getDeckSetter(deckId);
    setter(prev => ({ ...prev, selectedOutputDeviceId: deviceId }));

    // Send to engine
    if (deviceId && window.electronAPI?.deck) {
      try {
        const engineDeckId = uiDeckIdToEngineId(deckId);
        await window.electronAPI.deck.setOutputDevice(engineDeckId, deviceId);
      } catch (error) {
        console.error(`[DeckContext] Failed to set deck output:`, error);
      }
    }
  }, [getDeckSetter]);

  /**
   * Set playing state for a deck
   */
  const setDeckPlaying = useCallback((deckId: SceneDeckId, isPlaying: boolean): void => {
    console.log(`[DeckContext] Setting ${deckId} deck playing:`, isPlaying);
    const setter = getDeckSetter(deckId);
    setter(prev => ({ ...prev, isPlaying }));
  }, [getDeckSetter]);

  /**
   * Get deck state by ID
   */
  const getDeck = useCallback((_deckId: SceneDeckId): DeckState => leftDeck, [leftDeck]);

  /**
   * Check if a scene is selected on any deck
   */
  const isSceneOnDeck = useCallback((sceneId: string): SceneDeckId | null => {
    return leftDeck.selectedSceneId === sceneId ? 'left' : null;
  }, [leftDeck.selectedSceneId]);

  /**
   * Initialize deck scenes from project scenes.
   * CRITICAL: Validates that the deck's scene ID is valid in the current project.
   * This prevents a stale scene ID from a previous project causing issues.
   */
  const initializeDeckScenes = useCallback((scenes: Array<{ id: string }>): void => {
    const pending = pendingSceneWrites.current.get(uiDeckIdToEngineId('left'));
    if (pending && !scenes?.some(scene => scene.id === pending.sceneId)) clearSceneWrites();
    if (!scenes || scenes.length === 0) {
      console.log('[DeckContext] No scenes to initialize decks with');
      return;
    }

    const sceneIds = new Set(scenes.map(s => s.id));

    // Check if the current deck scene ID is VALID in this project
    const leftSceneValid = leftDeck.selectedSceneId && sceneIds.has(leftDeck.selectedSceneId);
    const newLeftSceneId = leftSceneValid ? leftDeck.selectedSceneId : null;

    // Skip if no changes needed (prevents infinite re-render loop)
    if (newLeftSceneId === leftDeck.selectedSceneId) {
      console.log('[DeckContext] Deck scenes unchanged, skipping initialization');
      return;
    }

    // Reset an invalid scene selection to null (no auto-selection on load).
    // User requested: nothing selected on load so first play doesn't fail
    console.log(`[DeckContext] Initializing decks: left=null (previous ${leftDeck.selectedSceneId})`);
    setLeftDeck(prev => ({ ...prev, selectedSceneId: newLeftSceneId }));
  }, [leftDeck.selectedSceneId, clearSceneWrites]);

  /**
   * Set loop length in bars for a deck
   */
  const setLoopBars = useCallback(async (deckId: SceneDeckId, bars: LoopBars): Promise<void> => {
    console.log(`[DeckContext] Setting ${deckId} deck loop bars to:`, bars);
    const setter = getDeckSetter(deckId);
    setter(prev => ({ ...prev, loopBars: bars }));

    // Send to engine
    if (window.electronAPI?.deck) {
      try {
        const engineDeckId = uiDeckIdToEngineId(deckId);
        await window.electronAPI.deck.setLoopBars(engineDeckId, bars);
      } catch (error) {
        console.error(`[DeckContext] Failed to set loop bars:`, error);
      }
    }
  }, [getDeckSetter]);

  /**
   * Start playback on a deck
   * NOTE: UI state is only updated AFTER the engine confirms playback started
   *
   * Scene exclusivity:
   * - Only tracks from the active scene are unmuted
   * - All other tracks in the deck are muted
   */
  const playDeck = useCallback(async (deckId: SceneDeckId): Promise<void> => {
    const request = ++playbackRequest.current;
    const current = () => request === playbackRequest.current;
    console.log(`[DeckContext] Playing ${deckId} deck - waiting for engine confirmation...`);

    if (window.electronAPI?.deck) {
      const setter = getDeckSetter(deckId);

      // Show loading spinner immediately
      setter(prev => ({ ...prev, isPlayLoading: true }));

      // Safety timeout: ALWAYS clear loading after 30s to prevent stuck state.
      // The IPC call itself has a 15s timeout, so this is a last-resort guard.
      const safetyTimeout = setTimeout((): void => {
        if (!current()) return;
        console.warn(`[DeckContext] Safety timeout: clearing isPlayLoading for ${deckId}`);
        setter(prev => ({ ...prev, isPlayLoading: false }));
      }, 30000);

      try {
        const engineDeckId = uiDeckIdToEngineId(deckId);

        // Get the selected scene for this deck to pass to the engine for scene exclusivity
        const deck = getDeck(deckId);
        const sceneId = deck.selectedSceneId;

        console.log(`[DeckContext] Playing ${deckId} with scene: ${sceneId}`);
        const result = await window.electronAPI.deck.play(engineDeckId, sceneId || undefined, sceneId ? 'scene' : undefined);
        if (!current() || result.code === 'DECK_REQUEST_SUPERSEDED') return;

        // Only update UI state after engine confirms playback started
        if (result.success) {
          console.log(`[DeckContext] Engine confirmed playback started for ${deckId}`);
          setDeckPlaying(deckId, true);
        } else if (result.code === 'DECK_BUSY') {
          // Deck is already processing a play/stop operation — keep loading spinner visible
          // and don't show an error toast (this is a normal transient state, not a failure)
          console.log(`[DeckContext] Play rejected: deck ${deckId} is busy (operation in progress)`);
        } else if (result.code === 'FREEZE_IN_PROGRESS') {
          // S-255 (D-104): a freeze blocks Play until its last track ends — busy, not a failure.
          console.log(`[DeckContext] Play blocked: ${result.error}`);
          if (window.toast) window.toast.info('Freezing', result.error ?? 'Play works again when the freeze ends.', 4000);
        } else if (result.code === 'TRANSITION_RENDER_IN_PROGRESS') {
          // S-115: background renders already stepped aside for this Play; what's left is a render
          // the user started (a freeze, an export) — waiting for it is not a failure.
          console.log(`[DeckContext] Play waits: ${result.error}`);
          if (window.toast) window.toast.info('One moment', result.error ?? 'A render is in progress.', 4000);
        } else if (result.code === 'ENGINE_BUSY_HANDOFF') {
          // S-675: the engine core was handing playback between the arrangement and the scenes — busy, not a failure.
          console.log(`[DeckContext] Play waits for a playback handoff: ${result.error}`);
          if (window.toast) window.toast.info('One moment', result.error ?? 'Playback is switching — press Play again in a moment', 4000);
        } else if (result.code === 'ENGINE_BUSY_PLUGIN_LOADING') {
          // S-333: a plugin holds the engine; its own "a plugin is loading" notice already shows — no red toast.
          console.log(`[DeckContext] Play refused while a plugin loads: ${result.error}`);
        } else {
          console.error(`[DeckContext] Failed to play deck:`, result.error);

          // Show toast notification for user-friendly error messages
          if (result.error && window.toast) {
            window.toast.error('Playback Failed', result.error, 5000);
          }
        }
      } catch (error) {
        if (!current()) return;
        console.error(`[DeckContext] Failed to play deck:`, error);

        // Show toast for unexpected errors
        if (window.toast) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          window.toast.error('Playback Failed', errorMessage, 5000);
        }
      } finally {
        clearTimeout(safetyTimeout);
        if (current()) setter(prev => ({ ...prev, isPlayLoading: false }));
      }
    }
  }, [setDeckPlaying, getDeck, getDeckSetter]);

  const committed = useRef({ leftDeck, playDeck });
  React.useLayoutEffect(() => { committed.current = { leftDeck, playDeck }; }, [leftDeck, playDeck]);
  const selectBoundScene = useCallback<DeckContextValue['selectBoundScene']>(async (
    deckId, sceneId, activate, ownsView,
  ) => {
    clearSceneWrites();
    const selection = sceneRequest.current;
    const transport = playbackRequest.current;
    const stop = stopNotice.current;
    const wasPlaying = committed.current.leftDeck.isPlaying;
    const current = () => selection === sceneRequest.current && ownsView();
    try {
      await activate(playbackOwner);
    } catch (error) {
      if (!current() || error instanceof SceneSelectionSupersededError) return false;
      window.toast?.error('Scene change failed', 'Check that the scene is still available and try again.');
      throw error;
    }
    if (!current()) return false;
    setLeftDeck(prev => ({ ...prev, selectedSceneId: sceneId }));
    if (wasPlaying && transport === playbackRequest.current && stop === stopNotice.current) {
      resumeTimer.current = setTimeout(() => {
        resumeTimer.current = null;
        if (!current() || transport !== playbackRequest.current) return;
        const { leftDeck: fresh, playDeck: play } = committed.current;
        if (fresh.selectedSceneId === sceneId && !fresh.isPlaying && !fresh.isPlayLoading) {
          void play(deckId);
        }
      }, 150);
    }
    return true;
  }, [clearSceneWrites, playbackOwner]);

  /**
   * Set BPM for a specific deck
   */
  const setDeckBPM = useCallback(async (deckId: SceneDeckId, bpm: number): Promise<void> => {
    console.log(`[DeckContext] Setting ${deckId} deck BPM to:`, bpm);
    const setter = getDeckSetter(deckId);
    setter(prev => ({ ...prev, bpm }));

    if (window.electronAPI?.deck) {
      try {
        const engineDeckId = uiDeckIdToEngineId(deckId);
        await window.electronAPI.deck.setBPM(engineDeckId, bpm);
      } catch (error) {
        console.error(`[DeckContext] Failed to set deck BPM:`, error);
      }
    }
  }, [getDeckSetter]);

  /**
   * Set global BPM (affects all decks)
   */
  const setGlobalBPM = useCallback(async (bpm: number): Promise<void> => {
    console.log(`[DeckContext] Setting global BPM to:`, bpm);
    setGlobalBPMState(bpm);
    setLeftDeck(prev => ({ ...prev, bpm }));

    if (window.electronAPI?.deck) {
      try {
        await window.electronAPI.deck.setGlobalBPM(bpm);
      } catch (error) {
        console.error(`[DeckContext] Failed to set global BPM:`, error);
      }
    }
  }, []);

  /**
   * Mute a deck
   */
  const muteDeck = useCallback(async (deckId: SceneDeckId): Promise<void> => {
    console.log(`[DeckContext] Muting ${deckId} deck`);
    const setter = getDeckSetter(deckId);
    setter(prev => ({ ...prev, isMuted: true }));

    if (window.electronAPI?.deck) {
      try {
        const engineDeckId = uiDeckIdToEngineId(deckId);
        await window.electronAPI.deck.mute(engineDeckId);
      } catch (error) {
        console.error(`[DeckContext] Failed to mute deck:`, error);
      }
    }
  }, [getDeckSetter]);

  /**
   * Unmute a deck
   */
  const unmuteDeck = useCallback(async (deckId: SceneDeckId): Promise<void> => {
    console.log(`[DeckContext] Unmuting ${deckId} deck`);
    const setter = getDeckSetter(deckId);
    setter(prev => ({ ...prev, isMuted: false }));

    if (window.electronAPI?.deck) {
      try {
        const engineDeckId = uiDeckIdToEngineId(deckId);
        await window.electronAPI.deck.unmute(engineDeckId);
      } catch (error) {
        console.error(`[DeckContext] Failed to unmute deck:`, error);
      }
    }
  }, [getDeckSetter]);

  /**
   * Refresh deck state from engine
   */
  const refreshDeckState = useCallback(async (): Promise<void> => {
    if (!window.electronAPI?.deck) return;
    const request = playbackRequest.current;

    try {
      const result = await window.electronAPI.deck.list();
      if (request !== playbackRequest.current) return;
      if (result.success && result.data) {
        const { decks, globalBPM: engineGlobalBPM } = result.data;
        setGlobalBPMState(engineGlobalBPM || 120);

        // Get transport state to validate deck isPlaying
        // Deck state in the .sas file can be stale if app was closed while playing
        let transportIsPlaying = false;
        try {
          const transportResult = await window.electronAPI.system?.getTransportState();
          transportIsPlaying = transportResult?.success && transportResult?.isPlaying === true;
        } catch {
          // Ignore errors getting transport state
        }

        if (request !== playbackRequest.current) return;
        for (const deck of decks) {
          const uiDeckId = sceneDeckOf(deck.id);
          if (!uiDeckId) continue; // D-674: no renderer state for Deck B
          const setter = getDeckSetter(uiDeckId);
          // If transport is not playing, override deck isPlaying to false
          // This fixes stale state from previous sessions
          const deckIsPlaying = transportIsPlaying ? deck.state.isPlaying : false;
          setter(prev => ({
            ...prev,
            isPlaying: deckIsPlaying,
            loopBars: deck.state.loopBars as LoopBars,
            bpm: deck.state.bpm,
            isMuted: deck.state.isMuted,
            phase: {
              phase: deck.state.phase,
              currentBar: deck.state.currentBar,
              currentBeat: deck.state.currentBeat,
              loopCount: deck.state.loopCount,
            },
          }));
        }
      }
    } catch (error) {
      console.error('[DeckContext] Failed to refresh deck state:', error);
    }
  }, [getDeckSetter]);

  const stopPlayback = useCallback(async (deckId?: SceneDeckId): Promise<void> => {
    const request = ++playbackRequest.current;
    setLeftDeck(prev => ({ ...prev, isPlaying: false, isPlayLoading: false }));
    const deck = window.electronAPI?.deck;
    if (!deck) return;
    try {
      const reply = deckId ? await deck.stop(uiDeckIdToEngineId(deckId)) : await deck.stopAll();
      if (request !== playbackRequest.current || reply.code === 'DECK_REQUEST_SUPERSEDED') return;
      if (reply.success) {
        if (reply.warning) {
          window.toast?.warning('Playback warning', reply.warning, 5000);
        }
        return;
      }
      window.toast?.error('Stop failed', reply.error ?? 'Could not stop playback.', 5000);
    } catch (error) {
      if (request !== playbackRequest.current) return;
      window.toast?.error('Stop failed', error instanceof Error ? error.message : 'Could not stop playback.', 5000);
    }
    await refreshDeckState();
  }, [refreshDeckState]);

  const stopDeck = useCallback((deckId: SceneDeckId) => stopPlayback(deckId), [stopPlayback]);
  const stopAllDecks = useCallback(() => stopPlayback(), [stopPlayback]);

  // Subscribe to phase updates from engine
  useEffect(() => {
    if (!window.electronAPI?.deck?.onPhaseUpdate) return;

    const cleanup = window.electronAPI.deck.onPhaseUpdate((data) => {
      const uiDeckId = sceneDeckOf(data.deckId);
      if (!uiDeckId) return; // D-674: no renderer state for Deck B
      const setter = getDeckSetter(uiDeckId);
      setter(prev => ({
        ...prev,
        phase: {
          phase: data.phase,
          currentBar: data.currentBar,
          currentBeat: data.currentBeat,
          loopCount: prev.phase?.loopCount || 0,
        },
      }));
    });

    phaseUpdateCleanupRef.current = cleanup;

    return () => {
      if (phaseUpdateCleanupRef.current) {
        phaseUpdateCleanupRef.current();
      }
    };
  }, [getDeckSetter]);

  // Subscribe to loop boundary events from engine
  useEffect(() => {
    if (!window.electronAPI?.deck?.onLoopBoundary) return;

    const cleanup = window.electronAPI.deck.onLoopBoundary((data) => {
      const uiDeckId = sceneDeckOf(data.deckId);
      if (!uiDeckId) return; // D-674: no renderer state for Deck B
      const setter = getDeckSetter(uiDeckId);
      setter(prev => ({
        ...prev,
        phase: {
          ...prev.phase,
          phase: 0,
          currentBar: 1,
          currentBeat: 1,
          loopCount: data.loopCount,
        },
      }));
    });

    loopBoundaryCleanupRef.current = cleanup;

    return () => {
      if (loopBoundaryCleanupRef.current) {
        loopBoundaryCleanupRef.current();
      }
    };
  }, [getDeckSetter]);

  // Subscribe to deck state changes from engine (play/stop/mute sync)
  useEffect(() => {
    const cleanups: Array<() => void> = [];

    // Individual deck state changes
    if (window.electronAPI?.engine?.onDeckStateChanged) {
      console.log('[DeckContext] Subscribing to deck state changes from engine');

      const cleanup = window.electronAPI.engine.onDeckStateChanged((data: { deckId: string; property: string; value: unknown }) => {
        console.log(`[DeckContext] Engine deck state changed: ${data.deckId} ${data.property} = ${data.value}`);

        const uiDeckId = sceneDeckOf(data.deckId);
        if (!uiDeckId) return; // D-674: no renderer state for Deck B
        const setter = getDeckSetter(uiDeckId);

        switch (data.property) {
          case 'playing':
            setter(prev => ({ ...prev, isPlaying: Boolean(data.value) }));
            break;
          case 'muted':
            setter(prev => ({ ...prev, isMuted: Boolean(data.value) }));
            break;
          case 'bpm':
            setter(prev => ({ ...prev, bpm: Number(data.value) }));
            break;
          default:
            console.log(`[DeckContext] Unhandled deck property: ${data.property}`);
        }
      });
      cleanups.push(cleanup);
    }

    // Playback stalled event (watchdog detected audio not flowing)
    if (window.electronAPI?.engine?.onPlaybackStalled) {
      console.log('[DeckContext] Subscribing to playbackStalled event');

      const cleanup = window.electronAPI.engine.onPlaybackStalled((data: { deckId: string; reason: string }) => {
        console.warn(`[DeckContext] Playback stalled: deck=${data.deckId}, reason=${data.reason}`);

        const uiDeckId = sceneDeckOf(data.deckId);
        if (!uiDeckId) return; // D-674: no renderer state for Deck B
        const setter = getDeckSetter(uiDeckId);
        setter(prev => ({ ...prev, isPlaying: false }));
        // The playback stopped without the musician asking: say why (Electron's watchdog sends a code, Web sends words).
        const words = data.reason === 'engine_stopped' ? 'The audio engine stopped playing.' : data.reason;
        if (words && window.toast) window.toast.error('Playback stopped', words, 5000);
      });
      cleanups.push(cleanup);
    }

    // All decks stopped event (transport stop)
    if (window.electronAPI?.engine?.onAllDecksStopped) {
      console.log('[DeckContext] Subscribing to allDecksStopped event');

      const cleanup = window.electronAPI.engine.onAllDecksStopped(() => {
        stopNotice.current++;
        cancelResume();
        console.log('[DeckContext] All decks stopped - syncing UI state');
        setLeftDeck(prev => ({ ...prev, isPlaying: false }));
      });
      cleanups.push(cleanup);
    }

    return () => {
      cleanups.forEach(cleanup => cleanup());
    };
  }, [getDeckSetter, cancelResume]);

  // Initial state fetch
  useEffect(() => {
    refreshDeckState();
  }, [refreshDeckState]);

  const value = useMemo<DeckContextValue>(() => ({
    selectBoundScene,
    leftDeck,
    globalBPM,
    setDeckScene,
    followDeckScene,
    setCurrentPlayingScene,
    setDeckOutput,
    setDeckPlaying,
    getDeck,
    isSceneOnDeck,
    initializeDeckScenes,
    setLoopBars,
    playDeck,
    stopDeck,
    stopAllDecks,
    setDeckBPM,
    setGlobalBPM,
    muteDeck,
    unmuteDeck,
    refreshDeckState,
  }), [
    selectBoundScene,
    leftDeck,
    globalBPM,
    setDeckScene,
    followDeckScene,
    setCurrentPlayingScene,
    setDeckOutput,
    setDeckPlaying,
    getDeck,
    isSceneOnDeck,
    initializeDeckScenes,
    setLoopBars,
    playDeck,
    stopDeck,
    stopAllDecks,
    setDeckBPM,
    setGlobalBPM,
    muteDeck,
    unmuteDeck,
    refreshDeckState,
  ]);

  return (
    <DeckContext.Provider value={value}>
      {children}
    </DeckContext.Provider>
  );
}

export default DeckContext;
