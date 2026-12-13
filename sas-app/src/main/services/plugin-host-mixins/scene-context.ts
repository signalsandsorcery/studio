import { PluginError, type PluginSceneInfo, type ComposeSceneOptions, type ComposeSceneResult, type ComposeProgressListener, type TransportEventListener, type DeckBoundaryListener, type SceneChangeListener, type UnsubscribeFn, type TransportEvent, type DeckBoundaryEvent, type ComposeProgressEvent, type ImportCandidateScene, type ListImportableTracksOptions, type TrackSoundSnapshot, type SceneFamilyTrack, type SceneTrackSummary, type SceneAudioTrackSummary, type ArrangementOutline } from '../../../shared/types/plugin-sdk.types';
import type { SceneInfo } from '../../../audio-engine/bridge-interface';
import { onSharedEngineEvent } from '../../../audio-engine/engine-client';
import type { EngineEvent } from '../../../audio-engine/engine-client';
import type { PluginHostImplCore } from '../plugin-host-impl';
import type DatabaseType from 'better-sqlite3';
import {
  familyFromProvenanceAndRole,
  type LayerFamilyTag,
} from '../../../music-engine/services/layer-family-resolver';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

export interface ImportCandidateRow {
  id: string;
  engine_track_id: string | null;
  display_name: string;
  role: string | null;
  plugin_id: string | null;
  layer_family: LayerFamilyTag | null;
  content_type: string | null;
  /** Generation prompt, when the track was AI-generated (sample/audio: null). */
  prompt: string | null;
}

/**
 * Load the candidate track rows for `family` in one scene, project-scoped.
 * For MIDI panels, further narrow by the calling plugin: the drum panel offers
 * only neutral (drum/perc) tracks; synth/instrument panels offer only harmonic
 * ones. Loops/stems map to the sample_tracks / audio_tracks tables.
 *
 * Exported (Phase T) so the Transition Designer service reuses the SAME
 * family + panel-ownership narrowing for its from/to pairing pools — the
 * agent's `transition_add_crossfade` sees exactly what the panel picker sees.
 */
export function loadImportCandidateRows(
  db: DatabaseType.Database,
  dbSceneId: string,
  projectId: string,
  family: 'midi' | 'audio' | 'sample',
  pluginId: string,
): ImportCandidateRow[] {
  if (family === 'sample') {
    const rows = db
      .prepare(`SELECT id, engine_track_id, display_name FROM sample_tracks WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'`)
      .all(dbSceneId, projectId) as Array<{ id: string; engine_track_id: string | null; display_name: string }>;
    return rows.map((r) => ({ ...r, role: null, plugin_id: '@signalsandsorcery/loops', layer_family: 'neutral', content_type: 'sample', prompt: null }));
  }
  if (family === 'audio') {
    const rows = db
      .prepare(`SELECT id, engine_track_id, display_name FROM audio_tracks WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'`)
      .all(dbSceneId, projectId) as Array<{ id: string; engine_track_id: string | null; display_name: string }>;
    return rows.map((r) => ({ ...r, role: null, plugin_id: '@signalsandsorcery/stems', layer_family: null, content_type: 'audio', prompt: null }));
  }
  const rows = db
    .prepare(`SELECT id, engine_track_id, display_name, role, plugin_id, layer_family, content_type, prompt FROM tracks WHERE scene_id = ? AND project_id = ? AND binding_status != 'deleted'`)
    .all(dbSceneId, projectId) as ImportCandidateRow[];
  return rows.filter((r) => {
    // Exact panel ownership: a panel imports only tracks of its OWN type
    // (the drum panel sees drum tracks, synth sees synth, instrument sees
    // instrument — synth and instrument are NOT interchangeable).
    if (r.plugin_id) return r.plugin_id === pluginId;
    // Legacy/unowned tracks have no plugin_id — route by harmonicity to the
    // canonical panel for that family (drums = neutral, synths = harmonic).
    const fam = r.layer_family ?? familyFromProvenanceAndRole(null, r.role, null) ?? 'harmonic';
    if (pluginId === '@signalsandsorcery/drum-generator') return fam === 'neutral';
    if (pluginId === '@signalsandsorcery/synth-generator') return fam === 'harmonic';
    return false; // instrument panel shows only tracks it explicitly owns
  });
}

/**
 * Active-scene MIDI tracks owned by OTHER panels — the cross-panel "re-sound"
 * source (drawer "Import Track" → "This scene — other panels"). Same scene ⇒
 * key/bars/tempo all match, so the gate is only harmonic↔neutral compatibility,
 * applied by the caller. Excludes the calling panel's own tracks (already shown)
 * and unclaimed (null-plugin) rows (ownership is ambiguous until adoption).
 */
export function loadSameSceneCrossPanelRows(
  db: DatabaseType.Database,
  activeDbSceneId: string,
  projectId: string,
  pluginId: string,
): ImportCandidateRow[] {
  return db
    .prepare(
      `SELECT id, engine_track_id, display_name, role, plugin_id, layer_family, content_type
       FROM tracks
       WHERE scene_id = ? AND project_id = ? AND plugin_id IS NOT NULL AND plugin_id != ?
         AND binding_status != 'deleted'`,
    )
    .all(activeDbSceneId, projectId, pluginId) as ImportCandidateRow[];
}

/**
 * Coarse harmonic/neutral family of a track's OWNING panel. Plugin id is the
 * authority (drum ⇒ neutral, synth/instrument ⇒ harmonic); fall back to the
 * persisted layer_family / role inference for legacy rows.
 */
export function panelFamily(
  pluginId: string | null,
  role: string | null,
  layerFamily: LayerFamilyTag | null,
): 'harmonic' | 'neutral' {
  if (pluginId === '@signalsandsorcery/drum-generator') return 'neutral';
  if (
    pluginId === '@signalsandsorcery/synth-generator' ||
    pluginId === '@signalsandsorcery/instrument-generator'
  ) {
    return 'harmonic';
  }
  const fam = layerFamily ?? familyFromProvenanceAndRole(null, role, null) ?? 'harmonic';
  return fam === 'neutral' ? 'neutral' : 'harmonic';
}

/**
 * The one same-scene compatibility gate: a harmonic (melodic) source can't be
 * re-sounded by the Drum panel (no drum kit exists for a melodic role). Every
 * other cross-panel pairing is allowed (incl. percussion → a melodic panel for
 * "tonal percussion"), since the destination resolver always has a fallback.
 */
export function sameScenePortBlocked(
  destPluginId: string,
  srcPluginId: string | null,
  srcRole: string | null,
  srcLayerFamily: LayerFamilyTag | null,
): boolean {
  const destIsNeutral = destPluginId === '@signalsandsorcery/drum-generator';
  return destIsNeutral && panelFamily(srcPluginId, srcRole, srcLayerFamily) === 'harmonic';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Scene-list query, lifecycle event subscriptions, and scene composition for
 * PluginHostImpl, extracted as a mixin from plugin-host-impl.ts (god-file split
 * W8): getActiveSceneId, getSceneList, onTransportEvent, onDeckBoundary,
 * onSceneChange, composeScene, onComposeProgress, onEngineReady,
 * onAfterAgentMutation. getGenerationContext/getMusicalContext/emitComposeProgress
 * stay in Core (entangled module consts/helpers + cross-called); reached via the
 * protected/public members on PluginHostImplCore.
 */
export function SceneContextMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {

  getActiveSceneId(): string | null {
    return this.activeSceneId;
  }

  /** Bound project's DB id (null when unbound). @since SDK 2.18.0 */
  getProjectId(): string | null {
    return this.projectId;
  }

  async getSceneList(): Promise<PluginSceneInfo[]> {
    const engine = await this.getEngine();
    const result = await engine.getSceneList();
    if (!result.ok || !result.data) {
      return [];
    }
    return result.data.map(
      (scene: SceneInfo): PluginSceneInfo => ({
        id: scene.id,
        name: scene.name,
        isMuted: scene.muted,
      })
    );
  }

  /**
   * The song order (SDK 3.23.0): the bound project's arrangement as sections in play order, from the DB only (never
   * the engine, never the project write gate — it answers while the engine renders). The host's OWN bound project
   * (not the renderer's); none bound or no arrangement → null. See `arranger/arrangement-outline.ts`.
   */
  async getArrangementOutline(): Promise<ArrangementOutline | null> {
    const projectId = this.projectId;
    if (!projectId) return null;
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('scene-context: the music DB rows');
  }

  /**
   * Enumerate importable track candidates from OTHER scenes, scoped to this
   * plugin's track type, each annotated with the harmonic/length/tempo gate so
   * the UI only renders `importable` + `disabledReason`. Mirrors the backend
   * `import_track_from_scene` gate (`evaluateTrackImport`) exactly.
   * @since SDK 2.13.0
   */
  async listImportableTracks(_opts?: ListImportableTracksOptions): Promise<ImportCandidateScene[]> {
    const activeDbSceneId = this.activeSceneId;
    const projectId = this.projectId;
    if (!activeDbSceneId || !projectId) return [];
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('scene-context: the music DB rows');
  }

  /**
   * Read a source track's CURRENT sound for the "copy sound only" path (drawer
   * "Import Sample/Preset"). Read-only, contract-gate-free. Selector is the
   * source track's DB row id. Branches by THIS plugin's family (the source is
   * same-family — listImportableTracks guarantees it): drums → samplePath
   * (scene-data), synths → preset_state (DB column), instruments → the cursor
   * entry of the persisted sound-history (the only place the zones survive
   * outside the live engine). @since SDK 2.14.0
   */
  async getTrackSound(_sourceTrackDbId: string): Promise<TrackSoundSnapshot | null> {
    const projectId = this.projectId;
    if (!projectId) return null;
    // Branches by THIS plugin's family (the source is same-family —
    // listImportableTracks guarantees it). Shared with the agent's
    // dsl_import_sound tool so both resolve a source sound through one path.
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('scene-context: the music DB rows');
  }

  /**
   * List THIS panel's family tracks in a specific scene (by DB id), UNGATED —
   * powers the crossfade picker. The origin (from) and target (to) scenes of a
   * transition deliberately differ in key, so `listImportableTracks`' key/length
   * gate would wrongly hide valid candidates. Reuses `loadImportCandidateRows`,
   * which applies the SAME family + panel-ownership narrowing that
   * `listImportableTracks` runs BEFORE its gate — so a synth panel sees only
   * synth tracks, etc. @since SDK 2.22.0
   */
  async listSceneFamilyTracks(sceneDbId: string): Promise<SceneFamilyTrack[]> {
    const projectId = this.projectId;
    if (!projectId || !sceneDbId) return [];
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('scene-context: the music DB rows');
  }

  /**
   * Enumerate ALL tracks in the ACTIVE scene — unfiltered by plugin family or
   * ownership (contrast `listSceneFamilyTracks`). Read-only; `name` is
   * display-only per the Track Identity rule (use `dbId` for any lookup).
   * The returned dbIds feed `PluginGenerationContextOptions.pinTrackDbIds`
   * so panels can offer "write in counterpoint against these" reference
   * pickers. @since SDK 2.42.0
   */
  async listSceneTracks(): Promise<SceneTrackSummary[]> {
    const projectId = this.projectId;
    const sceneId = this.activeSceneId;
    if (!projectId || !sceneId) return [];
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('scene-context: the music DB rows');
  }

  /**
   * S-413 (SDK 3.24.0): the ACTIVE scene's sample tracks (library loops/one-shots) and audio tracks — the rows
   * `listSceneTracks` (the `tracks` table only) leaves out; its output is untouched. Read-only, no ownership check
   * (a loop from another panel, or from none, is listed). Scene-scoped by `scene_id`, so transition-only rows
   * (`transition_id` set, no `scene_id`) are not; every query is project-scoped. Sample tracks first (by
   * `created_at`: the table has no `track_index`), then audio tracks (`track_index`, then `created_at`). Each `dbId`
   * resolves in `readTrackOnsets`.
   */
  async listSceneAudioTracks(): Promise<SceneAudioTrackSummary[]> {
    const projectId = this.projectId;
    const sceneId = this.activeSceneId;
    if (!projectId || !sceneId) return [];
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('scene-context: the music DB rows');
  }

  /**
   * Read a specific scene's musical key by db id (tonic + mode). Used to label
   * the SOURCE keys of a crossfade's origin/target patterns — the active-scene
   * musical context only carries the TRANSITION scene's key. Project-scoped,
   * read-only; returns null for an unknown/keyless scene. @since SDK 2.24.0
   */
  async getSceneKey(sceneDbId: string): Promise<{ key: string; mode: string } | null> {
    if (!this.projectId || !sceneDbId) return null;
    // The scene's key was the retired music DB's (D-672): the binding service's read threw, and so does this.
    throw new LegacyDatabaseRetiredError('scene-context: the scene row');
  }

  /**
   * Read a scene's human display name by db id (falls back to the internal name).
   * Used to label a crossfade's origin/target scenes. Project-scoped, read-only;
   * null for an unknown scene. @since SDK 2.26.0
   */
  async getSceneName(sceneDbId: string): Promise<string | null> {
    if (!this.projectId || !sceneDbId) return null;
    // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
    throw new LegacyDatabaseRetiredError('scene-context: the music DB rows');
  }

  // -------------------------------------------------------------------------
  // Transport & Playback Events
  // -------------------------------------------------------------------------

  onTransportEvent(listener: TransportEventListener): UnsubscribeFn {
    const unsub = onSharedEngineEvent((event: EngineEvent): void => {
      if (event.eventName === 'transportStateChanged') {
        const params = event.params;
        const transportEvent: TransportEvent = {
          type: params.isPlaying ? 'play' : 'stop',
          bpm: typeof params.bpm === 'number' ? params.bpm : undefined,
          position: typeof params.position === 'number' ? params.position : undefined,
          isPlaying: params.isPlaying === true,
        };
        listener(transportEvent);
      }
    });
    this.eventUnsubscribers.push(unsub);
    return unsub;
  }

  onDeckBoundary(listener: DeckBoundaryListener): UnsubscribeFn {
    const unsub = onSharedEngineEvent((event: EngineEvent): void => {
      if (event.eventName === 'deckBoundary') {
        const params = event.params;
        // Engine emits -1 sentinel when the audio-thread probe is
        // unavailable. Normalize to undefined at the SDK boundary so
        // plugins see a clean optional rather than a magic number.
        const samplePos = typeof params.boundaryAudioSamplePosition === 'number'
          && params.boundaryAudioSamplePosition >= 0
          ? params.boundaryAudioSamplePosition
          : undefined;
        const hostTimeNs = typeof params.boundaryHostTimeNs === 'number'
          && params.boundaryHostTimeNs >= 0
          ? params.boundaryHostTimeNs
          : undefined;
        const boundaryEvent: DeckBoundaryEvent = {
          deckId: String(params.deckId ?? ''),
          bar: typeof params.bar === 'number' ? params.bar : 0,
          beat: typeof params.beat === 'number' ? params.beat : 0,
          loopCount: typeof params.loopCount === 'number' ? params.loopCount : 0,
          boundaryAudioSamplePosition: samplePos,
          boundaryHostTimeNs: hostTimeNs,
        };
        listener(boundaryEvent);
      }
    });
    this.eventUnsubscribers.push(unsub);
    return unsub;
  }

  onSceneChange(listener: SceneChangeListener): UnsubscribeFn {
    this.sceneChangeListeners.add(listener);
    // NOT pushed to eventUnsubscribers — IPC-bridge listener survives project switch
    return () => {
      this.sceneChangeListeners.delete(listener);
    };
  }

  async composeScene(options: ComposeSceneOptions): Promise<ComposeSceneResult> {
    const sceneId = this.assertActiveScene();

    // Get musical context for building the BulkAddRequest
    const musicalCtx = await this.getMusicalContext();

    // Local closure that captures sceneId so each call site doesn't have to
    // pass it. Routes through emitComposeProgress so the same code path
    // serves both this SDK method and the compose_scene workflow.
    const emitProgress = (event: ComposeProgressEvent): void => {
      this.emitComposeProgress(sceneId, event);
    };

    emitProgress({ phase: 'planning' });

    // Build the BulkAddRequest from musical context + options
    const { executeBulkAdd } = await import('../bulk-add-service');
    type BulkAddRequestType = import('../../../shared/types/bulk-add.types').BulkAddRequest;

    const bulkRequest: BulkAddRequestType = {
      sceneId,
      contractPrompt: options.contractPrompt,
      genre: options.genre ?? musicalCtx.genre,
      key: { tonic: musicalCtx.key, mode: musicalCtx.mode },
      chords: musicalCtx.chordProgression.map(
        (c: { symbol: string }): string => c.symbol
      ),
      bpm: musicalCtx.bpm,
      bars: musicalCtx.bars,
    };

    try {
      // Mutable placeholder array — updated by onTrackUpdate so the renderer
      // sees incremental per-track status changes (creating → completed/failed).
      type PlaceholderTrack = import('../../../shared/types/plugin-sdk.types').BulkAddPlaceholderTrack;
      let currentPlaceholders: PlaceholderTrack[] = [];

      const result = await executeBulkAdd(bulkRequest, {
        onProgress: (progress): void => {
          // Map BulkAddProgress phases to ComposeProgressEvent phases
          const phaseMap: Record<string, ComposeProgressEvent['phase']> = {
            planning: 'planning',
            creating: 'generating',
            complete: 'complete',
            error: 'error',
          };
          const phase = phaseMap[progress.phase] ?? 'generating';
          emitProgress({
            phase,
            error: phase === 'error' ? progress.message : undefined,
          });
        },
        onPlanned: (event): void => {
          // Convert BulkAddTrackPlan[] to BulkAddPlaceholderTrack[] for progress listeners
          const placeholders: PlaceholderTrack[] = event.plans.map(
            (plan, index): PlaceholderTrack => ({
              id: `placeholder-${index}`,
              planIndex: index,
              role: plan.role,
              description: plan.description,
              status: 'planned',
            })
          );
          currentPlaceholders = placeholders;
          emitProgress({ phase: 'generating', placeholders });
        },
        onTrackUpdate: (event): void => {
          // Update the matching placeholder and re-emit so renderer sees per-track progress
          const ph = currentPlaceholders[event.planIndex];
          if (!ph) return;

          if (event.status === 'failed') {
            currentPlaceholders[event.planIndex] = {
              ...ph,
              status: 'failed',
              error: event.error,
            };
            emitProgress({ phase: 'generating', placeholders: [...currentPlaceholders] });
          } else if (event.status === 'creating') {
            currentPlaceholders[event.planIndex] = {
              ...ph,
              status: 'creating',
            };
            emitProgress({ phase: 'generating', placeholders: [...currentPlaceholders] });
          } else if (event.status === 'completed') {
            currentPlaceholders[event.planIndex] = {
              ...ph,
              status: 'completed',
              // Use dbTrackId so renderer can match against loaded tracks
              id: event.trackData?.dbTrackId ?? ph.id,
            };
            emitProgress({ phase: 'generating', placeholders: [...currentPlaceholders] });
          }
        },
      });

      if (result.success) {
        emitProgress({ phase: 'complete' });
      } else {
        emitProgress({
          phase: 'error',
          error: result.errors.join('; ') || 'Composition failed',
        });
      }

      return {
        success: result.success,
        tracksCreated: result.tracksCreated,
        error: result.success ? undefined : (result.errors.join('; ') || 'Composition failed'),
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);

      // Map known error patterns to appropriate PluginError codes
      if (msg.includes('daily_limit_exceeded') || msg.includes('Daily token quota')) {
        throw new PluginError('LLM_BUDGET_EXCEEDED', msg);
      }
      if (msg.includes('Authentication') || msg.includes('log in')) {
        throw new PluginError('NOT_AUTHENTICATED', msg);
      }

      emitProgress({ phase: 'error', error: msg });

      return {
        success: false,
        tracksCreated: 0,
        error: msg,
      };
    }
  }

  onComposeProgress(listener: ComposeProgressListener): UnsubscribeFn {
    this.composeProgressListeners.add(listener);
    // NOT pushed to eventUnsubscribers — IPC-bridge listener survives project switch
    return () => {
      this.composeProgressListeners.delete(listener);
    };
  }

  onEngineReady(listener: () => void): UnsubscribeFn {
    const unsub = onSharedEngineEvent((event: EngineEvent): void => {
      if (event.eventName === 'projectLoaded') {
        try {
          listener();
        } catch (err: unknown) {
          console.warn(`[PluginHost:${this.pluginId}] onEngineReady listener error:`, err);
        }
      }
    });
    // Intentionally NOT pushed to eventUnsubscribers — this is an IPC-bridge
    // listener tied to the renderer panel's lifecycle, not the project's. The
    // ONLY caller is ipc-plugin-host.ts, which registers it when a renderer
    // panel subscribes and tears it down when the panel unsubscribes/unmounts.
    // If we let _cleanup() (project switch) remove it, the panel goes deaf to
    // `projectLoaded` after the first switch: a reopen reassigns every engine
    // id, but the panel — which only re-adopts on this signal or a scene change
    // — never hears it, so it keeps sending PRE-reload engine ids to owned-track
    // ops and they fail NOT_OWNED (shuffle, kit change). Survives like the other
    // renderer-lifecycle IPC-bridge listeners (composeProgress, sceneChange);
    // see the NOTE in PluginHostImpl._cleanup().
    return unsub;
  }

  onAfterAgentMutation(_listener: () => void): UnsubscribeFn {
    // Renderer-only signal. Main-side plugins should subscribe to the
    // typed DomainEventBus directly for granular agent/CLI mutation events.
    return () => {};
  }
  };
}
