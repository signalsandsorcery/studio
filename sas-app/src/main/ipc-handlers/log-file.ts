/** The log file's switch and Clear in Settings. */

import { ipcMain } from 'electron';
import { clearLogs, disableLogging, enableLogging } from '../logger';

export function registerLogFileHandlers(): void {
  for (const channel of ['logging:enable', 'logging:disable', 'logging:clear']) ipcMain.removeHandler(channel);
  ipcMain.handle('logging:enable', () => {
    enableLogging();
    return { success: true };
  });
  ipcMain.handle('logging:disable', () => {
    disableLogging();
    return { success: true };
  });
  ipcMain.handle('logging:clear', () => {
    clearLogs();
    return { success: true };
  });
}
