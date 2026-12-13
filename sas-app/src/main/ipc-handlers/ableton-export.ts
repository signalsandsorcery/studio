/**
 * IPC handlers for "Export to Ableton".
 *
 * Renders a scene/project to a WAV + MIDI + scene.json bundle that the
 * `sas-ableton-extension` materializes as a Session-view scene in Live.
 *
 * Phase 4.4: the lock/bundle glue (handoff dir, render-lock wrapper,
 * progress wiring) moved into `ableton-export-service.ts` so these handlers
 * and the `ableton_export_*` agent tools run the IDENTICAL flow. See
 * `runLockedAbletonExport` for the stop-the-world rationale.
 *
 *   ableton:exportScene(projectId, sceneId)  → one scene  → one Session row
 *   ableton:exportProject(projectId)         → all scenes → one row per scene
 */

import { ipcMain } from 'electron';

import type { AbletonExportResult } from '../../shared/types/ableton-export.types';
import { userIntentHandler } from '../services/user-intent';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

// Re-exported for back-compat — app-paths.ts (Settings display + clearExports)
// imports the handoff root from here.
export { ABLETON_EXPORT_ROOT } from '../services/ableton-export-service';

export function registerAbletonExportHandlers(): void {
  ipcMain.handle(
    'ableton:exportScene',
    userIntentHandler('ableton:exportScene', async (_evt, projectId: string, sceneId: string): Promise<AbletonExportResult> => {
      try {
        // The project's and scene's names were the retired music DB's (D-672): thrown inside the try, so the caught
        // envelope is unchanged. On a core project this channel is refused by the write gate (not core-aware).
        throw new LegacyDatabaseRetiredError(`ableton:exportScene: ${projectId} / ${sceneId}`);
      } catch (error: unknown) {
        console.error('[IPC] ableton:exportScene error:', error);
        return { success: false, warnings: [], error: errMsg(error) };
      }
    })
  );

  ipcMain.handle(
    'ableton:exportProject',
    userIntentHandler('ableton:exportProject', async (_evt, projectId: string): Promise<AbletonExportResult> => {
      try {
        // The project's name was the retired music DB's (D-672): thrown inside the try (the caught envelope).
        throw new LegacyDatabaseRetiredError(`ableton:exportProject: ${projectId}`);
      } catch (error: unknown) {
        console.error('[IPC] ableton:exportProject error:', error);
        return { success: false, warnings: [], error: errMsg(error) };
      }
    })
  );
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
