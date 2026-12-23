import { ipcMain } from 'electron';
import { isCoreProjectOpen } from '../services/core-project-state';
import { getInstrumentPluginIndexSafe } from '../../audio-engine/plugin-utils';
import { resolveTrackIdToEngineId } from './track-id-cache';
import { matchEngineTrackByAppId, matchEngineTrackByName } from '../services/engine-track-match';
import { scheduleProjectSave } from '../services/debounced-project-save';
import { CHAIN_UNREADABLE, chainUnreadableMessage, lookupInstrumentSlot } from '../services/instrument-slot-read';
import { toolBackedIpcHandler, userIntentHandler } from '../services/user-intent';

/** S-042: the typed code when a project-scoped lookup has no bound project (never run unscoped). */
const NO_PROJECT_BOUND = 'no_project_bound' as const;

/**
 * Loop-project IPC handlers (loop-project:*): scene display-name, preset
 * shuffle/select (Surge XT), copy-track, apply-preset-state.
 * Extracted verbatim from ipc.ts (god-file split W8); relative import paths
 * bumped one level for the new ipc-handlers/ depth.
 */
export function registerLoopProjectHandlers(): void {
  // Update scene display name (user-editable name)
  ipcMain.handle('loop-project:update-scene-display-name', userIntentHandler('loop-project:update-scene-display-name', async (_, sceneId: string, displayName: string | null, undoStep?: string) => {
    try {
      console.log('[IPC] Updating scene display name:', { sceneId, displayName });
      // Trial 1 r4: a core project's scene name is the core's (`scene.rename`), never the music DB.
      if (isCoreProjectOpen()) {
        const { coreRenameScene } = await import('../services/core-scene-ipc');
        const { runInPageUndoStep } = await import('../services/core-write-context');
        return await runInPageUndoStep(undoStep, () => coreRenameScene(sceneId, displayName));
      }
      // S-591C: no legacy project is ever bound (the legacy binding store is retired, D-672): updateSceneDisplayName() found
      // no store, logged it and answered false.
      return { success: false };
    } catch (error) {
      console.error('[IPC] ❌ Error updating scene display name:', error);
      return { success: false, error: String(error) };
    }
  }));

  // Select preset by category - used by loop-project-service during generation
  // Uses EnginePresetService to get presets WITH plugin state for persistence
  ipcMain.handle('loop-project:select-preset-by-category', async (_, category: string) => {
    try {
      console.log(`[IPC] Select preset by category request: ${category}`);

      // Use EnginePresetService for Surge XT presets (includes plugin state)
      const { EnginePresetService } = await import('../../music-engine/services/engine-preset-service');
      const presetService = new EnginePresetService();

      // Get random preset from category with full plugin state
      const preset = await presetService.getRandomPreset(category);

      if (!preset) {
        console.log(`[IPC] No presets found for category: ${category}`);
        return {
          success: false,
          presetPath: null,
          error: `No presets available for category: ${category}`
        };
      }

      console.log(`[IPC] Selected synth preset for ${category}: ${preset.name}`);

      // Return both path format (for compatibility) and preset state (for persistence)
      // The preset "path" is now the category/name combination for the legacy engine
      const presetPath = `${preset.category}/${preset.name}`;

      return {
        success: true,
        presetPath,
        presetName: preset.name,
        presetCategory: preset.category,
        presetState: preset.state // Base64-encoded Surge XT state for database persistence
      };
    } catch (error) {
      console.error('[IPC] ❌ Error selecting preset by category:', error);
      return {
        success: false,
        presetPath: null,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  // Shuffle the legacy engine preset for a track - uses EnginePresetService for Surge XT presets
  ipcMain.handle('loop-project:shuffle-tracktion-preset', async (_, category: string, currentPresetName?: string) => {
    try {
      console.log(`[IPC] Shuffle synth preset request for category: ${category}, current: ${currentPresetName || 'none'}`);

      // Import EnginePresetService
      const { EnginePresetService } = await import('../../music-engine/services/engine-preset-service');
      const presetService = new EnginePresetService();

      // Get a random preset from the category, excluding current preset
      const preset = await presetService.getRandomPreset(category, currentPresetName);

      if (!preset) {
        console.error(`[IPC] No synth presets found for category: ${category}`);
        return {
          success: false,
          error: `No presets available for category: ${category}`
        };
      }

      console.log(`[IPC] Selected synth preset: ${preset.name} from ${preset.category}`);

      return {
        success: true,
        presetName: preset.name,
        presetCategory: preset.category,
        presetState: preset.state // Base64-encoded Surge XT state
      };
    } catch (error) {
      console.error('[IPC] ❌ Error shuffling synth preset:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });
}
