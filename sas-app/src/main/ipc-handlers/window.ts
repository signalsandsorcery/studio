import { ipcMain, type BrowserWindow } from 'electron';

/**
 * Window control IPC handlers (minimize / maximize / close). Extracted verbatim
 * from ipc.ts (god-file split W8). Takes the BrowserWindow it operates on, since
 * ipc.ts's setupIPC owns it.
 */
export function registerWindowHandlers(mainWindow: BrowserWindow): void {
  // Window controls
  ipcMain.handle('window:minimize', () => {
    mainWindow.minimize();
  });

  ipcMain.handle('window:maximize', () => {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });

  ipcMain.handle('window:close', () => {
    // Close can be cancelled. Only the accepted hide or quit owns playback cleanup.
    mainWindow.close();
  });
}
