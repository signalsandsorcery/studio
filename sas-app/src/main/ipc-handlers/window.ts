import { ipcMain, type BrowserWindow } from 'electron';
import { getSharedEngine } from '../../audio-engine/engine-client';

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
    // Fire & forget: Stop playback before window closes
    getSharedEngine().then(engine => {
      engine.transportStop().catch(err => {
        console.debug('[IPC] Failed to stop playback on close:', err);
      });
    }).catch(() => {
      // Engine not available — closing anyway
    });

    mainWindow.close();
  });
}
