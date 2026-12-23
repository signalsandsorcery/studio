import { ipcMain, dialog } from 'electron';
import type { DeckId } from '../../shared/types/deck.types';
import { coreLoadSkip } from './lib/core-load-skip';
import { loadSceneToDeck } from '../services/deck-load-service';
import { clearTrackIdMappings, clearAllTrackIdMappings } from '../ipc';
import { legacyOpenRefusal } from '../services/convert/run-lock';
import { userIntentHandler } from '../services/user-intent';
import { captureCoreOperationGuard } from '../services/core-operation-guard';
import { isCoreProjectOpen as hasExportProject } from '../services/core-project-state';

/**
 * Engine-load IPC handlers (god-file split W8): deck-assignment:*, synth-track:* (load-to-engine, invalidate-engine-map,
 * sync-bulk-tracks, delete), audio-track:load-to-engine, sample-track:load-to-engine, render:* and audio:exportScene.
 *
 * S-591C: every legacy body is removed. Each one built or read the legacy-engine Edit from the music DB for the bound
 * legacy project, and no legacy project is ever bound (the legacy binding and open are retired, D-672): a new-engine
 * project answers from its core fork (load passes skip, delete and export run the core bodies, the gated writers are
 * no-ops in project-write-gate), and with none open each channel answers its "no project" reply.
 */

/** Who asked for a load pass: the renderer (IPC). S-591C: the post-load path went with the legacy switch body. */
export type LoadOrigin = 'renderer';

/** What one synth-track:load-to-engine pass answers (the preload types the common subset). */
export interface LoadToEngineResult {
  success: boolean;
  tracksLoaded: number;
  totalTracks?: number;
  error?: string;
  errors?: string[];
  missingPlugins?: Array<{ pluginId: string; requiresRuntime: boolean; trackIds: string[]; audioTrackIds: string[] }>;
  preservedExisting?: boolean;
  message?: string;
  sceneSwitch?: boolean;
  /** S-242: not run — the engine does not hold the bound project's own file yet (the pass runs after its load). */
  deferred?: boolean;
  /** S-242: DB tracks of the project with no track in the Edit (the preserve pass creates none). */
  missingFromEdit?: number;
  /**
   * S-242: the preserve pass refused (no Edit track matched a DB track): nothing was deleted or rebuilt and the map stays
   * invalid. A renderer caller gets `success: true` with this flag — LoopWorkstation re-runs a failed initial load on
   * every update, and a refusal repeats until the Edit or the DB changes (10-04 live run: 589 retries in 10 min).
   */
  refused?: boolean;
  /** Trial 1 round 2: not run, the project is the engine core's (core-load-skip.ts); terminal, never retried. */
  coreProject?: boolean;
}

/**
 * Reset the load pass's state for a new project. S-591C: the legacy DB-to-Edit pass is removed (no legacy project is
 * ever bound, D-672), so it keeps no state: only the track-id cache is cleared.
 */
export function resetLoadToEngineState(): void {
  clearAllTrackIdMappings();
}

/** The track loading state deck:play waits on. S-591C: no legacy load pass runs any more, so nothing is loading. */
export function getTrackLoadingState(): { isLoading: boolean; promise: Promise<unknown> | null } {
  return { isLoading: false, promise: null };
}

/** The ACTIVE-scene loading state (S-591C: as getTrackLoadingState, nothing is loading). */
export function getActiveSceneLoadingState(): { isLoading: boolean; promise: Promise<unknown> | null; sceneId: string | null } {
  return { isLoading: false, promise: null, sceneId: null };
}

export function registerEngineLoadHandlers(): void {
  // ============================================================================
  // DECK CLIP ASSIGNMENT HANDLERS (Migration 022)
  // ============================================================================

  // Get active assignment for a specific deck
  ipcMain.handle('deck-assignment:get-active', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): no deck assignment to read.
    return { success: false, error: 'No project bound', assignment: null };
  });

  // Get all active assignments for the current project
  ipcMain.handle('deck-assignment:get-all-active', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): no deck assignments to read.
    return { success: false, error: 'No project bound', assignments: [] };
  });


  // Mark an assignment as loaded (with engine folder ID)
  ipcMain.handle('deck-assignment:mark-loaded', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): no deck assignment to mark (a no-op on a core project, project-write-gate).
    return { success: false, error: 'No project bound' };
  });




  // Load a scene to a deck (creates assignment + loads to engine)
  // This is the main high-level operation for the "Everything is Clips" architecture
  //
  // D-674: LOOP-B (Deck B, the performance deck) is retired: refused with DECK_B_RETIRED before any work.
  //
  // For LOOP-A:
  //   - Scene is CLONED to a separate folder track
  //   - Clone plays on the deck's routing (the one output pair)
  //   - Original stays in place for editing
  ipcMain.handle('deck-assignment:load-scene-to-deck', userIntentHandler('deck-assignment:load-scene-to-deck', async (_event, params: { deckId: DeckId; sceneId: string }) =>
    // Thin wrapper — the flow lives in services/deck-load-service.ts (Phase 4.5).
    loadSceneToDeck(params)));

  console.log('[Setup] ✓ Deck clip assignment handlers registered');
  // ============================================================================
  // SYNTH TRACK TO ENGINE SYNC HANDLER
  // ============================================================================

  // Handler for loading synth tracks from database to the legacy engine
  const loadToEngine = async (_sceneId: string | undefined, _origin: LoadOrigin): Promise<LoadToEngineResult> => {
    // Trial 1 round 2: a core project's tracks are the core's; the DB-to-Edit pass never runs there (terminal answer,
    // never "retry": LoopWorkstation re-runs a failed initial load on every update).
    const coreSkip = coreLoadSkip('synth');
    if (coreSkip) return coreSkip;
    // S-550 (G5, R2-S3): no legacy-engine load while a copy is being made (any path that reaches a legacy load).
    const converting = legacyOpenRefusal();
    if (converting) return { success: false, tracksLoaded: 0, error: converting.error };
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672); a new-engine project
    // answered above. The DB-to-Edit pass had no project to load.
    return { success: false, error: 'No project bound', tracksLoaded: 0 };
  };
  ipcMain.handle(
    'synth-track:load-to-engine',
    async (_event: unknown, sceneId?: string): Promise<LoadToEngineResult> => loadToEngine(sceneId, 'renderer')
  );

  console.log('[Setup] ✓ synth-track:load-to-engine handler registered');

  // Handler to invalidate the engine track map and force full reload on next scene switch
  // Call this after generating new tracks to ensure scene switching works correctly
  ipcMain.handle('synth-track:invalidate-engine-map', async () => {
    // S-591C: no legacy load pass keeps an engine track map any more; the track-id cache is still cleared.
    console.log('[IPC] synth-track:invalidate-engine-map called');
    clearTrackIdMappings();
    return { success: true };
  });

  console.log('[Setup] ✓ synth-track:invalidate-engine-map handler registered');

  // ============================================================================
  // LIGHTWEIGHT BULK-ADD SYNC HANDLER
  // ============================================================================
  // Syncs track ID mappings and activates the scene WITHOUT restructuring
  // the audio graph. Used after bulk-add where tracks are already in the
  // deck hierarchy (via deckAddTrack during creation). This preserves
  // active playback — no transportPrepare, no deckAddTrack.
  ipcMain.handle('synth-track:sync-bulk-tracks', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): no legacy tracks to sync (a no-op on a core project, project-write-gate).
    return { success: false, error: 'No active project' };
  });

  console.log('[Setup] ✓ synth-track:sync-bulk-tracks handler registered');

  // ============================================================================
  // AUDIO TRACK TO ENGINE SYNC HANDLER
  // ============================================================================

  // Handler for loading audio tracks from database to the legacy engine
  ipcMain.handle('audio-track:load-to-engine', async () => {
    // Trial 1 round 2: see loadToEngine; never a DB-to-Edit pass on a core project.
    const coreSkip = coreLoadSkip('audio');
    if (coreSkip) return coreSkip;
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672); a new-engine project
    // answered above.
    return { success: false, error: 'No active project', tracksLoaded: 0 };
  });

  console.log('[Setup] ✓ audio-track:load-to-engine handler registered');

  // Load sample track to audio engine
  ipcMain.handle('sample-track:load-to-engine', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): no legacy sample track to load (a no-op on a core project, project-write-gate).
    return { success: false, error: 'No project bound' };
  });

  // ============================================================================
  // RENDER MANAGEMENT HANDLERS (Phase 2)
  // ============================================================================

  // Get render by source (scene or transition)
  ipcMain.handle('render:getBySource', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): the legacy render cache belongs to its project.
    return { success: false, error: 'No project bound' };
  });

  // Get render path for a scene without loading it to SimpleLoopPlayer
  // This is the key handler for queueing scenes without stopping playback.
  // It ONLY checks for an existing cached render - it does NOT create one.
  //
  // ⚠️ CRITICAL: This handler does NOT trigger rendering because rendering
  // (via performanceDeckLoadScene) would STOP current playback.
  //
  // The correct workflow is:
  // 1. Scene is rendered when assigned to a performance stack node (via loadSceneToDeck)
  // 2. When queueing during playback, use this handler to get the cached path
  // 3. If no cached render exists, the scene must be rendered BEFORE it can be queued
  //    (which means waiting until the current scene finishes or stopping playback first)
  ipcMain.handle('render:getOrCreate', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): the legacy render cache belongs to its project.
    return { success: false, error: 'No project bound' };
  });


  // Check if render is stale
  ipcMain.handle('render:checkStale', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): the legacy render cache belongs to its project.
    return { success: false, error: 'No project bound' };
  });



  // Get render stats for a project
  ipcMain.handle('render:getStats', async () => {
    // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): the legacy render cache belongs to its project.
    return { success: false, error: 'No project bound' };
  });


  console.log('[Setup] ✓ render management handlers registered');

  // ============================================================================
  // AUDIO EXPORT HANDLERS
  // ============================================================================

  // Export a scene's rendered audio to a user-chosen .wav file.
  // Reuses cached render if available; otherwise renders fresh with high-quality
  // settings (48kHz/24-bit, full plugin state, reverb tail allowance).
  ipcMain.handle('audio:exportScene', userIntentHandler('audio:exportScene', async (_event, params: {
    sceneId: string;
    defaultFilename?: string;
  }) => {
    try {
      console.log('[IPC] audio:exportScene for scene:', params.sceneId);

      // S-658 (D-499): on a core project the export is export_audio's core path (coreExportSceneToFile: the core's
      // render of the scene, the copy, the scene's level); the save dialog is the only UI step. No music-DB read.
      if (hasExportProject()) {
        const owner = captureCoreOperationGuard('Project changed before scene export.');
        owner();
        const { coreExportSceneIpc } = await import('../services/core-scene-export');
        owner();
        return coreExportSceneIpc(params.sceneId, params.defaultFilename, async (defaultPath: string) => {
          const picked = await dialog.showSaveDialog({ title: 'Export Scene Audio', defaultPath, filters: [{ name: 'WAV Audio', extensions: ['wav'] }] });
          return picked.canceled || !picked.filePath ? null : picked.filePath;
        });
      }

      // S-591C: no legacy project is ever bound (the legacy binding and open are retired, D-672): no legacy scene to export.
      return { success: false, error: 'No project bound' };
    } catch (error) {
      console.error('[IPC] audio:exportScene error:', error);
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }));

  console.log('[Setup] ✓ audio export handlers registered');
}
