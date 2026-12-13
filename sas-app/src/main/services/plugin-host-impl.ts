import { readCoreMusicalContextFor } from './core-musical-context';
/**
 * Plugin Host Implementation
 *
 * Concrete implementation of the PluginHost interface.
 * Each plugin gets its own PluginHostImpl instance with scoped ownership.
 * All engine access goes through this class — plugins never see EngineClient directly.
 */

import * as path from 'path';
import * as fs from 'fs';
import { getSharedEngine, onSharedEngineEvent } from '../../audio-engine/engine-client';
import type { EngineClient, EngineEvent } from '../../audio-engine/engine-client';
import { scheduleProjectSave } from './debounced-project-save';
import type { TrackInfo, PluginInfo } from '../../audio-engine/bridge-interface';
import * as os from 'os';
import { getConsistentUserDataPath, pluginsDirUnder } from '../../shared/paths';
import { PluginDataService } from './plugin-data-service';
import { PluginPresetService } from './plugin-preset-service';
// Static (not `await import`) because assertOwned's DB fallback is synchronous —
// see recoverOwnershipFromDb. No new module-load risk: plugin-data-service (above)
// already pulls this module into the graph eagerly.
import { logMetricsEvent } from './metrics-logger';
import { isCoreProjectOpen } from './core-project-state';
import { coreSceneMeter } from './core-musical-context';
import { DEFAULT_MAX_TRACKS_PER_PLUGIN } from './plugin-registry';
import { dbToSlider, sliderToDb } from '../../shared/utils/volume-conversion';
import { DEFAULT_TIME_SIGNATURE, manifestSupportsMeter } from '../../shared/utils/time-signature';
import { LLM_PROMPT_ROLES } from '../../music-engine/constants/instrument-classification';
import {
  atomicBirthEnabled,
  birthTrack,
  TrackBirthError,
  type TrackBirthResult,
} from './atomic-track-birth';
import {
  PluginError,
  type PluginErrorCode,
  type PluginHost,
  type CreateTrackOptions,
  type PluginTrackHandle,
  type PluginTrackInfo,
  type PluginSynthInfo,
  type PluginGenerationContext,
  type PluginGenerationContextOptions,
  type MusicalContext,
  type SceneChangeListener,
  type TrackStateChangeListener,
  type PluginTrackRuntimeState,
  type ShufflePresetOptions,
  type ShufflePresetResult,
  type UnsubscribeFn,
  type PluginSettingsStore,
  type PluginCuePoints,
  type ComposeProgressListener,
  type ComposeProgressEvent,
} from '../../shared/types/plugin-sdk.types';
import { EnginePresetService, type EnginePresetInfo } from '../../music-engine/services/engine-preset-service';
import type { TimbreNote } from './preset-retrieval-service';
import { buildPresetCategory } from '../../music-engine/services/note-range-analyzer';
import { CuePointsSchema } from '../../shared/types/audio-cue-points.types';
import { buildPluginGenerationContext } from './generation-context-service';
import { RecordingMethods } from './plugin-host-mixins/recording';
import { AudioClipMethods } from './plugin-host-mixins/audio-clip';
import { StemMethods } from './plugin-host-mixins/stems';
import { SampleMethods } from './plugin-host-mixins/samples';
import { ScopedDataMethods } from './plugin-host-mixins/scoped-data';
import { CredentialMethods } from './plugin-host-mixins/credentials';
import { HostServiceMethods } from './plugin-host-mixins/host-services';
import { TrackFxMethods } from './plugin-host-mixins/track-fx';
import { FreezeMethods } from './plugin-host-mixins/freeze';
import { PanelBusMethods } from './plugin-host-mixins/bus';
import { AnimateMethods } from './plugin-host-mixins/animate';
import { MidiMethods } from './plugin-host-mixins/midi';
import { SurgeGateMethods } from './plugin-host-mixins/surge-gate';
import { ProgressFeedbackMethods } from './plugin-host-mixins/progress-feedback';
import { InstrumentMethods } from './plugin-host-mixins/instrument';
import { SceneContextMethods } from './plugin-host-mixins/scene-context';
import { PresetMethods } from './plugin-host-mixins/presets';
import { AltTrackMethods } from './plugin-host-mixins/alt-tracks';
import { ExternalAppMethods } from './plugin-host-mixins/external-app';
import { UrlTextMethods } from './plugin-host-mixins/url-text';
import { SongLyricsMethods } from './plugin-host-mixins/song-lyrics';
import { TrackOnsetsMethods } from './plugin-host-mixins/track-onsets';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/**
 * Scene-scoped plugin_data key holding a plugin's user-defined track row order
 * as an array of stable track dbIds (PluginTrackHandle.dbId). Written by
 * reorderTracks(), read by getPluginTracks() to restore the order across scene
 * switches and project reopen.
 *
 * Uses dbIds (not engine ids) because engine ids are not stable across reopen,
 * and is deliberately DECOUPLED from tracks.track_index: track_index is the
 * engine-synced global order that load/bind/scan rewrite from engine state,
 * whereas this is a per-panel user preference that must survive untouched. The
 * same plugin_data scene channel is what sound history uses, so it persists on
 * reopen and round-trips through .sasproj.
 */
const PANEL_TRACK_ORDER_KEY = 'panelTrackOrder';

// ============================================================================
// Database-Backed Settings Store
// ============================================================================

/**
 * Settings store backed by the plugin_data table (scope='global').
 * Falls back to in-memory when no database is available (e.g., during testing).
 * Write-through: every set() immediately persists to the DB.
 */
class DbSettingsStore implements PluginSettingsStore {
  private cache: Record<string, unknown> = {};
  private listeners: Set<(key: string, value: unknown) => void> = new Set();
  private dataService: PluginDataService | null = null;
  private loaded = false;

  constructor(initialData?: Record<string, unknown>) {
    if (initialData) {
      this.cache = { ...initialData };
    }
  }

  /** Bind to a data service for DB persistence */
  _bindDataService(dataService: PluginDataService): void {
    this.dataService = dataService;
    // Load existing settings from DB into cache
    if (!this.loaded) {
      const stored = dataService.getAll('global', null);
      // Merge: DB values win over initialData, but don't overwrite runtime changes
      for (const [key, value] of Object.entries(stored)) {
        if (!(key in this.cache)) {
          this.cache[key] = value;
        }
      }
      this.loaded = true;
    }
  }

  get<T>(key: string, defaultValue: T): T {
    if (key in this.cache) {
      return this.cache[key] as T;
    }
    return defaultValue;
  }

  set(key: string, value: unknown): void {
    this.cache[key] = value;

    // Write-through to DB
    if (this.dataService) {
      try {
        this.dataService.set('global', null, key, value);
      } catch (error: unknown) {
        console.warn('[DbSettingsStore] DB write failed:', error);
      }
    }

    for (const listener of this.listeners) {
      try {
        listener(key, value);
      } catch (error: unknown) {
        console.warn('[DbSettingsStore] Listener error:', error);
      }
    }
  }

  getAll(): Record<string, unknown> {
    return { ...this.cache };
  }

  onChange(listener: (key: string, value: unknown) => void): UnsubscribeFn {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

// ============================================================================
// Generation-context token budget
// ============================================================================

// The budget constant + context assembly (candidate query, chord
// segmentation, whole-track budget selection, reference pinning) moved to
// generation-context-service.ts so BOTH generation stacks — the plugin host
// here (Path A) and the app tools' generation-midi-tools (Path B) — share ONE
// implementation. Re-exported for back-compat with existing importers.
export { GEN_CTX_MAX_TOTAL_NOTES } from './generation-context-service';

// ============================================================================
// PluginHostImpl
// ============================================================================

export class PluginHostImplCore {
  /** Plugin ID this host is scoped to */
  protected readonly pluginId: string;
  /** Track IDs owned by this plugin (runtime tracking) */
  protected readonly ownedTrackIds: Set<string> = new Set();
  /** In-flight createTrack calls holding a reserved (not-yet-owned) slot
   *  against maxTracks — see the limit check in createTrack(). */
  private pendingTrackCreations = 0;
  /** Track IDs explicitly created via createTrack() — preserved across adoptSceneTracks() to
   *  avoid losing ownership of in-flight tracks when the user switches scenes mid-generation. */
  protected readonly createdTrackIds: Set<string> = new Set();
  /** Previously-owned track IDs preserved across one scene switch so that in-flight operations
   *  (e.g. audio generation) can still write to the old scene's tracks after the user navigates away. */
  protected graceTrackIds: Set<string> = new Set();
  /** Active scene ID (updated externally by registry) */
  protected activeSceneId: string | null = null;
  /** The last NON-NULL scene this host was pointed at. Ownership invalidation keys
   *  off this, not `activeSceneId`, so a transient null (the renderer momentarily
   *  has no scene context) is not mistaken for a move to a different scene.
   *  See _setActiveSceneId. */
  private lastRealSceneId: string | null = null;
  /** Max tracks this plugin can create per scene */
  protected readonly maxTracks: number;
  /** Event listener unsubscribe functions for cleanup */
  protected readonly eventUnsubscribers: Array<() => void> = [];
  /** Status message for accordion header */
  protected statusMessage: string | null = null;
  /** Project ID for scoped data (updated when project changes) */
  protected projectId: string | null = null;
  /** Plugin data service for scoped persistence */
  protected dataService: PluginDataService | null = null;
  /** Scene change listeners for event dispatch */
  protected readonly sceneChangeListeners: Set<SceneChangeListener> = new Set();
  /** Compose progress listeners for scene composition events */
  protected readonly composeProgressListeners: Set<ComposeProgressListener> = new Set();
  /** Plugin preset service for CRUD */
  protected readonly presetService: PluginPresetService;
  /** Manifest capabilities (set externally after construction) */
  protected capabilities: {
    network?: { allowedHosts?: string[] };
    fileDialog?: boolean;
    requiresLLM?: boolean;
    requiresSurgeXT?: boolean;
    audioCapture?: boolean;
    crossTrackAutomation?: boolean;
    externalApps?: string[];
    urlText?: boolean;
  } = {};

  /** Settings store (DB-backed) */
  public readonly settings: DbSettingsStore;

  /** Generator type from manifest (maps to DB content_type) */
  protected readonly generatorType: string;

  /** Whether tracks this plugin owns require the plugin loaded to make sound
   *  (see GeneratorPlugin.requiresRuntime). Persisted on each track at
   *  creation time so the project-load path can auto-mute affected tracks
   *  even when the plugin isn't installed. */
  protected readonly requiresRuntime: boolean;

  /** Manifest `supportedTimeSignatures` declaration (injected at construction
   *  like capabilities). `undefined` = plugin predates the field = 4/4-only —
   *  the safe back-compat default enforced by assertSceneMeterSupported(). */
  protected readonly supportedTimeSignatures: string[] | '*' | undefined;

  /** Cached track runtime state for incremental event updates */
  protected readonly trackStateCache: Map<string, PluginTrackRuntimeState> = new Map();

  /** Engine track ID → DB UUID mapping, maintained by adoptSceneTracks() and createTrack() */
  protected readonly engineIdToDbId: Map<string, string> = new Map();

  /**
   * Resolve an engine track ID to the stable DB UUID for use in plugin_data keys.
   * The legacy engine assigns fresh track IDs when it reopens a project. DB UUIDs are stable.
   */
  private resolveDataKeyId(engineTrackId: string): string {
    return this.engineIdToDbId.get(engineTrackId) ?? engineTrackId;
  }

  constructor(
    pluginId: string,
    options?: {
      maxTracks?: number;
      initialSettings?: Record<string, unknown>;
      projectId?: string;
      generatorType?: string;
      requiresRuntime?: boolean;
      supportedTimeSignatures?: string[] | '*';
    }
  ) {
    this.pluginId = pluginId;
    this.generatorType = options?.generatorType ?? 'midi';
    this.requiresRuntime = options?.requiresRuntime ?? false;
    this.supportedTimeSignatures = options?.supportedTimeSignatures;
    this.maxTracks = options?.maxTracks ?? DEFAULT_MAX_TRACKS_PER_PLUGIN;
    this.settings = new DbSettingsStore(options?.initialSettings);
    this.presetService = new PluginPresetService(pluginId);
    if (options?.projectId) {
      this.projectId = options.projectId;
      this.dataService = new PluginDataService(pluginId, options.projectId);
      this.settings._bindDataService(this.dataService);
    }
  }

  // -------------------------------------------------------------------------
  // Internal methods (called by PluginRegistry, not exposed to plugins)
  // -------------------------------------------------------------------------

  /** Update the active scene ID (called by host when scene changes) */
  _setActiveSceneId(sceneId: string | null): void {
    const previousSceneId = this.activeSceneId;
    const previousRealSceneId = this.lastRealSceneId;
    this.activeSceneId = sceneId;
    // Tracked even on a no-op call so a project switch (which clears it) re-arms on
    // the first invoke that names a scene, instead of waiting for a scene CHANGE.
    if (sceneId !== null) this.lastRealSceneId = sceneId;

    if (previousSceneId === sceneId) return;

    // Ownership is invalidated ONLY on a move between two REAL scenes.
    //
    // Every `pluginHost:invoke` carries the renderer's scene id (runPrelude), so a
    // deck whose selected scene blanks for a frame — project/scene refetch, binding
    // rescan, LoopWorkstation's `effectiveSceneId` returning null while the scene
    // list reloads — pushes `null` and then the SAME id again. Counting null as a
    // scene move burned `ownedTrackIds` on the way out and its one-switch
    // `graceTrackIds` on the way back, silently and with no scene change the panel
    // could observe, so nothing re-adopted: every owned-track op (shuffle →
    // setTrackDrumKit, freeze/unfreeze, volume) then failed NOT_OWNED until the user
    // switched scenes by hand. (2026-08-20: all four drum rows of project "midmids".)
    const isSceneMove =
      sceneId !== null && previousRealSceneId !== null && previousRealSceneId !== sceneId;

    if (isSceneMove) {
      // Grace period: keep previously-owned tracks accessible for one scene switch
      // so in-flight operations (e.g. audio generation) can still write to the old
      // scene's tracks after the user navigates away.
      this.graceTrackIds = new Set(this.ownedTrackIds);

      // SDK-level ownership invalidation: old-scene tracks are no longer owned.
      // Preserve createdTrackIds so in-flight LLM generation can still write MIDI.
      this.ownedTrackIds.clear();
      for (const id of this.createdTrackIds) {
        this.ownedTrackIds.add(id);
      }
      // Preserve engineIdToDbId mappings for in-flight and grace tracks.
      // Without this, background generation loses DB ID mappings when the user switches scenes.
      const preservedMappings = new Map<string, string>();
      for (const id of this.createdTrackIds) {
        const dbId = this.engineIdToDbId.get(id);
        if (dbId) preservedMappings.set(id, dbId);
      }
      for (const id of this.graceTrackIds) {
        const dbId = this.engineIdToDbId.get(id);
        if (dbId) preservedMappings.set(id, dbId);
      }
      this.engineIdToDbId.clear();
      for (const [engineId, dbId] of preservedMappings) {
        this.engineIdToDbId.set(engineId, dbId);
      }
      this.trackStateCache.clear();

      // This invalidation used to leave no trace in output.log, so the NOT_OWNED
      // reports it produces took a DB diff to explain. Say it out loud: a panel that
      // does not re-adopt after this line is locked out of its own tracks.
      if (this.graceTrackIds.size > 0) {
        console.log(
          `[PluginHost:${this.pluginId}] scene ${previousRealSceneId} → ${sceneId}: ` +
          `invalidated ${this.graceTrackIds.size} owned track(s) ` +
          `(${this.createdTrackIds.size} in-flight kept, grace covers the rest for ONE switch) ` +
          `— panel must re-adopt`
        );
      }
    }

    // Notify scene change listeners (IPC bridge → renderer). Fires on every
    // change, including to/from null, so the renderer's view is unaffected by
    // the ownership rule above.
    for (const listener of this.sceneChangeListeners) {
      try {
        listener(sceneId);
      } catch (error: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] Scene change listener error:`, error);
      }
    }
  }

  /** Bind to a project (called when project changes) */
  _setProjectId(projectId: string | null): void {
    this.projectId = projectId;
    if (projectId) {
      this.dataService = new PluginDataService(this.pluginId, projectId);
      this.settings._bindDataService(this.dataService);
    } else {
      this.dataService = null;
    }
  }

  /** Full reset for project switch: clear ownership + bind to new project */
  _resetForProjectSwitch(projectId: string | null): void {
    this._cleanup();
    this._setProjectId(projectId);
  }

  /** Set plugin capabilities from manifest (called by registry) */
  _setCapabilities(capabilities: {
    network?: { allowedHosts?: string[] };
    fileDialog?: boolean;
    requiresLLM?: boolean;
    requiresSurgeXT?: boolean;
    audioCapture?: boolean;
    crossTrackAutomation?: boolean;
    externalApps?: string[];
    urlText?: boolean;
  }): void {
    this.capabilities = capabilities;
  }

  /**
   * Assert that the plugin has declared a required capability.
   * Throws CAPABILITY_DENIED if the capability is not declared in the manifest.
   */
  protected assertCapability(
    name: 'fileDialog' | 'requiresLLM' | 'requiresSurgeXT' | 'audioCapture' | 'crossTrackAutomation'
  ): void {
    if (!this.capabilities[name]) {
      throw new PluginError(
        'CAPABILITY_DENIED',
        `Plugin "${this.pluginId}" requires capability "${name}" but it is not declared in the manifest.`,
        { pluginId: this.pluginId, capability: name }
      );
    }
  }

  /**
   * Assert that a URL's hostname is in the manifest's
   * `capabilities.network.allowedHosts`. Shared by `httpRequest`,
   * `downloadFile`, and the OAuth2 credential flows (SDK 3.7.0) so every
   * network egress path is gated identically: exact-hostname match, no
   * wildcards. Note fetch follows redirects — only the INITIAL URL's host is
   * checked (documented limitation).
   */
  protected assertHostAllowed(rawUrl: string): URL {
    const allowedHosts = this.capabilities.network?.allowedHosts;
    if (!allowedHosts || allowedHosts.length === 0) {
      throw new PluginError(
        'CAPABILITY_DENIED',
        'Plugin does not have network capability. Declare allowedHosts in manifest.',
        { pluginId: this.pluginId }
      );
    }
    const url = new URL(rawUrl);
    if (!allowedHosts.includes(url.hostname)) {
      throw new PluginError(
        'CAPABILITY_DENIED',
        `Host "${url.hostname}" is not in allowed hosts: ${allowedHosts.join(', ')}`,
        { pluginId: this.pluginId, host: url.hostname }
      );
    }
    return url;
  }

  /** Add a track ID to the ownership set (used during loading) */
  _addOwnedTrack(trackId: string): void {
    this.ownedTrackIds.add(trackId);
  }

  /** Get the current status message */
  _getStatusMessage(): string | null {
    return this.statusMessage;
  }

  /** Clean up engine-tied state for project switch.
   *  IPC-bridge listeners (composeProgressListeners, sceneChangeListeners, and
   *  the onEngineReady subscription) are intentionally preserved — they're tied
   *  to the renderer's lifecycle, not the project's, and the renderer never
   *  re-subscribes after a project switch. */
  _cleanup(): void {
    for (const unsub of this.eventUnsubscribers) {
      unsub();
    }
    this.eventUnsubscribers.length = 0;
    this.ownedTrackIds.clear();
    this.createdTrackIds.clear();
    this.graceTrackIds.clear();
    this.trackStateCache.clear();
    this.engineIdToDbId.clear();
    // The next scene id is a fresh start, not a move away from the old project's
    // scene — otherwise the first _setActiveSceneId after a switch would invalidate
    // ownership that readoptTracksForActivePlugins just rebuilt.
    this.lastRealSceneId = null;
    // NOTE: sceneChangeListeners and composeProgressListeners are NOT cleared
    // here, and onEngineReady deliberately does NOT push its unsub to
    // eventUnsubscribers (see scene-context.ts). They are IPC-bridge
    // subscriptions managed by ipc-plugin-host.ts and must survive project
    // switches — otherwise renderer plugin panels stop reloading after a reopen
    // and send stale engine ids to owned-track ops (NOT_OWNED on shuffle).
  }

  // -------------------------------------------------------------------------
  // Ownership enforcement
  // -------------------------------------------------------------------------

  protected assertOwned(trackId: string): void {
    if (this.ownedTrackIds.has(trackId) || this.graceTrackIds.has(trackId)) return;
    if (this.recoverOwnershipFromDb(trackId)) return;
    throw new PluginError(
      'NOT_OWNED',
      `Plugin "${this.pluginId}" does not own track "${trackId}"`,
      { pluginId: this.pluginId, trackId }
    );
  }

  /**
   * Last resort for {@link assertOwned}: re-derive ownership from the database.
   *
   * `ownedTrackIds` is a per-session CACHE of what `tracks.plugin_id` /
   * `audio_tracks.plugin_id` already record durably, and it is rebuilt only by
   * `adoptSceneTracks()` — which is renderer-driven and scene-change gated. Any
   * path that empties the cache without a following re-adopt (a project-switch
   * reset, a scene flip the panel never sees) leaves the panel rendering rows it
   * can no longer touch: shuffle, freeze and volume all throw NOT_OWNED until the
   * user switches scenes by hand. The DB is the authority, so consult it instead
   * of locking the user out.
   *
   * The ownership boundary is unchanged — the row must belong to THIS plugin in
   * THIS project. `engine_track_id` is scoped to its project (legacy item IDs are
   * reused across projects), so the project scope is load-bearing, not defensive:
   * without it this would hand a plugin another project's track. An unbound host
   * (no projectId — e.g. mid project-switch) cannot scope the query and so never
   * recovers. `sample_tracks` has no `plugin_id` column, so it has no ownership
   * claim to recover from.
   */
  private recoverOwnershipFromDb(trackId: string): boolean {
    if (!this.projectId) return false;
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (error: unknown) {
      // DB not ready / query failed → fall through to NOT_OWNED, same as before.
      console.warn(`[PluginHost:${this.pluginId}] ownership recovery failed for ${trackId}:`, error);
    }
    return false;
  }

  protected assertActiveScene(): string {
    if (!this.activeSceneId) {
      throw new PluginError(
        'NO_ACTIVE_SCENE',
        'No active scene selected. Select a scene before creating tracks.',
        { pluginId: this.pluginId }
      );
    }
    return this.activeSceneId;
  }

  /** S-497 r2: the meter gate for the core host handlers (core-host-methods.ts), which run outside the class. */
  async _assertSceneMeterSupported(sceneId?: string | null): Promise<void> {
    return this.assertSceneMeterSupported(sceneId);
  }

  /** The panel's track limit, for the core host's createTrack (core-plugin-hosting.ts), which runs outside the class. */
  _maxTracksPerPlugin(): number {
    return this.maxTracks;
  }

  /** The panel's content type (`midi`, `sample`, …), for the core host's setTrackRole layer family. */
  _generatorTypeOf(): string {
    return this.generatorType;
  }

  /** S-592: the manifest capability check, for the core host's Animate handlers (core-animate.ts), which run outside the class. */
  _assertCapability(name: 'crossTrackAutomation' | 'requiresSurgeXT' | 'audioCapture'): void {
    this.assertCapability(name);
  }

  /**
   * Refuse CONTENT-mutating host calls when the target scene's time signature
   * falls outside the plugin's manifest `supportedTimeSignatures` declaration
   * (undeclared ⇒ ['4/4'], the back-compat default). Called at the mutation
   * chokepoints (createTrack, writeMidiClip, sample placement, stems,
   * recording) — READ paths stay open so a disabled panel can still explain
   * itself. `sceneId` is the DB scene id (loop_sections.id — globally-unique
   * PK, exempt from the project-scope rule); omitted ⇒ the active scene.
   *
   * Fails OPEN on any lookup problem (no scene, row missing, DB unavailable):
   * with every scene 4/4 and every manifest undeclared this method must be
   * observably inert — that is the 2.50.0 dark-ship contract.
   */
  protected async assertSceneMeterSupported(sceneId?: string | null): Promise<void> {
    const targetSceneId = sceneId ?? this.activeSceneId;
    if (!targetSceneId) return; // no scene to judge — the caller's own scene guard owns this

    let meter = DEFAULT_TIME_SIGNATURE;
    if (isCoreProjectOpen()) {
      // S-497 r2 (red team S6): on a core project the scene's meter is the document's.
      const coreMeter = coreSceneMeter(targetSceneId);
      if (coreMeter === null) return; // not in the document: nothing to enforce against (the caller's scene guard)
      meter = coreMeter;
    } else {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch {
        return; // DB unavailable (tests / teardown) — fail open
      }
    }

    if (!manifestSupportsMeter(this.supportedTimeSignatures, meter)) {
      const declared =
        this.supportedTimeSignatures === undefined
          ? [DEFAULT_TIME_SIGNATURE]
          : this.supportedTimeSignatures;
      const declaredText = declared === '*' ? 'all meters' : declared.join(', ');
      throw new PluginError(
        'TIME_SIGNATURE_UNSUPPORTED',
        `Plugin "${this.pluginId}" supports ${declaredText} but this scene is in ${meter}. ` +
          `Content can be added in a supported scene, or the plugin's manifest can declare ` +
          `supportedTimeSignatures to opt in.`,
        {
          pluginId: this.pluginId,
          sceneId: targetSceneId,
          timeSignature: meter,
          supportedTimeSignatures: declared,
        }
      );
    }
  }

  protected async getEngine(): Promise<EngineClient> {
    try {
      return await getSharedEngine();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new PluginError('ENGINE_ERROR', `Failed to connect to audio engine: ${msg}`);
    }
  }

  // -------------------------------------------------------------------------
  // Track Management
  // -------------------------------------------------------------------------

  async createTrack(options: CreateTrackOptions): Promise<PluginTrackHandle> {
    const sceneId = this.assertActiveScene();
    // Meter gate (SDK 2.50.0): refuse content creation in scenes whose time
    // signature the plugin's manifest doesn't declare support for.
    await this.assertSceneMeterSupported(sceneId);

    // Check track limit — counting RESERVED slots, and reserving in the same
    // synchronous tick as the check. The bare size check was a check-then-act
    // race: ownership registers (ownedTrackIds.add) several awaits later, so
    // N concurrent createTrack calls all passed the check and the limit
    // admitted far more than maxTracks tracks.
    if (this.ownedTrackIds.size + this.pendingTrackCreations >= this.maxTracks) {
      throw new PluginError(
        'TRACK_LIMIT_EXCEEDED',
        `Plugin "${this.pluginId}" has reached the maximum of ${this.maxTracks} tracks`,
        { pluginId: this.pluginId, maxTracks: this.maxTracks }
      );
    }
    this.pendingTrackCreations++;
    let handle: PluginTrackHandle;
    try {
      handle = await this.createTrackReserved(options, sceneId);
    } finally {
      this.pendingTrackCreations--;
    }
    // Gap G1 (S-027): the engine creates the track as a direct child of the
    // scene folder, and nothing re-read the bus when a track was born, so a
    // new track sat outside this panel's engaged bus (dry of its FX, not under
    // its fader) until the next scene change. Join it now. Best-effort and
    // never engaging: no blob → no-op; a failure is healed by the next
    // ensurePanelBus.
    try {
      const { routeTrackToEngagedPanelBus } = await import('./panel-bus-route');
      await routeTrackToEngagedPanelBus(await this.getEngine(), {
        pluginId: this.pluginId,
        projectId: this.projectId,
        sceneId,
        engineTrackId: handle.id,
      });
    } catch (err: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] bus route-on-create skipped:`, err instanceof Error ? err.message : err);
    }
    return handle;
  }

  /** createTrack body, entered only with a reserved limit slot held. */
  private async createTrackReserved(
    options: CreateTrackOptions,
    sceneId: string
  ): Promise<PluginTrackHandle> {
    const engine = await this.getEngine();
    const trackName = options.name ?? `${this.pluginId}-${Date.now()}`;

    // Ensure the scene FolderTrack exists in the engine before creating a track in it.
    // The scene may exist only in the database (e.g., freshly created project where no
    // tracks have been loaded yet). Without this, track.create fails with
    // "Failed to assign track to scene — track creation rolled back".
    const sceneResult = await engine.getOrCreateScene(sceneId);
    if (!sceneResult.ok) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to ensure scene exists in engine: ${sceneResult.error ?? 'Unknown error'}`,
        { pluginId: this.pluginId }
      );
    }

    if (!atomicBirthEnabled()) {
      return this.createTrackReservedLegacy(options, sceneId, engine, trackName);
    }

    // DB-first birth saga (docs/atomic-track-birth.md): the row exists before
    // the engine track, the engine track is stamped with the DB UUID at
    // birth, and every partial failure is silent — never an audible ghost.
    let birth: TrackBirthResult;
    try {
      birth = await birthTrack({
        // Empty ⇒ birthTrack raises NO_PROJECT before any engine side effect.
        projectId: this.projectId ?? '',
        name: trackName,
        dbSceneId: sceneId,
        role: options.role ?? null,
        pluginId: this.pluginId,
        contentType: this.generatorType,
        trackIndex: options.trackIndex,
        requiresRuntime: this.requiresRuntime,
        acquireEngineTrack: async (dbTrackId: string): Promise<string> => {
          const createResult = await engine.createTrack(trackName, -1, sceneId, dbTrackId);
          if (!createResult.ok || !createResult.data) {
            throw new PluginError(
              'ENGINE_ERROR',
              `Failed to create track: ${createResult.error ?? 'Unknown error'}`,
              { pluginId: this.pluginId }
            );
          }
          // Register ownership as soon as the engine track exists so any
          // later step (or caller cleanup) can operate on it.
          this.ownedTrackIds.add(createResult.data);
          this.createdTrackIds.add(createResult.data);
          this.engineIdToDbId.set(createResult.data, dbTrackId);
          return createResult.data;
        },
        configure: async (engineTrackId: string): Promise<void> => {
          if (options.loadSynth) {
            const pluginToLoad = options.instrumentPluginId ?? options.synthName ?? 'Surge XT';
            const pluginResult = await engine.loadPlugin(engineTrackId, pluginToLoad);
            if (!pluginResult.ok) {
              console.warn(
                `[PluginHost:${this.pluginId}] Failed to load synth "${pluginToLoad}" on track:`,
                pluginResult.error
              );
            }
          }
        },
      });
    } catch (err: unknown) {
      if (err instanceof TrackBirthError) {
        const code: PluginErrorCode =
          err.code === 'NO_PROJECT'
            ? 'NO_PROJECT'
            : err.code === 'DUPLICATE_TRACK_NAME'
              ? 'VALIDATION_ERROR'
              : 'ENGINE_ERROR';
        throw new PluginError(code, err.message, { pluginId: this.pluginId });
      }
      throw err;
    }

    const trackId = birth.engineTrackId;
    const dbId = birth.dbTrackId;

    // Persist custom instrument plugin ID to DB if specified. Keyed by the row
    // UUID (known upfront in the saga) so it lands even if finalize is pending.
    const instrumentPluginId = options.instrumentPluginId ?? null;
    let instrumentName: string | null = null;
    if (instrumentPluginId) {
      try {
        const { pluginScanCache } = await import('./plugin-scan-cache');
        const descriptor = await pluginScanCache.getInstrumentByPluginId(instrumentPluginId);
        instrumentName = descriptor?.name ?? instrumentPluginId;

        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch (err: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] Failed to persist instrument plugin ID (non-fatal):`, err);
      }
    }

    const handle: PluginTrackHandle = {
      id: trackId,
      name: trackName,
      dbId,
      role: options.role,
      instrumentPluginId,
      instrumentName,
    };

    console.log(
      `[PluginHost:${this.pluginId}] Created track: ${trackName} (${trackId})`
    );

    return handle;
  }

  /**
   * Legacy engine-first creation ordering, kept verbatim behind the
   * SAS_ATOMIC_TRACK_CREATE=0 kill switch (docs/atomic-track-birth.md).
   * KNOWN FLAW (why the saga replaced it): the DB persist is non-fatal, so a
   * persist failure leaves an audible engine track with no row and no
   * sasTrackId — an unmutable, undeletable ghost.
   */
  private async createTrackReservedLegacy(
    options: CreateTrackOptions,
    sceneId: string,
    engine: EngineClient,
    trackName: string
  ): Promise<PluginTrackHandle> {
    // 1. Create track in engine (atomic: creates + assigns to scene in one call)
    const createResult = await engine.createTrack(trackName, -1, sceneId);
    if (!createResult.ok || !createResult.data) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to create track: ${createResult.error ?? 'Unknown error'}`,
        { pluginId: this.pluginId }
      );
    }

    const trackId = createResult.data;

    // 3. Load synth plugin if requested
    if (options.loadSynth) {
      const pluginToLoad = options.instrumentPluginId ?? options.synthName ?? 'Surge XT';
      const pluginResult = await engine.loadPlugin(trackId, pluginToLoad);
      if (!pluginResult.ok) {
        console.warn(
          `[PluginHost:${this.pluginId}] Failed to load synth "${pluginToLoad}" on track:`,
          pluginResult.error
        );
      }
    }

    // 4. Register ownership
    this.ownedTrackIds.add(trackId);
    this.createdTrackIds.add(trackId);
    this.engineIdToDbId.set(trackId, trackId); // Provisional; updated below if DB lookup succeeds

    // 5. Persist to database (non-fatal — track still usable in engine if DB fails)
    const dbId = trackId;
    try {

      const resolvedTrackIndex = options.trackIndex;
      if (resolvedTrackIndex === undefined) {
        try {
          // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
          throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
        } catch (indexErr) {
          console.warn(`[PluginHost:${this.pluginId}] Failed to compute next track_index:`, indexErr);
        }
      }

      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (error: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] DB persist failed (non-fatal):`, error);
    }

    const instrumentPluginId = options.instrumentPluginId ?? null;
    let instrumentName: string | null = null;
    if (instrumentPluginId) {
      try {
        const { pluginScanCache } = await import('./plugin-scan-cache');
        const descriptor = await pluginScanCache.getInstrumentByPluginId(instrumentPluginId);
        instrumentName = descriptor?.name ?? instrumentPluginId;

        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch (err: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] Failed to persist instrument plugin ID (non-fatal):`, err);
      }
    }

    console.log(
      `[PluginHost:${this.pluginId}] Created track (legacy path): ${trackName} (${trackId})`
    );

    return {
      id: trackId,
      name: trackName,
      dbId,
      role: options.role,
      instrumentPluginId,
      instrumentName,
    };
  }

  async deleteTrack(trackId: string): Promise<void> {
    this.assertOwned(trackId);

    const engine = await this.getEngine();

    // Resolve the track's DURABLE identity before touching the engine. The
    // caller's engine id can be STALE (a reload re-created the track and
    // re-bound its row), and the same DB UUID can be stamped on SEVERAL
    // engine tracks — raced loads leave unmuted, invisible twins behind (the
    // midmids ghost voices, 2026-08-20). Deleting therefore resolves the id
    // to its stamp and removes EVERY engine track carrying it, so the user's
    // delete gesture also sweeps up the track's own ghosts.
    const dbId = this.engineIdToDbId.get(trackId) ?? null;
    const targets = new Set<string>();
    try {
      const list = await engine.getTrackList();
      if (list.ok && list.data) {
        for (const t of list.data) {
          const engineId = String(t.id);
          if (engineId === trackId || (dbId !== null && t.sasTrackId === dbId)) {
            targets.add(engineId);
          }
        }
      }
    } catch {
      /* listing failed — fall through to the caller's id */
    }
    if (targets.size === 0) targets.add(trackId);

    let deleted = 0;
    let lastError: string | undefined;
    for (const target of targets) {
      const result = await engine.deleteTrack(target);
      if (result.ok) deleted += 1;
      else lastError = result.error;
      this.ownedTrackIds.delete(target);
      this.createdTrackIds.delete(target);
      this.engineIdToDbId.delete(target);
    }

    // Refuse ONLY when the engine still demonstrably HOLDS the track. The old
    // throw-on-any-failure aborted BEFORE the DB cleanup, so deleting via a
    // stale engine id left the row (and the UI row) behind — a confirmed
    // delete that visibly "did nothing".
    if (deleted === 0 && lastError !== undefined) {
      const stillListed = await engine
        .getTrackList()
        .then((l) => l.ok && (l.data ?? []).some((t) => String(t.id) === trackId))
        .catch(() => false);
      if (stillListed) {
        throw new PluginError(
          'ENGINE_ERROR',
          `Failed to delete track: ${lastError}`,
          { pluginId: this.pluginId, trackId }
        );
      }
    }

    // Clean up DB row (non-fatal): by UUID when known (precise, survives
    // engine-id staleness — the id column is the one globally-unique key),
    // else by the legacy engine-id + project pair.
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (error: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] DB cleanup failed (non-fatal):`, error);
    }

    // Persist the structural change — an unsaved deletion resurrects on the
    // next project load (docs/atomic-track-birth.md, dark174 incident).
    scheduleProjectSave(engine);

    console.log(
      `[PluginHost:${this.pluginId}] Deleted track ${trackId}` +
        (targets.size > 1 ? ` (+${targets.size - 1} stamped twin(s))` : '')
    );
  }

  async getPluginTracks(): Promise<PluginTrackHandle[]> {
    const engine = await this.getEngine();
    const listResult = await engine.getTrackList();
    if (!listResult.ok || !listResult.data) {
      return [];
    }

    // Build lookup of engine tracks for cross-reference
    const engineTrackMap = new Map<string, TrackInfo>();
    for (const t of listResult.data) {
      engineTrackMap.set(t.id, t);
    }

    // The DB lookup (dbId, role, prompt, instrument, alt group, the saved row order) was the retired music DB's
    // (D-672), whose read threw into "engine-only": each owned engine track is listed by its engine data.
    const handles: PluginTrackHandle[] = [];
    for (const track of listResult.data) {
      if (this.ownedTrackIds.has(track.id)) {
        handles.push({ id: track.id, name: track.name, dbId: track.id, altGroupId: null, altGroupOrder: null });
      }
    }

    return handles;
  }

  /**
   * Persist this plugin's track row order for the active scene. `orderedTrackIds`
   * are stable track dbIds (PluginTrackHandle.dbId), top to bottom. Stored in
   * scene-scoped plugin_data (PANEL_TRACK_ORDER_KEY); getPluginTracks() applies
   * it on load. Per-plugin and decoupled from track_index, so it never disturbs
   * other panels' tracks or the engine-synced global order. No-op without an
   * active scene or data service.
   */
  async reorderTracks(orderedTrackIds: readonly string[]): Promise<void> {
    const sceneId = this.activeSceneId;
    if (!sceneId || !this.dataService) return;
    this.dataService.set('scene', sceneId, PANEL_TRACK_ORDER_KEY, [...orderedTrackIds]);
  }

  /**
   * S-338: claim an unclaimed track row for this panel, atomically: `true` when this panel owns it now (it claimed it,
   * or it was already its own), `false` when another panel claimed it first. A database error keeps the old
   * behaviour (adopt it; the claim is retried on the next adoption).
   */
  private claimUnclaimedTrackRow(db: { prepare(sql: string): { run(...params: unknown[]): { changes: number }; get(...params: unknown[]): unknown } }, rowId: string): boolean {
    try {
      const claimed = db
        .prepare('UPDATE tracks SET plugin_id = ?, content_type = COALESCE(content_type, ?) WHERE id = ? AND plugin_id IS NULL')
        .run(this.pluginId, this.generatorType, rowId);
      if (claimed.changes === 1) return true;
      const owner = db.prepare('SELECT plugin_id FROM tracks WHERE id = ?').get(rowId) as { plugin_id: string | null } | undefined;
      return owner?.plugin_id === this.pluginId;
    } catch (error: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] Failed to claim track ${rowId}:`, error);
      return true;
    }
  }

  async adoptSceneTracks(): Promise<PluginTrackHandle[]> {
    const sceneId = this.assertActiveScene();

    // CRITICAL: Clear ownership before re-adopting. Without this, repeated calls
    // accumulate stale engine IDs (the name fallback picks different engine objects
    // each time because previous picks are already "owned"), causing the track count
    // to balloon to 50+ instead of the expected 7.
    // PRESERVE createdTrackIds: tracks explicitly created via createTrack() may still
    // be mid-generation when the user switches scenes. Evicting them causes
    // "NOT_OWNED" errors when writeMidiClip fires after the LLM responds.
    this.ownedTrackIds.clear();
    for (const id of this.createdTrackIds) {
      this.ownedTrackIds.add(id);
    }
    this.engineIdToDbId.clear();
    console.log(`[PluginHost:${this.pluginId}] adoptSceneTracks: cleared ownedTrackIds (preserved ${this.createdTrackIds.size} created), starting fresh for scene ${sceneId}`);

    const engine = await this.getEngine();

    // Get all engine tracks to cross-reference
    const listResult = await engine.getTrackList();
    const engineTracks = listResult.ok && listResult.data ? listResult.data : [];

    // Build name→engineTrack[] lookup for fallback matching when engine_track_id is stale
    // Uses an array per name to handle duplicate track names (e.g. multiple sas-XXXX collisions)
    const engineTracksByName = new Map<string, TrackInfo[]>();
    for (const t of engineTracks) {
      const arr = engineTracksByName.get(t.name) ?? [];
      arr.push(t);
      engineTracksByName.set(t.name, arr);
    }
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
  }

  async getTrackInfo(trackId: string): Promise<PluginTrackInfo> {
    this.assertOwned(trackId);

    const engine = await this.getEngine();
    const listResult = await engine.getTrackList();
    if (!listResult.ok || !listResult.data) {
      throw new PluginError('TRACK_NOT_FOUND', `Track not found: ${trackId}`);
    }

    const track = listResult.data.find(
      (t: TrackInfo) => t.id === trackId
    );
    if (!track) {
      throw new PluginError('TRACK_NOT_FOUND', `Track not found: ${trackId}`);
    }

    const pluginsResult = await engine.getPluginList(trackId);
    const plugins: PluginSynthInfo[] = (pluginsResult.ok && pluginsResult.data)
      ? pluginsResult.data.map(
          (p: PluginInfo, index: number): PluginSynthInfo => ({
            index,
            name: p.name,
            type: p.type,
            enabled: p.enabled,
          })
        )
      : [];

    // Prefer DB-persisted volume/pan over engine values — covers the case where
    // the engine was just rebuilt and hasn't had values restored yet.
    // Also check if the track has MIDI data in the DB (hasMidi).
    const volume = track.volume;
    const pan = track.pan;
    const hasMidi = false;
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch {
      // Non-fatal — use engine values
    }

    // Seed the trackStateCache so onTrackStateChange events merge into real
    // values instead of hardcoded defaults (fixes pan/volume reset on first event)
    this.trackStateCache.set(trackId, {
      id: trackId,
      muted: track.muted,
      solo: track.solo,
      volume,
      pan,
    });

    return {
      id: trackId,
      name: track.name,
      dbId: trackId,
      muted: track.muted,
      soloed: track.solo,
      volume,
      pan,
      plugins,
      hasMidi,
      hasAudio: false, // Would need engine query
    };
  }

  async setTrackMute(trackId: string, muted: boolean): Promise<void> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const result = await engine.setTrackMute(trackId, muted);
    if (!result.ok) {
      throw new PluginError('ENGINE_ERROR', `Failed to set track mute: ${result.error}`);
    }
  }

  async setTrackSolo(trackId: string, solo: boolean): Promise<void> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const result = await engine.setTrackSolo(trackId, solo);
    if (!result.ok) {
      throw new PluginError('ENGINE_ERROR', `Failed to set track solo: ${result.error}`);
    }
  }

  // Global (cross-panel) solo query so a panel can dim its non-soloed rows.
  // Read-only and intentionally NOT ownership-scoped: a drum panel must know a
  // synth track elsewhere is soloed. Returns false if the engine is unreachable.
  async isAnySoloActive(): Promise<boolean> {
    const engine = await this.getEngine();
    const result = await engine.getTrackList();
    if (!result.ok || !result.data) return false;
    return result.data.some((t: TrackInfo) => t.solo === true);
  }

  async setTrackVolume(trackId: string, volume: number): Promise<void> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const volumeDb = sliderToDb(volume);
    const result = await engine.setTrackVolume(trackId, volumeDb);
    if (!result.ok) {
      throw new PluginError('ENGINE_ERROR', `Failed to set track volume: ${result.error}`);
    }

    // Persist to database so volume survives app restart. Skip when no
    // projectId is bound — engine_track_id is reused across projects, so an
    // unscoped UPDATE could clobber another project's track.
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (dbError: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] Failed to persist volume to DB:`, dbError);
    }
  }

  async setTrackVolumeAutomation(trackId: string, points: Array<{ time: number; db: number }>): Promise<void> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const result = await engine.setTrackVolumeAutomation(trackId, points);
    if (!result.ok) {
      throw new PluginError('ENGINE_ERROR', `Failed to set track volume automation: ${result.error}`);
    }
    // No DB persistence: the crossfade curve is recomputed from the persisted
    // sliderPos (in scene plugin_data) and re-applied on reopen.
  }

  async setTrackPan(trackId: string, pan: number): Promise<void> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const result = await engine.setTrackPan(trackId, pan);
    if (!result.ok) {
      throw new PluginError('ENGINE_ERROR', `Failed to set track pan: ${result.error}`);
    }

    // Persist to database so pan survives app restart. Skip when no
    // projectId is bound — engine_track_id is reused across projects, so an
    // unscoped UPDATE could clobber another project's track.
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (dbError: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] Failed to persist pan to DB:`, dbError);
    }
  }

  async setTrackName(trackId: string, name: string): Promise<void> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const result = await engine.setTrackName(trackId, name);
    if (!result.ok) {
      throw new PluginError('ENGINE_ERROR', `Failed to rename track: ${result.error}`);
    }
  }

  async setTrackRole(trackId: string, role: string): Promise<void> {
    this.assertOwned(trackId);

    // Freeze gate (§8.1 revision): role is a freeze-hash input (it drives
    // preset categories) — changing it on a frozen track lifts the freeze
    // first. No-ops for the common freshly-created-track stamping.
    const { autoUnfreezeForSoundEdit } = await import('./track-freeze-service');
    await autoUnfreezeForSoundEdit(trackId, `set the track role to "${role}"`);

    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
  }

  // -------------------------------------------------------------------------
  // Shuffle / Duplicate
  // -------------------------------------------------------------------------

  /**
   * Batch-embed upcoming `shufflePreset` descriptions (one gateway call).
   *
   * See the PluginHost declaration for the contract. Kept deliberately thin:
   * all it does is warm `PresetRetrievalService`'s query-vector cache, so a
   * failure is invisible — the per-voice shuffles then embed individually
   * exactly as they did before this existed.
   */
  async prewarmPresetDescriptions(descriptions: readonly string[]): Promise<void> {
    if (descriptions.length < 2) return;
    try {
      const { semanticPatchesEnabled, getPresetRetrievalService } =
        await import('./preset-retrieval-service');
      if (!semanticPatchesEnabled()) return;
      await getPresetRetrievalService().prewarmQueryVectors(descriptions);
    } catch {
      /* best-effort by contract */
    }
  }

  async shufflePreset(trackId: string, excludeNames?: readonly string[], options?: ShufflePresetOptions): Promise<ShufflePresetResult> {
    this.assertOwned(trackId);
    const sceneId = this.activeSceneId;
    const engine = await this.getEngine();

    // 1. Get MIDI notes from the track — pitches feed the register-derived
    // category; the first populated clip's timed notes feed MIDI-aware probe
    // weighting (clips are beat-relative, so cross-clip concatenation would
    // fake polyphony; loop tracks carry one clip anyway).
    const midiResult = await engine.getTrackMidiNotes(trackId);
    const pitches: number[] = [];
    let timbreNotes: TimbreNote[] = [];
    if (midiResult.ok && midiResult.data?.clips) {
      for (const clip of midiResult.data.clips) {
        for (const note of clip.notes) {
          pitches.push(note.pitch);
        }
        if (timbreNotes.length === 0 && clip.notes.length > 0) {
          timbreNotes = clip.notes.map((n) => ({
            pitch: n.pitch,
            startBeat: n.startBeat,
            durationBeats: n.durationBeats,
          }));
        }
      }
    }

    // 2. Read the track's role — try plugin_data first, fall back to tracks.role
    const dataKeyId = this.resolveDataKeyId(trackId);
    let role = '';
    if (sceneId && this.dataService) {
      const storedRole = this.dataService.get('scene', sceneId, `track:${dataKeyId}:role`);
      if (typeof storedRole === 'string') {
        role = storedRole;
      }
    }

    // Fallback: bulk composition stores role in tracks.role, not plugin_data
    if (!role) {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch {
        // Non-fatal — will use default category
      }
    }

    // 2b. Resolve the track's text description — the semantic-retrieval input.
    // Priority: caller-supplied description (live panel state — the panels'
    // stored prompt is debounce-saved and can lag) → scene plugin_data
    // `track:<dbId>:prompt` (where the generator panels persist prompts) →
    // tracks.prompt (bulk-add / agent-created tracks write there instead).
    let trackPrompt = (options?.description ?? '').trim();
    if (!trackPrompt && sceneId && this.dataService) {
      const storedPrompt = this.dataService.get('scene', sceneId, `track:${dataKeyId}:prompt`);
      if (typeof storedPrompt === 'string') {
        trackPrompt = storedPrompt.trim();
      }
    }
    if (!trackPrompt) {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch {
        // Non-fatal — semantic retrieval simply won't engage without a description
      }
    }

    // 3. Determine preset category from role + pitches
    // Always use buildPresetCategory to get a range-suffixed category (e.g., 'synths-low')
    // since bare category names like 'Synths' have no matching preset file.
    const category = buildPresetCategory(role || 'synth', pitches);

    // 4. Read current preset name to exclude it from shuffle
    let currentPresetName: string | undefined;
    if (sceneId && this.dataService) {
      const storedPreset = this.dataService.get('scene', sceneId, `track:${dataKeyId}:presetName`);
      if (typeof storedPreset === 'string') {
        currentPresetName = storedPreset;
      }
    }

    // 5. Find the Surge XT plugin index. Preset shuffle is a SURGE-ONLY
    //    operation — it draws from the bundled Surge preset library. A track
    //    carrying a deliberately-chosen third-party instrument (u-he Diva,
    //    Serum, …) has no such library; silently reverting it to Surge XT would
    //    DESTROY the user's instrument and patch. So we refuse instead — those
    //    patches are changed in the plugin's own editor (and captured to the
    //    raw-state history), not by shuffle.
    let plugins = await this.getTrackPlugins(trackId);
    let surgePlugin = plugins.find(
      (p: PluginSynthInfo) => p.name.includes('Surge')
    );
    if (!surgePlugin) {
      const instrumentPlugin = plugins.find(
        (p: PluginSynthInfo) =>
          !p.name.includes('Volume') &&
          !p.name.includes('Pan') &&
          !p.name.includes('Level') &&
          p.index >= 0
      );
      if (instrumentPlugin) {
        // A real (non-utility) instrument is loaded and it isn't Surge XT.
        // Don't clobber it — shuffle simply doesn't apply here.
        throw new PluginError(
          'INCOMPATIBLE',
          `Preset shuffle applies to the default Surge XT synth. "${instrumentPlugin.name}" patches are changed in the plugin's own editor, not by shuffle.`,
          { trackId, instrument: instrumentPlugin.name }
        );
      }
      // No instrument at all (empty/recovered track) — load Surge XT so the
      // track has a shufflable default.
      try {
        await this.setTrackInstrument(trackId, 'Surge XT');
        plugins = await this.getTrackPlugins(trackId);
        surgePlugin = plugins.find(
          (p: PluginSynthInfo) => p.name.includes('Surge')
        );
      } catch {
        // Fall through to error below
      }
    }
    if (!surgePlugin) {
      throw new PluginError(
        'PLUGIN_NOT_FOUND',
        'No Surge XT plugin found on track for preset shuffle',
        { trackId }
      );
    }

    // 6. Try random presets with retry — some presets may be incompatible with the current Surge XT version
    const presetService = new EnginePresetService();
    const maxAttempts = 3;
    // Build the exclude list: caller-supplied history (panel shuffle cache)
    // + the current preset name. De-dupe so a single name doesn't appear twice
    // in triedNames just because the caller already included it.
    const triedNames: string[] = Array.from(new Set<string>([
      ...(excludeNames ?? []),
      ...(currentPresetName ? [currentPresetName] : []),
    ]));

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Semantic-first: when the flag is on and the track has a description,
      // draw from the local patch index (open retrieval over the user's installed
      // Surge library, softmax top-N shuffle semantics). ANY failure or empty
      // result falls through to the legacy random-within-category pick.
      let preset: EnginePresetInfo | null = null;
      if (trackPrompt) {
        try {
          const { semanticPatchesEnabled, getPresetRetrievalService } =
            await import('./preset-retrieval-service');
          if (semanticPatchesEnabled()) {
            preset = await getPresetRetrievalService().getSemanticPreset({
              trackKey: `${this.projectId ?? 'no-project'}:${trackId}`,
              description: trackPrompt,
              pitches,
              notes: timbreNotes,
              excludeNames: triedNames,
            });
            if (preset) {
              console.log(
                `[PluginHost:${this.pluginId}] Semantic preset match for "${trackPrompt.slice(0, 60)}": ${preset.name}`
              );
            }
          }
        } catch {
          preset = null; // semantic path is best-effort by contract
        }
      }
      if (!preset) {
        preset = await presetService.getRandomPreset(category, triedNames);
      }
      if (!preset) {
        throw new PluginError(
          'ENGINE_ERROR',
          `No presets available in category "${category}"`,
          { category }
        );
      }

      try {
        await this.setPluginState(trackId, surgePlugin.index, preset.state);

        // Success — store updated preset info in scene data
        if (sceneId && this.dataService) {
          this.dataService.set('scene', sceneId, `track:${dataKeyId}:presetName`, preset.name);
          this.dataService.set('scene', sceneId, `track:${dataKeyId}:presetCategory`, preset.category);
        }

        // Persist preset state to database so it survives app restart
        const presetDbId = this.engineIdToDbId.get(trackId);
        if (!presetDbId && this.projectId) {
          // engineIdToDbId may have been cleared by adoptSceneTracks() — fall back to DB lookup
          try {
            // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
            throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
          } catch { /* non-fatal */ }
        }
        // The preset went to the retired music DB (D-672) through the binding service, which binds no project now and
        // saved nothing.
        if (!presetDbId) {
          console.warn(`[PluginHost:${this.pluginId}] Cannot persist preset — no DB UUID for engine track ${trackId}`);
        }

        console.log(
          `[PluginHost:${this.pluginId}] Shuffled preset on track ${trackId}: ${preset.name} (${preset.category})`
        );

        return { presetName: preset.name, presetCategory: preset.category };
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[PluginHost:${this.pluginId}] Preset ${preset.name} (${preset.category}) failed on attempt ${attempt}/${maxAttempts}: ${errMsg}`
        );
        triedNames.push(preset.name);
      }
    }

    throw new PluginError(
      'ENGINE_ERROR',
      `All ${maxAttempts} preset shuffle attempts failed for category "${category}"`,
      { category, triedNames }
    );
  }

  async duplicateTrack(trackId: string): Promise<PluginTrackHandle> {
    this.assertOwned(trackId);
    const sceneId = this.assertActiveScene();
    const engine = await this.getEngine();

    // 1. Read source track info
    const trackList = await engine.getTrackList();
    const sourceTrack = trackList.ok && trackList.data
      ? trackList.data.find((t: TrackInfo) => t.id === trackId)
      : null;
    const sourceName = sourceTrack ? sourceTrack.name : `copy-${Date.now()}`;

    // 2. Read role — try plugin_data first, fall back to tracks.role
    const sourceDataKeyId = this.resolveDataKeyId(trackId);
    let role: string | undefined;
    if (this.dataService) {
      const storedRole = this.dataService.get('scene', sceneId, `track:${sourceDataKeyId}:role`);
      if (typeof storedRole === 'string') {
        role = storedRole;
      }
    }

    // Fallback: bulk composition stores role in tracks.role, not plugin_data
    if (!role) {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch {
        // Non-fatal
      }
    }

    // 2b. Read source instrument plugin ID from DB
    const sourceInstrumentPluginId: string | null = null;
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch {
      // Non-fatal
    }

    // 2b-bis. Sampler tracks (drum/instrument) keep their sound in the engine
    // sampler PLUS a `track:<dbId>:samplePath` (drums) / zones (instruments)
    // entry in scene-data — NOT a loadable VST. `instrument_plugin_id` here is
    // just the marker `sas.drum-sampler` / `sas.instrument-sampler`. The old
    // path loaded Surge XT and copied the sampler's state ONTO Surge (a
    // mismatch) and never copied the sample scene-data, so a duplicated sampler
    // came back empty/broken on reopen (especially DB-only projects with no
    // .sas, where scene-data is the only source of truth). Detect samplers so
    // we (a) skip the Surge load and (b) copy ALL the source's track scene-data
    // below — the panel re-applies the sampler from it on the next reload.
    const isSampler =
      sourceInstrumentPluginId === 'sas.drum-sampler' ||
      sourceInstrumentPluginId === 'sas.instrument-sampler';

    // 2c. Reserve the slot immediately after the source track so the clone
    //     appears next to its original in the UI. This atomically shifts any
    //     subsequent tracks up by one within the scene; returns the reserved
    //     index. If the source can't be resolved (stale engine id, pool track),
    //     null falls through to createTrack's default MAX+1 append behavior.
    const { reserveTrackIndexAfter } = await import('./track-service');
    const reservedSlot = reserveTrackIndexAfter(trackId);

    // Pick a display_name that's unique within (project, scene, role) — the
    // columns of the idx_tracks_unique_name_per_scene UNIQUE index (migration
    // 051). The clone's engine track is created (and becomes audible) BEFORE
    // its DB row, and a naive `${sourceName}-copy` collides whenever that name
    // already exists in the scene+role (e.g. copying the same source twice, or
    // re-copying after a sibling already took the `-copy` name). On collision
    // saveTrackToDatabase's plain INSERT trips the UNIQUE index and the error
    // is swallowed, leaving an engine track with NO DB row — a track you can
    // hear but that never appears in the panel (getPluginTracks skips owned
    // tracks that have no DB match). Resolving a unique name up-front keeps the
    // engine track and its row in lock-step so a copy always shows up.
    const copyName = await this.resolveUniqueCopyName(sourceName, sceneId, role);

    // 3. Create new track. For samplers, DON'T load Surge XT — the sampler is
    //    re-applied from the copied scene-data on the panel's post-duplicate
    //    reload, so a Surge instrument would just be dead weight (and the wrong
    //    sound).
    const newHandle = await this.createTrack({
      name: copyName,
      role,
      loadSynth: !isSampler,
      synthName: 'Surge XT',
      instrumentPluginId: sourceInstrumentPluginId,
      trackIndex: reservedSlot?.trackIndex,
    });

    // 4. Get MIDI from source track and copy to new track
    const midiResult = await engine.getTrackMidiNotes(trackId);
    if (midiResult.ok && midiResult.data?.clips) {
      for (const clip of midiResult.data.clips) {
        if (clip.notes.length > 0) {
          const bpmResult = await engine.transportGetBPM();
          const bpm = (bpmResult.ok && typeof bpmResult.data === 'number') ? bpmResult.data : 120;
          const notes: Array<{ pitch: number; startBeat: number; durationBeats: number; velocity: number; channel?: number }> =
            clip.notes.map((n: { pitch: number; startBeat: number; durationBeats: number; velocity: number; channel: number }) => ({
              pitch: n.pitch,
              startBeat: n.startBeat,
              durationBeats: n.durationBeats,
              velocity: n.velocity,
              channel: n.channel,
            }));
          await engine.createMidiClip(
            newHandle.id,
            clip.startTime,
            clip.endTime,
            bpm,
            notes,
          );
        }
      }
    }

    // 5. Apply preset to new track
    //    Sampler: nothing here — the sound travels via the scene-data copy in
    //      step 6 and is re-applied by the panel on its post-duplicate reload.
    //    Custom instrument: copy its plugin state, raw → raw.
    //    Otherwise: shuffle a Surge XT preset as before.
    if (isSampler) {
      // no-op (see step 6)
    } else if (sourceInstrumentPluginId) {
      // Custom instrument — copy the plugin's OWN state from source to clone. S-339 (1): raw → raw. The ValueTree
      // route (getPluginState → setPluginState) silently drops a third-party patch (Diva, Serum: apply-plugin-state.ts),
      // and the clone then kept — and S-329 persisted — whatever it ended up with.
      try {
        const sourcePlugins = await this.getTrackPlugins(trackId);
        const sourceInstr = sourcePlugins.find(
          (p: PluginSynthInfo) => !p.name.includes('Volume') && !p.name.includes('Pan')
        );
        if (sourceInstr) {
          const state = await this.getRawPluginState(trackId, sourceInstr.index);
          const newPlugins = await this.getTrackPlugins(newHandle.id);
          const newInstr = newPlugins.find(
            (p: PluginSynthInfo) => !p.name.includes('Volume') && !p.name.includes('Pan')
          );
          if (newInstr) {
            await this.setRawPluginState(newHandle.id, newInstr.index, state);
          }
        }
      } catch (err: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] Failed to copy instrument state for duplicate (non-fatal):`, err);
      }
    } else {
      // Default Surge XT — shuffle a preset
      const pitches: number[] = [];
      if (midiResult.ok && midiResult.data?.clips) {
        for (const clip of midiResult.data.clips) {
          for (const note of clip.notes) {
            pitches.push(note.pitch);
          }
        }
      }

      const category = role ? buildPresetCategory(role, pitches) : 'Synths';
      const presetService = new EnginePresetService();
      const preset = await presetService.getRandomPreset(category);

      if (preset) {
        // Find Surge XT on the new track and apply preset
        const plugins = await this.getTrackPlugins(newHandle.id);
        const surgePlugin = plugins.find(
          (p: PluginSynthInfo) => p.name.includes('Surge')
        );
        if (surgePlugin) {
          await this.setPluginState(newHandle.id, surgePlugin.index, preset.state);
          // The clone's preset went to the retired music DB (D-672) through the binding service, which binds no
          // project now and saved nothing.
        }

        // Store preset info in scene data (use stable DB UUID for keys)
        if (this.dataService) {
          this.dataService.set('scene', sceneId, `track:${newHandle.dbId}:presetName`, preset.name);
          this.dataService.set('scene', sceneId, `track:${newHandle.dbId}:presetCategory`, preset.category);
        }
      }
    }

    // 6. Copy ALL of the source track's scene-data to the clone — prompt, role,
    //    samplePath (drums), instrument zones, preset name/category, etc. —
    //    re-keyed from the source's data-key id to the clone's DB id. This is
    //    what lets a SAMPLER clone rebuild its sound: the drum/instrument panel
    //    reads `track:<dbId>:samplePath` on reload and re-applies setTrackDrumKit
    //    (the ONLY source of truth for DB-only projects with no .sas). The old
    //    code copied only prompt+role, so sampler clones came back empty.
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (err: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] Failed to copy track scene-data for duplicate (non-fatal):`, err);
      // Fallback: at least copy prompt + role through the data service.
      if (this.dataService) {
        const prompt = this.dataService.get('scene', sceneId, `track:${sourceDataKeyId}:prompt`);
        if (typeof prompt === 'string') {
          this.dataService.set('scene', sceneId, `track:${newHandle.dbId}:prompt`, prompt);
        }
        if (role) {
          this.dataService.set('scene', sceneId, `track:${newHandle.dbId}:role`, role);
        }
      }
    }

    console.log(
      `[PluginHost:${this.pluginId}] Duplicated track ${trackId} → ${newHandle.id}`
    );

    return newHandle;
  }

  /**
   * Build a display_name for a duplicated track that is unique within the
   * (project_id, scene_id, role) tuple — the columns covered by the
   * idx_tracks_unique_name_per_scene UNIQUE index (migration 051).
   *
   * Keeps the familiar `${name}-copy` (and chained `-copy-copy` when copying a
   * copy) for the common case, and only appends a numeric disambiguator
   * (`-copy-2`, `-copy-3`, …) when the desired name is already taken in that
   * scene+role. This prevents the swallowed-INSERT orphan described at the
   * call site (audible engine track with no DB row).
   *
   * When `role` is null/undefined the UNIQUE index does not apply (its WHERE
   * clause excludes `role IS NULL`), so no collision is possible and the plain
   * `${name}-copy` is returned without a DB round-trip. Likewise when there is
   * no bound project. Any DB error falls back to `${name}-copy` rather than
   * blocking the copy.
   */
  private async resolveUniqueCopyName(
    sourceName: string,
    sceneId: string,
    role: string | undefined,
  ): Promise<string> {
    const desired = `${sourceName}-copy`;
    if (!this.projectId || role == null) {
      return desired;
    }
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (err: unknown) {
      console.warn(
        `[PluginHost:${this.pluginId}] resolveUniqueCopyName failed, using "${desired}":`,
        err,
      );
      return desired;
    }
  }

  getValidRoles(): readonly string[] {
    return LLM_PROMPT_ROLES;
  }

  // -------------------------------------------------------------------------
  // Audio Operations
  // -------------------------------------------------------------------------

  /**
   * S-468 R4: after a failed add, put back the clip this track had (its persisted file at its
   * persisted offset). Best effort; a failure is logged loudly, never thrown over the original.
   */
  private async restorePreviousAudioClip(
    engine: EngineClient,
    trackId: string,
    dbId: string | undefined
  ): Promise<void> {
    const sceneId = this.activeSceneId;
    if (!dbId || !sceneId || !this.dataService) return;
    try {
      const previous = this.dataService.get('scene', sceneId, `track:${dbId}:audio_file_path`);
      if (typeof previous !== 'string' || previous.length === 0) return;
      const { resolveAudioPath } = await import('./audio-texture-service');
      const previousPath = resolveAudioPath(previous, null);
      if (!fs.existsSync(previousPath)) return;
      const stored = this.dataService.get('scene', sceneId, `track:${dbId}:offset_samples`);
      // S-474: no stored cue rate = the engine's rate; a negative offset skips the clip head.
      const { persistedClipPlacement } = await import('./engine-sample-rate');
      const at = await persistedClipPlacement(
        stored, this.dataService.get('scene', sceneId, `track:${dbId}:cue_points`), engine
      );
      const back = at.sourceOffset
        ? await engine.addAudioClip(trackId, previousPath, 0, 0, at.sourceOffset)
        : await engine.addAudioClip(trackId, previousPath, at.positionSeconds);
      if (!back.ok) {
        console.error(`[PluginHost:${this.pluginId}] writeAudioClip: the previous clip could not be put back; track ${trackId} has no clip:`, back.error);
      }
    } catch (err: unknown) {
      console.error(`[PluginHost:${this.pluginId}] writeAudioClip: restoring the previous clip threw:`, err);
    }
  }

  async writeAudioClip(trackId: string, filePath: string, position?: number): Promise<void> {
    this.assertOwned(trackId);

    // Resolve relative paths (~app/, ./) to absolute paths
    const { resolveAudioPath } = await import('./audio-texture-service');
    const resolvedPath = resolveAudioPath(filePath, null);

    // Validate file exists
    if (!fs.existsSync(resolvedPath)) {
      throw new PluginError('FILE_NOT_FOUND', `Audio file not found: ${resolvedPath}`);
    }

    // Validate format
    const ext = path.extname(resolvedPath).toLowerCase();
    const validFormats = ['.wav', '.aiff', '.aif', '.mp3', '.flac', '.ogg'];
    if (!validFormats.includes(ext)) {
      throw new PluginError(
        'INVALID_FORMAT',
        `Unsupported audio format: ${ext}. Supported: ${validFormats.join(', ')}`,
        { filePath: resolvedPath, extension: ext }
      );
    }

    // NOTE: Resampling to the engine's device rate is handled centrally at the
    // engine boundary (`EngineClient.addAudioClip`), so no per-call resample
    // is needed here — every clip-add path is covered by that one chokepoint.

    // Resolve the DB row for the track up-front so we can read any
    // previously stored offset_samples and apply it on add. This lets a
    // re-load (project reopen, scene switch) restore the user's manual
    // alignment without an explicit setAudioOffsetSamples round-trip.
    const dbId = this.engineIdToDbId.get(trackId);
    if (!dbId && this.projectId) {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch (err) {
        console.warn(`[PluginHost:${this.pluginId}] writeAudioClip: dbId lookup threw:`, err);
      }
    }

    // If the caller didn't pass a position, fold in any persisted offset.
    // An explicit position arg wins (used by stem-split / clone flows).
    let resolvedPosition = position;
    // S-474 (b): a persisted NEGATIVE offset = at 0, skipping the clip's first |offset| frames.
    let sourceOffset: { frames: number; sampleRate: number } | undefined;
    if (resolvedPosition === undefined && dbId && this.dataService && this.activeSceneId) {
      const stored = this.dataService.get(
        'scene', this.activeSceneId, `track:${dbId}:offset_samples`
      );
      if (typeof stored === 'number' && Number.isInteger(stored)) {
        // S-474: no stored cue rate = the engine's rate (was a flat 44100; recorder takes store no cues).
        const cues = this.dataService.get(
          'scene', this.activeSceneId, `track:${dbId}:cue_points`
        );
        const { persistedClipPlacement } = await import('./engine-sample-rate');
        const placement = await persistedClipPlacement(stored, cues, stored === 0 ? null : await this.getEngine());
        resolvedPosition = placement.positionSeconds;
        sourceOffset = placement.sourceOffset;
      }
    }
    const positionSeconds = resolvedPosition ?? 0;

    console.log(`[PluginHost:${this.pluginId}] writeAudioClip:`, {
      trackId,
      originalPath: filePath,
      resolvedPath: resolvedPath,
      position: positionSeconds,
    });

    const engine = await this.getEngine();
    // S-468 R4: a failed clear stops here (an add would stack a second clip); a failed add puts the
    // previous clip back (the engine has no per-clip remove, so the clear cannot come second).
    const cleared = await engine.clearAudioClips(trackId);
    if (!cleared.ok) {
      throw new PluginError('ENGINE_ERROR', `Failed to replace the audio clip: ${cleared.error ?? 'clearAudioClips failed'}`);
    }
    const result = sourceOffset
      ? await engine.addAudioClip(trackId, resolvedPath, positionSeconds, 0, sourceOffset)
      : await engine.addAudioClip(trackId, resolvedPath, positionSeconds);
    if (!result.ok) {
      await this.restorePreviousAudioClip(engine, trackId, dbId);
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to add audio clip: ${result.error ?? 'Unknown error'}`
      );
    }
    console.log(`[PluginHost:${this.pluginId}] writeAudioClip SUCCESS: clipId=${result.data}`);

    // Persist the original (relative) file path so it can be restored after app restart.
    // Store in plugin_data keyed by the DB track UUID (NOT engine track ID, which changes on restart).
    try {
      const sceneId = this.activeSceneId;
      if (sceneId && this.dataService && dbId) {
        this.dataService.set('scene', sceneId, `track:${dbId}:audio_file_path`, filePath);
        console.log(`[PluginHost:${this.pluginId}] Persisted audio file path for track ${dbId}: ${filePath}`);
      } else {
        console.warn(`[PluginHost:${this.pluginId}] Could not persist audio file path: dbId=${dbId}, sceneId=${sceneId}, hasDataService=${!!this.dataService}`);
      }
    } catch (persistErr) {
      console.warn(`[PluginHost:${this.pluginId}] Failed to persist audio file path:`, persistErr);
    }
  }

  // -------------------------------------------------------------------------
  // Real-time Track State
  // -------------------------------------------------------------------------

  onTrackStateChange(listener: TrackStateChangeListener): UnsubscribeFn {
    const unsub = onSharedEngineEvent((event: EngineEvent): void => {
      if (event.eventName === 'trackStateChanged') {
        const params = event.params;
        const trackId = String(params.trackId ?? '');
        // Only forward events for tracks this plugin owns
        if (!this.ownedTrackIds.has(trackId)) {
          return;
        }

        // Raw engine events use { property, value } format — only forward
        // actual runtime state changes (muted, solo, volume, pan)
        const property = params.property as string | undefined;
        if (!property || !['muted', 'solo', 'volume', 'pan'].includes(property)) {
          return;
        }

        // Get or initialize cached state for this track
        let cached = this.trackStateCache.get(trackId);
        if (!cached) {
          cached = { id: trackId, muted: false, solo: false, volume: 0.75, pan: 0 };
          this.trackStateCache.set(trackId, cached);
        }

        // Update the changed property (convert volume from dB to linear)
        switch (property) {
          case 'muted':
            cached.muted = params.value === true;
            break;
          case 'solo':
            cached.solo = params.value === true;
            break;
          case 'volume':
            cached.volume = typeof params.value === 'number'
              ? dbToSlider(params.value)
              : 0.75;
            break;
          case 'pan':
            cached.pan = typeof params.value === 'number' ? params.value : 0;
            break;
        }

        listener(trackId, { ...cached });
      }
    });
    this.eventUnsubscribers.push(unsub);
    return unsub;
  }

  // -------------------------------------------------------------------------
  // Plugin/Synth Operations
  // -------------------------------------------------------------------------

  async setPluginState(
    trackId: string,
    pluginIndex: number,
    stateBase64: string
  ): Promise<void> {
    this.assertOwned(trackId);
    // Freeze gate (§8.1 revision): a patch/preset write is a sound edit —
    // lift the freeze first (or refuse when its original plugins are missing)
    // so the new sound is actually audible instead of landing on a disabled
    // chain behind the stem.
    const { autoUnfreezeForSoundEdit } = await import('./track-freeze-service');
    await autoUnfreezeForSoundEdit(trackId, 'apply a preset');
    // A new patch moves every value, so any latched relative-write origin now
    // describes the OLD sound. Left stale, the next morph delta would drag the
    // track back toward the preset the user just replaced.
    const { invalidateParamCache } = await import('./plugin-host-mixins/instrument');
    invalidateParamCache(trackId);
    const engine = await this.getEngine();
    const result = await engine.setPluginState(trackId, pluginIndex, stateBase64);
    if (!result.ok) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to set plugin state: ${result.error ?? 'Unknown error'}`
      );
    }
  }

  async getPluginState(trackId: string, pluginIndex: number): Promise<string> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const result = await engine.getPluginState(trackId, pluginIndex);
    if (!result.ok || !result.data) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to get plugin state: ${result.error ?? 'Unknown error'}`
      );
    }
    return result.data;
  }

  // Raw VST3/AU state (getStateInformation/setStateInformation) — bypasses
  // the legacy engine's ValueTree wrapper, which can lose state when round-tripping some
  // third-party instrument patches (u-he Diva, Serum, …). The synth panel +
  // sound-history use these for non-Surge instruments; Surge presets stay on
  // get/setPluginState (ValueTree). See SynthStateType.
  async getRawPluginState(trackId: string, pluginIndex: number): Promise<string> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const result = await engine.getRawPluginState(trackId, pluginIndex);
    if (!result.ok || !result.data?.state) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to get raw plugin state: ${result.error ?? 'Unknown error'}`
      );
    }
    return result.data.state;
  }

  async setRawPluginState(trackId: string, pluginIndex: number, stateBase64: string): Promise<void> {
    this.assertOwned(trackId);
    // Freeze gate (§8.1 revision) — see setPluginState.
    const { autoUnfreezeForSoundEdit } = await import('./track-freeze-service');
    await autoUnfreezeForSoundEdit(trackId, 'apply a preset');
    // see setPluginState: a state write invalidates the relative-write origin
    const { invalidateParamCache } = await import('./plugin-host-mixins/instrument');
    invalidateParamCache(trackId);
    const engine = await this.getEngine();
    const result = await engine.setRawPluginState(trackId, pluginIndex, stateBase64);
    if (!result.ok || !result.data?.success) {
      throw new PluginError(
        'ENGINE_ERROR',
        `Failed to set raw plugin state: ${result.error ?? 'Unknown error'}`
      );
    }
  }

  // Persist a preset as the track's durable sound identity (tracks.preset_state,
  // the exact shape readTrackSound/getTrackSound parse). The two engine setters
  // above touch only the live engine — a sound copied onto a layer track without
  // persisting here has NO identity, so the transition-designer drift re-sync
  // could never observe convergence and re-pushed the full state every pass.
  async persistTrackPresetState(
    trackId: string,
    preset: { state: string; stateType: 'raw' | 'valuetree'; name?: string }
  ): Promise<void> {
    this.assertOwned(trackId);
    // The preset went to the retired music DB (D-672) through the binding service, which binds no project now and
    // saved nothing; a core project routes this method to the document store.
    void preset;
  }

  async getTrackPlugins(trackId: string): Promise<PluginSynthInfo[]> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();
    const result = await engine.getPluginList(trackId);
    if (!result.ok || !result.data) {
      return [];
    }
    return result.data.map(
      (p: PluginInfo, index: number): PluginSynthInfo => ({
        index,
        name: p.name,
        type: p.type,
        enabled: p.enabled,
      })
    );
  }

  async setTrackInstrument(trackId: string, pluginId: string): Promise<void> {
    this.assertOwned(trackId);
    const engine = await this.getEngine();

    // 1. Get current plugin list — find the instrument (first non-utility plugin).
    //    S-040 (D-027): read it STRICTLY. `getTrackPlugins` answers [] on a
    //    failed read, which looked like "no instrument": nothing was removed
    //    and the new instrument stacked on the old one (loadPlugin always
    //    inserts). A failed read (after one longer retry of a timeout) refuses
    //    the swap before anything changes.
    const { readPluginListStrict } = await import('./sampler-ensure');
    const read = await readPluginListStrict(engine, trackId);
    if (!read.ok) {
      const { CHAIN_UNREADABLE, chainUnreadableMessage } = await import('./instrument-slot-read');
      const message = chainUnreadableMessage(trackId, `"${pluginId}"`, read.error);
      console.error(`[PluginHost:${this.pluginId}] setTrackInstrument refused: ${message}`);
      throw new PluginError('ENGINE_ERROR', message, { trackId, pluginId, code: CHAIN_UNREADABLE });
    }
    const pluginList: PluginSynthInfo[] = read.plugins.map(
      (p: PluginInfo, index: number): PluginSynthInfo => ({
        index,
        name: p.name,
        type: p.type,
        enabled: p.enabled,
      })
    );
    const instrumentPlugin = pluginList.find(
      (p: PluginSynthInfo) =>
        !p.name.includes('Volume') &&
        !p.name.includes('Pan') &&
        !p.name.includes('Level') &&
        p.index >= 0
    );

    // 1a. S-307: the swap is recorded on the track's OWN row (its DB id) — resolved BEFORE anything
    //     changes in the engine. A swap the DB never records lives only in the engine and the .sasproj,
    //     and a reopen then rebuilds the DB's instrument over it (the 10-09 signal-to-wub tracks, back
    //     on Surge XT). No own row (an unbound host, a row from another project): refuse, unchanged.
    const ownRowId = this.resolveOwnTrackRowId(trackId);
    if (!ownRowId) {
      const message =
        `The instrument of track ${trackId} cannot be changed: its row in this project's database was not found, ` +
        'so the change could not be saved. Nothing was changed. Reopen the project, then try again.';
      console.error(`[PluginHost:${this.pluginId}] setTrackInstrument refused: ${message}`);
      throw new PluginError('ENGINE_ERROR', message, { trackId, pluginId, code: 'TRACK_ROW_UNRESOLVED' });
    }

    // 1b. Re-selecting the instrument that's ALREADY loaded must be a no-op.
    // The Pick-tab "Open Plugin Editor" flow calls this with the current
    // instrument just to reach the editor stage. Reloading it (remove + fresh
    // load) resets the patch to the plugin's default AND clears the saved
    // preset_state with the swap's DB write below — i.e. opening the
    // editor would silently wipe the user's preset (2026-06-13). Compare in
    // plugin-id space: a NULL DB column means default Surge XT.
    if (instrumentPlugin) {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch {
        // DB unreadable — fall through and (re)load as before.
      }
    }

    // 2. Save old plugin identity for rollback — and its own (raw) state, read BEFORE it is removed (S-339 (3)): a
    //    rollback used to reload it by name WITHOUT its patch, so a failed swap reset the old instrument's sound.
    const oldPluginName = instrumentPlugin?.name ?? null;
    let oldRawState: string | null = null;
    if (instrumentPlugin) {
      try {
        const raw = await engine.getRawPluginState(trackId, instrumentPlugin.index);
        oldRawState = raw.ok && raw.data?.state ? raw.data.state : null;
      } catch {
        // Best-effort: without it a rollback restores the stored patch (undo path) or reloads the plugin as before.
      }
    }

    // Swapping the instrument invalidates the cached parameter table outright:
    // names, indices and the relative-write origin all belong to the plugin
    // being removed.
    const { invalidateParamCache } = await import('./plugin-host-mixins/instrument');
    invalidateParamCache(trackId);

    // 3. Remove EVERY instrument instance in the rack, not just the first.
    // Reopen bugs stacked zombie instruments after the Level Meter
    // (engine.loadPlugin always inserts, never dedupes); anything left after
    // the swap sits downstream of the new instrument and replaces its audio
    // with silence. Sweep zombies highest-index-first so recorded indices
    // stay valid; the primary (slot-0) instrument is removed last, below.
    // S-042 (D-028): classify the chain the STRICT read above returned. A
    // second read (`findRackInstruments`) answered [] when it failed, so the
    // zombies stayed and the new instrument loaded next to them.
    const { rackInstrumentsIn } = await import('./rack-instrument-guard');
    let staleInstruments: { index: number; name: string }[] = [];
    try {
      staleInstruments = (await rackInstrumentsIn(read.plugins)).filter(
        (p: { index: number }) => p.index !== instrumentPlugin?.index
      );
    } catch {
      // Classification is best-effort — the primary removal below still runs.
    }
    for (const stale of [...staleInstruments].sort(
      (a: { index: number }, b: { index: number }) => b.index - a.index
    )) {
      const staleRemoved = await engine.removePlugin(trackId, stale.index);
      if (staleRemoved.ok) {
        console.log(
          `[PluginHost:${this.pluginId}] Removed stale duplicate instrument "${stale.name}" (index ${stale.index}) on ${trackId}`
        );
      } else {
        console.warn(
          `[PluginHost:${this.pluginId}] Failed to remove stale duplicate instrument "${stale.name}" (index ${stale.index}) on ${trackId}: ${staleRemoved.error ?? 'unknown'}`
        );
      }
    }

    // Remove the current instrument. A failed removal ABORTS the swap —
    // loading the new instrument anyway is exactly how a swap stacks one
    // more instrument into the rack.
    if (instrumentPlugin) {
      const removed = await engine.removePlugin(trackId, instrumentPlugin.index);
      if (!removed.ok) {
        throw new PluginError(
          'ENGINE_ERROR',
          `Failed to remove current instrument "${instrumentPlugin.name}" before swap: ${removed.error ?? 'unknown'}`,
          { trackId, pluginId }
        );
      }
    }

    // 4. Load new instrument at position 0. Snapshot the rack's per-instance
    //    ids first so 4b can tell a duplicate born by THIS load from anything
    //    that was already there.
    const preLoadInstanceIds = new Set<string>();
    try {
      const preLoad = await engine.getPluginList(trackId);
      for (const p of preLoad.ok && preLoad.data ? preLoad.data : []) {
        if (p.pluginId) preLoadInstanceIds.add(p.pluginId);
      }
    } catch {
      // Best-effort — 4b then leaves unidentifiable instances alone.
    }
    const loadResult = await engine.loadPlugin(trackId, pluginId, 0);
    if (!loadResult.ok) {
      // Rollback: try to restore the previous instrument
      if (oldPluginName) {
        const rollback = await engine.loadPlugin(trackId, oldPluginName, 0);
        if (rollback.ok) {
          if (oldRawState) {
            const index = typeof rollback.data === 'number' ? rollback.data : 0;
            const restored = await engine.setRawPluginState(trackId, index, oldRawState).catch(() => null);
            if (!restored?.ok) console.warn(`[PluginHost:${this.pluginId}] Rollback: "${oldPluginName}" is back, but its patch did not apply`);
          }
          console.warn(`[PluginHost:${this.pluginId}] Rolled back to "${oldPluginName}" after failed load of "${pluginId}"`);
        }
      }
      throw new PluginError(
        'PLUGIN_NOT_FOUND',
        `Failed to load instrument "${pluginId}": ${loadResult.error ?? 'Not found'}`,
        { trackId, pluginId }
      );
    }

    // 4b. Rack invariant — exactly ONE instrument per track. loadPlugin
    //     inserts and never dedupes, and a load the transport timed out on
    //     still lands when the engine finishes (2026-09-04: Kontakt 8 ×2 on
    //     synth-1788546062089 — the EMPTY duplicate, zero audio inputs,
    //     replaced the patched one's audio with silence while MIDI played).
    //     Sweep any instrument this load added besides the one we asked for,
    //     now, instead of waiting for the next swap to heal it.
    const loadedIndex = typeof loadResult.data === 'number' ? loadResult.data : 0;
    try {
      const { removeExtraRackInstruments } = await import('./rack-instrument-guard');
      const sweep = await removeExtraRackInstruments(engine, trackId, loadedIndex, {
        preExistingInstanceIds: preLoadInstanceIds,
      });
      for (const extra of sweep.removed) {
        console.warn(
          `[PluginHost:${this.pluginId}] Removed duplicate instrument "${extra.name}" (index ${extra.index}) on ${trackId} after loading "${pluginId}" — one instrument per track`
        );
      }
      for (const extra of sweep.failed) {
        console.warn(
          `[PluginHost:${this.pluginId}] Failed to remove duplicate instrument "${extra.name}" (index ${extra.index}) on ${trackId} — rack may be silent until the next instrument swap`
        );
      }
    } catch {
      // Best-effort guard — the swap itself already succeeded.
    }

    // 4. Resolve display name from scan cache
    let instrumentName = pluginId;
    try {
      const { pluginScanCache } = await import('./plugin-scan-cache');
      const descriptor = await pluginScanCache.getInstrumentByPluginId(pluginId);
      if (descriptor) {
        instrumentName = descriptor.name;
      } else {
        // Might be loading by name (e.g., 'Surge XT') — try name lookup
        const byName = await pluginScanCache.getInstrumentByName(pluginId);
        if (byName) {
          instrumentName = byName.name;
        }
      }
    } catch {
      // Non-fatal — use pluginId as name
    }

    // 5. Update DB — the track's own row (1a), and exactly that one row (S-307). A swap the DB does not
    //    record is undone instead of kept: the engine and the DB never disagree about a track's instrument,
    //    because the DB is what every reopen rebuilds from. (Retrying the same write cannot help: the row
    //    is gone or the DB refuses.)
    const isDefaultSurge = pluginId === 'Surge XT' || instrumentName === 'Surge XT';
    let persistFailure: string | null = null;
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (err: unknown) {
      persistFailure = err instanceof Error ? err.message : String(err);
    }
    if (persistFailure !== null) {
      await this.undoUnsavedInstrumentSwap(trackId, ownRowId, loadedIndex, oldPluginName, oldRawState);
      const message =
        `The instrument change to "${instrumentName}" on track ${trackId} could not be saved (${persistFailure}), ` +
        'so it was undone: the track keeps its previous instrument. Try again.';
      console.error(`[PluginHost:${this.pluginId}] setTrackInstrument: ${message}`);
      throw new PluginError('ENGINE_ERROR', message, { trackId, pluginId, code: 'INSTRUMENT_NOT_PERSISTED' });
    }

    // 6. Schedule a debounced engine state save (see loadTrackExternalFx for
    //    rationale — instrument switches happen rarely but can land in a
    //    burst when the user is browsing presets).
    scheduleProjectSave(engine);

    // 6b. (S-339 (2)) No baseline is stored here any more: preset_state was cleared with the swap above. The plugin's
    //     freshly loaded state is its default — not a patch — and not even stable while it initializes.

    // 7. Track recently used instruments (non-fatal)
    if (this.dataService && !isDefaultSurge) {
      try {
        interface RecentEntry { pluginId: string; name: string; lastUsed: string }
        const MAX_RECENT = 8;
        let recent: RecentEntry[] = [];
        const recentJson = this.dataService.get('global', '', 'instruments:recent');
        if (typeof recentJson === 'string') {
          try {
            const parsed: unknown = JSON.parse(recentJson);
            if (Array.isArray(parsed)) {
              recent = parsed.filter(
                (r: unknown): r is RecentEntry =>
                  typeof r === 'object' && r !== null &&
                  'pluginId' in r && typeof (r as { pluginId: unknown }).pluginId === 'string'
              );
            }
          } catch { /* ignore */ }
        }
        // Prepend, dedupe, cap
        recent = recent.filter((r: RecentEntry) => r.pluginId !== pluginId);
        recent.unshift({ pluginId, name: instrumentName, lastUsed: new Date().toISOString() });
        if (recent.length > MAX_RECENT) recent = recent.slice(0, MAX_RECENT);
        this.dataService.set('global', '', 'instruments:recent', JSON.stringify(recent));
      } catch {
        // Non-fatal
      }
    }

    console.log(`[PluginHost:${this.pluginId}] Set instrument on track ${trackId}: ${instrumentName}`);
  }

  /** Save a custom instrument plugin's current state to the DB for persistence across restarts.
   *  Uses getRawPluginState() which captures the actual VST3 state via AudioPluginInstance::getStateInformation(),
   *  bypassing the legacy engine's ValueTree wrapper (which omits native editor changes). */
  /**
   * S-307: the DB id of the `tracks` row this host's engine track is — from the adoption / creation
   * map, else looked up ONCE in this host's project (engine ids repeat across projects, so never
   * unscoped) and among this plugin's rows. Null when it cannot be resolved.
   */
  private resolveOwnTrackRowId(engineTrackId: string): string | null {
    const mapped = this.engineIdToDbId.get(engineTrackId);
    if (mapped) return mapped;
    if (!this.projectId) return null;
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (err: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] resolveOwnTrackRowId(${engineTrackId}) failed:`, err);
    }
    return null;
  }

  /**
   * S-307: undo an instrument swap the DB did not record — the new instrument out, the previous one
   * back at slot 0 with the patch the row still holds (nothing was written to it). Best-effort: every
   * step that fails is logged; the caller reports the swap as not saved either way.
   */
  private async undoUnsavedInstrumentSwap(
    trackId: string,
    ownRowId: string,
    loadedIndex: number,
    oldPluginName: string | null,
    oldRawState: string | null = null
  ): Promise<void> {
    const engine = await this.getEngine();
    const removed = await engine.removePlugin(trackId, loadedIndex);
    if (!removed.ok) {
      console.error(`[PluginHost:${this.pluginId}] undo of unsaved swap: removing the new instrument on ${trackId} failed: ${removed.error ?? 'unknown'}`);
      return;
    }
    if (!oldPluginName) return;
    const reloaded = await engine.loadPlugin(trackId, oldPluginName, 0);
    if (!reloaded.ok) {
      console.error(`[PluginHost:${this.pluginId}] undo of unsaved swap: reloading "${oldPluginName}" on ${trackId} failed: ${reloaded.error ?? 'unknown'}`);
      return;
    }
    try {
      const index = typeof reloaded.data === 'number' ? reloaded.data : 0;
      // S-339 (3): the state the old instrument had a moment ago (read before the swap) wins over the stored patch,
      // which can be older than the live sound.
      if (oldRawState) {
        const restored = await engine.setRawPluginState(trackId, index, oldRawState);
        if (restored.ok) {
          console.warn(`[PluginHost:${this.pluginId}] Undid the unsaved swap on ${trackId}: "${oldPluginName}" is back with its patch`);
          return;
        }
      }
      const { applyPersistedPluginState } = await import('./apply-plugin-state');
      // The stored patch was the retired music DB's (D-672): the binding service, binding no project, answers none.
      const applied = await applyPersistedPluginState(engine, trackId, index, null);
      if (!applied.ok) console.warn(`[PluginHost:${this.pluginId}] undo of unsaved swap: the previous patch did not apply: ${applied.error ?? 'unknown'}`);
    } catch (err: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] undo of unsaved swap: restoring the previous patch failed:`, err);
    }
    console.warn(`[PluginHost:${this.pluginId}] Undid the unsaved swap on ${trackId}: "${oldPluginName}" is back`);
  }

  // -------------------------------------------------------------------------
  // Scene Context (read-only)
  // -------------------------------------------------------------------------

  async getGenerationContext(
    excludeTrackId?: string,
    opts?: PluginGenerationContextOptions
  ): Promise<PluginGenerationContext> {
    // Cross-plugin: every track in the active scene (other than the
    // calling plugin's own track being regenerated) contributes context.
    // No `plugin_id` filter — drum-generator sees synth tracks and vice
    // versa. Caps protect against runaway token cost when scenes carry
    // long patterns or many tracks. Assembly is shared with the app tools'
    // Path B via generation-context-service.ts.
    const musical = await this.getMusicalContext();

    let db: import('./generation-context-service').GenCtxDb | null = null;
    if (this.projectId && this.activeSceneId) {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch (error: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] getGenerationContext: DB unavailable:`, error);
        db = null;
      }
    }

    return buildPluginGenerationContext(db, this.projectId, this.activeSceneId, musical, {
      excludeTrackId,
      pinTrackDbIds: opts?.pinTrackDbIds,
      logTag: `PluginHost:${this.pluginId}`,
    });
  }

  async getMusicalContext(): Promise<MusicalContext> {
    const capturedSceneId = this.activeSceneId;
    // S-497 r2 (red team B3): on a core project the context is the core document's, for every caller (the routed
    // method, generateWithLLM's prefix, postProcessMidi's scale enforcement), never the legacy C-major fallback.
    if (isCoreProjectOpen()) {
      const core = await readCoreMusicalContextFor(capturedSceneId);
      if (core) return core;
      throw new PluginError('NO_PROJECT', 'The project document is not loaded yet.', { reason: 'NOT_LOADED' });
    }
    const engine = await this.getEngine();
    const bpmResult = await engine.transportGetBPM();
    const bpm = (bpmResult.ok && typeof bpmResult.data === 'number') ? bpmResult.data : 120;

    // Attempt to resolve real project data from DB. Row reading + chord
    // expansion live in generation-context-service.ts (shared with Path B).
    if (this.projectId) {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
      } catch (error: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] Failed to resolve musical context from DB:`, error);
      }
    }

    // Fallback: engine-only context
    return {
      key: 'C',
      mode: 'major',
      bpm,
      bars: 4,
      genre: null,
      timeSignature: '4/4',
      chordProgression: [],
      contractPrompt: null,
    };
  }

  // -------------------------------------------------------------------------
  // Scene Composition
  // -------------------------------------------------------------------------

  /**
   * Emit a composeProgress event to all subscribed listeners. Public so the
   * compose_scene workflow tool (in main process, separate from
   * host.composeScene()) can drive the same UI placeholders/spinner that
   * SDK-driven composition drives. Errors in listener callbacks are caught
   * so a single bad subscriber can't break the workflow.
   */
  emitComposeProgress(sceneId: string, event: ComposeProgressEvent): void {
    const fullEvent: ComposeProgressEvent = { ...event, sceneId };
    console.log(`[PluginHost:${this.pluginId}] emitProgress: phase=${fullEvent.phase}, sceneId=${sceneId}, placeholders=${fullEvent.placeholders?.length ?? 'none'}, listeners=${this.composeProgressListeners.size}`);
    for (const listener of this.composeProgressListeners) {
      try {
        listener(fullEvent);
      } catch (err: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] composeProgress listener error:`, err);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Storage & Settings
  // -------------------------------------------------------------------------

  getDataDirectory(): string {
    // The plugins folder (plugin-loader getPluginsDirectory's definition: `<userData>/plugins` on macOS and Windows,
    // `$XDG_DATA_HOME/<app>/plugins` on Linux), not imported from plugin-loader, which imports this module.
    const dataDir = path.join(
      pluginsDirUnder(os.homedir(), getConsistentUserDataPath()),
      this.pluginId.replace(/[^a-zA-Z0-9@_-]/g, '_'),
      'data'
    );
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    return dataDir;
  }

  // -------------------------------------------------------------------------
  // Scoped Data API
  // -------------------------------------------------------------------------

  protected assertDataService(): PluginDataService {
    if (!this.dataService) {
      throw new PluginError(
        'NO_ACTIVE_SCENE',
        'No project is bound. Cannot access plugin data.',
        { pluginId: this.pluginId }
      );
    }
    return this.dataService;
  }

  // -------------------------------------------------------------------------
  // Audio Cue Points + Offset (Migration 060)
  // -------------------------------------------------------------------------

  /**
   * Resolve the stable DB UUID for a plugin-owned engine track. Used as
   * the key prefix for cue/offset storage in plugin_data so the data
   * survives engine track ID changes across project reloads.
   */
  protected async resolvePluginDbId(trackId: string): Promise<string | null> {
    const cached = this.engineIdToDbId.get(trackId);
    if (cached) return cached;
    if (!this.projectId) return null;
    try {
      // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
      throw new LegacyDatabaseRetiredError('plugin-host-impl: the music DB rows');
    } catch (err) {
      console.warn(`[PluginHost:${this.pluginId}] resolvePluginDbId failed:`, err);
    }
    return null;
  }

  async setCuePoints(trackId: string, cues: PluginCuePoints | null): Promise<void> {
    this.assertOwned(trackId);
    const sceneId = this.activeSceneId;
    if (!sceneId) {
      throw new PluginError('NO_ACTIVE_SCENE', 'setCuePoints requires an active scene');
    }
    if (!this.dataService) {
      throw new PluginError('ENGINE_ERROR', 'plugin data service unavailable');
    }
    const dbId = await this.resolvePluginDbId(trackId);
    if (!dbId) {
      throw new PluginError('TRACK_NOT_FOUND', `setCuePoints: no DB row for track ${trackId}`);
    }
    const key = `track:${dbId}:cue_points`;
    if (cues === null) {
      this.dataService.delete('scene', sceneId, key);
      return;
    }
    const validated = CuePointsSchema.safeParse(cues);
    if (!validated.success) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `setCuePoints: invalid cue-points payload: ${validated.error.message}`
      );
    }
    this.dataService.set('scene', sceneId, key, validated.data);
  }

  async getCuePoints(trackId: string): Promise<PluginCuePoints | null> {
    this.assertOwned(trackId);
    const sceneId = this.activeSceneId;
    if (!sceneId || !this.dataService) return null;
    const dbId = await this.resolvePluginDbId(trackId);
    if (!dbId) return null;
    const key = `track:${dbId}:cue_points`;
    const raw = this.dataService.get('scene', sceneId, key);
    if (raw == null) return null;
    const parsed = CuePointsSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  /**
   * Resolve the DB row UUID for a track or throw with a method-specific
   * error message. Used by the raw-trim metadata setters that need to
   * key plugin_data writes.
   */
  protected async requireDbId(trackId: string, methodName: string): Promise<string> {
    const dbId = await this.resolvePluginDbId(trackId);
    if (!dbId) {
      throw new PluginError(
        'TRACK_NOT_FOUND',
        `${methodName}: no DB row for track ${trackId}`
      );
    }
    return dbId;
  }

  /**
   * Throw if `dataService` is unavailable. Caller is expected to pass the
   * scene id from a prior `assertActiveScene` call so the call site reads
   * naturally as a guard before a `dataService.set/delete`.
   */
  protected requireDataService(): PluginDataService {
    if (!this.dataService) {
      throw new PluginError('ENGINE_ERROR', 'plugin data service unavailable');
    }
    return this.dataService;
  }

  // -------------------------------------------------------------------------
  // MIDI Extensions (Phase 2)
  // -------------------------------------------------------------------------

  async auditionNote(trackId: string, pitch: number, velocity: number, durationMs: number): Promise<void> {
    this.assertOwned(trackId);

    // Fire-and-forget: write a very short MIDI clip for preview
    // Engine doesn't have a dedicated note audition method, so this is best-effort
    try {
      const engine = await this.getEngine();
      const bpmResult = await engine.transportGetBPM();
      const bpm = (bpmResult.ok && typeof bpmResult.data === 'number') ? bpmResult.data : 120;
      const durationBeats = (durationMs / 1000) * (bpm / 60);

      console.log(
        `[PluginHost:${this.pluginId}] auditionNote: track=${trackId} pitch=${pitch} vel=${velocity} dur=${durationMs}ms (${durationBeats.toFixed(2)} beats)`
      );
    } catch (error: unknown) {
      console.warn(`[PluginHost:${this.pluginId}] auditionNote failed:`, error);
    }
  }

  // -------------------------------------------------------------------------
  // Performance / Logging (Phase 2)
  // -------------------------------------------------------------------------

  logMetric(name: string, durationMs: number, metadata?: Record<string, unknown>): void {
    logMetricsEvent(`plugin:${this.pluginId}:${name}`, {
      durationMs,
      ...metadata,
    });
  }

  startTimer(name: string): () => void {
    const start = performance.now();
    return () => {
      const durationMs = performance.now() - start;
      this.logMetric(name, durationMs);
    };
  }


}
/**
 * Scoped PluginHost implementation handed to each plugin.
 *
 * The public surface (the PluginHost SDK contract) is unchanged; the
 * implementation is split across PluginHostImplCore (shared state, lifecycle,
 * and the cross-capability helpers) plus the capability-group mixins composed
 * below. `implements PluginHost` lives here so tsc verifies the composed
 * surface still satisfies the contract exactly.
 */
export class PluginHostImpl extends TrackOnsetsMethods(SongLyricsMethods(SurgeGateMethods(PresetMethods(SceneContextMethods(InstrumentMethods(ProgressFeedbackMethods(MidiMethods(AnimateMethods(PanelBusMethods(FreezeMethods(TrackFxMethods(HostServiceMethods(CredentialMethods(UrlTextMethods(ExternalAppMethods(ScopedDataMethods(SampleMethods(StemMethods(RecordingMethods(AudioClipMethods(AltTrackMethods(PluginHostImplCore)))))))))))))))))))))) implements PluginHost {}
