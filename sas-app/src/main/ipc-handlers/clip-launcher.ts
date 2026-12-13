import { ipcMain, type BrowserWindow } from 'electron';
import { getEngineForTransport } from './engine-access';
import type { ConnectionManager } from '../connection-manager';

/**
 * Clip launcher IPC handlers (clipLauncher:*): the enabled flag and the launch quantisation (the engine
 * core serves both as session flags, S-651). Extracted verbatim
 * from ipc.ts (god-file split W8); relative paths bumped one level. Takes the
 * BrowserWindow + ConnectionManager that setupIPC owns.
 */
export function registerClipLauncherHandlers(mainWindow: BrowserWindow, connectionManager: ConnectionManager): void {
  // ============================================
  // Clip Launcher IPC Handlers (Native the legacy engine Clip Launcher)
  // ============================================


  ipcMain.handle('clipLauncher:isEnabled', async () => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.clipLauncherIsEnabled();
      if (!result.ok) {
        console.error('[IPC] clipLauncher:isEnabled error:', result.error);
        return { enabled: false };
      }
      return result.data;
    } catch (error) {
      console.error('[IPC] clipLauncher:isEnabled error:', error);
      return { enabled: false };
    }
  });


  ipcMain.handle('clipLauncher:getQuantisation', async () => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.clipLauncherGetQuantisation();
      if (!result.ok) {
        console.error('[IPC] clipLauncher:getQuantisation error:', result.error);
        return { quantisation: 'bar' };
      }
      return result.data;
    } catch (error) {
      console.error('[IPC] clipLauncher:getQuantisation error:', error);
      return { quantisation: 'bar' };
    }
  });

  // Forward connection events to renderer
  connectionManager.on('status-change', (status) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('connection:status-change', status);
      }
    } catch (error) {
      console.error('[IPC] Error sending connection status change:', error);
    }
  });

  connectionManager.on('error', (error) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('connection:error', error);
      }
    } catch (err) {
      console.error('[IPC] Error sending connection error:', err);
    }
  });
}
