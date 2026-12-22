import { coreContractViewFields } from './core-scene-contract-view';
import type { CoreSceneContractView } from '../../shared/types/core-scene-contract';
/**
 * Service for managing Loop Workstation projects
 * Runs alongside CompositionProjectService without interference
 */

import {
  LoopProject,
  LoopTrack,
  createLoopProject,
  type ChordSymbol,
  type Key,
  type Scene,
} from '../models/LoopProject';
import { v4 as uuidv4 } from 'uuid';
import { generateChordProgression } from './chord-progression-generator';
import { presetExtractionService } from './preset-extraction-service';
import { GenerationContextBuilder } from './generation-context-builder';
import { getInstrumentTypeFromPresetCategory } from '../constants/instrument-classification';
import { isAuthRelatedError } from '../../shared/utils/auth-error';
import { getIPCMCPClient } from '../../renderer/services/ipcMCPClient';
import { SimpleEventEmitter } from './simple-event-emitter';
import { AudioTrackMethods } from './loop-project-mixins/audio-track';
import { TransportPlaybackMethods } from './loop-project-mixins/transport-playback';
import { ProjectPersistenceMethods } from './loop-project-mixins/project-persistence';
import { SceneChordMethods } from './loop-project-mixins/scene-chord';
import { TrackCrudMethods } from './loop-project-mixins/track-crud';
import { DEBUG_LOOP_PROJECT_SERVICE, saveLoopProject } from './loop-project-mixins/shared';


// We'll use IPC to communicate with the conversation tracker in the main process

export interface LoopProjectServiceEvents {
  'project-created': (project: LoopProject) => void;
  'project-updated': (project: LoopProject) => void;
  'project-loaded': (project: LoopProject) => void;
  'project-saved': (project: LoopProject) => void;
  'project-deleted': (projectId: string) => void;
  'track-added': (track: LoopTrack) => void;
  'track-updated': (track: LoopTrack) => void;
  'track-removed': (trackId: string) => void;
  'chord-progression-updated': (chords: ChordSymbol[]) => void;
  'generation-started': (trackId: string) => void;
  'generation-completed': (trackId: string) => void;
  'generation-failed': (trackId: string, error: Error) => void;
  'transport-state-changed': (isPlaying: boolean) => void;
  'playback-position-updated': (progress: number, isPlaying: boolean) => void;
}

/**
 * Base class for LoopProjectService (god-file split W8). Holds the shared
 * mutable state (all fields `protected` so the method-group mixins can reach
 * them), the constructor + init/lifecycle machinery, and the cross-cluster
 * domain helpers that every method group depends on (generateTrackContent,
 * reloadTracks, ensureSceneFolderExists, scheduleAutoSave,
 * saveProject, clearProject, …). The five leaf method groups
 * (track-crud, scene-chord, transport-playback, project-persistence,
 * audio-track) are composed on top via mixins; each calls only Core members or
 * its own siblings, so the mixin chain has no ordering constraints.
 */
/**
 * #598: the placeholder project the workstation holds while no project is open. It carries NO scene. The made-up
 * "Scene 1" of createLoopProject() was followed by the deck as the active scene, so with no project open every
 * generator panel loaded tracks for a scene no project holds (the plugin host answered LegacyDatabaseRetiredError /
 * "No project bound") and the initial track load toasted "Audio tracks did not load". A real project's scenes arrive
 * with its first reload (getCurrentProject); until then the deck, the panels and the initial load see no scene.
 */
export function unboundLoopProject(name: string): LoopProject {
  const project = createLoopProject(name);
  project.scenes = [];
  project.activeSceneId = null;
  return project;
}

export class LoopProjectServiceCore extends SimpleEventEmitter {
  protected observedOpening?: string;
  private replaceOnReload = false;

  /** The binding health refresh can announce a reopen without projectSwitched.
   * Both workstation decks share this service, so deduplicate by opening. */
  async observeCoreOpening(revision: string | null): Promise<void> {
    if (!revision && this.observedOpening === undefined) return;
    const next = revision ?? '';
    if (this.observedOpening === next) return;
    const initial = this.observedOpening === undefined;
    this.observedOpening = next;
    if (initial) return;

    this.invalidateStartup();
    this.trackRead = undefined;
    this.chordRead = undefined;
    this.transportApplied = this.transportRequest;
    this.replaceOnReload = true;
    if (revision) await this.reloadTracks({ withChords: true });
  }

  private trackRead?: symbol;
  protected chordRead?: symbol;

  // Both the legacy chord-only refresh and a full workstation reload use
  // the active scene from one getCurrentProject response.
  protected adoptLoopChords(data: unknown): boolean {
    const source = data as { kind?: string; key?: Key | null; chordProgression?: {
      key: Key; chords: Array<{ root: string; quality: string } | string>;
      barsPerChord?: number; locked?: boolean; seed?: number;
    } | null };
    if (!this.currentProject) return false;
    const cp = source.chordProgression;
    if (source.kind === 'core' && cp === null) {
      // Core deliberately omits the keyed projection for empty, incomplete
      // or keyless scenes. Never play the previous scene's legacy loop.
      const loop = this.currentProject.currentLoop;
      loop.chordProgression = {
        key: source.key ?? loop.chordProgression.key,
        chords: [], barsPerChord: 1, locked: false
      };
      return true;
    }
    if (!cp || !Array.isArray(cp.chords)) return false;
    this.currentProject.currentLoop.chordProgression = {
      key: cp.key,
      chords: cp.chords.map(c => typeof c === 'string' ? c : `${c.root}:${c.quality}`),
      barsPerChord: cp.barsPerChord || 1,
      locked: cp.locked || false,
      seed: cp.seed
    };
    return true;
  }

  protected currentProject: LoopProject | null = null;
  protected mcpClient: any | null = null; // Changed type to any to avoid import issues
  protected generationQueue: Map<string, AbortController> = new Map();
  protected isPlaying: boolean = false;
  /** S-921 (D-726): the scene the deck's audio plays (the main process's scene-queue state); null = the active scene. */
  private playingSceneId: string | null = null;
  protected autoSaveEnabled: boolean = true;
  protected autoSaveTimeout: NodeJS.Timeout | null = null;
  protected trackerEnabled: boolean = false;
  protected hasInitialized: boolean = false;
  protected initializationAttempts: number = 0;
  protected maxInitializationAttempts: number = 20;
  // Single-flight guard for the 2s init poll. `tryInitializeWithPersistedData`
  // does a full engine sync (MCP round-trip) + a 4-query DB state load; on a
  // large project that exceeds the 2s poll interval, so without this guard each
  // tick stacked another concurrent full sync+load (observed ~5× redundant runs
  // per open). True while a cycle is running; new ticks no-op until it settles.
  protected initializationInFlight: boolean = false;
  private startupRead?: symbol;
  private transportRequest = 0;
  private transportApplied = 0;

  private invalidateStartup(): void {
    this.startupRead = undefined;
    this.initializationInFlight = false;
  }
  protected transportPollInterval: NodeJS.Timeout | null = null;
  protected lastTransportTimestamp: number = 0;

  constructor() {
    super();
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Constructor called, initializing...');

    // Create initial project with placeholder data
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Creating initial project structure...');
    this.currentProject = unboundLoopProject('Loop Workstation Session');

    // Initialize MCP client immediately (don't wait for polling)
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Initializing MCP client immediately...');
    this.initializeMCP().then(() => {
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] MCP initialization complete, client available:', !!this.mcpClient);
    }).catch(error => {
      console.error('[LoopProjectService] Failed to initialize MCP in constructor:', error);
    });

    // Don't generate random chords yet - wait for project binding
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Deferring initialization to wait for project binding...');

    // Start polling for project binding and initialization
    this.startInitializationPolling();

    // Start transport state polling for playback progress
    this.startTransportPolling();
  }

  /**
   * Initialize conversation tracker for debugging
   */
  private initializeTracker(): void {
    try {
      // Check if we have IPC available for tracking
      if (typeof window !== 'undefined' && (window as any).electronAPI?.conversationTracker) {
        this.trackerEnabled = true;
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Tracker enabled via IPC');
      } else {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Tracker not available - using console logging only');
      }
    } catch (error) {
      console.warn('[LoopProjectService] Failed to initialize tracker:', error);
    }
  }

  /**
   * Send tracking data to main process
   */
  protected async trackToMain(type: string, data: any): Promise<void> {
    if (this.trackerEnabled && (window as any).electronAPI?.conversationTracker) {
      try {
        const tracker = (window as any).electronAPI.conversationTracker;
        switch(type) {
          case 'track-loop-generation':
            await tracker.trackLoopGeneration(data);
            break;
          case 'track-loop-step':
            await tracker.trackLoopStep(data);
            break;
          case 'track-chord-change':
            await tracker.trackChordChange(data);
            break;
          default:
            console.warn(`[LoopProjectService] Unknown tracking type: ${type}`);
        }
      } catch (error) {
        console.warn(`[LoopProjectService] Failed to track ${type}:`, error);
      }
    }
  }

  /**
   * Initialize MCP client for MIDI generation
   */
  private async initializeMCP(): Promise<void> {
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] initializeMCP called');
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Window available:', typeof window !== 'undefined');
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] electronAPI available:', typeof window !== 'undefined' && !!window.electronAPI);
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] electronAPI.mcp available:', typeof window !== 'undefined' && !!window.electronAPI?.mcp);

    try {
      // Check if we're in renderer process
      if (typeof window !== 'undefined' && window.electronAPI?.mcp) {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Conditions met, calling getIPCMCPClient...');
        this.mcpClient = getIPCMCPClient();
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] MCP client initialized successfully, client:', this.mcpClient);

        // Set MCP client on preset extraction service for dynamic category discovery
        presetExtractionService.setMcpClient(this.mcpClient);
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Set MCP client on presetExtractionService for dynamic categories');
      } else {
        console.warn('[LoopProjectService] MCP not available - running without MIDI generation', {
          hasWindow: typeof window !== 'undefined',
          hasElectronAPI: typeof window !== 'undefined' && !!window.electronAPI,
          hasMCP: typeof window !== 'undefined' && !!window.electronAPI?.mcp
        });
      }
    } catch (error) {
      console.error('[LoopProjectService] Failed to initialize MCP:', error);
      console.error('[LoopProjectService] Error details:', {
        message: (error as any)?.message,
        stack: (error as any)?.stack
      });
    }
  }

  /**
   * Get a color for a track based on its index
   */
  private getTrackColor(index: number): string {
    const colors = [
      '#FF6B6B', // Red
      '#4ECDC4', // Teal
      '#45B7D1', // Blue
      '#96E6A1', // Green
      '#FFEAA7', // Yellow
      '#DDA0DD', // Plum
      '#98D8C8', // Mint
      '#FFB6C1', // Light Pink
    ];
    return colors[index % colors.length];
  }

  /**
   * Start polling for project binding and initialization
   */
  private startInitializationPolling(): void {
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Starting initialization polling...');

    const attempt = async (): Promise<void> => {
      if (this.hasInitialized) {
        clearInterval(pollInterval);
        return;
      }
      // Slow reads can span many ticks. Only count completed attempts for
      // this opening. A skipped tick must never install default chords.
      if (this.initializationInFlight) return;
      const owner = this.currentProject;
      const read = this.trackRead;
      const initialized = await this.tryInitializeWithPersistedData();
      if (this.hasInitialized || owner !== this.currentProject || read !== this.trackRead) return;
      if (!initialized && ++this.initializationAttempts < this.maxInitializationAttempts) return;
      clearInterval(pollInterval);
      this.hasInitialized = true;
      if (!initialized) await this.initializeWithDefaultData();
    };
    const pollInterval = setInterval(attempt, 2000);
    void attempt();
  }

  /**
   * Start polling transport state for playback progress
   * Polls at ~5Hz (200ms intervals) for smooth but low-overhead updates
   */
  private startTransportPolling(): void {
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Starting transport state polling...');

    // Poll every 500ms (2Hz) for playback position updates
    // Reduced from 200ms to avoid overwhelming the audio engine
    this.transportPollInterval = setInterval(async () => {
      await this.pollTransportState();
    }, 500);
  }

  /**
   * S-921 (D-726): the scene the deck plays while a switch is queued (null: the active scene). The progress bar is
   * that scene's, over that scene's length.
   */
  setPlayingSceneId(sceneId: string | null): void {
    this.playingSceneId = sceneId;
  }

  /**
   * Poll transport state from the engine and emit playback position updates
   */
  private async pollTransportState(): Promise<void> {
    try {
      // Check if we're in renderer and have electronAPI
      if (typeof window === 'undefined' || !window.electronAPI?.system?.getTransportState) {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Transport polling: electronAPI not available');
        return;
      }

      // Get transport state from IPC (reads JSON file written by Lua)
      const owner = this.currentProject;
      const id = owner?.id;
      const playing = this.playingSceneId;
      const active = owner?.activeSceneId;
      const request = (this.transportRequest ?? 0) + 1;
      this.transportRequest = request;
      const transportState = await window.electronAPI.system.getTransportState();

      // Compare completed polls, not started polls. IPC slower than the
      // polling period must still be able to advance the progress bar.
      if (request <= (this.transportApplied ?? 0) || this.currentProject !== owner ||
          owner?.id !== id || owner?.activeSceneId !== active || playing !== this.playingSceneId) return;
      this.transportApplied = request;

      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Transport state received:', transportState);

      if (!transportState.success) {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Transport state fetch failed');
        return; // File might not exist yet
      }

      // Only process if timestamp changed (avoid duplicate updates)
      if (transportState.timestamp === this.lastTransportTimestamp) {
        return;
      }

      this.lastTransportTimestamp = transportState.timestamp;
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] New transport timestamp:', transportState.timestamp);

      // Update playing state
      const wasPlaying = this.isPlaying;
      this.isPlaying = transportState.isPlaying;

      if (wasPlaying !== this.isPlaying) {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Transport state changed:', this.isPlaying ? 'PLAYING' : 'STOPPED');
        this.emit('transport-state-changed', this.isPlaying);
      }

      // Calculate progress within the scene the deck PLAYS (S-921: while a switch is queued that is still the old
      // scene, with its own length; the selection moves at the click, the audio at the end of the playing loop).
      const progressSceneId = (this.isPlaying ? this.playingSceneId : null) ?? this.currentProject?.activeSceneId;
      if (progressSceneId && this.currentProject?.scenes) {
        const activeScene = this.currentProject.scenes.find((s: Scene) => s.id === progressSceneId);

        if (activeScene) {
          // Get scene length in bars (default to 4 if not set)
          const sceneBars = activeScene.bars || 4;

          // Calculate position within scene loop
          const positionInScene = transportState.measures % sceneBars;

          // Show the CURRENT bar being played as fully lit
          // floor(0.0) + 1 = 1 (bar 1 lit at start)
          // floor(0.9) + 1 = 1 (bar 1 lit throughout)
          // floor(1.0) + 1 = 2 (bars 1-2 lit when bar 2 starts)
          // floor(3.9) + 1 = 4 (all 4 bars lit on final bar)
          const currentBar = Math.floor(positionInScene) + 1;

          // Calculate progress as 0-1 value (show full bars, not fractional)
          const progress = currentBar / sceneBars;

          DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Playback progress:', {
            measures: transportState.measures,
            sceneBars,
            positionInScene,
            progress,
            isPlaying: this.isPlaying
          });

          // Emit playback position update
          this.emit('playback-position-updated', progress, this.isPlaying);
        } else {
          DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] No active scene found');
        }
      } else {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] No project or scenes available');
      }
    } catch (error) {
      console.error('[LoopProjectService] Error polling transport state:', error);
    }
  }

  /**
   * Try to initialize with persisted data
   */
  private async tryInitializeWithPersistedData(): Promise<boolean> {
    // Single-flight: if a previous cycle (the immediate call or an earlier poll
    // tick) is still running its sync+load, don't stack a second one. Report
    // "not yet initialized" so the poll simply tries again next tick once the
    // in-flight cycle settles. Without this, slow large-project syncs overlapped
    // and ran the full engine sync + DB load several times concurrently.
    if (this.initializationInFlight) {
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Init already in flight, skipping this cycle');
      return false;
    }
    const owner = this.currentProject;
    const id = owner?.id;
    const request = Symbol();
    this.startupRead = request;
    const current = (): boolean =>
      this.startupRead === request && this.currentProject === owner && owner?.id === id;
    this.initializationInFlight = true;
    try {
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Attempting to load persisted data...');

      // Wait a bit for window.electronAPI to be available
      if (typeof window !== 'undefined' && !window.electronAPI) {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] electronAPI not available yet');
        return false;
      }

      // Load tracks from database if project binding is available (always try this)
      if (typeof window !== 'undefined' && window.electronAPI?.projectBinding) {
        try {
          DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Loading tracks from database...');
          const projectResult = await window.electronAPI.projectBinding.getCurrentProject();
          if (!current()) return false;

            DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] getCurrentProject result:', JSON.stringify({
              success: projectResult?.success,
              hasProject: !!projectResult?.project,
              hasTracks: !!projectResult?.project?.tracks,
              trackCount: projectResult?.project?.tracks?.length || 0,
              projectName: projectResult?.project?.name,
              tracksLength: projectResult?.project?.tracks?.length,
              firstTrack: projectResult?.project?.tracks?.[0]
            }, null, 2));

            // CRITICAL: Load tempo from database FIRST, before any other processing
            // This ensures the random BPM from createLoopProject() is overwritten with the saved value
            if (projectResult?.success && projectResult.project?.tempo !== undefined) {
              this.currentProject!.tempo = projectResult.project.tempo;
              this.currentProject!.currentLoop.bpm = projectResult.project.tempo;
              DEBUG_LOOP_PROJECT_SERVICE && console.log(`[LoopProjectService] ✓ Restored tempo from database: ${projectResult.project.tempo} BPM`);
            }

            if (projectResult?.success && projectResult.project?.tracks && projectResult.project.tracks.length > 0) {
              console.log(`[LoopProjectService] Found ${projectResult.project.tracks.length} tracks in database (after project sync)`)

              // Convert database tracks to LoopTrack format (only non-orphaned tracks)
              DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] DEBUG - Raw tracks before filter:', projectResult.project.tracks.map((t: any) => ({
                id: t.id,
                name: t.name,
                binding_status: t.binding_status,
                isOrphaned: t.binding_status === 'orphaned'
              })));

              const filteredTracks = projectResult.project.tracks
                .filter((dbTrack: any) => dbTrack.binding_status === 'bound');

              console.log(`[LoopProjectService] DEBUG - After filter: ${filteredTracks.length} bound tracks`);

              if (!this.currentProject) {
                console.error('[LoopProjectService] currentProject is null, cannot restore tracks');
                return false;
              }

              this.currentProject.currentLoop.tracks = filteredTracks
                .map((dbTrack: any, index: number) => {
                // Restore preset info from preset_state JSON
                const parsedPreset = dbTrack.presetState ? JSON.parse(dbTrack.presetState) : null;
                return {
                id: dbTrack.id || `track-${Date.now()}-${index}`,
                name: dbTrack.name || `Track ${index + 1}`,
                prompt: dbTrack.prompt || '',
                role: dbTrack.role || null, // CRITICAL: Include role for icon display
                presetCategory: parsedPreset?.synth?.category || undefined,
                presetName: parsedPreset?.synth?.name || undefined,
                sceneId: dbTrack.sceneId, // SCENE: Preserve scene association (Migration 005)
                parentFolderGuid: dbTrack.parentFolderGuid, // PARENT FOLDER: Preserve folder association (Migration 006)
                midiData: undefined,
                duration: 4,
                engineTrack: {
                  trackName: dbTrack.name || `Track ${index + 1}`,
                  trackIndex: dbTrack.index ?? index,
                  trackGuid: dbTrack.guid || null,
                  locked: true,
                },
                // Add UI properties - use saved values from database or defaults
                ui: {
                  color: this.getTrackColor(index),
                  muted: dbTrack.muted ?? false,
                  soloed: dbTrack.soloed ?? false,
                  volume: dbTrack.volume ?? 0.75,
                  pan: dbTrack.pan ?? 0,
                  expanded: false,
                  generating: false,
                  error: dbTrack.errorMessage || undefined,  // Migration 021: Load error from database
                },
                // Add other required fields with defaults
                index: index,
                seed: Math.floor(Math.random() * 1000000),
                params: {
                  bars: 8,
                  density: 0.5,
                  humanize: 0.3,
                  velocity: 0.7,
                },
                plugin: {
                  type: 'surge-xt' as const,
                },
              };
              });

              // Unlock chord progression if no tracks
              if (this.currentProject && this.currentProject.currentLoop.tracks.length === 0) {
                this.currentProject.currentLoop.chordProgression.locked = false;
                DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] No bound tracks during initialization, unlocking chord progression');
              }

              DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] ✓ Restored tracks from database');
            } else {
              DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] No tracks found in database');
              if (!this.currentProject) return false;
              this.currentProject.currentLoop.tracks = [];
              // Also unlock chord progression when no tracks at all
              this.currentProject.currentLoop.chordProgression.locked = false;
            }

            // Load scenes from database
            if (projectResult?.success && projectResult.project?.scenes && projectResult.project.scenes.length > 0) {
              console.log('🎬 [SCENE LOAD DEBUG] ==========================================');
              console.log(`🎬 [SCENE LOAD DEBUG] Loading ${projectResult.project.scenes.length} scenes from database`);
              console.log('🎬 [SCENE LOAD DEBUG] Raw DB scenes:', JSON.stringify(projectResult.project.scenes, null, 2));

              this.currentProject.scenes = projectResult.project.scenes.map((dbScene: any) => ({
                id: dbScene.id,
                name: dbScene.name,
                displayName: dbScene.display_name || undefined,
                position: dbScene.position || 0,
                color: dbScene.color || '#3B82F6',
                chordProgression: dbScene.chord_progression || {
                  key: { tonic: 'C', mode: 'major' },
                  chords: [],
                  barsPerChord: 1,
                  locked: false,
                },
                bars: dbScene.length_bars || 4,
                timeSignature: dbScene.time_signature || '4/4',
                startBar: dbScene.start_bar || 0,
                engineFolderId: dbScene.engine_item_id || dbScene.engine_folder_id || null,
                collapsed: dbScene.collapsed || false,
                extractedBpm: dbScene.extracted_bpm ?? null,
                genre: dbScene.genre ?? undefined,
                contractPrompt: dbScene.contract_prompt ?? undefined,
                ...coreContractViewFields(dbScene),
                // Migration 073: Transition-as-scene
                sceneType: dbScene.sceneType ?? dbScene.scene_type ?? 'scene',
                transitionFromSceneId: dbScene.transitionFromSceneId ?? dbScene.transition_from_scene_id ?? null,
                transitionToSceneId: dbScene.transitionToSceneId ?? dbScene.transition_to_scene_id ?? null,
                createdAt: new Date(dbScene.created_at || Date.now()),
              }));

              DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Loaded scenes:', this.currentProject.scenes.map(s => ({ id: s.id, name: s.name })));

              // Set active scene if available
              if (projectResult.project.active_scene_id) {
                this.currentProject.activeSceneId = projectResult.project.active_scene_id;
                console.log(`[LoopProjectService] Active scene ID from database: ${this.currentProject.activeSceneId}`);

                // Verify the active scene actually exists in loaded scenes
                const activeScene = this.currentProject.scenes.find(s => s.id === this.currentProject!.activeSceneId);
                if (activeScene) {
                  // Only sync chord progression FROM scene TO currentLoop if:
                  // 1. Scene has a non-empty chord progression, OR
                  // 2. currentLoop doesn't have a chord progression yet
                  const sceneHasChords = activeScene.chordProgression && activeScene.chordProgression.chords && activeScene.chordProgression.chords.length > 0;
                  const currentLoopHasChords = this.currentProject.currentLoop.chordProgression && this.currentProject.currentLoop.chordProgression.chords && this.currentProject.currentLoop.chordProgression.chords.length > 0;

                  if (sceneHasChords) {
                    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Syncing currentLoop with active scene chord progression (scene has chords)');
                    this.currentProject.currentLoop.chordProgression = { ...activeScene.chordProgression };
                  } else if (!currentLoopHasChords) {
                    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Scene has no chords and currentLoop has no chords - no sync needed');
                  } else {
                    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Scene has no chords but currentLoop HAS chords - PRESERVING currentLoop chords, updating scene');
                    // CRITICAL: Preserve existing chord progression by copying it to the empty scene
                    // This handles the case where localStorage has chords but Scene 1 is freshly created and empty
                    activeScene.chordProgression = { ...this.currentProject.currentLoop.chordProgression };
                    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] ✓ Updated scene with existing chord progression');
                  }
                } else {
                  console.error(`[LoopProjectService] Active scene ${this.currentProject.activeSceneId} not found in loaded scenes!`);
                  // Use first scene as fallback
                  if (this.currentProject.scenes.length > 0) {
                    this.currentProject.activeSceneId = this.currentProject.scenes[0].id;
                    console.warn(`[LoopProjectService] Falling back to first scene: ${this.currentProject.scenes[0].name}`);
                  }
                }
              } else if (this.currentProject.scenes.length > 0) {
                // No active scene set, use first scene
                this.currentProject.activeSceneId = this.currentProject.scenes[0].id;
                console.log(`[LoopProjectService] No active scene set, using first scene: ${this.currentProject.scenes[0].name}`);
              }

              // Migration 016: Load target scene ID from database
              if (projectResult.project.target_scene_id) {
                this.currentProject.targetSceneId = projectResult.project.target_scene_id;
                console.log(`[LoopProjectService] Target scene ID from database: ${this.currentProject.targetSceneId}`);
              } else {
                this.currentProject.targetSceneId = null;
              }

              console.log('🎬 [SCENE LOAD DEBUG] ✓ Restored scenes from database');
              console.log('🎬 [SCENE LOAD DEBUG] Active scene ID:', this.currentProject.activeSceneId);
              console.log('🎬 [SCENE LOAD DEBUG] Target scene ID:', this.currentProject.targetSceneId);
              console.log('🎬 [SCENE LOAD DEBUG] Loaded scenes:', this.currentProject.scenes.map(s => ({ id: s.id, name: s.name, position: s.position })));
              console.log('🎬 [SCENE LOAD DEBUG] ==========================================');
            } else {
              // Preserve scenes from createLoopProject() if they exist
              // Only clear if there were no scenes to begin with
              if (this.currentProject.scenes && this.currentProject.scenes.length > 0) {
                console.log('🎬 [SCENE LOAD DEBUG] ==========================================');
                console.log('🎬 [SCENE LOAD DEBUG] No scenes in database, but project has scenes from initialization - preserving them');
                console.log('🎬 [SCENE LOAD DEBUG] Scenes from createLoopProject():', this.currentProject.scenes.map(s => ({ id: s.id, name: s.name, position: s.position })));

                // Ensure active scene is set
                if (!this.currentProject.activeSceneId && this.currentProject.scenes.length > 0) {
                  this.currentProject.activeSceneId = this.currentProject.scenes[0].id;
                  console.log(`🎬 [SCENE LOAD DEBUG] Set active scene to: ${this.currentProject.scenes[0].name}`);
                }
                console.log('🎬 [SCENE LOAD DEBUG] ==========================================');
              } else {
                console.log('🎬 [SCENE LOAD DEBUG] ==========================================');
                console.log('🎬 [SCENE LOAD DEBUG] No scenes found in database or project initialization');
                console.log('🎬 [SCENE LOAD DEBUG] ==========================================');
                this.currentProject.scenes = [];
                this.currentProject.activeSceneId = null;
              }
            }

            // Load audio tracks from database (Migration 009: Audio tracks support)
            if (projectResult?.success && projectResult.project?.audioTracks && projectResult.project.audioTracks.length > 0) {
              console.log(`[LoopProjectService] Loading ${projectResult.project.audioTracks.length} audio tracks from database`);

              this.currentProject.audioTracks = projectResult.project.audioTracks.map((dbTrack: {
                id: string;
                projectId?: string;
                sceneId?: string | null;
                displayName?: string;
                description?: string | null;
                color?: string | null;
                muted?: boolean;
                volume?: number | null;
                rawFilePath?: string | null;
                processedFilePath?: string | null;
              }) => ({
                id: dbTrack.id,
                sceneId: dbTrack.sceneId || undefined,
                description: dbTrack.description || '',
                engineTrack: {
                  trackGuid: null, // Will be rebound when the engine syncs
                  trackName: dbTrack.displayName || 'Audio Track',
                  trackIndex: 0,
                },
                audioFile: dbTrack.rawFilePath || dbTrack.processedFilePath ? {
                  rawFilePath: dbTrack.rawFilePath || undefined,
                  processedFilePath: dbTrack.processedFilePath || undefined,
                  fileName: dbTrack.processedFilePath?.split(/[\\/]/).pop() || dbTrack.rawFilePath?.split(/[\\/]/).pop(),
                } : undefined,
                ui: {
                  color: dbTrack.color || '#6AF2C5',
                  muted: Boolean(dbTrack.muted),
                  soloed: false,
                  volume: dbTrack.volume ?? 0.75,
                  generating: false,
                },
                createdAt: new Date(),
                updatedAt: new Date(),
              }));

              console.log(`[LoopProjectService] ✓ Restored ${this.currentProject.audioTracks.length} audio tracks from database`);
            } else {
              console.log('[LoopProjectService] No audio tracks found in database');
              this.currentProject.audioTracks = [];
            }
          } catch (error) {
            if (!current()) return false;
            console.error('[LoopProjectService] Error loading tracks from database:', error);
            if (!this.currentProject) return false;
            this.currentProject.currentLoop.tracks = [];
          }
        }

      if (!this.currentProject) return false;

      // CRITICAL: Recalculate locked states based on actual track counts
      // This ensures locked state always reflects reality, preventing key/chord changes
      // when tracks exist. Fixes regression where stored locked value was stale.
      this.recalculateSceneLockedStates();

      // Return true if we have tracks OR a chord progression loaded
      const hasData = this.currentProject.currentLoop.tracks.length > 0 ||
                      (this.currentProject.currentLoop.chordProgression.chords.length > 0);

      if (hasData) {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] ✓ Successfully loaded project data:');
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService]   - Tracks:', this.currentProject.currentLoop.tracks.length);
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService]   - Chords:', this.currentProject.currentLoop.chordProgression.chords.length);
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService]   - BPM:', this.currentProject.currentLoop.bpm);

        this.emit('project-updated', this.currentProject);
        return true;
      } else {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] No project data found yet');
        return false;
      }
    } catch (error) {
      console.error('[LoopProjectService] Error loading persisted data:', error);
      return false;
    } finally {
      // A replacement opening may already have its own read pending.
      if (this.startupRead === request) this.invalidateStartup();
    }
  }

  /**
   * Initialize with default data when no persisted data is available
   */
  protected async initializeWithDefaultData(): Promise<void> {
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Initializing with default data...');

    if (!this.currentProject) {
      console.error('[LoopProjectService] currentProject is null, cannot initialize');
      return;
    }

    // Check if the project already has a valid chord progression from createLoopProject()
    const hasValidChords = this.currentProject.currentLoop.chordProgression?.chords?.length > 0;

    if (!hasValidChords) {
      // Only generate new chord progression if one doesn't already exist
      // Note: generateChordProgression with empty string will pick a random key
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] No chord progression found, generating new one with random key...');
      const progression = generateChordProgression('');

      // Convert to the format expected by LoopProject (add missing properties)
      this.currentProject.currentLoop.chordProgression = {
        key: progression.key as Key,
        chords: progression.chords,
        barsPerChord: 2, // Default to 2 bars per chord
        locked: false,
        seed: Math.floor(Math.random() * 1000000)
      };

      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Generated new progression:');
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService]   - Key:', progression.key);
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService]   - Chords:', progression.chords);
    } else {
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Using existing chord progression from project creation:');
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService]   - Key:', this.currentProject.currentLoop.chordProgression.key);
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService]   - Chords:', this.currentProject.currentLoop.chordProgression.chords);
    }

    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService]   - BPM:', this.currentProject.currentLoop.bpm);

    this.emit('project-updated', this.currentProject);

    // Initialize other services
    await this.initializeMCP();
    this.initializeTracker();
  }

  /**
   * Sync tempo - the database is the source of truth, just log the engine tempo for debugging
   * NOTE: We do NOT update this.currentProject.tempo from the engine because database is source of truth.
   * The engine tempo should be synced TO match the database when opening projects (done in ipc.ts).
   */
  protected async syncTempoFromEngine(): Promise<void> {
    if (!this.isMCPAvailable() || !this.currentProject) {
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Cannot check tempo - MCP not available or no project');
      return;
    }

    try {
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Checking engine tempo for debugging...');

      // Use the DSL tool to get tempo info - but only for logging, NOT for updating
      const tempoInfo = await this.mcpClient!.callTool('dsl_get_tempo_info', {});
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] DSL tempo response:', tempoInfo);

      if (tempoInfo?.result?.[0]?.text) {
        try {
          const tempoData = JSON.parse(tempoInfo.result[0].text);
          DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Parsed tempo data:', tempoData);

          // Try different possible response structures
          let engineTempo = null;
          if (tempoData.changes?.tempo) {
            engineTempo = tempoData.changes.tempo;
          } else if (tempoData.tempo) {
            engineTempo = tempoData.tempo;
          } else if (tempoData.current?.tempo) {
            engineTempo = tempoData.current.tempo;
          } else if (tempoData.bpm) {
            engineTempo = tempoData.bpm;
          }

          if (engineTempo && typeof engineTempo === 'number') {
            const dbTempo = this.currentProject.tempo;
            if (engineTempo !== dbTempo) {
              // Log the mismatch but DO NOT update this.currentProject.tempo
              // The database is the source of truth
              console.log(`[LoopProjectService] Tempo mismatch: DB=${dbTempo}, engine=${engineTempo}. DB is source of truth.`);
            } else {
              console.log(`[LoopProjectService] Tempo in sync: ${dbTempo} BPM`);
            }
          } else {
            console.warn('[LoopProjectService] Could not extract valid tempo from DSL response:', tempoData);
          }
        } catch (parseError) {
          console.error('[LoopProjectService] Failed to parse tempo response:', tempoInfo.result[0].text, parseError);
        }
      } else {
        console.warn('[LoopProjectService] No valid tempo response from DSL tool');
      }
    } catch (error) {
      console.error('[LoopProjectService] Failed to sync tempo from the engine:', error);
      // Don't throw - use the current tempo if we can't get it from engine
    }
  }

  /**
   * Recalculate locked state for all scenes based on actual track count.
   * This ensures the locked state always reflects reality, not stale stored values.
   * CRITICAL: This prevents users from changing key/chords after tracks are generated.
   */
  recalculateSceneLockedStates(): void {
    if (!this.currentProject) return;

    const tracks = this.currentProject.currentLoop.tracks;

    // Always log for debugging the lock issue
    console.log(`[LoopProjectService] 🔒 recalculateSceneLockedStates() called:`);
    console.log(`[LoopProjectService] 🔒   Total tracks: ${tracks.length}`);
    console.log(`[LoopProjectService] 🔒   Scene count: ${this.currentProject.scenes.length}`);
    console.log(`[LoopProjectService] 🔒   Active scene ID: ${this.currentProject.activeSceneId}`);
    if (tracks.length > 0) {
      console.log(`[LoopProjectService] 🔒   Track IDs: ${tracks.map(t => t.id).join(', ')}`);
      console.log(`[LoopProjectService] 🔒   Track sceneIds: ${tracks.map(t => t.sceneId).join(', ')}`);
    }

    // Update each scene's locked state based on its track count
    for (const scene of this.currentProject.scenes) {
      const sceneTracks = tracks.filter(t => t.sceneId === scene.id);
      const shouldBeLocked = sceneTracks.length > 0;

      if (scene.chordProgression) {
        const wasLocked = scene.chordProgression.locked;
        scene.chordProgression.locked = shouldBeLocked;

        console.log(`[LoopProjectService] 🔒   Scene "${scene.name}" (${scene.id}): ${wasLocked} → ${shouldBeLocked} (${sceneTracks.length} tracks)`);
      } else {
        console.log(`[LoopProjectService] 🔒   Scene "${scene.name}" (${scene.id}): NO chordProgression object!`);
      }
    }

    // Update currentLoop.chordProgression.locked based on active scene
    const activeSceneId = this.currentProject.activeSceneId;
    if (activeSceneId) {
      const activeSceneTracks = tracks.filter(t => t.sceneId === activeSceneId);
      const activeSceneShouldBeLocked = activeSceneTracks.length > 0;
      const wasCurrLoopLocked = this.currentProject.currentLoop.chordProgression.locked;
      this.currentProject.currentLoop.chordProgression.locked = activeSceneShouldBeLocked;
      console.log(`[LoopProjectService] 🔒   currentLoop.locked: ${wasCurrLoopLocked} → ${activeSceneShouldBeLocked} (${activeSceneTracks.length} tracks in active scene)`);
    } else {
      // No active scene - check all tracks
      const allTracksLocked = tracks.length > 0;
      const wasCurrLoopLocked = this.currentProject.currentLoop.chordProgression.locked;
      this.currentProject.currentLoop.chordProgression.locked = allTracksLocked;
      console.log(`[LoopProjectService] 🔒   No active scene, currentLoop.locked: ${wasCurrLoopLocked} → ${allTracksLocked} (${tracks.length} total tracks)`);
    }
  }

  /**
   * Reload tracks from database, applying binding status filter
   * This should be called when the scanner detects track changes
   */
  async reloadTracks(options?: { withChords?: boolean }): Promise<void> {
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵🔵🔵 reloadTracks() called');
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵 this.currentProject exists?', !!this.currentProject);
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵 Current in-memory track count:', this.currentProject?.currentLoop?.tracks?.length);

    if (!this.currentProject) {
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] ❌❌❌ NO CURRENT PROJECT - returning early!');
      return;
    }

    // Don't skip reload entirely - we need to detect new/deleted tracks
    // Instead, we'll merge DB data with existing in-memory data below

    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Reloading tracks from database with binding filter...');
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵 window exists?', typeof window !== 'undefined');
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵 window.electronAPI exists?', !!(typeof window !== 'undefined' && (window as any).electronAPI));
    DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵 window.electronAPI.projectBinding exists?', !!(typeof window !== 'undefined' && (window as any).electronAPI?.projectBinding));

    try {
      // Load from database via IPC
      if (typeof window !== 'undefined' && window.electronAPI?.projectBinding) {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵🔵🔵 RELOAD TRACKS: Calling getCurrentProject() via IPC...');
        // Reload can adopt a new id in place. Only the most recent request
        // from the original opening may do so, including same-id reopens.
        const owner = this.currentProject;
        const id = owner.id;
        const request = Symbol();
        this.invalidateStartup();
        this.trackRead = request;
        this.chordRead = undefined;
        const projectData = await window.electronAPI.projectBinding.getCurrentProject();
        if (this.trackRead !== request || this.currentProject !== owner || owner.id !== id) return;

        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵🔵🔵 RELOAD TRACKS: Got response from IPC:', {
          success: projectData?.success,
          hasProject: !!projectData?.project,
          trackCount: projectData?.project?.tracks?.length,
          fullResponse: JSON.stringify(projectData, null, 2)
        });

        if (projectData?.success && projectData.project?.tracks) {
          console.log(`[LoopProjectService] 🔵🔵🔵 RELOAD TRACKS: Raw tracks from DB: ${projectData.project.tracks.length} total`);

          // CRITICAL: Detect if we switched to a different project
          // If project ID changed, clear in-memory tracks to avoid merging with wrong project's data
          const dbProjectId = projectData.project.id;
          const currentProjectId = this.currentProject.id;
          const freshOpening = this.replaceOnReload;
          if (dbProjectId && (freshOpening || dbProjectId !== currentProjectId)) {
            console.log(`[LoopProjectService] 🔄 PROJECT SWITCH DETECTED: ${currentProjectId} → ${dbProjectId}`);
            console.log(`[LoopProjectService] 🔄 Clearing in-memory tracks for clean load from database`);

            // Update project metadata
            this.currentProject.id = dbProjectId;
            this.currentProject.name = projectData.project.name || 'Untitled Project';

            // Clear in-memory tracks - the merge logic will now add all tracks from DB
            this.currentProject.currentLoop.tracks = [];

            // Update scenes if available
            if (projectData.project.scenes) {
              this.currentProject.scenes = projectData.project.scenes.map((s: { id: string; name: string; position: number; color?: string; chord_progression?: any; length_bars?: number; time_signature?: string; start_bar?: number; engine_item_id?: string | null; engine_folder_id?: string | null; collapsed?: boolean; created_at?: string; genre?: string | null; contract_prompt?: string | null; coreContract?: CoreSceneContractView }) => ({
                id: s.id,
                name: s.name,
                position: s.position,
                color: s.color || '#3B82F6',
                chordProgression: s.chord_progression || {
                  key: { tonic: 'C', mode: 'major' as const },
                  chords: ['C:maj', 'F:maj', 'G:maj', 'Am:min'] as ChordSymbol[],
                  barsPerChord: 1,
                  locked: false,
                },
                bars: s.length_bars || 4,
                timeSignature: s.time_signature || '4/4',
                startBar: s.start_bar || 0,
                engineFolderId: s.engine_item_id || s.engine_folder_id || null,
                collapsed: s.collapsed || false,
                genre: s.genre ?? undefined,
                contractPrompt: s.contract_prompt ?? undefined,
                ...coreContractViewFields(s),
                createdAt: s.created_at ? new Date(s.created_at) : new Date(),
              }));
            }

            console.log(`[LoopProjectService] 🔄 Project switch complete - ready to load ${projectData.project.tracks.length} tracks`);
          }

          // Sync tempo from database - ensures UI reflects current engine tempo
          // This is critical to prevent tempo from reverting after scanner fires
          if (projectData.project.tempo !== undefined) {
            this.currentProject.tempo = projectData.project.tempo;
            this.currentProject.currentLoop.bpm = projectData.project.tempo;
          }

          if (projectData.project.tracks.length === 0) {
            DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵🔵🔵 RELOAD TRACKS: ⚠️ IPC returned SUCCESS but ZERO tracks!');
          }

          projectData.project.tracks.forEach((t: { id: string; displayName?: string; name?: string; bindingStatus?: string; sceneId?: string; parentFolderGuid?: string; createdAt?: string; errorMessage?: string }, idx: number) => {
            console.log(`[LoopProjectService] 🎨 TRACK ${idx} FROM IPC:`, {
              id: t.id,
              name: t.displayName || t.name,
              bindingStatus: t.bindingStatus,
              sceneId: t.sceneId,
              parentFolderGuid: t.parentFolderGuid,
              createdAt: t.createdAt,
              // Migration 021: Debug error message flow
              errorMessage: t.errorMessage,
              hasErrorMessage: 'errorMessage' in t,
              allKeys: Object.keys(t).sort(),
              fullTrack: JSON.stringify(t, null, 2)
            });
          });

          // Filter to only bound tracks UNLESS they're recently created (< 60 seconds old)
          // This prevents newly created tracks from disappearing while engine syncs them
          const now = Date.now();
          const boundTracks = projectData.project.tracks.filter((t: any) => {
            if (t.bindingStatus === 'bound') return true;

            // Check if track is recently created (< 60 seconds old)
            if (t.createdAt) {
              const createdTime = new Date(t.createdAt).getTime();
              const ageInSeconds = (now - createdTime) / 1000;
              if (ageInSeconds < 60) {
                console.log(`[LoopProjectService] 🛡️ UI GRACE PERIOD: Including track "${t.displayName}" despite status "${t.bindingStatus}" (age: ${ageInSeconds.toFixed(1)}s)`);
                return true;
              }
            }

            return false;
          });
          console.log(`[LoopProjectService] 🔵🔵🔵 RELOAD TRACKS: After filtering: ${boundTracks.length} tracks out of ${projectData.project.tracks.length} total`);

          // Log each bound track with full details
          boundTracks.forEach((t: any, i: number) => {
            console.log(`[LoopProjectService] Bound track ${i}: id=${t.id}, name=${t.displayName}, index=${t.index}, guid=${t.guid}`);
          });

          // CRITICAL: Merge DB data with existing in-memory tracks
          // This preserves UI state (like generation status) AND TRACK ORDER while updating from DB
          const dbTracksMap = new Map(boundTracks.map((t: any) => [t.id, t]));

          // CRITICAL: Build new tracks array by iterating over EXISTING in-memory tracks first
          // This preserves the track order the user sees, preventing React from remounting components
          const mergedTracks: any[] = [];

          // First, merge all existing tracks with their DB data (if available)
          for (const existingTrack of this.currentProject.currentLoop.tracks) {
            const dbTrack = dbTracksMap.get(existingTrack.id);

            // If track still exists in DB, merge it
            if (dbTrack) {
              console.log(`[LoopProjectService] Merging DB data into existing track ${dbTrack.id}`);

              // CRITICAL: Only update fields from DB if DB version is newer
              const dbUpdatedAt = dbTrack.updated_at ? new Date(dbTrack.updated_at) : new Date(0);
              const memUpdatedAt = existingTrack.updatedAt || new Date(0);
              const useDbData = dbUpdatedAt >= memUpdatedAt;

              console.log(`[LoopProjectService] Track ${dbTrack.id} timestamp comparison:`, {
                dbUpdatedAt: dbUpdatedAt.toISOString(),
                memUpdatedAt: memUpdatedAt.toISOString(),
                useDbData,
                dbPrompt: dbTrack.prompt,
                memPrompt: existingTrack.prompt
              });

              // Restore preset info from preset_state JSON
              const parsedPreset = dbTrack.presetState ? JSON.parse(dbTrack.presetState) : null;

              const mergedTrack = {
                ...existingTrack,
                // Only update prompt from DB if DB version is newer
                prompt: useDbData ? (dbTrack.prompt || '') : existingTrack.prompt,
                name: dbTrack.displayName || existingTrack.name,
                // CRITICAL: Always sync role from database (for icon display)
                role: dbTrack.role || existingTrack.role,
                // Restore preset info from DB (if not already set in memory)
                presetCategory: existingTrack.presetCategory || parsedPreset?.synth?.category || undefined,
                presetName: existingTrack.presetName || parsedPreset?.synth?.name || undefined,
                // CRITICAL: Always sync scene association from database (Migration 005)
                sceneId: dbTrack.sceneId || existingTrack.sceneId,
                // CRITICAL: Always sync parent folder from database (Migration 006)
                parentFolderGuid: dbTrack.parentFolderGuid || existingTrack.parentFolderGuid,
                // CRITICAL: Always sync generation version from database (for shuffle button)
                currentGenerationVersion: dbTrack.generationVersion || existingTrack.currentGenerationVersion,
                // Preserve engine track info if already set
                engineTrack: existingTrack.engineTrack || {
                  trackName: dbTrack.displayName || `Track ${mergedTracks.length}`,
                  trackIndex: dbTrack.index ?? mergedTracks.length,
                  trackGuid: dbTrack.guid || null,
                },
                // Merge UI state - preserve in-memory generation status, but sync persisted values from DB
                ui: {
                  ...existingTrack.ui,
                  // Sync persisted UI values from DB (pan, volume, mute, solo)
                  muted: dbTrack.muted ?? existingTrack.ui?.muted ?? false,
                  soloed: dbTrack.soloed ?? existingTrack.ui?.soloed ?? false,
                  volume: dbTrack.volume ?? existingTrack.ui?.volume ?? 1.0,
                  pan: dbTrack.pan ?? existingTrack.ui?.pan ?? 0,
                  // Migration 021: Sync error from DB (but preserve in-memory error if set)
                  error: (() => {
                    const resolvedError = existingTrack.ui?.error || dbTrack.errorMessage || null;
                    // A trace of the error FIELD's merge, not a failure (the old "🔴 ERROR MERGE" label read as one in
                    // log scans, and the object printed as [object Object] through the renderer console relay).
                    // S-577: only when it carries an error (or under the debug flag): on every reload it was a 44x log storm.
                    if (DEBUG_LOOP_PROJECT_SERVICE || resolvedError !== null) console.log(`[LoopProjectService] error-field merge for track ${dbTrack.id}: ${JSON.stringify({
                      existingUiError: existingTrack.ui?.error ?? null,
                      dbErrorMessage: dbTrack.errorMessage ?? null,
                      hasDbErrorMessage: 'errorMessage' in dbTrack,
                      resolvedError,
                    })}`);
                    return resolvedError;
                  })(),
                },
                // Update index based on position in merged array
                index: mergedTracks.length,
                updatedAt: useDbData ? dbUpdatedAt : memUpdatedAt
              };

              console.log('🔄 [DB MERGE DEBUG] ==========================================');
              console.log('🔄 [DB MERGE DEBUG] Merging track from DB:');
              console.log('🔄 [DB MERGE DEBUG]   Track ID:', dbTrack.id);
              console.log('🔄 [DB MERGE DEBUG]   Track name:', dbTrack.name);
              console.log('🔄 [DB MERGE DEBUG]   DB sceneId:', dbTrack.sceneId);
              console.log('🔄 [DB MERGE DEBUG]   Memory sceneId:', existingTrack.sceneId);
              console.log('🔄 [DB MERGE DEBUG]   Final sceneId:', mergedTrack.sceneId);
              console.log('🔄 [DB MERGE DEBUG] ==========================================');

              console.log(`[LoopProjectService] 🎨 ROLE DEBUG - Merged track ${dbTrack.id}:`, {
                dbRole: dbTrack.role,
                existingRole: existingTrack.role,
                finalRole: mergedTrack.role,
                trackName: mergedTrack.name
              });

              mergedTracks.push(mergedTrack);

              // Remove from dbTracksMap so we know it's been processed
              dbTracksMap.delete(existingTrack.id);
            }
            // If track doesn't exist in DB anymore, it's been deleted - don't add it
          }

          // Then, add any NEW tracks from DB that weren't in memory
          for (const [trackId, dbTrack] of dbTracksMap.entries()) {
            console.log(`[LoopProjectService] Adding new track from DB: ${trackId}`);

            // Restore preset info from preset_state JSON
            const parsedPreset = dbTrack.presetState ? JSON.parse(dbTrack.presetState) : null;

            const loopTrack = {
              id: dbTrack.id || `track-${Date.now()}-${mergedTracks.length}`,
              name: dbTrack.name || `Track ${mergedTracks.length + 1}`,
              prompt: dbTrack.prompt || '',
              role: dbTrack.role || null,  // Include role for icon display
              presetCategory: parsedPreset?.synth?.category || undefined,
              presetName: parsedPreset?.synth?.name || undefined,
              sceneId: dbTrack.sceneId,  // Scene association (Migration 005)
              parentFolderGuid: dbTrack.parentFolderGuid,  // Parent folder association (Migration 006)
              currentGenerationVersion: dbTrack.generation_version || undefined,  // Include generation version for shuffle button
              midiData: null,
              duration: 4,
              engineTrack: {
                trackName: dbTrack.name || `Track ${mergedTracks.length + 1}`,
                trackIndex: dbTrack.index ?? mergedTracks.length,
                trackGuid: dbTrack.guid || null,
              },
              ui: {
                generating: false,
                error: dbTrack.errorMessage || null,  // Migration 021: Load error from database
                color: this.getTrackColor(mergedTracks.length),
                muted: dbTrack.muted || false,
                soloed: dbTrack.soloed || false,
                volume: dbTrack.volume ?? 1.0,
                pan: dbTrack.pan ?? 0
              },
              index: mergedTracks.length,
              createdAt: dbTrack.created_at ? new Date(dbTrack.created_at) : new Date(),
              updatedAt: dbTrack.updated_at ? new Date(dbTrack.updated_at) : new Date()
            };

            console.log(`[LoopProjectService] 🎨 ROLE DEBUG - Created new track: id=${loopTrack.id}, name=${loopTrack.name}, role=${loopTrack.role}, dbTrack.role=${dbTrack.role}`);
            mergedTracks.push(loopTrack);
          }

          // Replace tracks array with merged result
          this.currentProject.currentLoop.tracks = mergedTracks;

          console.log(`[LoopProjectService] Reloaded ${this.currentProject.currentLoop.tracks.length} bound tracks`);

          // Update scenes list if available from IPC (Migration 005)
          if (projectData.project.scenes) {
            console.log(`[LoopProjectService] Updating scenes: ${projectData.project.scenes.length} scenes`);

            // Create a map of existing in-memory scenes for merging
            const existingScenesMap = new Map(
              this.currentProject.scenes.map(s => [s.id, s])
            );

            // DEBUG: Log what chord progressions are coming from DB vs in-memory
            console.log('[LoopProjectService] 🎹🎹🎹 RELOAD SCENES - CHORD PROGRESSION DEBUG:');
            projectData.project.scenes.forEach((dbScene: { id: string; name: string; chord_progression: unknown }) => {
              const existingScene = existingScenesMap.get(dbScene.id);
              console.log(`[LoopProjectService] 🎹   Scene ${dbScene.id}:`, {
                dbChords: dbScene.chord_progression,
                memoryChords: existingScene?.chordProgression,
                willUse: dbScene.chord_progression || null
              });
            });

            // Transform snake_case properties to camelCase for UI compatibility
            // CRITICAL: Merge with existing in-memory scenes to preserve engineFolderId
            // This prevents race conditions where the DB update hasn't completed yet
            this.currentProject.scenes = projectData.project.scenes.map((scene: any) => {
              const existingScene = existingScenesMap.get(scene.id);

              // Prefer in-memory engineFolderId over DB if in-memory has a value
              // This prevents losing the GUID during a race condition
              const engineFolderId = existingScene?.engineFolderId || scene.engine_item_id || scene.engine_folder_id || null;

              if (existingScene?.engineFolderId && !scene.engine_folder_id) {
                console.log(`[LoopProjectService] ⚠️ Preserving in-memory engineFolderId for scene ${scene.id}: ${existingScene.engineFolderId} (DB was null)`);
              }

              // CRITICAL: Prefer in-memory chord progression over DB if in-memory has a value
              // This prevents losing shuffled chords when addTrack triggers reloadTracks
              // The save to DB is async and might not have completed yet
              let chordProgression = scene.chord_progression || null;
              // S-485 (red team S7): on a core project the core's progression is the truth (an agent's, the CLI's or
              // another window's scene.setChords must replace what this UI holds); never keep the in-memory one.
              const coreProject = (projectData.project as { kind?: string }).kind === 'core';
              if (!coreProject && existingScene?.chordProgression && existingScene.chordProgression.chords?.length > 0) {
                // Check if in-memory chords differ from DB (user shuffled)
                const memoryChords = existingScene.chordProgression.chords;
                const dbChords = scene.chord_progression?.chords || [];
                const chordsMatch = JSON.stringify(memoryChords) === JSON.stringify(dbChords);

                if (!chordsMatch) {
                  console.log(`[LoopProjectService] ⚠️ Preserving in-memory chord progression for scene ${scene.id} (DB differs)`);
                  console.log(`[LoopProjectService]   Memory chords: ${memoryChords.slice(0, 4).join(', ')}`);
                  console.log(`[LoopProjectService]   DB chords: ${dbChords.slice?.(0, 4)?.join(', ') || 'none'}`);
                  chordProgression = existingScene.chordProgression;
                }
              }

              return {
                id: scene.id,
                name: scene.name,
                displayName: scene.display_name || existingScene?.displayName || undefined,
                position: scene.position,
                color: scene.color,
                chordProgression: chordProgression,
                bars: scene.length_bars || 4,
                timeSignature: scene.time_signature || existingScene?.timeSignature || '4/4',
                startBar: scene.start_bar || 0,
                engineFolderId: engineFolderId,
                collapsed: scene.collapsed || false,
                extractedBpm: scene.extracted_bpm ?? null,
                genre: scene.genre ?? existingScene?.genre ?? undefined,
                contractPrompt: scene.contract_prompt ?? existingScene?.contractPrompt ?? undefined,
                ...coreContractViewFields(scene),
                // Migration 073: Transition-as-scene
                sceneType: scene.sceneType ?? scene.scene_type ?? existingScene?.sceneType ?? 'scene',
                transitionFromSceneId: scene.transitionFromSceneId ?? scene.transition_from_scene_id ?? existingScene?.transitionFromSceneId ?? null,
                transitionToSceneId: scene.transitionToSceneId ?? scene.transition_to_scene_id ?? existingScene?.transitionToSceneId ?? null,
                createdAt: scene.created_at
              };
            });
          }

          // Update active scene ID if available (IPC uses snake_case: active_scene_id)
          if (projectData.project.active_scene_id !== undefined && projectData.project.active_scene_id !== null) {
            console.log(`[LoopProjectService] Updating active scene ID from DB: ${projectData.project.active_scene_id}`);
            this.currentProject.activeSceneId = projectData.project.active_scene_id;
          }

          // CRITICAL: Recalculate locked states for all scenes based on actual track counts
          // This ensures the locked state always reflects reality
          this.recalculateSceneLockedStates();

          // A startup tick may have begun while this snapshot was pending.
          // The successful reload is now authoritative, even for empty songs.
          this.invalidateStartup();
          this.hasInitialized = true;
          this.chordRead = undefined;
          const changedChords = (freshOpening || options?.withChords) && this.adoptLoopChords(projectData.project);
          this.replaceOnReload = false;
          if (freshOpening) this.emit('project-updated', owner, true);
          else this.emit('project-updated', owner);
          if (changedChords && this.currentProject === owner && this.trackRead === request) {
            this.emit('chord-progression-updated', owner.currentLoop.chordProgression.chords);
          }
        } else {
          DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵🔵🔵 RELOAD TRACKS: ⚠️ IPC call failed or returned no data!', {
            success: projectData?.success,
            hasProject: !!projectData?.project,
            hasTracks: !!projectData?.project?.tracks,
            errorMessage: projectData?.message
          });
        }
      } else {
        DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] 🔵🔵🔵 RELOAD TRACKS: ⚠️ Window or electronAPI not available');
      }
    } catch (error) {
      console.error('[LoopProjectService] 🔵🔵🔵 RELOAD TRACKS: ❌ Error reloading tracks:', error);
    }
  }

  /**
   * Check if MCP is available for MIDI generation
   */
  isMCPAvailable(): boolean {
    return this.mcpClient?.isConnected() ?? false;
  }

  /**
   * Ensure the scene's engine folder exists, creating it if necessary
   * Returns the folder GUID, or null if creation fails or MCP unavailable
   */
  protected async ensureSceneFolderExists(scene: Scene): Promise<string | null> {
    console.log(`[LoopProjectService] ========== ENSURE SCENE FOLDER EXISTS ==========`);
    console.log(`[LoopProjectService] Scene: ${scene.name} (${scene.id})`);
    console.log(`[LoopProjectService] Scene object ID: ${(scene as any).__objectId || 'no-id'}`);
    console.log(`[LoopProjectService] Current engineFolderId: ${scene.engineFolderId || 'NOT SET'}`);

    // Need MCP to work with folders
    if (!this.isMCPAvailable()) {
      console.warn('[LoopProjectService] MCP not available, cannot create scene folder');
      return null;
    }

    // Use scene ID as the folder name (deterministic, unique identifier)
    const folderName = scene.id;

    // CRITICAL: If scene already has a folder GUID, verify it still exists in engine
    if (scene.engineFolderId) {
      console.log(`[LoopProjectService] Scene has cached folder GUID: ${scene.engineFolderId}, verifying it exists in engine...`);

      // Verify the folder still exists in engine by checking if we can find it
      try {
        const verifyResult = await this.mcpClient!.callTool('scene_get_tracks', {
          folderGuid: scene.engineFolderId
        });

        // Parse the result to check if folder was found
        if (verifyResult?.success && verifyResult.result?.[0]?.text) {
          const parsed = JSON.parse(verifyResult.result[0].text);
          if (parsed.success) {
            console.log(`[LoopProjectService] ✓ Verified folder ${scene.engineFolderId} exists in engine`);
            return scene.engineFolderId;
          } else {
            console.warn(`[LoopProjectService] ⚠ Cached folder GUID ${scene.engineFolderId} no longer exists in engine. Will search/create new folder.`);
            // Clear the stale GUID so we search/create below
            scene.engineFolderId = null;
          }
        } else {
          console.warn(`[LoopProjectService] ⚠ Could not verify folder GUID ${scene.engineFolderId}. Will search/create new folder.`);
          scene.engineFolderId = null;
        }
      } catch (error) {
        console.warn(`[LoopProjectService] ⚠ Error verifying folder GUID ${scene.engineFolderId}:`, error);
        // Clear the stale GUID so we search/create below
        scene.engineFolderId = null;
      }
    }

    console.log(`[LoopProjectService] Scene has no folder GUID, searching engine for folder with name: "${folderName}"`);

    try {
      // First, check if folder already exists in engine
      console.log(`[LoopProjectService] Calling scene_find_by_name with name: "${folderName}"`);
      const findResult = await this.mcpClient!.callTool('scene_find_by_name', {
        name: folderName
      });
      console.log(`[LoopProjectService] scene_find_by_name result:`, JSON.stringify(findResult, null, 2));

      // Parse the MCP result for scene_find_by_name - data is in result[0].text as JSON string
      let existingGuid: string | null = null;
      if (findResult?.success && findResult.result?.[0]?.text) {
        try {
          const parsed = JSON.parse(findResult.result[0].text);
          console.log('[LoopProjectService] Parsed scene_find_by_name response:', parsed);
          // Engine returns sceneId (not folderGuid) - use that as the engine folder ID
          existingGuid = parsed.changes?.sceneId || parsed.changes?.folderGuid || null;
        } catch (error) {
          console.error('[LoopProjectService] Failed to parse scene_find_by_name result:', error);
        }
      } else {
        console.log(`[LoopProjectService] scene_find_by_name did not find folder (success=${findResult?.success})`);
      }

      if (existingGuid) {
        console.log(`[LoopProjectService] ✓ FOUND existing engine folder with GUID: ${existingGuid}`);

        // Update scene in memory if needed
        if (scene.engineFolderId !== existingGuid) {
          scene.engineFolderId = existingGuid;
        }

        return existingGuid;
      }

      // Folder doesn't exist, create it
      console.log(`[LoopProjectService] ⚠ Folder NOT found in engine, will CREATE new folder with name: "${folderName}"`);

      // Create folder using scene_create tool with scene ID as name
      const result = await this.mcpClient!.callTool('scene_create', {
        name: folderName,
        childCount: 0
      });

      console.log('[LoopProjectService] scene_create result:', JSON.stringify(result, null, 2));

      if (!result?.success) {
        console.error('[LoopProjectService] Failed to create scene folder:', result?.error);
        return null;
      }

      // Parse the MCP result - data is in result[0].text as JSON string
      let folderGuid: string | null = null;
      if (result.result && result.result[0] && result.result[0].text) {
        try {
          const parsed = JSON.parse(result.result[0].text);
          DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Parsed scene_create response:', parsed);
          // Engine returns sceneId (not folderGuid) - use that as the engine folder ID
          folderGuid = parsed.changes?.sceneId || parsed.changes?.folderGuid || null;
        } catch (error) {
          console.error('[LoopProjectService] Failed to parse scene_create result:', error);
        }
      }

      if (!folderGuid) {
        console.error('[LoopProjectService] Scene created but no scene ID returned');
        console.error('[LoopProjectService] Full result:', JSON.stringify(result, null, 2));
        return null;
      }

      console.log(`[LoopProjectService] ✓ Created scene with ID: ${folderGuid}`);

      // Update scene in memory
      scene.engineFolderId = folderGuid;

      return folderGuid;
    } catch (error) {
      console.error('[LoopProjectService] Error creating scene folder:', error);
      return null;
    }
  }

  /**
   * Generate content for a track (stub for now)
   */
  protected async generateTrackContent(trackId: string): Promise<void> {
    console.log(`[LoopProjectService] *** NEW CODE VERSION LOADED - ${new Date().toISOString()} ***`);
    const callStack = new Error().stack;
    console.log(`[LoopProjectService] generateTrackContent called for ${trackId}`);
    console.log(`[LoopProjectService] Call stack trace:`, callStack?.split('\n').slice(1, 4).join('\n'));

    if (!this.currentProject) {
      console.log(`[LoopProjectService] No current project, aborting generation for ${trackId}`);
      return;
    }

    const track = this.currentProject.currentLoop.tracks.find(t => t.id === trackId);
    if (!track) {
      console.log(`[LoopProjectService] Track ${trackId} not found, aborting generation`);
      return;
    }

    // CRITICAL: Capture prompt as immutable snapshot at generation start
    // This prevents race conditions where reloadTracks() changes track.prompt during generation
    const promptSnapshot = track.prompt;
    console.log(`[LoopProjectService] Captured prompt snapshot for generation: "${promptSnapshot}"`);

    if (!promptSnapshot || promptSnapshot.trim().length === 0) {
      console.log(`[LoopProjectService] Empty prompt, aborting generation for ${trackId}`);
      return;
    }

    // Check if generation is already in progress
    if (this.generationQueue.has(trackId)) {
      console.log(`[LoopProjectService] DUPLICATE DETECTED: Generation already in progress for track ${trackId}, skipping duplicate`);
      console.log(`[LoopProjectService] Current generation queue:`, Array.from(this.generationQueue.keys()));
      return;
    }

    // Create abort controller first to mark generation as in progress
    const controller = new AbortController();
    this.generationQueue.set(trackId, controller);
    console.log(`[LoopProjectService] Added ${trackId} to generation queue. Queue now has:`, Array.from(this.generationQueue.keys()))

    // Update UI state
    track.ui.generating = true;
    track.ui.generationProgress = 0; // Reset progress for new generation
    track.ui.error = undefined;
    this.emit('generation-started', trackId);
    this.emit('track-updated', track);

    // Update scene generation status to 'in_progress' (Migration 024)
    if (track.sceneId && typeof window !== 'undefined' && window.electronAPI?.projectBinding?.updateSceneGenerationStatus) {
      window.electronAPI.projectBinding.updateSceneGenerationStatus(track.sceneId, 'in_progress')
        .catch((err: Error) => console.warn('[LoopProjectService] Failed to set scene generation in_progress:', err));
    }

    // Initialize tracking data
    const generationStartTime = Date.now();
    const trackingSteps: any[] = [];

    try {
      // Use dsl_generate_midi to generate MIDI with LLM
      const startTime = Date.now();

      console.log(`[LoopProjectService] Check state - engineTrack exists: ${!!track.engineTrack}, MCP available: ${this.isMCPAvailable()}`);

      // Ensure we have MCP available
      if (!this.isMCPAvailable()) {
        console.error(`[LoopProjectService] MCP not available, cannot proceed with generation`);
        throw new Error('MCP client not available');
      }

      // First, ensure we have an engine track created
      if (!track.engineTrack) {
        console.log(`[LoopProjectService] No engine track exists yet, creating one for track ${track.index}`);

        // Create engine track for this empty UI track
        // Use sas_ prefix with random ID first for easy visual distinction
        const randomId = Math.random().toString(36).substring(2, 8);
        const timestamp = Date.now();
        const trackName = `sas_${randomId}-${timestamp}`;
        console.log(`[LoopProjectService] Creating engine track: ${trackName} at index ${track.index}`);

        try {
          const createResult = await this.mcpClient.callTool('dsl_track_create', {
            name: trackName,
            position: track.index
          });

          if (createResult?.success && createResult?.result?.[0]?.text) {
            DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] MCP createResult structure:', JSON.stringify(createResult, null, 2));
            const parsed = JSON.parse(createResult.result[0].text);
            DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Parsed MCP response:', JSON.stringify(parsed, null, 2));
            if (parsed.success) {
              const trackInfo = parsed.targets?.[0] || parsed.changes || { index: track.index, name: trackName };
              DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Extracted trackInfo:', JSON.stringify(trackInfo, null, 2));

              // Store engine track info
              track.engineTrack = {
                trackIndex: trackInfo.index,
                trackGuid: trackInfo.guid || `track_${trackInfo.index}`,
                trackName: trackInfo.name,
                locked: true
              };

              console.log(`[LoopProjectService] Created engine track:`, track.engineTrack);

              // NOTE: Do NOT add Surge XT here. RFXChain presets will be loaded later
              // during MIDI generation based on LLM's category selection (lines 1675-1820).
              // This allows the FX preservation logic to work correctly.
            } else {
              // Migration 021: Track creation failed in engine - set error
              const errorMessage = parsed.message || parsed.error || 'Failed to create track in audio engine';
              console.error(`[LoopProjectService] Track creation failed in engine: ${errorMessage}`);
              throw new Error(errorMessage);
            }
          } else {
            // Migration 021: Unexpected response structure - set error
            const errorMessage = 'Track creation failed - unexpected response from audio engine';
            console.error(`[LoopProjectService] ${errorMessage}`, createResult);
            throw new Error(errorMessage);
          }
        } catch (error) {
          console.error('[LoopProjectService] Failed to create engine track:', error);
          throw error; // Re-throw to stop generation
        }
      }

      // Now we should have an engine track - proceed with parallel generation
      if (track.engineTrack) {
        console.log(`[LoopProjectService] ═══════════════════════════════════════════════════`);
        console.log(`[LoopProjectService] PARALLEL GENERATION START for track ${track.index}`);
        console.log(`[LoopProjectService] User prompt: "${promptSnapshot}"`);
        console.log(`[LoopProjectService] ═══════════════════════════════════════════════════`);

        const parallelStart = Date.now();

      // First, clear any existing MIDI items on the track
        const clearStepStart = Date.now();
        try {
          console.log(`[LoopProjectService] Clearing existing items on track ${track.index}`);

          // Track and log the clear step
          const clearStepData = {
            stepName: 'Clear Track Items',
            trackId,
            method: 'dsl_delete_item',
            params: { track: track.index, all: true },
            result: null
          };
          console.log('[LOOP-TRACK-STEP] Clear Track Items:', clearStepData);
          await this.trackToMain('track-loop-step', clearStepData);

          // Use DSL tool to delete all items on this track
          const clearResult = await this.mcpClient!.callTool('dsl_delete_item', {
            track: track.index,
            all: true
          });

          if (clearResult?.success) {
            console.log(`[LoopProjectService] Cleared items from track ${track.index}`);
            trackingSteps.push({
              step: 'clear_track',
              duration: Date.now() - clearStepStart,
              itemsCleared: clearResult.itemsDeleted || 0
            });
          } else {
            console.warn('[LoopProjectService] Failed to clear track items:', clearResult?.error);
          }
        } catch (clearError) {
          console.warn(`[LoopProjectService] Failed to clear track items:`, clearError);
          trackingSteps.push({
            step: 'clear_track',
            duration: Date.now() - clearStepStart,
            error: clearError
          });
          // Continue with generation even if clear fails
        }

        const trackScene = track.sceneId
          ? this.currentProject!.scenes?.find(s => s.id === track.sceneId)
          : undefined;
        const chordProgression = trackScene?.chordProgression || this.currentProject!.currentLoop.chordProgression;

        console.log(`[LoopProjectService] Using chord progression from:`, trackScene ? `scene ${trackScene.id}` : 'currentLoop');

        // Build a comprehensive prompt with musical context from the UI
        const chordProgressionStr = chordProgression.chords
          .map((chord: any) => {
            if (typeof chord === 'string') return chord;
            if (chord && typeof chord === 'object') {
              return `${chord.root}:${chord.quality || 'maj'}`;
            }
            return '';
          })
          .join(' - ');

        // Get the actual tempo (already synced from engine)
        const actualTempo = this.currentProject!.tempo;

        // Build musical context for the LLM
        const musicalContext = `Tempo: ${actualTempo} BPM, Chord Progression: ${chordProgressionStr}`;

        console.log(`[LoopProjectService] Sending to LLM:`);
        console.log(`[LoopProjectService]   Description: ${promptSnapshot}`);
        console.log(`[LoopProjectService]   Context: ${musicalContext}`);
        console.log(`[LoopProjectService]   Key: ${chordProgression.key.tonic} ${chordProgression.key.mode}`);

        // Track and log LLM prompt step
        const promptStepData = {
          stepName: 'Prepare LLM Prompt',
          trackId,
          method: 'buildPrompt',
          params: {
            userPrompt: promptSnapshot,
            key: `${chordProgression.key.tonic} ${chordProgression.key.mode}`,
            chords: chordProgressionStr,
            bars: 4
          },
          result: { promptLength: promptSnapshot.length + musicalContext.length }
        };
        console.log('[LOOP-TRACK-STEP] Prepare LLM Prompt:', promptStepData);
        await this.trackToMain('track-loop-step', promptStepData);

        // IMPORTANT: Set a flag to prevent duplicate generation on timeout
        // Even if we timeout, the MCP server might still complete the operation
        const generationId = `${trackId}-${Date.now()}`;
        console.log(`[LoopProjectService] Starting MIDI generation ${generationId}`);

        // Build generation context from concurrent tracks for LLM
        console.log(`[LoopProjectService] Building generation context from concurrent tracks...`);
        const contextBuildStart = Date.now();
        let generationContext: any = undefined;

        try {
          const contextBuilder = new GenerationContextBuilder();

          // Now build the context using the populated MIDI data
          generationContext = contextBuilder.buildContext(
            this.currentProject!,
            track.id // Exclude current track
          );

          console.log(`[LoopProjectService] Built generation context with ${generationContext.concurrentTracks.length} concurrent tracks in ${Date.now() - contextBuildStart}ms`);

          trackingSteps.push({
            step: 'build_context',
            duration: Date.now() - contextBuildStart,
            concurrentTrackCount: generationContext.concurrentTracks.length
          });
        } catch (contextError) {
          console.error(`[LoopProjectService] Failed to build generation context:`, contextError);
          trackingSteps.push({
            step: 'build_context',
            duration: Date.now() - contextBuildStart,
            error: contextError
          });
          // Continue with undefined context - generation will still work
        }

        // ═══════════════════════════════════════════════════════════════
        // MIDI Generation (preset selection now handled inside dsl_generate_midi)
        // ═══════════════════════════════════════════════════════════════
        console.log(`[LoopProjectService] Starting MIDI generation...`);

        const flowAStart = Date.now();
        let midiResult: { success: boolean; result?: any; error?: string; duration: number };

        try {
          const midiGenResult = await this.mcpClient!.callTool('dsl_generate_midi', {
            track: track.engineTrack!.trackName,
            trackGuid: track.engineTrack!.trackGuid || undefined,
            description: promptSnapshot,
            context: musicalContext,
            chordProgression: chordProgressionStr,
            bars: 4,
            key: this.currentProject!.currentLoop.chordProgression.key.tonic || 'C',
            mode: this.currentProject!.currentLoop.chordProgression.key.mode || 'major',
            position: 0,
            generationId: generationId,
            generationContext: generationContext
          });

          const flowADuration = Date.now() - flowAStart;
          console.log(`[LoopProjectService] MIDI generation completed in ${flowADuration}ms`);

          midiResult = {
            success: true,
            result: midiGenResult,
            duration: flowADuration
          };
        } catch (error: unknown) {
          const errorMessage = error instanceof Error ? error.message : 'MIDI generation failed';
          console.error(`[LoopProjectService] MIDI generation failed:`, error);
          midiResult = {
            success: false,
            error: errorMessage,
            duration: Date.now() - flowAStart
          };
        }

        const generationDuration = Date.now() - parallelStart;
        console.log(`[LoopProjectService] ═══════════════════════════════════════════════════`);
        console.log(`[LoopProjectService] GENERATION COMPLETE`);
        console.log(`[LoopProjectService] Total time: ${generationDuration}ms`);
        console.log(`[LoopProjectService] MIDI result: ${midiResult.success ? 'SUCCESS' : 'FAILED'}`);
        console.log(`[LoopProjectService] ═══════════════════════════════════════════════════`);

        trackingSteps.push({
          step: 'midi_generation',
          duration: midiResult.duration,
          success: midiResult.success
        });

        // Handle MIDI generation result
        if (!midiResult.success) {
          console.error(`[LoopProjectService] MIDI generation failed:`, midiResult.error);
          throw new Error(midiResult.error || 'MIDI generation failed');
        }
        // The IPC tools:execute handler wraps tool results: { success, result: <toolResult> }
        // Unwrap to get the actual tool result for consistent downstream access.
        const rawResult = midiResult.result;
        const result = (rawResult?.result && typeof rawResult.result === 'object' && 'action' in rawResult.result)
          ? rawResult.result
          : rawResult;

        if (!result.success) {
          console.error(`[LoopProjectService] Failed to generate MIDI:`, result.error);
          throw new Error(result.error || 'Failed to generate MIDI');
        }

        console.log(`[LoopProjectService] MIDI generation ${generationId} SUCCEEDED`);

        // ═══════════════════════════════════════════════════════════════
        // Extract preset info from generation result BEFORE first DB save.
        // The tool returns changes.preset_category (e.g., 'Pads-Low'), preset_name, preset_state.
        // Handle both direct format (result.changes) and MCP-wrapped format ([{text: '...'}]).
        // ═══════════════════════════════════════════════════════════════
        const earlyTextContent = (Array.isArray(result) && result[0]?.text) || result.result?.[0]?.text;
        let earlyChanges = result.changes as Record<string, unknown> | undefined;
        if (!earlyChanges && earlyTextContent) {
          try {
            const parsed = JSON.parse(earlyTextContent as string) as { changes?: Record<string, unknown> };
            earlyChanges = parsed.changes;
          } catch { /* ignore parse errors — will be retried later */ }
        }
        const earlyPresetCategory = earlyChanges?.preset_category as string | undefined;
        const earlyPresetName = earlyChanges?.preset_name as string | undefined;

        if (earlyPresetCategory && earlyPresetCategory !== 'None') {
          track.role = getInstrumentTypeFromPresetCategory(earlyPresetCategory);
          track.presetCategory = earlyPresetCategory;
          if (earlyPresetName) track.presetName = earlyPresetName;
          console.log(`[LoopProjectService] Set role from preset: ${earlyPresetCategory} → ${track.role}`);
        } else if (!track.role) {
          throw new Error('Generation failed: no preset category returned by LLM');
        }

        // ═══════════════════════════════════════════════════════════════
        // IMMEDIATELY clear spinner — MIDI is already playing in the engine.
        // All persistence work below is fire-and-forget (non-blocking for UI).
        // ═══════════════════════════════════════════════════════════════
        track.midiData = {
          notes: [],
          hash: uuidv4(),
          generatedAt: new Date(),
          generationTime: Date.now() - startTime,
        };
        track.ui.generating = false;

        // Re-find track in case reloadTracks() replaced the array during generation
        const currentTrack = this.currentProject.currentLoop.tracks.find(t => t.id === trackId);
        if (currentTrack && currentTrack !== track) {
          currentTrack.ui.generating = false;
          if (track.role && !currentTrack.role) {
            currentTrack.role = track.role;
            console.log(`[LoopProjectService] Synced role "${track.role}" to replaced track ${trackId}`);
          }
        }

        // Emit IMMEDIATELY so React clears the spinner before persistence work
        this.emit('track-updated', currentTrack || track);
        this.emit('project-updated', this.currentProject);

        const llmDuration = midiResult.duration;

        // Fire-and-forget: tracking log to main process
        this.trackToMain('track-loop-step', {
          stepName: 'MIDI Generation',
          trackId,
          method: 'dsl_generate_midi',
          params: { track: track.engineTrack!.trackName, bars: 4, key: this.currentProject!.currentLoop.chordProgression.key.tonic },
          result: { midi: { success: midiResult.success, error: midiResult.error } },
          duration: generationDuration
        }).catch((err: Error) => console.warn('[LoopProjectService] Failed to track step:', err));

        this.trackToMain('track-loop-generation', {
          trackId,
          trackIndex: track.index,
          trackName: track.engineTrack?.trackName || `Track ${track.index}`,
          prompt: track.prompt,
          role: track.role,
          key: this.currentProject!.currentLoop.chordProgression.key,
          chordProgression: this.currentProject!.currentLoop.chordProgression.chords
            .filter((c: string, i: number, arr: string[]) => i === 0 || c !== arr[i - 1]),
          tempo: this.currentProject!.tempo,
          bars: 4,
          timeSignature: this.currentProject!.timeSignature,
          steps: trackingSteps,
          llmPrompt: `${track.prompt} (Context: ${musicalContext})`,
          llmResponse: result,
          midiGenerated: true,
          engineUpdated: true,
          startTime: generationStartTime,
          endTime: Date.now(),
          llmDuration,
          success: true,
          midiTracking: result.tracking
        }).catch((err: Error) => console.warn('[LoopProjectService] Failed to track generation:', err));

      // Extract generated MIDI notes from the response and save to database
      console.log(`[LoopProjectService] Generation result structure:`, JSON.stringify(result, null, 2));

      // Parse the nested response structure: MCP callTool returns array of content items
      // Format: [{ type: 'text', text: '{"success": true, "changes": {...}}' }]
      let parsedResult: any = result;
      // Check both result[0]?.text (direct MCP response) and result.result?.[0]?.text (wrapped response)
      const textContent = (Array.isArray(result) && result[0]?.text) || result.result?.[0]?.text;
      if (textContent) {
        try {
          parsedResult = JSON.parse(textContent);
          console.log(`[LoopProjectService] Parsed nested result, changes:`, parsedResult.changes);

          // Check if the nested result indicates failure (e.g., track not found)
          if (parsedResult.success === false) {
            const errorMessage = parsedResult.message || parsedResult.error || 'MIDI generation failed';
            console.error(`[LoopProjectService] ❌ MIDI generation failed: ${errorMessage}`);

            // Show toast notification for the error (skip for auth errors — centralized toast handles those)
            if (typeof window !== 'undefined' && (window as any).toast && !isAuthRelatedError(errorMessage)) {
              (window as any).toast.error('Generation Failed', errorMessage, 8000);
            }

            // Update scene generation status to 'failed' (Migration 024)
            if (track.sceneId && typeof window !== 'undefined' && window.electronAPI?.projectBinding?.updateSceneGenerationStatus) {
              window.electronAPI.projectBinding.updateSceneGenerationStatus(track.sceneId, 'failed', errorMessage)
                .catch((err: Error) => console.warn('[LoopProjectService] Failed to set scene generation failed:', err));
            }

            // Migration 021: Set track error in UI state
            track.ui.error = errorMessage;

            // Mark track as not generating and notify UI
            track.ui.generating = false;
            // Re-find track in case reloadTracks() replaced the array
            const failedTrack = this.currentProject.currentLoop.tracks.find(t => t.id === trackId);
            if (failedTrack && failedTrack !== track) {
              failedTrack.ui.generating = false;
              failedTrack.ui.error = errorMessage;  // Migration 021: Also set error on replaced track
            }
            this.emit('track-updated', failedTrack || track);
            this.emit('project-updated', this.currentProject);
            return;  // Exit early - don't try to process notes
          }
        } catch (parseError) {
          console.warn(`[LoopProjectService] Failed to parse result.result[0].text:`, parseError);
        }
      }

      if (parsedResult.changes?.notes && Array.isArray(parsedResult.changes.notes)) {
        try {
          console.log(`[LoopProjectService] Saving ${parsedResult.changes.notes.length} generated MIDI notes to database...`);

          // Store in memory for immediate use
          // Notes come from LLM in format: {start_qn, dur_qn, pitch, vel, chan}
          track.midiData = {
            notes: parsedResult.changes.notes.map((note: any) => ({
              startTime: note.start_qn ?? note.startTime,
              duration: note.dur_qn ?? note.duration,
              pitch: note.pitch,
              velocity: note.vel ?? note.velocity,
              channel: note.chan ?? note.channel ?? 0
            })),
            hash: uuidv4(),
            generatedAt: new Date(),
            generationTime: 0
          };

          console.log(`[LoopProjectService] MIDI notes ready (${track.midiData.notes.length})`);
        } catch (saveError) {
          console.warn(`[LoopProjectService] Failed to process MIDI data:`, saveError);
          // Don't fail generation - this is just for persistence
        }

        // ════════════════════════════════════════════════════════════════
        // PRESET INFO: from the dsl_generate_midi result
        // (Preset was already selected & applied inside generateMidi() before MIDI insertion)
        // ════════════════════════════════════════════════════════════════
        const presetCategory = parsedResult.changes?.preset_category as string | null;
        const presetName = parsedResult.changes?.preset_name as string | null;

        // Update track role from preset category (e.g., "Basses-Hi" → 'bass', "Kicks" → 'kicks')
        if (presetCategory && presetCategory !== 'None') {
          track.role = getInstrumentTypeFromPresetCategory(presetCategory);
          track.presetCategory = presetCategory;
          console.log(`[LoopProjectService] [PRESET] Updated track role from preset category: ${presetCategory} → ${track.role}`);
        }

        // Update track preset metadata
        if (presetName) {
          track.presetName = presetName;
          track.presetCategory = presetCategory || undefined;
        }

      } else {
        console.warn(`[LoopProjectService] No MIDI notes found in generation response to save`);
      }

      this.emit('generation-completed', trackId);
      this.emit('track-updated', track);
      this.scheduleAutoSave();

      // Update scene generation status to 'success' (Migration 024)
      if (track.sceneId && typeof window !== 'undefined' && window.electronAPI?.projectBinding?.updateSceneGenerationStatus) {
        window.electronAPI.projectBinding.updateSceneGenerationStatus(track.sceneId, 'success')
          .catch((err: Error) => console.warn('[LoopProjectService] Failed to set scene generation success:', err));
      }
      }  // End of if (track.engineTrack) block

    } catch (error) {
      if ((error as any).message !== 'Generation cancelled') {
        track.ui.generating = false;
        track.ui.error = (error as any).message;
        // Re-find track in case reloadTracks() replaced the array
        const errorTrack = this.currentProject.currentLoop.tracks.find(t => t.id === trackId);
        if (errorTrack && errorTrack !== track) {
          errorTrack.ui.generating = false;
          errorTrack.ui.error = (error as any).message;
        }
        this.emit('generation-failed', trackId, error as Error);
        this.emit('track-updated', errorTrack || track);

        // Update scene generation status to 'failed' (Migration 024)
        const errorMessage = (error as any).message || 'Generation failed';
        if (track.sceneId && typeof window !== 'undefined' && window.electronAPI?.projectBinding?.updateSceneGenerationStatus) {
          window.electronAPI.projectBinding.updateSceneGenerationStatus(track.sceneId, 'failed', errorMessage)
            .catch((err: Error) => console.warn('[LoopProjectService] Failed to set scene generation failed:', err));
        }

        // Track and log the error
        const errorData = {
          trackId,
          trackIndex: track.index,
          trackName: track.engineTrack?.trackName || `Track ${track.index}`,
          prompt: track.prompt,
          role: track.role,
          key: this.currentProject.currentLoop.chordProgression.key,
          chordProgression: this.currentProject.currentLoop.chordProgression.chords
            .filter((c: string, i: number, arr: string[]) => i === 0 || c !== arr[i - 1]),
          tempo: this.currentProject.tempo,
          bars: 4,
          timeSignature: this.currentProject.timeSignature,
          steps: trackingSteps,
          startTime: generationStartTime,
          endTime: Date.now(),
          error: (error as any).message || error,
          success: false
        };
        console.log('[LOOP-TRACK] Generation FAILED:', errorData);
        await this.trackToMain('track-loop-generation', errorData);
      }
    } finally {
      console.log(`[LoopProjectService] Removing ${trackId} from generation queue`);
      this.generationQueue.delete(trackId);
      console.log(`[LoopProjectService] Generation queue now has:`, Array.from(this.generationQueue.keys()));
    }
  }



  /**
   * Clear the current project
   */
  clearProject(): void {
    this.invalidateStartup();
    this.initializationAttempts = 0;
    this.trackRead = undefined;
    this.chordRead = undefined;
    // Cancel all generations
    for (const controller of this.generationQueue.values()) {
      controller.abort();
    }
    this.generationQueue.clear();

    // Back to the scene-less placeholder until a project's scenes arrive (#598)
    this.currentProject = unboundLoopProject('Untitled Project');
    this.emit('project-created', this.currentProject);
  }

  /**
   * Save the current project to the database
   */
  async saveProject(): Promise<void> {
    if (!this.currentProject) {
      throw new Error('No active project to save');
    }

    try {
      saveLoopProject(this.currentProject);
      this.emit('project-saved', this.currentProject);
      DEBUG_LOOP_PROJECT_SERVICE && console.log('[LoopProjectService] Project saved:', this.currentProject.id);
    } catch (error) {
      console.error('[LoopProjectService] Failed to save project:', error);
      throw error;
    }
  }

  /**
   * Schedule an auto-save
   */
  protected scheduleAutoSave(): void {
    if (!this.autoSaveEnabled || !this.currentProject) return;

    // Clear existing timeout
    if (this.autoSaveTimeout) {
      clearTimeout(this.autoSaveTimeout);
    }

    // Schedule save in 2 seconds (debounce rapid changes)
    this.autoSaveTimeout = setTimeout(() => {
      this.saveProject().catch(error => {
        console.error('[LoopProjectService] Auto-save failed:', error);
      });
    }, 2000);
  }
}

/**
 * Service for managing Loop Workstation projects.
 *
 * The public surface is unchanged; the implementation is split across
 * LoopProjectServiceCore (shared state + lifecycle + cross-cluster helpers) and
 * the method-group mixins (composed below). Consumers keep importing this class
 * by name.
 */
export class LoopProjectService extends TrackCrudMethods(
  SceneChordMethods(
    ProjectPersistenceMethods(
      TransportPlaybackMethods(AudioTrackMethods(LoopProjectServiceCore))
    )
  )
) {}