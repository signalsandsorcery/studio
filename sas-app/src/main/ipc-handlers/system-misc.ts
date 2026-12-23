import { ipcMain, dialog, type BrowserWindow } from 'electron';
import * as os from 'os';
import * as path from 'path';
import { store } from '../index';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { getEngineForTransport } from './engine-access';
import { userIntentHandler } from '../services/user-intent';

/**
 * System / misc IPC handlers: settings:get/set (electron-store alias),
 * system:getHomeDir/getTransportState, engine:getHealthMetrics, engine:capabilities (S-481),
 * audio:testTone, audioEngine:getStatus, dialog:showMessageBox, toast:show, pluginScan:cancel (S-555).
 * Extracted verbatim from ipc.ts (god-file split W8); relative import paths
 * bumped one level for the new ipc-handlers/ depth.
 */
export function registerSystemMiscHandlers(mainWindow: BrowserWindow): void {
  // Settings management (alias for store)
  ipcMain.handle('settings:get', async () => {
    return store.store;
  });

  ipcMain.handle('settings:set', userIntentHandler('settings:set', async (_, settings: any) => {
    Object.entries(settings).forEach(([key, value]) => {
      store.set(key, value);
    });
    return { success: true };
  }));

  // System path helpers
  ipcMain.handle('system:getHomeDir', async () => {
    return os.homedir();
  });

  // S-481 (doc 12 §1.4): what the running engine serves, as capability flags (the C++ engine: every flag on).
  ipcMain.handle('engine:capabilities', async () => {
    const { getEngineCapabilities } = await import('../services/engine-capabilities');
    const { peekEngineBootNotice } = await import('../services/engine-impl-flag');
    const caps = getEngineCapabilities();
    return {
      kind: caps.kind,
      source: caps.source,
      flags: { ...caps.flags },
      reason: caps.reason ?? null,
      bootNotice: peekEngineBootNotice(),
    };
  });

  // Engine health metrics for diagnostics panel
  ipcMain.handle('engine:getHealthMetrics', async () => {
    try {
      const { getEngineHealthMonitor } = await import('../services/engine-health-monitor');
      const monitor = getEngineHealthMonitor();
      // Ensure polling is active (idempotent — guards against double-start)
      monitor.startPolling();
      const snapshot = monitor.getSnapshot();

      // Also include RPC latency stats
      const engine = await getSharedEngine();
      const latencyStats = engine.getLatencyStats();

      return {
        success: true,
        ...snapshot,
        rpcLatency: latencyStats,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return { success: false, error: errorMessage };
    }
  });

  // Transport state from the legacy engine.
  // Display-only status poll — uses the LIVE coalesced read so it can't pile up
  // behind a stalled engine message thread (e.g. a plugin editor loading) AND so
  // the playhead keeps moving during that stall (answered off the reader thread
  // from the audio-thread probe, Tier 2). Control-flow callers use the fresh path.
  ipcMain.handle('system:getTransportState', async () => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.transportGetStateLive();

      if (result.ok && result.data) {
        const state = result.data;
        // Calculate approximate measures from position and BPM
        const beatsPerSecond = state.bpm / 60;
        const currentBeat = state.position * beatsPerSecond;
        const currentMeasure = Math.floor(currentBeat / state.timeSignatureNumerator);

        // Calculate fractional measure position for smooth progress bar
        // measures = total measures elapsed (e.g., 2.75 = in 3rd measure at 75%)
        const fractionalMeasure = currentBeat / state.timeSignatureNumerator;

        return {
          success: true,
          isPlaying: state.isPlaying,
          isRecording: state.isRecording,
          isPaused: state.isPaused,
          position: state.position,
          bpm: state.bpm,
          measures: fractionalMeasure,
          currentMeasure: currentMeasure,
          timestamp: Date.now()
        };
      } else {
        return {
          success: false,
          isPlaying: false,
          measures: 0,
          currentMeasure: 0,
          timestamp: 0,
          error: result.error || 'Failed to get transport state'
        };
      }
    } catch (error) {
      return {
        success: false,
        isPlaying: false,
        measures: 0,
        currentMeasure: 0,
        timestamp: 0,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  // Audio test tone - loads ToneGenerator plugin and starts playback
  // This is useful for testing audio output without MIDI or external plugins
  ipcMain.handle('audio:testTone', userIntentHandler('audio:testTone', async (_, options?: { frequency?: number; level?: number }) => {
    try {
      console.log('[IPC] audio:testTone called with options:', options);
      const engine = await getEngineForTransport();
      const result = await engine.testTone(options?.frequency, options?.level);
      console.log('[IPC] Engine testTone result:', JSON.stringify(result));
      return result;
    } catch (error) {
      console.error('[IPC] audio:testTone error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  // Audio Engine status - used by ConnectionContext to check if the legacy engine is running
  ipcMain.handle('audioEngine:getStatus', async () => {
    try {
      const { getAudioEngineManager } = await import('../services/audio-engine-manager');
      const audioEngineManager = getAudioEngineManager();
      const status = await audioEngineManager.getStatus();
      return status;
    } catch (error) {
      console.error('[IPC] audioEngine:getStatus error:', error);
      return {
        status: 'error' as const,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  // Dialog API
  ipcMain.handle('dialog:showMessageBox', async (_, options: {
    type?: 'none' | 'info' | 'error' | 'question' | 'warning';
    title?: string;
    message: string;
    detail?: string;
    buttons?: string[];
  }) => {
    try {
      const result = await dialog.showMessageBox(mainWindow, {
        type: options.type || 'info',
        title: options.title,
        message: options.message,
        detail: options.detail,
        buttons: options.buttons || ['OK']
      });
      return { success: true, response: result.response };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // Toast API - send toast notifications to renderer
  ipcMain.handle('toast:show', async (_, options: {
    type?: 'success' | 'error' | 'warning' | 'info';
    title: string;
    message?: string;
    duration?: number;
  }) => {
    try {
      mainWindow.webContents.send('toast:show', options);
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  // S-555: the Cancel on the new engine's first plugin scan toast (plugin.cancelScan on the core).
  ipcMain.handle('pluginScan:cancel', async (): Promise<{ cancelled: boolean }> => {
    const { cancelCoreFirstScan } = await import('../services/core-first-scan');
    return { cancelled: await cancelCoreFirstScan() };
  });
}
