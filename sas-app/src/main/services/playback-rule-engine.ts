/**
 * Playback Rule Engine Service
 *
 * Centralized service that manages playback rules:
 * - Deck mutual exclusivity: both decks share ONE stereo output, so playing
 *   either deck stops the other (loop-b via performanceDeckStopAndReset)
 * - Scene/transition mutual exclusivity per deck
 * - Solo/mute deck context gating
 * - D-039 (Steve): the composition and the arranger never play at the same
 *   time. The ARRANGEMENT is the third playback owner. The engine enforces
 *   D-039 itself (arrangement.play / any composition start performs the
 *   handoff atomically); this engine MIRRORS it: it tracks who plays from the
 *   play results and the engine's playbackOwnerChanged / arrangementStateChanged
 *   events, accepts engine-initiated stops, and never starts twice.
 *
 * This is the single source of truth for playback rules. All IPC handlers
 * should delegate to this service rather than implementing rules inline.
 *
 * === BUS-BASED ARCHITECTURE ===
 * The C++ engine supports bus-level muting via FolderTracks:
 * - Each Deck has a FolderTrack that acts as a bus
 * - Each Scene is a FolderTrack that acts as a submix
 * - deckMute()/deckUnmute() mutes the deck's FolderTrack
 * - setSceneMute()/activateScene() handles scene-level muting
 *
 * This allows us to simplify muting logic:
 * - For deck exclusivity: use deckMute() instead of iterating all tracks
 * - For scene exclusivity: use activateScene() instead of iterating all scene tracks
 */

import { backgroundRenderGate } from './arranger/background-render-gate';
import { beforeCompositionStart } from './arranger/bus-fx-handoff';
import { supersedeArrangementPlay } from './arranger/arrangement-play-supersede';
import type { EngineClient } from '../../audio-engine/engine-client';
import type { DeckId } from '../../shared/types/deck.types';
import {
  type ActiveContent,
  type DeckPlaybackState,
  type PlaybackOperationResult,
  type TrackControlResult,
  LIVE_SCENE_DECK,
  createDefaultDeckState,
  createEmptyActiveContent,
} from '../../shared/types/playback.types';
import { trackDeckPlay, trackDeckStop } from './analytics';
import {
  describeActiveRender,
  getTransitionRenderLock,
  isTransitionRenderInProgress,
} from './transition-render-lock';
import { freezePlayRefusal } from './freeze-operation-state';
import type {
  ArrangementStoppedSources,
  PlaybackOwnerChangedEvent,
} from '../../audio-engine/arrangement-types';

/** What can be playing: a composition deck, or the arrangement (D-039's other owner). */
export type PlayingSource = DeckId | 'arrangement';

/** Result of the arrangement's pre-play check. */
export interface ArrangementPlaybackCheck {
  success: boolean;
  /** Already playing: the caller must NOT start it again. */
  alreadyPlaying?: boolean;
  error?: string;
  /** Machine code on refusal (the deck-start guards' codes). */
  errorCode?: 'TRANSITION_RENDER_IN_PROGRESS' | 'FREEZE_IN_PROGRESS';
}

// Debug logging flag
const DEBUG_PLAYBACK_RULES = true;

/** Watchdog poll interval in ms */
const WATCHDOG_INTERVAL_MS = 2000;

/** Number of consecutive stall detections before auto-stop */
const WATCHDOG_STALL_THRESHOLD = 2;

/**
 * Grace period in ms after watchdog start during which all checks are skipped.
 * This prevents false positives during slow play sequences (e.g., first play
 * after project load where Surge XT preset loading can take 3-5 seconds between
 * deckPlay() and transportPlay()).
 */
const WATCHDOG_GRACE_PERIOD_MS = 10000;

/**
 * Minimal project interface for initialization
 */
interface ProjectInfo {
  activeSceneId: string | null;
  targetSceneId: string | null;
}

/**
 * The binding service as the rule engine sees it (S-591C: its scene-track reads of the retired music DB are gone).
 */
interface ProjectBindingServiceInterface {
  getCurrentProject(): ProjectInfo | null;
}

/**
 * Interface for the PlaybackRuleEngine
 */
export interface PlaybackRuleEngineInterface {
  // Initialization
  initialize(
    engine: EngineClient,
    projectBindingService: ProjectBindingServiceInterface
  ): void;
  initializeFromProject(project: ProjectInfo): Promise<void>;

  // Active Content Management
  setActiveContent(
    deckId: DeckId,
    contentType: 'scene',
    contentId: string
  ): Promise<void>;
  clearActiveContent(deckId: DeckId): void;
  getActiveContent(deckId: DeckId): ActiveContent;
  getAllDeckStates(): Map<DeckId, DeckPlaybackState>;

  // Playback Control
  prepareForPlayback(deckId: DeckId): Promise<PlaybackOperationResult>;
  playDeck(deckId: DeckId): Promise<PlaybackOperationResult>; // @deprecated - use prepareForPlayback
  stopDeck(deckId: DeckId): Promise<PlaybackOperationResult>;
  stopAllDecks(): Promise<PlaybackOperationResult>;

  // Track Control
  setTrackMute(
    trackId: string,
    muted: boolean,
    deckContext?: DeckId
  ): Promise<TrackControlResult>;
  setTrackSolo(
    trackId: string,
    solo: boolean,
    deckContext?: DeckId
  ): Promise<TrackControlResult>;

  // Query Methods
  isTrackInActiveContent(trackId: string): { inActive: boolean; deckId: DeckId | null };
  /** The playing source: a deck, or 'arrangement' (D-039: at most one). */
  getPlayingDeck(): PlayingSource | null;
  getDeckForTrack(trackId: string): DeckId | null;

  // State sync
  syncPlayingState(deckId: DeckId, isPlaying: boolean): void;

  // Watchdog
  setOnPlaybackStalled(callback: (deckId: DeckId, reason: string) => void): void;

  // Query
  isDeckCurrentlyPlaying(deckId: DeckId): boolean;

  // Arrangement — D-039's second owner (mirrored; the engine enforces it)
  prepareForArrangementPlayback(): ArrangementPlaybackCheck;
  onArrangementPlayStarted(stopped: ArrangementStoppedSources): void;
  syncArrangementPlaying(isPlaying: boolean): void;
  onPlaybackOwnerChanged(event: PlaybackOwnerChangedEvent): void;
  isArrangementPlaying(): boolean;
  /** Anything audible playing: either deck or the arrangement. */
  isPlaybackActive(): boolean;
  getPlaybackOwner(): 'composition' | 'arrangement' | null;
  /**
   * S-264: how many times the arrangement has taken the output (its Play, or the engine's
   * playbackOwnerChanged → arrangement). A deck Play still confirming stops waiting when it moves.
   */
  arrangementTakeoverCount?(): number;

  // Cleanup
  destroy(): void;
}

/**
 * PlaybackRuleEngine implementation
 */
export class PlaybackRuleEngine implements PlaybackRuleEngineInterface {
  private engine: EngineClient | null = null;
  private projectBindingService: ProjectBindingServiceInterface | null = null;

  // Core state: active content per deck
  private deckStates: Map<DeckId, DeckPlaybackState> = new Map([
    ['loop-a', createDefaultDeckState('loop-a')],
    ['loop-b', createDefaultDeckState('loop-b')],
  ]);

  /**
   * Per-deck content version counter to prevent race conditions in setActiveContent().
   * When multiple calls happen rapidly, only the latest version proceeds with engine calls.
   */
  private contentVersions: Map<DeckId, number> = new Map([
    ['loop-a', 0],
    ['loop-b', 0],
  ]);

  /**
   * Per-deck activation lock to serialize activateScene() calls.
   * Prevents concurrent engine calls that can crash the C++ engine during rapid scene switching.
   */
  private activationLocks: Map<DeckId, Promise<void>> = new Map();

  /**
   * Tracks the last contentId that was activated on each deck.
   * Used to skip solo clearing when replaying the same scene/transition.
   */
  private lastActivatedContentId: Map<DeckId, string | null> = new Map([
    ['loop-a', null],
    ['loop-b', null],
  ]);

  /**
   * Playback watchdog intervals per deck.
   * Polls transport state to detect audio stalls and auto-recover.
   */
  private watchdogIntervals: Map<DeckId, ReturnType<typeof setInterval>> = new Map();

  /**
   * Last known transport position per deck for watchdog stall detection.
   */
  private watchdogLastPosition: Map<DeckId, number> = new Map();

  /**
   * Count of consecutive stall detections per deck.
   * After 2 consecutive stalls (4 seconds), the watchdog auto-stops the deck.
   */
  private watchdogStallCount: Map<DeckId, number> = new Map();

  /**
   * Timestamp when the watchdog was started for each deck.
   * Used to enforce a grace period during which checks are skipped,
   * preventing false positives during slow play sequences.
   */
  private watchdogStartTime: Map<DeckId, number> = new Map();

  /**
   * Callback for notifying renderer of playback stalls.
   * Set by the IPC layer to emit events to the BrowserWindow.
   */
  private onPlaybackStalledCallback: ((deckId: DeckId, reason: string) => void) | null = null;

  /** Mirror of the arrangement transport (D-039's second owner). */
  private arrangementPlaying = false;
  /** S-264: times the arrangement took the output (see arrangementTakeoverCount). */
  private arrangementTakeovers = 0;

  // =========================================================================
  // Initialization
  // =========================================================================

  /**
   * Initialize the rule engine with engine and services
   */
  initialize(
    engine: EngineClient,
    projectBindingService: ProjectBindingServiceInterface
  ): void {
    this.engine = engine;
    this.projectBindingService = projectBindingService;

    DEBUG_PLAYBACK_RULES && console.log('[PlaybackRuleEngine] Initialized with engine and services');
  }

  /**
   * Initialize from persisted project state
   * Called when a project is loaded or bound
   *
   * IMPORTANT: We intentionally do NOT restore playback state on load.
   * All decks start in a clean, stopped state with no active content.
   * This prevents audio bleed issues where pre-activated scenes play
   * when any deck starts the transport.
   *
   * Scene activation happens ONLY when:
   * 1. User explicitly presses play (via prepareForPlayback)
   * 2. User switches scenes while a deck is playing (via setActiveContent)
   */
  async initializeFromProject(project: ProjectInfo): Promise<void> {
    DEBUG_PLAYBACK_RULES && console.log('[PlaybackRuleEngine] Initializing from project:', {
      activeSceneId: project.activeSceneId,
      targetSceneId: project.targetSceneId,
      note: 'NOT restoring playback state - all decks start clean',
    });

    // Guard: Use DeckOperationManager for atomic state check.
    // A single state machine read covers both "operation in progress" and "deck playing".
    // Falls back to anyDeckPlaying check when DeckOperationManager is not available (unit tests).
    try {
      const { getDeckOperationManager } = require('./deck-operation-manager') as {
        getDeckOperationManager: () => import('./deck-operation-manager').DeckOperationManager;
      };
      const opManager = getDeckOperationManager();
      if (opManager.isAnyDeckActiveOrBusy()) {
        DEBUG_PLAYBACK_RULES && console.log(
          '[PlaybackRuleEngine] Skipping initialization - DeckOperationManager reports active/busy deck'
        );
        return;
      }
    } catch {
      // DeckOperationManager not available (e.g., during unit testing) — use local state fallback
      const anyDeckPlaying = Array.from(this.deckStates.values()).some(state => state.isPlaying);
      if (anyDeckPlaying) {
        DEBUG_PLAYBACK_RULES && console.log(
          '[PlaybackRuleEngine] Skipping initialization - a deck is currently playing (fallback check)'
        );
        return;
      }
    }

    // Reset all deck states to clean, stopped state
    // NO active content, NO scene activation
    for (const deckId of this.deckStates.keys()) {
      const state = this.deckStates.get(deckId)!;
      state.isPlaying = false;
      state.activeContent = createEmptyActiveContent();
    }

    // NOTE: We intentionally do NOT call setActiveContent() here.
    // The activeSceneId and targetSceneId are stored in the project for reference,
    // but playback state is NOT restored. Users must explicitly play content.

    // CRITICAL: Mute ALL scenes in the engine to prevent audio bleed.
    // Scenes may be saved in an unmuted state in the project file. If we don't
    // mute them here, they will play when the transport starts for ANY deck.
    if (this.engine) {
      DEBUG_PLAYBACK_RULES && console.log('[PlaybackRuleEngine] Muting all scenes to prevent audio bleed');
      try {
        const sceneListResult = await this.engine.getSceneList();
        if (sceneListResult.ok && sceneListResult.data) {
          for (const scene of sceneListResult.data) {
            await this.engine.setSceneMute(scene.id, true);
            DEBUG_PLAYBACK_RULES && console.log(`[PlaybackRuleEngine] Muted scene ${scene.id} (${scene.name})`);
          }
        }
      } catch (error) {
        console.warn('[PlaybackRuleEngine] Failed to mute scenes on initialization:', error);
      }
    }

    DEBUG_PLAYBACK_RULES && console.log('[PlaybackRuleEngine] Initialization complete - all decks clean, all scenes muted');
  }

  // =========================================================================
  // Active Content Management
  // =========================================================================

  /**
   * Set the active content for a deck
   * This determines which scene/transition will be activated when the deck plays
   *
   * BUS ARCHITECTURE: Uses scene-level activation instead of track-level muting
   */
  async setActiveContent(
    deckId: DeckId,
    contentType: 'scene',
    contentId: string
  ): Promise<void> {
    // Increment content version to detect superseded calls during async operations
    const version = (this.contentVersions.get(deckId) ?? 0) + 1;
    this.contentVersions.set(deckId, version);

    DEBUG_PLAYBACK_RULES && console.log(
      `[PlaybackRuleEngine] Setting active content: deck=${deckId}, type=${contentType}, id=${contentId}, version=${version}`
    );

    // Store track IDs for backward compatibility (may be used by other components)
    let trackIds: string[] = [];
    if (contentType === 'scene') {
      trackIds = await this.getSceneEngineTrackIds(contentId);
    }

    // Check if this call has been superseded by a newer setActiveContent call
    if (this.contentVersions.get(deckId) !== version) {
      DEBUG_PLAYBACK_RULES && console.log(
        `[PlaybackRuleEngine] setActiveContent superseded for ${deckId} (version ${version} < ${this.contentVersions.get(deckId)}), skipping`
      );
      return;
    }

    const state = this.deckStates.get(deckId)!;
    state.activeContent = {
      type: contentType,
      contentId,
      trackIds,
    };

    DEBUG_PLAYBACK_RULES && console.log(
      `[PlaybackRuleEngine] Active content set: ${contentType}=${contentId} for ${deckId}`
    );

    // BUS ARCHITECTURE: Activate scenes on the live-scene deck (loop-a) only, and
    // only WHEN IT IS PLAYING. loop-b plays a baked clone through SimpleLoopPlayer
    // and must NOT trigger scene activation here.
    //
    // CRITICAL: Only activate scenes when the deck is actually playing!
    // If we activate scenes when the deck isn't playing, they get unmuted, and when
    // the transport starts (for ANY deck), the unmuted scene will play, causing audio bleed.
    // The scene activation for non-playing decks happens in prepareForPlayback() instead.
    const isLiveSceneDeck = deckId === LIVE_SCENE_DECK;
    const isDeckPlaying = state.isPlaying;

    // ALWAYS log this - critical for scene switch debugging
    console.log(
      `[PlaybackRuleEngine] setActiveContent: deck=${deckId}, isLiveSceneDeck=${isLiveSceneDeck}, isDeckPlaying=${isDeckPlaying}, contentType=${contentType}, contentId=${contentId}`
    );

    if (this.engine && isLiveSceneDeck && isDeckPlaying) {
      // Serialize engine calls per-deck to prevent concurrent activateScene crashes
      const prevLock = this.activationLocks.get(deckId) ?? Promise.resolve();
      const engine = this.engine;
      const currentLock = prevLock.then(async () => {
        // Re-check version AFTER acquiring the lock - skip if superseded
        if (this.contentVersions.get(deckId) !== version) {
          DEBUG_PLAYBACK_RULES && console.log(
            `[PlaybackRuleEngine] setActiveContent superseded before engine activation for ${deckId}, skipping`
          );
          return;
        }

        // Fetch scene list ONCE for the entire activation logic
        const scenes = await this.fetchSceneList();

        // Only clear track solos when switching to DIFFERENT content.
        // Replaying the same scene should preserve user's solo/mute state.
        const previousContentId = this.lastActivatedContentId.get(deckId);
        if (previousContentId !== contentId) {
          await this.clearTrackSolosForScenes(scenes);
          this.lastActivatedContentId.set(deckId, contentId);
        }

        if (contentType === 'scene') {
          const targetEngineScene = this.findSceneByContentId(scenes, contentId);
          DEBUG_PLAYBACK_RULES && console.log(
            `[PlaybackRuleEngine] setActiveContent looking up scene: ${contentId}, found: ${targetEngineScene?.name ?? 'NOT FOUND'}`
          );

          if (targetEngineScene) {
            this.ensureSceneLevel(targetEngineScene.name); // S-374 (engine scene names ARE DB ids)
            const activateResult = await engine.activateScene(targetEngineScene.id);
            // ALWAYS log activateScene result - critical for debugging scene switch failures
            console.log(
              `[PlaybackRuleEngine] activateScene(${targetEngineScene.id}/${targetEngineScene.name}): ok=${activateResult.ok}, error=${activateResult.error ?? 'none'}`
            );
            try {
              const { logMetricsEvent } = require('./metrics-logger') as {
                logMetricsEvent: (event: string, extra?: Record<string, unknown>) => void;
              };
              logMetricsEvent('scene:activate', {
                deckId,
                sceneId: targetEngineScene.id,
                sceneName: targetEngineScene.name,
                ok: activateResult.ok,
              });
            } catch { /* metrics logging is best-effort */ }
          } else {
            console.warn(`[PlaybackRuleEngine] Could not find engine scene for contentId ${contentId}`);
            // ALWAYS log available scenes when lookup fails
            console.log(
              `[PlaybackRuleEngine] Available scenes:`,
              scenes.map(s => ({ id: s.id, name: s.name }))
            );
          }
        }
      });
      // Store the lock for chaining. Use .catch() to prevent unhandled rejection
      // from breaking the chain, but preserve the resolved/rejected status so
      // subsequent locks wait correctly. The .catch() returns undefined (resolved),
      // which is safe because the next lock's version check handles supersession.
      this.activationLocks.set(deckId, currentLock.catch((err) => {
        console.error(`[PlaybackRuleEngine] activateScene lock chain error for ${deckId}:`, err);
      }));
      await currentLock;
    }
    // NOTE: If the deck isn't playing, we don't activate scenes here.
    // Scene activation happens in prepareForPlayback() when the deck is about to play.
    // This prevents audio bleed when other decks start the transport.
  }

  /**
   * Clear active content for a deck
   */
  clearActiveContent(deckId: DeckId): void {
    DEBUG_PLAYBACK_RULES && console.log(`[PlaybackRuleEngine] Clearing active content for ${deckId}`);
    const state = this.deckStates.get(deckId)!;
    state.activeContent = createEmptyActiveContent();
    this.lastActivatedContentId.set(deckId, null);
  }

  /**
   * Get the active content for a deck
   */
  getActiveContent(deckId: DeckId): ActiveContent {
    return this.deckStates.get(deckId)!.activeContent;
  }

  /**
   * Get all deck playback states
   */
  getAllDeckStates(): Map<DeckId, DeckPlaybackState> {
    return new Map(this.deckStates);
  }

  // =========================================================================
  // Playback Control (with mutual exclusivity enforcement)
  // =========================================================================

  /**
   * Prepare a deck for playback by enforcing mutual exclusivity rules.
   * This method does NOT call engine.deckPlay() - the caller should do that
   * after the graph readiness check and other preparations.
   *
   * After confirming playback started, caller should call syncPlayingState().
   *
   * - Stops every other deck (both decks share the one stereo output)
   * - Mutes tracks from stopped decks
   * - Unmutes only active content tracks on the target deck
   */
  async prepareForPlayback(deckId: DeckId): Promise<PlaybackOperationResult> {
    if (!this.engine) {
      return { success: false, error: 'Engine not initialized' };
    }
    // S-264: a deck Play is the user's newest Play — an arrangement Play still queued or rendering
    // its missing layers never goes on to take the output from it.
    supersedeArrangementPlay(`deck play (${deckId})`);
    // The user wins over an uninvited background render (the sync's desktop master, S-065).
    await backgroundRenderGate.yield(undefined, `a deck starting (${deckId})`);
    // S-106: if the arrangement was last heard, its bus FX changes reach the composition first (bounded).
    await beforeCompositionStart();

    // NOTE: The DeckOperationManager (set to PREPARING state in the IPC handler)
    // prevents initializeFromProject from interfering. No flag needed here.

    const result: PlaybackOperationResult = {
      success: true,
      stoppedDecks: [],
      mutedTracks: [],
      unmutedTracks: [],
    };

    try {
      DEBUG_PLAYBACK_RULES && console.log(`[PlaybackRuleEngine] prepareForPlayback(${deckId}) - starting`);

      // ========================================================================
      // BUS ARCHITECTURE: Use deck-level muting instead of track iteration
      // Each deck has a FolderTrack (submix bus) that can be muted as a whole
      // ========================================================================

      // ========================================================================
      // DECK EXCLUSIVITY: both decks share ONE stereo output, so only one deck
      // can play at a time — stop and bus-mute every other deck.
      // ========================================================================
      for (const [otherDeckId, otherState] of this.deckStates) {
        if (otherDeckId !== deckId && otherState.isPlaying) {
          DEBUG_PLAYBACK_RULES && console.log(
            `[PlaybackRuleEngine] Stopping ${otherDeckId} for deck exclusivity`
          );
          await this.engine.deckStop(otherDeckId);
          // loop-b uses SimpleLoopPlayer which only responds to performanceDeck.stopAndReset
          if (otherDeckId === 'loop-b') {
            await this.engine.performanceDeckStopAndReset();
          }
          otherState.isPlaying = false;
          result.stoppedDecks!.push(otherDeckId);
        }

        // Mute all other decks' buses
        if (otherDeckId !== deckId) {
          DEBUG_PLAYBACK_RULES && console.log(
            `[PlaybackRuleEngine] Muting deck ${otherDeckId} bus for deck exclusivity`
          );
          const muteResult = await this.engine.deckMute(otherDeckId);
          if (!muteResult.ok) {
            console.warn(`[PlaybackRuleEngine] Failed to mute deck ${otherDeckId}:`, muteResult.error);
          }
        }
      }

      // Unmute the current deck's bus so it can play
      DEBUG_PLAYBACK_RULES && console.log(
        `[PlaybackRuleEngine] Unmuting deck ${deckId} bus for playback`
      );
      const unmuteResult = await this.engine.deckUnmute(deckId);
      if (!unmuteResult.ok) {
        console.warn(`[PlaybackRuleEngine] Failed to unmute deck ${deckId}:`, unmuteResult.error);
      }

      // RULE 2: Scene/Transition mutual exclusivity within a deck
      // Use scene-level muting via activateScene() instead of track iteration
      // Serialize engine calls per-deck to prevent concurrent activateScene crashes
      const state = this.deckStates.get(deckId)!;
      const prevLock = this.activationLocks.get(deckId) ?? Promise.resolve();
      const engine = this.engine;
      const activationWork = prevLock.then(async () => {
        // Fetch scene list ONCE for both scene and transition lookups
        const scenesForActivation = await this.fetchSceneList();

        // Only clear track solos when switching to DIFFERENT content.
        // Replaying the same scene should preserve user's solo/mute state.
        // Track solos are deck-scoped in the C++ engine (m_soloedTrackIdsByDeck).
        // When switching scenes, soloed tracks from the OLD scene cause ALL tracks
        // in the NEW scene to be muted (because they're not in the soloed set).
        const currentContentId = state.activeContent.contentId;
        const previousContentId = this.lastActivatedContentId.get(deckId);
        if (currentContentId && previousContentId !== currentContentId) {
          await this.clearTrackSolosForScenes(scenesForActivation);
          this.lastActivatedContentId.set(deckId, currentContentId);
        }

        if (state.activeContent.type === 'scene' && state.activeContent.contentId) {
          const contentId = state.activeContent.contentId;
          DEBUG_PLAYBACK_RULES && console.log(
            `[PlaybackRuleEngine] Activating scene ${contentId} on deck ${deckId}`
          );

          const targetEngineScene = this.findSceneByContentId(scenesForActivation, contentId);
          DEBUG_PLAYBACK_RULES && console.log(
            `[PlaybackRuleEngine] Looking up scene: ${contentId}, found: ${targetEngineScene?.name ?? 'NOT FOUND'}`
          );

          if (targetEngineScene) {
            this.ensureSceneLevel(targetEngineScene.name); // S-374 (engine scene names ARE DB ids)
            const activateResult = await engine.activateScene(targetEngineScene.id);
            if (activateResult.ok) {
              DEBUG_PLAYBACK_RULES && console.log(
                `[PlaybackRuleEngine] Activated scene ${targetEngineScene.id} (${targetEngineScene.name})`
              );
            }
          } else {
            console.warn(`[PlaybackRuleEngine] Could not find engine scene for contentId ${contentId}`);
            DEBUG_PLAYBACK_RULES && console.log(
              `[PlaybackRuleEngine] Available scenes:`,
              scenesForActivation.map(s => ({ id: s.id, name: s.name }))
            );
          }
        } else {
          DEBUG_PLAYBACK_RULES && console.log(
            `[PlaybackRuleEngine] No active content for ${deckId}, skipping scene activation`
          );
        }
      });
      this.activationLocks.set(deckId, activationWork.catch(() => {}));
      await activationWork;

      // NOTE: We do NOT call engine.deckPlay() here - the caller does that
      // after the graph readiness check. The caller should then call
      // syncPlayingState(deckId, true) after confirming playback started.

      DEBUG_PLAYBACK_RULES && console.log(`[PlaybackRuleEngine] prepareForPlayback(${deckId}) - complete`, {
        stoppedDecks: result.stoppedDecks,
        mutedTracks: result.mutedTracks?.length,
        unmutedTracks: result.unmutedTracks?.length,
      });

      return result;
    } catch (error) {

      console.error(`[PlaybackRuleEngine] prepareForPlayback(${deckId}) error:`, error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Legacy alias for prepareForPlayback - kept for backward compatibility
   * @deprecated Use prepareForPlayback instead
   */
  async playDeck(deckId: DeckId): Promise<PlaybackOperationResult> {
    return this.prepareForPlayback(deckId);
  }

  /**
   * Stop a deck
   */
  async stopDeck(deckId: DeckId): Promise<PlaybackOperationResult> {
    if (!this.engine) {
      return { success: false, error: 'Engine not initialized' };
    }

    try {
      DEBUG_PLAYBACK_RULES && console.log(`[PlaybackRuleEngine] stopDeck(${deckId})`);

      const state = this.deckStates.get(deckId)!;
      state.isPlaying = false;

      // loop-b uses SimpleLoopPlayer which requires performanceDeckStopAndReset
      if (deckId === 'loop-b') {
        await this.engine.performanceDeckStopAndReset();
        // R10.4: stop is a clean reset — clear any pending queued item so
        // the next play starts from item 1, not a stale queue entry.
        await this.engine.performanceDeckClearQueue();
      } else {
        const stopResult = await this.engine.deckStop(deckId);
        if (!stopResult.ok) {
          return { success: false, error: stopResult.error };
        }
      }

      // ========================================================================
      // MUTE SCENE/TRANSITION ON STOP: The deckStop only stops the deck clock.
      // If the transport is still running (for another deck), the scene's/transition's
      // audio tracks continue playing. We need to mute them to actually stop audio.
      // ========================================================================
      const activeContent = this.getActiveContent(deckId);
      if (activeContent?.contentId && activeContent.type === 'scene') {
        DEBUG_PLAYBACK_RULES && console.log(
          `[PlaybackRuleEngine] Muting ${activeContent.type} ${activeContent.contentId} on ${deckId}`
        );
        await this.engine.setSceneMute(activeContent.contentId, true);
      }

      // NOTE: We do NOT clear track solos on stop. Solos persist so the user's
      // solo/mute state is preserved when they press play again for the same scene.
      // Solos are cleared only when switching to DIFFERENT content (in setActiveContent
      // and prepareForPlayback).

      return { success: true };
    } catch (error) {
      console.error(`[PlaybackRuleEngine] stopDeck(${deckId}) error:`, error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Stop all decks
   */
  async stopAllDecks(): Promise<PlaybackOperationResult> {
    if (!this.engine) {
      return { success: false, error: 'Engine not initialized' };
    }

    try {
      DEBUG_PLAYBACK_RULES && console.log('[PlaybackRuleEngine] stopAllDecks()');

      // Mute all active scenes before stopping (prevents audio bleed when transport is running)
      for (const deckId of ['loop-a', 'loop-b'] as DeckId[]) {
        const activeContent = this.getActiveContent(deckId);
        if (activeContent?.contentId && activeContent.type === 'scene') {
          DEBUG_PLAYBACK_RULES && console.log(
            `[PlaybackRuleEngine] Muting ${activeContent.type} ${activeContent.contentId} on ${deckId}`
          );
          await this.engine.setSceneMute(activeContent.contentId, true);
        }
      }

      for (const state of this.deckStates.values()) {
        state.isPlaying = false;
      }

      // Stop SimpleLoopPlayer (loop-b) which doesn't respond to deckStopAll
      await this.engine.performanceDeckStopAndReset();
      // R10.4: stop is a clean reset — clear loop-b queue.
      await this.engine.performanceDeckClearQueue();

      const result = await this.engine.deckStopAll();
      if (!result.ok) {
        return { success: false, error: result.error };
      }

      // "Stop all" means everything audible — the arrangement too (D-039's
      // other owner; a plain stop, so its tails ring out naturally).
      if (this.arrangementPlaying) {
        const stopped = await this.engine.arrangementStop();
        if (stopped.ok) this.syncArrangementPlaying(false);
        else console.warn('[PlaybackRuleEngine] arrangementStop failed:', stopped.error);
      }

      // NOTE: We do NOT clear track solos on stop. Solos persist so the user's
      // solo/mute state is preserved when they press play again for the same scene.

      return { success: true };
    } catch (error) {
      console.error('[PlaybackRuleEngine] stopAllDecks() error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // =========================================================================
  // Track Control (with deck context enforcement)
  // =========================================================================

  /**
   * Set track mute state with deck context checking
   * Only applies if the track belongs to the active content on a playing deck
   *
   * @param trackId - Engine track ID (GUID)
   * @param muted - Mute state
   * @param deckContext - Optional deck context (for UI-initiated actions)
   */
  async setTrackMute(
    trackId: string,
    muted: boolean,
    deckContext?: DeckId
  ): Promise<TrackControlResult> {
    DEBUG_PLAYBACK_RULES && console.log(
      `[PlaybackRuleEngine] setTrackMute(${trackId}, ${muted}, deckContext=${deckContext})`
    );

    // Always allow mute operations - the engine is the source of truth for track state.
    // The rule engine only manages which tracks get unmuted during playback transitions,
    // not blocking user interactions.
    return { success: true };
  }

  /**
   * Set track solo state
   * Always allows solo operations - the engine is the source of truth.
   */
  async setTrackSolo(
    trackId: string,
    solo: boolean,
    deckContext?: DeckId
  ): Promise<TrackControlResult> {
    DEBUG_PLAYBACK_RULES && console.log(
      `[PlaybackRuleEngine] setTrackSolo(${trackId}, ${solo}, deckContext=${deckContext})`
    );

    // Always allow solo operations - the engine is the source of truth for track state.
    // The rule engine only manages which tracks get unmuted during playback transitions,
    // not blocking user interactions.
    return { success: true };
  }

  // =========================================================================
  // Query Methods
  // =========================================================================

  /**
   * Check if a track belongs to the active content on any playing deck
   */
  isTrackInActiveContent(trackId: string): { inActive: boolean; deckId: DeckId | null } {
    for (const [deckId, state] of this.deckStates) {
      if (state.isPlaying && state.activeContent.trackIds.includes(trackId)) {
        return { inActive: true, deckId };
      }
    }
    return { inActive: false, deckId: null };
  }

  /**
   * Get which deck currently has focus (is playing)
   * Returns the first playing deck found, or null if none
   */
  getPlayingDeck(): PlayingSource | null {
    for (const [deckId, state] of this.deckStates) {
      if (state.isPlaying) {
        return deckId;
      }
    }
    return this.arrangementPlaying ? 'arrangement' : null;
  }

  // =========================================================================
  // Arrangement — D-039's second playback owner (mirrored)
  // =========================================================================

  /**
   * Pre-play check for the arrangement. Deliberately issues NO engine calls:
   * `arrangement.play` performs the D-039 handoff itself (stops every
   * composition source, gates its output, waits two device callbacks) — an
   * app-side deck stop here would only race it. Refuses while a render holds
   * the lock (the deck-start guards' rule and code); reports an arrangement
   * that is already playing so the caller never starts it twice.
   */
  prepareForArrangementPlayback(): ArrangementPlaybackCheck {
    // S-255 (D-104): a freeze operation blocks Play for its whole run, between its tracks too.
    const freeze = freezePlayRefusal();
    if (freeze) return { success: false, error: freeze.message, errorCode: freeze.code };
    if (isTransitionRenderInProgress()) {
      let kind = null;
      try {
        kind = getTransitionRenderLock().getActiveKind();
      } catch {
        kind = null;
      }
      return {
        success: false,
        error: describeActiveRender(kind),
        errorCode: 'TRANSITION_RENDER_IN_PROGRESS',
      };
    }
    if (this.arrangementPlaying) return { success: true, alreadyPlaying: true };
    return { success: true };
  }

  /** `arrangement.play` succeeded: mirror what its handoff stopped, and the new owner. */
  onArrangementPlayStarted(stopped: ArrangementStoppedSources): void {
    if (stopped.loopA) this.syncPlayingState('loop-a', false);
    if (stopped.loopB) this.syncPlayingState('loop-b', false);
    // A transport/preview stop without a deck flag still means no deck plays now.
    for (const [deckId, state] of this.deckStates) {
      if (state.isPlaying) this.syncPlayingState(deckId, false);
    }
    this.arrangementTakeovers += 1;
    this.syncArrangementPlaying(true);
  }

  /** From `arrangementStateChanged {property: 'playing'}` or an explicit stop. */
  syncArrangementPlaying(isPlaying: boolean): void {
    if (this.arrangementPlaying === isPlaying) return;
    this.arrangementPlaying = isPlaying;
    DEBUG_PLAYBACK_RULES && console.log(`[PlaybackRuleEngine] syncArrangementPlaying = ${isPlaying}`);
  }

  /**
   * The engine's D-039 handoff (`playbackOwnerChanged`) — including the ones
   * the app did not ask for (a composition start stopping the arrangement,
   * the engine watchdog). Accepted as fact: the new owner plays, the old one
   * does not.
   */
  onPlaybackOwnerChanged(event: PlaybackOwnerChangedEvent): void {
    DEBUG_PLAYBACK_RULES && console.log(
      `[PlaybackRuleEngine] playbackOwnerChanged → ${event.owner} (reason=${event.reason})`
    );
    if (event.owner === 'arrangement') {
      for (const [deckId, state] of this.deckStates) {
        if (state.isPlaying) this.syncPlayingState(deckId, false);
      }
      this.arrangementTakeovers += 1;
      this.syncArrangementPlaying(true);
    } else {
      this.syncArrangementPlaying(false);
    }
  }

  isArrangementPlaying(): boolean {
    return this.arrangementPlaying;
  }

  arrangementTakeoverCount(): number {
    return this.arrangementTakeovers;
  }

  isPlaybackActive(): boolean {
    return this.getPlayingDeck() !== null;
  }

  getPlaybackOwner(): 'composition' | 'arrangement' | null {
    const source = this.getPlayingDeck();
    if (source === null) return null;
    return source === 'arrangement' ? 'arrangement' : 'composition';
  }

  /**
   * Get the deck that a track belongs to (based on active content)
   */
  getDeckForTrack(trackId: string): DeckId | null {
    for (const [deckId, state] of this.deckStates) {
      if (state.activeContent.trackIds.includes(trackId)) {
        return deckId;
      }
    }
    return null;
  }

  /**
   * Sync playing state from external source (e.g., engine events or IPC handler).
   * Updates the deck's playing state and starts/stops the playback watchdog.
   */
  syncPlayingState(deckId: DeckId, isPlaying: boolean): void {
    const state = this.deckStates.get(deckId);
    if (state) {
      if (isPlaying && !state.isPlaying) {
        trackDeckPlay(deckId);
      } else if (!isPlaying && state.isPlaying) {
        trackDeckStop(deckId);
      }
      state.isPlaying = isPlaying;
      DEBUG_PLAYBACK_RULES && console.log(
        `[PlaybackRuleEngine] syncPlayingState: ${deckId} = ${isPlaying}`
      );
    }

    // Start/stop the playback watchdog based on playing state
    if (isPlaying) {
      this.startWatchdog(deckId);
    } else {
      this.stopWatchdog(deckId);
    }

    // Notify the health monitor so it logs metrics during active playback.
    // Any deck playing → enable; no decks playing → disable.
    try {
      const { getEngineHealthMonitor } = require('./engine-health-monitor') as {
        getEngineHealthMonitor: () => { notifyPlaybackStarted: () => void; notifyPlaybackStopped: () => void };
      };
      const anyPlaying = Array.from(this.deckStates.values()).some(
        (s: { isPlaying: boolean }) => s.isPlaying,
      );
      if (anyPlaying) {
        getEngineHealthMonitor().notifyPlaybackStarted();
      } else {
        getEngineHealthMonitor().notifyPlaybackStopped();
      }
    } catch {
      // engine-health-monitor may not be available during tests
    }
  }

  // =========================================================================
  // Watchdog
  // =========================================================================

  /**
   * Set callback for playback stall notifications.
   * Called by the IPC layer to wire up BrowserWindow event emission.
   */
  setOnPlaybackStalled(callback: (deckId: DeckId, reason: string) => void): void {
    this.onPlaybackStalledCallback = callback;
  }

  /**
   * Check if a specific deck is currently playing.
   */
  isDeckCurrentlyPlaying(deckId: DeckId): boolean {
    return this.deckStates.get(deckId)?.isPlaying ?? false;
  }

  // =========================================================================
  // Private Helpers
  // =========================================================================

  /**
   * Clear all track solos across all scenes.
   * This prevents solo state from one scene bleeding into another when switching.
   * Uses the pre-fetched scene list to find track IDs and unsolo them.
   */
  private async clearTrackSolosForScenes(
    _scenes: { id: string; name: string; trackIds: string[] }[]
  ): Promise<void> {
    if (!this.engine) return;

    // Use the engine's clearAllSolos to atomically clear all solo state.
    // This handles orphaned track IDs that no longer exist in the engine
    // (e.g., tracks deleted during scene switching) which the old approach
    // of iterating getTrackList() could never see or clear.
    // Pass empty string to clear solos across ALL decks.
    DEBUG_PLAYBACK_RULES && console.log(
      '[PlaybackRuleEngine] Clearing all solos via engine clearAllSolos'
    );

    await this.engine.clearAllSolos('');
  }

  /**
   * Start the playback watchdog for a deck.
   * Polls transport state every WATCHDOG_INTERVAL_MS. If the transport position
   * stalls for WATCHDOG_STALL_THRESHOLD consecutive checks, auto-stops the deck.
   */
  private startWatchdog(deckId: DeckId): void {
    // Stop any existing watchdog for this deck
    this.stopWatchdog(deckId);

    this.watchdogLastPosition.set(deckId, -1);
    this.watchdogStallCount.set(deckId, 0);
    this.watchdogStartTime.set(deckId, Date.now());

    const interval = setInterval((): void => {
      void this.watchdogTick(deckId);
    }, WATCHDOG_INTERVAL_MS);

    this.watchdogIntervals.set(deckId, interval);
    DEBUG_PLAYBACK_RULES && console.log(`[PlaybackWatchdog] Started for ${deckId}`);
  }

  /**
   * Stop the playback watchdog for a deck.
   */
  private stopWatchdog(deckId: DeckId): void {
    const interval = this.watchdogIntervals.get(deckId);
    if (interval) {
      clearInterval(interval);
      this.watchdogIntervals.delete(deckId);
      this.watchdogLastPosition.delete(deckId);
      this.watchdogStallCount.delete(deckId);
      this.watchdogStartTime.delete(deckId);
      DEBUG_PLAYBACK_RULES && console.log(`[PlaybackWatchdog] Stopped for ${deckId}`);
    }
  }

  /**
   * Single watchdog poll tick. Checks if playback position is advancing.
   * Uses transportGetState() for loop-a and performanceDeckGetState() for loop-b.
   */
  private async watchdogTick(deckId: DeckId): Promise<void> {
    if (!this.engine) return;

    // CRITICAL: Grace period after watchdog start. The deck:play handler calls
    // deckPlay() (which broadcasts playing=true, triggering syncPlayingState →
    // watchdog start) BEFORE transportPlay() is called. Plugin loading (e.g.
    // Surge XT 1.2MB preset restore) can take 3-5 seconds between these calls.
    // Without this grace period, the watchdog detects isPlaying=false from the
    // transport (which hasn't started yet) and auto-stops the deck.
    const startTime = this.watchdogStartTime.get(deckId) ?? 0;
    const elapsed = Date.now() - startTime;
    if (elapsed < WATCHDOG_GRACE_PERIOD_MS) {
      DEBUG_PLAYBACK_RULES && console.log(
        `[PlaybackWatchdog] Grace period for ${deckId}: ${(elapsed / 1000).toFixed(1)}s / ${(WATCHDOG_GRACE_PERIOD_MS / 1000).toFixed(0)}s`
      );
      return;
    }

    // Skip if a play operation is still in progress (PREPARING or STARTING state)
    try {
      const { getDeckOperationManager } = require('./deck-operation-manager') as {
        getDeckOperationManager: () => import('./deck-operation-manager').DeckOperationManager;
      };
      if (getDeckOperationManager().isBusy(deckId)) {
        DEBUG_PLAYBACK_RULES && console.log(
          `[PlaybackWatchdog] Skipping tick for ${deckId} — deck operation in progress`
        );
        return;
      }
    } catch {
      // DeckOperationManager not available — skip guard
    }

    const state = this.deckStates.get(deckId);
    if (!state?.isPlaying) {
      // Deck no longer marked as playing — stop watchdog
      this.stopWatchdog(deckId);
      return;
    }

    try {
      let position: number;
      let isPlaying: boolean;

      if (deckId === 'loop-b') {
        // loop-b uses SimpleLoopPlayer — query its state directly
        const perfResult = await this.engine.performanceDeckGetState();
        if (!perfResult.ok || !perfResult.data) return;
        position = perfResult.data.playPositionSeconds ?? 0;
        isPlaying = perfResult.data.isPlaying ?? false;
      } else {
        // loop-a uses the legacy engine transport
        const stateResult = await this.engine.transportGetState();
        if (!stateResult.ok || !stateResult.data) return;
        position = stateResult.data.position;
        isPlaying = stateResult.data.isPlaying;
      }

      // If engine itself reports not playing, sync state and stop watchdog
      if (!isPlaying) {
        console.log(`[PlaybackWatchdog] Engine reports not playing for ${deckId} — syncing state`);
        this.syncPlayingState(deckId, false);
        this.onPlaybackStalledCallback?.(deckId, 'engine_stopped');
        return;
      }

      const lastPos = this.watchdogLastPosition.get(deckId) ?? -1;

      if (lastPos >= 0 && position === lastPos) {
        // Position hasn't advanced
        const stallCount = (this.watchdogStallCount.get(deckId) ?? 0) + 1;
        this.watchdogStallCount.set(deckId, stallCount);

        console.warn(
          `[PlaybackWatchdog] Position stalled on ${deckId}: pos=${position.toFixed(3)}, stall=${stallCount}/${WATCHDOG_STALL_THRESHOLD}`
        );

        if (stallCount >= WATCHDOG_STALL_THRESHOLD) {
          console.error(
            `[PlaybackWatchdog] Audio stalled on ${deckId} — auto-stopping`
          );
          await this.stopDeck(deckId);
          this.syncPlayingState(deckId, false);
          this.onPlaybackStalledCallback?.(deckId, 'position_stalled');
          return;
        }
      } else {
        // Position is advancing — reset stall counter
        this.watchdogStallCount.set(deckId, 0);
      }

      this.watchdogLastPosition.set(deckId, position);
    } catch {
      // Silently ignore — engine may be busy
    }
  }

  /**
   * Get engine track IDs for a scene
   */
  private async getSceneEngineTrackIds(_sceneId: string): Promise<string[]> {
    // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672): getSceneTracks() found no
    // store and answered [] (a core project included), so a scene's content has no engine track ids here.
    return [];
  }

  /**
   * S-374: a scene about to sound carries its level (scene folders are created lazily, after the
   * project load). Fire-and-forget: never delays or fails an activation; 0 dB scenes cost no RPC.
   */
  private ensureSceneLevel(dbSceneId: string): void {
    void import('./scene-level-service')
      .then(({ getSceneLevelService }) => getSceneLevelService().ensureApplied(dbSceneId))
      .catch(() => undefined);
  }

  /**
   * Find an engine scene by content ID from a pre-fetched scene list.
   * Handles both UUID-based scene names (originals) and numeric engine IDs (clones).
   *
   * Two lookup paths run in cache-first order:
   *   1. Cached `engine_item_id` from the DB. Fast, but the legacy engine reassigns
   *      numeric scene ids on every project reload — a cached value goes
   *      stale and the lookup misses even though the scene is live.
   *   2. Name match against `engine.name`. createSceneWithEngine renames
   *      the engine FolderTrack to the DB UUID at load time, so
   *      `engine.name === loop_sections.id` and that doesn't drift.
   *
   * Pre-fix the function returned undefined as soon as path 1 missed —
   * even when path 2 would have found the scene. Result: stop-the-world
   * "could not find engine scene", scene activation skipped, transport
   * plays a silent loop because no tracks get unmuted.
   */
  private findSceneByContentId(
    scenes: { id: string; name: string; trackIds: string[] }[],
    contentId: string
  ): { id: string; name: string; trackIds: string[] } | undefined {
    // If already a numeric engine ID, match directly
    const isNumericId = /^\d+$/.test(contentId);
    if (isNumericId) {
      const result = scenes.find(s => s.id === contentId);
      console.log(`[PlaybackRuleEngine] findSceneByContentId: numericId=${contentId}, found=${result ? result.name : 'NO'}`);
      return result;
    }
    // S-591C (D-879): Path 1 (the cached engine_item_id in the music DB) is gone: getDatabase() throws once the DB is
    // retired (D-672), so it always fell through to this match by engine.name (= the scene's id).
    const result = scenes.find(s => s.name === contentId);
    console.log(
      `[PlaybackRuleEngine] findSceneByContentId: contentId=${contentId}, nameMatch=${result ? result.id : 'NO'}, scenesCount=${scenes.length}, sceneIds=[${scenes.map(s => s.id).join(',')}]`
    );
    return result;
  }

  /**
   * Fetch the engine scene list once, returning an empty array on failure.
   */
  private async fetchSceneList(): Promise<{ id: string; name: string; trackIds: string[] }[]> {
    if (!this.engine) return [];
    const result = await this.engine.getSceneList();
    return result.ok && result.data ? result.data : [];
  }

  /**
   * Destroy this engine instance, cleaning up all timers and resources.
   * Must be called during test teardown to prevent leaked intervals.
   */
  destroy(): void {
    for (const [deckId] of this.watchdogIntervals) {
      this.stopWatchdog(deckId as DeckId);
    }
    this.engine = null;
  }
}

// =========================================================================
// Singleton Export
// =========================================================================

let instance: PlaybackRuleEngine | null = null;

/**
 * Get the singleton PlaybackRuleEngine instance
 */
export function getPlaybackRuleEngine(): PlaybackRuleEngine {
  if (!instance) {
    instance = new PlaybackRuleEngine();
  }
  return instance;
}

/**
 * Reset the singleton instance (for testing)
 */
export function resetPlaybackRuleEngine(): void {
  if (instance) {
    instance.destroy();
  }
  instance = null;
}
