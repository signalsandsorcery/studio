/**
 * EngineStateManager - Central state manager for the legacy engine
 *
 * Responsibilities:
 * - Subscribe to engine events
 * - Cache engine state (tracks, decks)
 * - Broadcast state changes to renderer via IPC
 * - Provide command methods that update engine state
 *
 * This service establishes the engine as the single source of truth.
 * State flows FROM engine TO UI, never the other way around.
 */

import { BrowserWindow } from 'electron';
import type { EngineClient, EngineEvent } from '../../audio-engine/engine-client';
import type { TrackInfo } from '../../audio-engine/bridge-interface';
import type { DeckId, DeckInfo } from '../../shared/types/deck.types';
import { getDbUuidForEngineTrackId } from '../ipc';
import { getPlaybackRuleEngine } from './playback-rule-engine';
import {
  isArrangementStateChangedEvent,
  isPlaybackOwnerChangedEvent,
} from '../../audio-engine/arrangement-types';
import { getEngineHealthMonitor } from './engine-health-monitor';
import { HeardDelay } from './heard-delay';
import { isTransitionRenderInProgress } from './transition-render-lock';
import { dbToSlider } from '../../shared/utils/volume-conversion';

/**
 * Verbose per-event logging. `handleEngineEvent` runs on EVERY engine event
 * (mute/solo/volume/deck/transport); a bulk-mute burst on a large project
 * therefore logged tens of thousands of lines. Off by default; set
 * `DEBUG_ENGINE_STATE=1` to restore.
 */
const DEBUG_ENGINE_STATE = process.env.DEBUG_ENGINE_STATE === '1' || process.env.DEBUG_ENGINE_STATE === 'true';

/** Arrangement events relayed to the renderer without a state snapshot. */
const ARRANGEMENT_UI_EVENTS: ReadonlySet<string> = new Set([
  'arrangementLevels',
  'arrangementBuildProgress',
  'arrangementBuilt',
  'arrangementRenderComplete',
  'arrangementBusFxEditorClosed',
]);

/**
 * Trailing-coalesce window (ms) for the full `engine:stateChanged` broadcast.
 *
 * The full snapshot used to be re-broadcast synchronously on EVERY engine event,
 * and building it (`getState()`) re-translates every track id → db uuid. A scene
 * activation that mutes every non-active scene emits one native `trackStateChanged`
 * per track, so a project with N tracks paid O(events × N) translations per play —
 * the dominant cost behind the observed 56s stalls and 137MB log. Coalescing the
 * snapshot to at most one broadcast per frame collapses that to O(N) while staying
 * eventually-consistent: `getState()` always reads the latest `this.state`, and the
 * per-track `engine:trackStateChanged` message (emitted immediately, un-coalesced)
 * still gives the renderer instant fine-grained updates.
 */
const STATE_BROADCAST_COALESCE_MS = 16;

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
 * Full engine state snapshot
 */
export interface EngineState {
  connected: boolean;
  projectPath: string | null;
  graphReady: boolean;
  tracks: Record<string, EngineTrackState>;
  decks: Record<string, EngineDeckState>;
}

/**
 * Empty initial state
 */
const EMPTY_STATE: EngineState = {
  connected: false,
  projectPath: null,
  graphReady: false,
  tracks: {},
  decks: {},
};

/**
 * Singleton instance
 */
let instance: EngineStateManager | null = null;

export class EngineStateManager {
  private engine: EngineClient | null = null;
  private unsubscribe: (() => void) | null = null;
  private state: EngineState = { ...EMPTY_STATE };
  private mainWindow: BrowserWindow | null = null;
  private readonly heardDelay = new HeardDelay((event) => this.broadcastToRenderer('arrangement:playback-event', event));
  private stopReading: (() => void) | null = null;
  /** Pending coalesced full-state broadcast (see STATE_BROADCAST_COALESCE_MS). */
  private stateBroadcastTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Initialize the state manager with the engine instance
   */
  async initialize(engine: EngineClient, mainWindow: BrowserWindow): Promise<void> {
    this.engine = engine;
    this.mainWindow = mainWindow;

    // Subscribe to engine events
    this.unsubscribe = engine.onEvent((event: EngineEvent) => {
      this.handleEngineEvent(event);
    });
    this.stopReading?.();
    this.stopReading = getEngineHealthMonitor().onMetrics((metrics) => this.heardDelay.read(metrics));

    // Get initial state from engine
    await this.refreshState();

    console.log('[EngineStateManager] Initialized and subscribed to engine events');
  }

  /**
   * Get singleton instance
   */
  static getInstance(): EngineStateManager {
    if (!instance) {
      instance = new EngineStateManager();
    }
    return instance;
  }

  /**
   * Get current cached state
   * Translates engine track IDs to database UUIDs for UI consistency
   */
  getState(): EngineState {
    // Translate track keys from engine IDs to database UUIDs
    // This ensures consistency with trackStateChanged events
    const translatedTracks: Record<string, EngineTrackState> = {};
    for (const [engineId, trackState] of Object.entries(this.state.tracks)) {
      const dbUuid = getDbUuidForEngineTrackId(engineId);
      const uiId = dbUuid || engineId;
      translatedTracks[uiId] = { ...trackState, id: uiId };
    }

    return {
      ...this.state,
      tracks: translatedTracks,
    };
  }

  /**
   * Handle events from the engine
   */
  private handleEngineEvent(event: EngineEvent): void {
    // The ~15 Hz meter stream carries no track/deck/transport state — and it
    // must NOT fall through to scheduleStateBroadcast() below, which would
    // turn it into a permanent full-snapshot broadcast storm.
    if (event.eventName === 'panelBusLevels') return;
    // S-374: the scene cards' meter stream, likewise (scene-level-stream relays it as `scene:levels`).
    if (event.eventName === 'sceneLevels') return;
    // S-268: render progress (10 Hz for a whole render) is main-only — the arrangement runtime's render
    // jobs hear it on the shared engine event bus; nothing in the renderer listens, so it is never
    // relayed, and never a state snapshot.
    if (event.eventName === 'arrangementRenderProgress') return;
    // S-555: the core's plugin scan progress is main-only too (core-first-scan.ts relays its own toast view).
    if (event.eventName === 'pluginScanProgress') return;
    // The arrangement's meter stream and its build / render / editor
    // notifications (engine v3) are UI-only — relayed as `engine:<name>`,
    // never a state snapshot. The arrangement runtime hears them on the
    // shared engine event bus (initArrangementRuntimeEvents).
    if (event.eventName === 'transportAdvancing') {
      this.heardDelay.advancing(event.params);
      return;
    }
    if (event.eventName === 'outputLatencyChanged') {
      this.heardDelay.changed(event.params);
      return;
    }
    if (ARRANGEMENT_UI_EVENTS.has(event.eventName)) {
      this.broadcastToRenderer(`engine:${event.eventName}`, event.params);
      return;
    }

    if (DEBUG_ENGINE_STATE) console.log(`[EngineStateManager] Received event: ${event.eventName}`, event.params);

    switch (event.eventName) {
      case 'trackStateChanged':
        this.handleTrackStateChanged(event.params);
        break;

      case 'deckStateChanged':
        this.handleDeckStateChanged(event.params);
        break;

      case 'projectLoaded':
        this.handleProjectLoaded(event.params);
        break;

      case 'trackAssignedToDeck':
        this.handleTrackAssignedToDeck(event.params);
        break;

      case 'allDecksStopped':
        this.handleAllDecksStopped();
        break;

      case 'transportStateChanged':
        this.handleTransportStateChanged(event.params);
        break;

      case 'playbackOwnerChanged':
      case 'arrangementStateChanged':
      case 'arrangementEnded':
        this.handleArrangementEvent(event.eventName, event.params);
        break;

      case 'performanceDeckStateChanged':
        // Phase 3 #1 — push channel for loop-b. The C++ engine broadcasts
        // this on every play/stop/queue/clear. Bridging it here lets the
        // PlaybackRuleEngine track loop-b state without polling, and gives the renderer a deterministic
        // event for "deck started/stopped" instead of inferring from a
        // periodic state snapshot.
        this.handlePerformanceDeckStateChanged(event.params);
        break;

      default:
        if (DEBUG_ENGINE_STATE) console.log(`[EngineStateManager] Unhandled event: ${event.eventName}`);
    }

    // Broadcast the full state snapshot to the renderer — COALESCED. Building it
    // re-translates every track id, so firing it synchronously per event turned a
    // bulk-mute burst into an O(events × tracks) storm. The scheduler caps it to
    // one snapshot per frame; per-track events already pushed an immediate
    // `engine:trackStateChanged` above for fine-grained reactivity.
    this.scheduleStateBroadcast();
  }

  /**
   * Schedule a coalesced full-state broadcast. Leading-edge debounce: the first
   * event arms a one-shot timer; further events inside the window are no-ops
   * because the eventual broadcast reads the latest `this.state` via `getState()`.
   * Result: at most one `engine:stateChanged` per STATE_BROADCAST_COALESCE_MS no
   * matter how many engine events arrive, with the snapshot always current.
   */
  private scheduleStateBroadcast(): void {
    if (this.stateBroadcastTimer) return;
    this.stateBroadcastTimer = setTimeout(() => {
      this.stateBroadcastTimer = null;
      this.broadcastToRenderer('engine:stateChanged', this.getState());
    }, STATE_BROADCAST_COALESCE_MS);
  }

  /**
   * D-039 / arrangement transport events (S-059). The engine enforces "the
   * composition and the arranger never play at the same time" and reports
   * every handoff — including the stops the app did not ask for — so the
   * PlaybackRuleEngine mirrors them here (it never re-issues them), and the
   * renderer gets a push channel for the arranger UI.
   */
  private handleArrangementEvent(eventName: string, params: Record<string, unknown>): void {
    const rules = getPlaybackRuleEngine();
    if (eventName === 'playbackOwnerChanged' && isPlaybackOwnerChangedEvent(params)) {
      rules?.onPlaybackOwnerChanged(params);
    } else if (eventName === 'arrangementStateChanged' && isArrangementStateChangedEvent(params)) {
      if (params.property === 'playing' && typeof params.value === 'boolean') {
        rules?.syncArrangementPlaying(params.value);
      } else if (params.property === 'cleared' || params.property === 'built') {
        // A build or clear stops a playing arrangement (spec §4.1).
        rules?.syncArrangementPlaying(false);
      }
    } else if (eventName === 'arrangementEnded') {
      rules?.syncArrangementPlaying(false);
    }
    this.broadcastToRenderer(`engine:${eventName}`, params);
  }

  /**
   * Handle track state change (mute/solo/volume/pan)
   */
  private handleTrackStateChanged(params: Record<string, unknown>): void {
    const trackId = params.trackId as string;
    const property = params.property as 'muted' | 'solo' | 'volume' | 'pan';
    const value = params.value;

    if (!trackId || !property) return;

    // Update cached state
    if (!this.state.tracks[trackId]) {
      this.state.tracks[trackId] = {
        id: trackId,
        name: '',
        muted: false,
        solo: false,
        volume: 0.75, // Engine default linear volume (not 0 which shows as silent in UI)
        pan: 0,
      };
    }

    // trackStateChanged events send volume as raw dB — convert to linear 0-1 for UI
    // (track.list() already returns linear via getSliderPos(), but events don't)
    const uiValue = property === 'volume' ? dbToSlider(value as number) : value;

    switch (property) {
      case 'muted':
        this.state.tracks[trackId].muted = value as boolean;
        break;
      case 'solo':
        this.state.tracks[trackId].solo = value as boolean;
        break;
      case 'volume':
        this.state.tracks[trackId].volume = uiValue as number;
        break;
      case 'pan':
        this.state.tracks[trackId].pan = value as number;
        break;
    }

    // Translate engine trackId to database UUID for UI matching
    const dbUuid = getDbUuidForEngineTrackId(trackId);
    const uiTrackId = dbUuid || trackId;

    if (DEBUG_ENGINE_STATE) {
      if (dbUuid) {
        console.log(`[EngineStateManager] Translated engine trackId "${trackId}" → db UUID "${dbUuid}"`);
      } else {
        console.log(`[EngineStateManager] No mapping found for engine trackId "${trackId}", using as-is`);
      }
    }

    // Broadcast specific track update for efficient partial updates
    // Use the converted value (linear for volume) for UI
    const broadcastData = {
      trackId: uiTrackId,
      property,
      value: uiValue,
      track: { ...this.state.tracks[trackId], id: uiTrackId },
    };
    if (DEBUG_ENGINE_STATE) console.log(`[EngineStateManager] Broadcasting trackStateChanged:`, JSON.stringify(broadcastData));
    this.broadcastToRenderer('engine:trackStateChanged', broadcastData);
  }

  /**
   * Handle deck state change (playing/muted/bpm)
   */
  private handleDeckStateChanged(params: Record<string, unknown>): void {
    const deckId = params.deckId as string;
    const property = params.property as 'playing' | 'muted' | 'bpm';
    const value = params.value;

    if (!deckId || !property) return;

    // Update cached state
    if (!this.state.decks[deckId]) {
      this.state.decks[deckId] = {
        id: deckId,
        playing: false,
        muted: false,
        bpm: 120,
        loopBars: 4,
        trackIds: [],
      };
    }

    switch (property) {
      case 'playing':
        this.state.decks[deckId].playing = value as boolean;
        // Sync to PlaybackRuleEngine for deck exclusivity rules
        // This ensures the rule engine knows the actual engine state
        // even if playback was triggered externally (e.g., via Ableton)
        getPlaybackRuleEngine()?.syncPlayingState(deckId as DeckId, value as boolean);
        break;
      case 'muted':
        this.state.decks[deckId].muted = value as boolean;
        break;
      case 'bpm':
        this.state.decks[deckId].bpm = value as number;
        break;
    }

    // Broadcast specific deck update
    this.broadcastToRenderer('engine:deckStateChanged', {
      deckId,
      property,
      value,
      deck: this.state.decks[deckId],
    });
  }

  /**
   * Handle a `performanceDeckStateChanged` event from the C++ engine.
   *
   * The C++ side broadcasts on every play / stop / stopAndReset / queueLoop
   * / clearQueue / outputChannels change. The `property` field tells us
   * which dimension changed:
   *
   *   - `playing`         (boolean)  — start/stop. Sync to PlaybackRuleEngine.
   *   - `queuedLoop`      (boolean)  — queue arm/clear. UI hint only.
   *   - `outputChannels`  (numbers)  — channel pair changed. UI routing only.
   *
   * We fan-out to:
   *   1. PlaybackRuleEngine.syncPlayingState('loop-b', value) — mirrors the
   *      same call that handleDeckStateChanged makes for loop-a.
   *   2. `engine:performanceDeckStateChanged` IPC broadcast — the renderer
   *      can subscribe to this for sub-poll-latency play/stop reactivity
   *      (Phase 3 #1 follow-up will switch PerformanceStackContext from
   *      polling to this push channel).
   *
   * Bridging the event but NOT cutting the existing 200ms poll keeps the
   * change strictly additive — every test that depends on the poll keeps
   * passing while new code can subscribe to the push channel for lower
   * latency. The poll is removed in a follow-up once consumers migrate.
   */
  private handlePerformanceDeckStateChanged(params: Record<string, unknown>): void {
    const property = params.property as 'playing' | 'queuedLoop' | 'outputChannels' | undefined;
    if (!property) return;

    if (property === 'playing') {
      const value = params.value as boolean;
      // Mirror the loop-a path in handleDeckStateChanged: keep the cached
      // deck snapshot consistent so anything that reads `getState()` sees
      // the same truth as the rule engine.
      if (!this.state.decks['loop-b']) {
        this.state.decks['loop-b'] = {
          id: 'loop-b',
          playing: false,
          muted: false,
          bpm: 120,
          loopBars: 4,
          trackIds: [],
        };
      }
      this.state.decks['loop-b'].playing = value;
      getPlaybackRuleEngine()?.syncPlayingState('loop-b' as DeckId, value);
    }

    // Always re-broadcast — even queuedLoop/outputChannels changes are useful
    // to the renderer (the queued-loop indicator and routing display update
    // immediately instead of waiting for the next poll).
    this.broadcastToRenderer('engine:performanceDeckStateChanged', {
      ...params,
      deck: this.state.decks['loop-b'],
    });
  }

  /**
   * Handle project loaded event with full state dump
   */
  private handleProjectLoaded(params: Record<string, unknown>): void {
    const filePath = params.filePath as string;
    const tracks = params.tracks as TrackInfo[];
    const decks = params.decks as { decks: DeckInfo[] };

    this.state.projectPath = filePath;
    this.state.connected = true;

    // Update tracks cache
    this.state.tracks = {};
    if (Array.isArray(tracks)) {
      for (const track of tracks) {
        this.state.tracks[track.id] = {
          id: track.id,
          name: track.name,
          muted: track.muted,
          solo: track.solo,
          // Engine already returns volume as linear 0-1
          volume: track.volume,
          pan: track.pan,
        };
      }
    }

    // Update decks cache
    this.state.decks = {};
    if (decks && Array.isArray(decks.decks)) {
      for (const deck of decks.decks) {
        this.state.decks[deck.id] = {
          id: deck.id,
          playing: deck.state?.isPlaying || false,
          muted: deck.state?.isMuted || false,
          bpm: deck.state?.bpm || 120,
          loopBars: deck.state?.loopBars || 4,
          trackIds: deck.trackIds || [],
        };
      }
    }

    console.log(`[EngineStateManager] Project loaded: ${filePath}, ${Object.keys(this.state.tracks).length} tracks, ${Object.keys(this.state.decks).length} decks`);

    // Broadcast full state
    this.broadcastToRenderer('engine:projectLoaded', this.state);
  }

  /**
   * Handle track assigned to deck
   */
  private handleTrackAssignedToDeck(params: Record<string, unknown>): void {
    const trackId = params.trackId as string;
    const deckId = params.deckId as string;

    if (!trackId || !deckId) return;

    // Remove track from any existing deck
    for (const deck of Object.values(this.state.decks)) {
      deck.trackIds = deck.trackIds.filter(id => id !== trackId);
    }

    // Add to new deck
    if (this.state.decks[deckId]) {
      if (!this.state.decks[deckId].trackIds.includes(trackId)) {
        this.state.decks[deckId].trackIds.push(trackId);
      }
    }
  }

  /**
   * Handle all decks stopped
   */
  private handleAllDecksStopped(): void {
    for (const deck of Object.values(this.state.decks)) {
      deck.playing = false;
    }
  }

  /**
   * Handle transport state change (graphReady, playing, position, etc.)
   */
  private handleTransportStateChanged(params: Record<string, unknown>): void {
    const property = params.property as string;
    const value = params.value;

    if (!property) return;

    switch (property) {
      case 'graphReady':
        this.state.graphReady = value as boolean;
        console.log(`[EngineStateManager] Audio graph ready: ${this.state.graphReady}`);
        // Broadcast specific graphReady event for immediate UI update
        this.broadcastToRenderer('engine:graphReady', { graphReady: this.state.graphReady });
        break;

      case 'playing':
        this.handleTransportPlayingChanged(Boolean(value));
        break;

      default:
        // Other transport properties (position, etc.) can be handled here
        console.log(`[EngineStateManager] Transport state changed: ${property} = ${value}`);
    }
  }

  /**
   * Bridge the legacy-engine transport's own playing flag to loop-a deck state.
   *
   * The play button is driven by `engine:deckStateChanged{playing}`, which the
   * C++ DeckManager emits from its bookkeeping flag inside deckPlay()/deckStop().
   * That flag and the transport are set by two separate RPCs with nothing
   * reconciling them afterwards, so any path that moves the transport without
   * the deck handler (agent transport tools, engine-side stops) left the button
   * showing a state the legacy engine wasn't in. Transport events are engine truth —
   * bridging them here makes the button follow the transport unconditionally.
   *
   * Scope:
   * - loop-a ONLY: the legacy-engine transport drives just the cue deck; loop-b
   *   plays through SimpleLoopPlayer and reports via
   *   performanceDeckStateChanged.
   * - Skipped while the global render lock is held: renders drive the
   *   transport without any deck logically "playing", and bridging those
   *   events would flash the play button during every bounce.
   * - No-op when the deck flag already agrees (the normal deckPlay/deckStop
   *   flow emits deckStateChanged first) so the usual path broadcasts once.
   */
  private handleTransportPlayingChanged(playing: boolean): void {
    if (isTransitionRenderInProgress()) {
      if (DEBUG_ENGINE_STATE) {
        console.log('[EngineStateManager] Transport playing event ignored (render lock held)');
      }
      return;
    }

    const deckId = 'loop-a';
    if (!this.state.decks[deckId]) {
      this.state.decks[deckId] = {
        id: deckId,
        playing: false,
        muted: false,
        bpm: 120,
        loopBars: 4,
        trackIds: [],
      };
    }
    const deck = this.state.decks[deckId];
    if (deck.playing === playing) return;

    console.log(`[EngineStateManager] Transport playing=${playing} — syncing loop-a deck state`);
    deck.playing = playing;

    // Keep the PlaybackRuleEngine's exclusivity/watchdog view in sync too.
    getPlaybackRuleEngine()?.syncPlayingState(deckId as DeckId, playing);

    this.broadcastToRenderer('engine:deckStateChanged', {
      deckId,
      property: 'playing',
      value: playing,
      deck,
    });
  }

  /**
   * Refresh full state from engine
   */
  async refreshState(): Promise<void> {
    if (!this.engine) return;

    try {
      // Get tracks
      const tracksResult = await this.engine.getTrackList();
      if (tracksResult.ok && tracksResult.data) {
        this.state.tracks = {};
        for (const track of tracksResult.data) {
          this.state.tracks[track.id] = {
            id: track.id,
            name: track.name,
            muted: track.muted,
            solo: track.solo,
            // Engine already returns volume as linear 0-1
            volume: track.volume,
            pan: track.pan,
          };
        }
      }

      // Get decks
      const decksResult = await this.engine.deckList();
      if (decksResult.ok && decksResult.data && decksResult.data.decks) {
        this.state.decks = {};
        for (const deck of decksResult.data.decks) {
          this.state.decks[deck.id] = {
            id: deck.id,
            playing: deck.state?.isPlaying || false,
            muted: deck.state?.isMuted || false,
            bpm: deck.state?.bpm || 120,
            loopBars: deck.state?.loopBars || 4,
            trackIds: deck.trackIds || [],
          };
        }
      }

      // Get project info
      const projectResult = await this.engine.projectGetInfo();
      if (projectResult.ok && projectResult.data) {
        this.state.projectPath = projectResult.data.filePath || null;
      }

      this.state.connected = true;
      console.log(`[EngineStateManager] State refreshed: ${Object.keys(this.state.tracks).length} tracks`);

    } catch (error) {
      console.error('[EngineStateManager] Failed to refresh state:', error);
      this.state.connected = false;
    }
  }

  /**
   * Broadcast message to renderer
   */
  private broadcastToRenderer(channel: string, data: unknown): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(channel, data);
    }
  }

  /**
   * Set the main window reference (for IPC broadcasting)
   */
  setMainWindow(window: BrowserWindow): void {
    this.mainWindow = window;
  }

  /**
   * Cleanup on shutdown
   */
  shutdown(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }
    this.stopReading?.();
    this.stopReading = null;
    // Cancel any pending coalesced broadcast so it can't fire against a
    // torn-down window (or leak a timer in tests).
    if (this.stateBroadcastTimer) {
      clearTimeout(this.stateBroadcastTimer);
      this.stateBroadcastTimer = null;
    }
    this.engine = null;
    this.state = { ...EMPTY_STATE };
    instance = null;
    console.log('[EngineStateManager] Shutdown complete');
  }
}

/**
 * Get the singleton EngineStateManager instance
 */
export function getEngineStateManager(): EngineStateManager {
  return EngineStateManager.getInstance();
}
