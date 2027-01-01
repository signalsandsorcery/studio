/**
 * IPC handlers for "Export to Ableton".
 *
 * Renders a scene/project to a WAV + MIDI + scene.json bundle that the `sas-ableton-extension` materializes as a
 * Session-view scene in Live. The `ableton_export_*` agent tools run the same `sendToAbleton`.
 *
 *   ableton:exportScene(projectId, sceneId)  → one scene  → one Session row
 *   ableton:exportProject(projectId)         → all scenes → one row per scene
 */

import { ipcMain } from 'electron';

import type { AbletonExportResult } from '../../shared/types/ableton-export.types';
import { errMsg } from '../services/ableton-bundle';
import { userIntentHandler } from '../services/user-intent';

// app-paths.ts (Settings display + clearExports) imports the handoff root from here.
export { ABLETON_EXPORT_ROOT } from '../services/ableton-bundle';

/** The project a window names is the open one, or nothing is sent. */
async function send(channel: string, projectId: string, sceneId: string | null): Promise<AbletonExportResult> {
  try {
    const { getCurrentCoreProject } = await import('../services/core-project-state');
    if (getCurrentCoreProject()?.id !== projectId) return { success: false, warnings: [], error: 'Another project is open now, so nothing was exported.' };
    const { sendToAbleton } = await import('../services/ableton-core-export');
    return await sendToAbleton(sceneId);
  } catch (error: unknown) {
    console.error(`[IPC] ${channel} error:`, error);
    return { success: false, warnings: [], error: errMsg(error) };
  }
}

export function registerAbletonExportHandlers(): void {
  ipcMain.handle('ableton:exportScene', userIntentHandler('ableton:exportScene', (_evt, projectId: string, sceneId: string) => send('ableton:exportScene', projectId, sceneId)));
  ipcMain.handle('ableton:exportProject', userIntentHandler('ableton:exportProject', (_evt, projectId: string) => send('ableton:exportProject', projectId, null)));
}
