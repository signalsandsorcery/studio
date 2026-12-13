import { ipcMain } from 'electron';
import type { ConnectionManager } from '../connection-manager';

/**
 * Connection-management IPC handlers (connection:* + plugin-connector:*):
 * status/reconnect/syncProject and plugin-connector start/stop/restart. Thin
 * delegations to the ConnectionManager that setupIPC owns. Extracted verbatim
 * from ipc.ts (god-file split W8).
 */
export function registerConnectionHandlers(connectionManager: ConnectionManager): void {
  // Connection management
  console.log('[IPC] Registering connection:status handler...');
  ipcMain.handle('connection:status', async () => {
    console.log('[IPC] connection:status called');
    return await connectionManager.getStatus();
  });

  console.log('[IPC] Registering connection:reconnect handler...');
  ipcMain.handle('connection:reconnect', async (_, service: 'mcp' | 'bridge') => {
    await connectionManager.reconnect(service);
  });

  console.log('[IPC] Registering connection:syncProject handler...');
  ipcMain.handle('connection:syncProject', async () => {
    return await connectionManager.syncProject();
  });
  
  // Plugin connector controls
  ipcMain.handle('plugin-connector:start', async () => {
    await connectionManager.startPluginConnector();
  });
  
  ipcMain.handle('plugin-connector:stop', async () => {
    await connectionManager.stopPluginConnector();
  });
  
  ipcMain.handle('plugin-connector:restart', async () => {
    await connectionManager.restartPluginConnector();
  });
}
