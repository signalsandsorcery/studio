/**
 * IPC handlers for the user-facing undo/redo stack (see undo-service.ts).
 *
 * undo:undo / undo:redo return an UndoResult that includes the op + the
 * affected scene/track ids, so the renderer can drive the right refresh
 * (surgical for midi/clear; scene rebuild for structural undeletes).
 */

import { ipcMain } from 'electron';
import { undo, redo, canUndo, canRedo, olderStepsGone } from '../services/undo-service';
import { userIntentHandler } from '../services/user-intent';
import { broadcastMutation } from '../services/mutation-broadcaster';
import { getCurrentExecuteContext } from '../services/execute-context';
import { pageWritesDone } from '../services/page-writes';

/**
 * An undo or redo changes what the panels keep in the scene's data (a fade's position, an animation) behind their
 * back, so they list their tracks again: the same signal as after the undo tool, and as in the browser.
 */
async function andTellThePanels(action: 'undo' | 'redo'): ReturnType<typeof undo> {
  // Not while the page performs an agent's command: the agent's own call may hold what those writes wait for.
  if (!getCurrentExecuteContext()?.viaUi) await pageWritesDone();
  const result = await (action === 'undo' ? undo() : redo());
  if (result.ok) broadcastMutation('tool-executed', { action, success: true });
  return result;
}

export function registerUndoHandlers(): void {
  ipcMain.handle('undo:undo', userIntentHandler('undo:undo', async () => andTellThePanels('undo')));
  ipcMain.handle('undo:redo', userIntentHandler('undo:redo', async () => andTellThePanels('redo')));
  ipcMain.handle('undo:canUndo', async () => canUndo());
  ipcMain.handle('undo:canRedo', async () => canRedo());
  ipcMain.handle('undo:olderStepsGone', async () => olderStepsGone());
}
