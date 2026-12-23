import { ipcMain, Menu, type BrowserWindow } from 'electron';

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

  // The application menu as a pop-up, for the title bar's own menu button. Answers when the menu is closed.
  ipcMain.handle('window:menu', (_event, left: unknown, top: unknown): Promise<void> => {
    if (typeof left !== 'number' || typeof top !== 'number' || !Number.isFinite(left + top)) throw new Error('window:menu needs a position');
    const zoom = mainWindow.webContents.getZoomFactor();
    return new Promise((resolve) => {
      const menu = Menu.getApplicationMenu();
      if (!menu) return resolve();
      menu.popup({ window: mainWindow, x: Math.round(left * zoom), y: Math.round(top * zoom), callback: () => resolve() });
    });
  });

  ipcMain.handle('window:close', () => {
    // Close can be cancelled. Only the accepted hide or quit owns playback cleanup.
    mainWindow.close();
  });
}
