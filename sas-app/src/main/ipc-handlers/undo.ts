/**
 * IPC handlers for the user-facing undo/redo stack (see undo-service.ts).
 *
 * undo:undo / undo:redo return an UndoResult that includes the op + the
 * affected scene/track ids, so the renderer can drive the right refresh
 * (surgical for midi/clear; scene rebuild for structural undeletes).
 */

import { ipcMain } from 'electron';
import { undo, redo, canUndo, canRedo } from '../services/undo-service';
import { userIntentHandler } from '../services/user-intent';

export function registerUndoHandlers(): void {
  ipcMain.handle('undo:undo', userIntentHandler('undo:undo', async () => undo()));
  ipcMain.handle('undo:redo', userIntentHandler('undo:redo', async () => redo()));
  ipcMain.handle('undo:canUndo', async () => canUndo());
  ipcMain.handle('undo:canRedo', async () => canRedo());
}
