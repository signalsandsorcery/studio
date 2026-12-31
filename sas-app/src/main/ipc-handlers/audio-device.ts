import { ipcMain, type BrowserWindow } from 'electron';
import { getEngineForTransport } from './engine-access';
import { lookAtInput, openInputForMeter } from '../../audio-engine/input-use';
import { store } from '../config-store';
import { markRecordingOffset, staleRecordingOffset } from '../services/recording-offset-mark';
import {
  ALLOWED_BUFFER_SIZES,
  BUFFER_SIZE_STORE_KEY,
  isAllowedBufferSize,
} from '../../shared/constants/audio-buffer';
import { DomainEventBus } from '../services/domain-event-bus';
import { userEventOptions, userExecuteOptions, userIntentHandler } from '../services/user-intent';
import { coreIpcViaTool } from '../services/core-ipc-tool-fork';
import { getCurrentCoreProject } from '../services/core-project-state';
import { previewInputLevelRefusal } from '../services/project-write-gate';
import { labInputLevel, offeredInputDevices } from '../services/input-device-requirements';

/** S-522 r2 (S-7): a core project is open (the device choice is then not persisted for the C++ engine). */
function isCoreProjectOpenNow(): boolean {
  return getCurrentCoreProject() !== null;
}

/**
 * Audio device IPC handlers (audioDevice:*): output/input device list + select,
 * input gain/level/monitoring, recording-latency calibration. Persists device
 * selections via the shared electron-store. Extracted verbatim from ipc.ts
 * (god-file split W8); relative import paths bumped one level. Takes the
 * BrowserWindow for input-level event forwarding.
 */
export function registerAudioDeviceHandlers(mainWindow: BrowserWindow): void {
  // ==========================================
  // Audio Device Handlers
  // ==========================================

  /**
   * List all available audio output devices
   */
  ipcMain.handle('audioDevice:list', async () => {
    try {
      console.log('[IPC] audioDevice:list called');
      const engine = await getEngineForTransport();
      const result = await engine.listAudioDevices();

      if (!result.ok) {
        console.error('[IPC] audioDevice:list error:', result.error);
        return { devices: [], error: result.error };
      }

      console.log('[IPC] audioDevice:list result:', result.data);
      return result.data;
    } catch (error) {
      console.error('[IPC] audioDevice:list error:', error);
      return {
        devices: [],
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });


  /**
   * Persist the user's audio buffer (block) size. Boot-time setting: the engine
   * reads it as `--buffer-size` on its next launch (see AudioEngineManager), so the
   * live device keeps its current buffer until the engine restarts. The renderer
   * offers "Restart engine now" (setup:restart-audio-engine) to apply immediately.
   * Validation-only here; no engine RPC. Mirrors the audio_set_buffer_size agent tool.
   */
  ipcMain.handle('audioDevice:setBufferSize', userIntentHandler('audioDevice:setBufferSize', async (_, { samples }: { samples: number }) => {
    try {
      if (!isAllowedBufferSize(samples)) {
        return {
          success: false,
          error: `Unsupported buffer size ${samples}. Allowed: ${ALLOWED_BUFFER_SIZES.join(', ')}.`,
        };
      }
      store.set(BUFFER_SIZE_STORE_KEY, samples);
      console.log('[IPC] audioDevice:setBufferSize - saved to store:', samples);
      return { success: true, samples, restartRequired: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));

  // ==========================================
  // Phase 8.3 — platform-owned audio input + latency calibration.
  //
  // Mirrors the existing audioDevice:list / set / getCurrent surface
  // for input devices, so the AudioRoutingPanel can configure both
  // input and output through the same context.
  // ==========================================

  ipcMain.handle('audioDevice:listInputs', async () => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.listInputDevices();
      if (!result.ok) {
        return { devices: [], error: result.error };
      }
      return result.data ? { ...result.data, devices: offeredInputDevices(result.data.devices) } : result.data;
    } catch (error) {
      return {
        devices: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  ipcMain.handle('audioDevice:getCurrentInput', async () => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.getCurrentAudioInputDevice();
      if (!result.ok) {
        return { deviceId: null, label: null, error: result.error };
      }
      return result.data;
    } catch (error) {
      return {
        deviceId: null,
        label: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  ipcMain.handle('audioDevice:setInput', userIntentHandler('audioDevice:setInput', async (_, { deviceId }: { deviceId: string }) => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.setAudioInputDevice(deviceId);
      if (!result.ok) {
        return { success: false, error: result.error };
      }
      store.set('audioDevice.selectedInputId', deviceId);
      // Broadcast so the Recorder panel (and any other consumer of
      // `getCurrentInputDevice`) refetches without requiring a restart.
      // Plugins receive this through `host.onInputDeviceChange(...)`,
      // which the renderer-side plugin host bridges to this channel.
      try {
        mainWindow.webContents.send('audioDevice:input-changed', { deviceId });
      } catch {
        // Window may have been destroyed; ignore.
      }
      return result.data;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));

  ipcMain.handle(
    'audioDevice:setRecordingLatencyOffset',
    userIntentHandler('audioDevice:setRecordingLatencyOffset', async (_, { samples }: { samples: number }) => {
      try {
        // J17 (S-871): on a core project the offset is input_set_latency's core body (machine-global, read back)
        if (isCoreProjectOpenNow()) return await coreIpcViaTool('input_set_latency', { samples }, userExecuteOptions());
        const engine = await getEngineForTransport();
        const result = await engine.setRecordingLatencyOffsetSamples(samples);
        if (!result.ok) {
          return { success: false, error: result.error };
        }
        store.set('audioDevice.recordingLatencyOffsetSamples', samples);
        await markRecordingOffset();
        return result.data;
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })
  );

  ipcMain.handle('audioDevice:getRecordingLatencyOffset', async () => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.getRecordingLatencyOffsetSamples();
      if (!result.ok) {
        return { samples: 0, error: result.error };
      }
      const samples = result.data?.samples ?? 0;
      const stale = await staleRecordingOffset(samples, {
        input: async () => (await engine.getCurrentAudioInputDevice()).data?.deviceId ?? null,
        // The device itself: getCurrentAudioDevice names its pair of channels, which is the same for all devices with two.
        output: async () => (await engine.listOutputDevices()).data?.current ?? null,
      });
      return { ...result.data, samples, ...(stale ? { measureAgain: stale } : {}) };
    } catch (error) {
      return {
        samples: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  // Phase 8.8 — input gain + level meter + auto-set probe IPC handlers.
  ipcMain.handle('audioDevice:setInputGain', userIntentHandler('audioDevice:setInputGain', async (_, { db }: { db: number }) => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.setRecordingInputGainDb(db);
      if (!result.ok) {
        return { success: false, error: result.error };
      }
      store.set('audioDevice.recordingInputGainDb', db);
      return result.data;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));

  ipcMain.handle('audioDevice:getInputGain', async () => {
    try {
      const engine = await getEngineForTransport();
      const result = await engine.getRecordingInputGainDb();
      if (!result.ok) {
        return { db: 0, error: result.error };
      }
      return result.data;
    } catch (error) {
      return {
        db: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  // S-903 (review MED-1, D-714): the preview opens no input. The meter reads silent and inactive, with the preview's
  // words (`error`) and code (`errorCode`); the engine is not asked (its input_monitoring twins are refused too).
  // #575: with the store-recording lab switch on, a core project's meter reads the core's input level.
  // Only the settings page's meter asks here, and its asking keeps the input open that it opened (input-use.ts).
  ipcMain.handle('audioDevice:getInputLevel', () => lookAtInput(async () =>
    (await labInputLevel(isCoreProjectOpenNow(), async () => (await getEngineForTransport()).getRecordingInputLevel())) ??
    previewInputLevelRefusal()));

  // J17: wrapped (a person's clear is a user intent, the s390 guard's rule; it was the one unwrapped mutating channel)
  ipcMain.handle('audioDevice:clearInputClipIndicator', userIntentHandler('audioDevice:clearInputClipIndicator', async () => {
    try {
      // J17 (S-871): on a core project the clear is recording_clear_input_clip_indicator's core body
      if (isCoreProjectOpenNow()) return await coreIpcViaTool('recording_clear_input_clip_indicator', {}, userExecuteOptions());
      const engine = await getEngineForTransport();
      const result = await engine.clearRecordingInputClipIndicator();
      if (!result.ok) {
        return { success: false, error: result.error };
      }
      return result.data;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));

  // The settings page opens the input for its meter. A command (input_monitoring_start) does not come this way.
  ipcMain.handle('audioDevice:startInputMonitoring', userIntentHandler('audioDevice:startInputMonitoring', (_, { deviceId }: { deviceId: string }) => openInputForMeter(deviceId, async () => {
    try {
      // J17 (S-871): on a core project the input meter is input_monitoring_start's core body
      if (isCoreProjectOpenNow()) return await coreIpcViaTool('input_monitoring_start', typeof deviceId === 'string' && deviceId !== '' ? { deviceId } : {}, userExecuteOptions());
      const engine = await getEngineForTransport();
      const result = await engine.startInputMonitoring(deviceId);
      if (!result.ok) {
        return { success: false, error: result.error };
      }
      return result.data;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  })));

  ipcMain.handle('audioDevice:stopInputMonitoring', userIntentHandler('audioDevice:stopInputMonitoring', async () => {
    try {
      // J17 (S-871): on a core project the input meter's stop is input_monitoring_stop's core body
      if (isCoreProjectOpenNow()) return await coreIpcViaTool('input_monitoring_stop', {}, userExecuteOptions());
      const engine = await getEngineForTransport();
      const result = await engine.stopInputMonitoring();
      if (!result.ok) {
        return { success: false, error: result.error };
      }
      return result.data;
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }));

  /**
   * Auto-set the input gain from a short level probe (S-866 A1: level reads, no recording)
   * (~1.5s by default), measuring the peak post-gain, and choosing a
   * new gain such that the peak lands at the configured target dBFS
   * (default -6dBFS). The result is persisted via the same path as
   * setInputGain.
   *
   * If the input is silent (peak below the noise floor), the probe
   * leaves the gain alone and returns the current value with a flag.
   *
   * Phase 4 (chat/UI parity): the probe body lives in
   * input-calibration-service.ts, shared with the `input_set_gain` agent
   * tool. Behavior is unchanged.
   */
  ipcMain.handle(
    'audioDevice:autoSetInputGain',
    userIntentHandler('audioDevice:autoSetInputGain', async (_, opts: { captureMs?: number; targetDb?: number; noiseFloorDb?: number } = {}) => {
      const { autoCalibrateInputGain } = await import('../services/input-calibration-service');
      return lookAtInput(() => autoCalibrateInputGain(opts));
    })
  );

  /**
   * Calibrate: the body of `input_set_latency` with probe=true, so the button and the command measure and save alike. Not
   * the tool itself: that asks the person first, who has just pressed the button that says what will be heard.
   */
  ipcMain.handle(
    'audioRouting:probeMicLatency',
    userIntentHandler('audioRouting:probeMicLatency', async () => {
      const { recordingLatencyResult } = await import('../tools/core/core-recording-latency-handlers');
      const { success, error, message, changes, events } = await lookAtInput(() => recordingLatencyResult({ probe: true }));
      if (!success) return { success, samples: 0, error: message, errorCode: error };
      for (const event of events ?? []) DomainEventBus.getInstance().emit({ ...event, ...userEventOptions() });
      return { success, samples: Number(changes?.samples ?? 0), message };
    })
  );
}
