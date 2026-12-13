import { ipcMain } from 'electron';

/**
 * Audio-engine lifecycle + engine-state IPC handlers.
 *
 * - `setup:*-audio-engine` start/stop/restart/check the legacy engine process
 *   via the audio-engine-manager service.
 * - `engine:getState` / `engine:refreshState` read the event-driven engine state
 *   cache via the engine-state-manager service.
 *
 * Extracted verbatim from setup-handlers.ts (god-file split W8). Both services
 * are loaded lazily via dynamic import, exactly as before.
 */
export function registerEngineControlHandlers(): void {
  // Audio Engine handlers (the legacy engine)
  ipcMain.handle('setup:check-audio-engine', async () => {
    try {
      const { getAudioEngineManager } = await import('../services/audio-engine-manager');
      const manager = getAudioEngineManager();
      const status = await manager.getStatus();

      return {
        status: status.status,
        running: status.status === 'running',
        pid: status.pid,
        port: status.port,
        version: status.version,
        error: status.error
      };
    } catch (error) {
      return {
        status: 'error',
        running: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  ipcMain.handle('setup:start-audio-engine', async () => {
    try {
      const { getAudioEngineManager } = await import('../services/audio-engine-manager');
      const manager = getAudioEngineManager();
      const status = await manager.start();

      return {
        success: status.status === 'running',
        status: status.status,
        pid: status.pid,
        port: status.port,
        error: status.error
      };
    } catch (error) {
      return {
        success: false,
        status: 'error',
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  ipcMain.handle('setup:stop-audio-engine', async () => {
    try {
      const { getAudioEngineManager } = await import('../services/audio-engine-manager');
      const manager = getAudioEngineManager();
      await manager.stop();

      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  ipcMain.handle('setup:restart-audio-engine', async () => {
    try {
      const { getAudioEngineManager } = await import('../services/audio-engine-manager');
      const manager = getAudioEngineManager();
      // Reload the bound project into the fresh engine so a user-triggered restart
      // (e.g. applying a new audio buffer size) doesn't strand them with an empty session.
      const status = await manager.restart({ reloadProject: true });

      return {
        success: status.status === 'running',
        status: status.status,
        pid: status.pid,
        port: status.port,
        error: status.error
      };
    } catch (error) {
      return {
        success: false,
        status: 'error',
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  console.log('[Setup] ✓ audio-engine handlers registered');

  // ============================================
  // Engine State Handlers (Event-Driven Sync)
  // ============================================

  ipcMain.handle('engine:getState', async () => {
    try {
      const { getEngineStateManager } = await import('../services/engine-state-manager');
      const stateManager = getEngineStateManager();
      return {
        success: true,
        state: stateManager.getState()
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  ipcMain.handle('engine:refreshState', async () => {
    try {
      const { getEngineStateManager } = await import('../services/engine-state-manager');
      const stateManager = getEngineStateManager();
      await stateManager.refreshState();
      return {
        success: true,
        state: stateManager.getState()
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  console.log('[Setup] ✓ engine-state handlers registered');
}
