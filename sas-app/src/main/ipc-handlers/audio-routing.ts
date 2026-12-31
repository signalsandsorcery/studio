import { ipcMain } from 'electron';
import { getEngineForTransport } from './engine-access';
import { invalidateEngineSampleRateCache } from '../services/engine-sample-rate';
import { DomainEventBus } from '../services/domain-event-bus';
import { makeDomainEvent } from '../../shared/types/domain-events';
import {
  persistAndApplyAudioRoutingConfig,
  readAudioRoutingConfig,
} from '../services/audio-routing-service';
import { userEventOptions, userIntentHandler } from '../services/user-intent';
import { outputLossFollow } from '../services/output-loss-follow';
import { followBlockedByPick, forgetPickedOutputDevice, readPickedOutputDevice } from '../services/output-device-choice';

/**
 * Audio routing IPC handlers (audioRouting:*): device capabilities,
 * applyConfig / getConfig (both via audio-routing-service — one output
 * device + one stereo output pair for everything), useSystemDefault.
 */
export function registerAudioRoutingHandlers(): void {
  // ==========================================
  // Audio Routing (single stereo output)
  // ==========================================

  /**
   * Get device capabilities (channel count, available pairs)
   */
  ipcMain.handle('audioRouting:getDeviceCapabilities', async (_, { deviceId }: { deviceId: string }) => {
    try {
      console.log('[IPC] audioRouting:getDeviceCapabilities called - deviceId:', deviceId);
      const engine = await getEngineForTransport();
      const result = await engine.getAudioDeviceCapabilities(deviceId);

      if (!result.ok) {
        console.error('[IPC] audioRouting:getDeviceCapabilities error:', result.error);
        return { success: false, error: result.error };
      }

      console.log('[IPC] audioRouting:getDeviceCapabilities result:', JSON.stringify(result.data));
      return { success: true, data: result.data };
    } catch (error) {
      console.error('[IPC] audioRouting:getDeviceCapabilities error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });

  /**
   * Apply the audio routing configuration (output device + output pair).
   * Persists first, then applies — see persistAndApplyAudioRoutingConfig.
   */
  ipcMain.handle('audioRouting:applyConfig', userIntentHandler('audioRouting:applyConfig', async (_, config: unknown) => {
    const result = await persistAndApplyAudioRoutingConfig(config, getEngineForTransport);
    if (!result.ok) {
      // Config is already saved (when persisted), so the UI matches the store.
      console.error('[IPC] audioRouting:applyConfig engine error:', result.error);
      return { success: false, error: result.error, ...(result.cause !== undefined ? { cause: result.cause } : {}) };
    }
    console.log(
      '[IPC] audioRouting:applyConfig success - device:',
      result.config.outputDeviceId || '(current)',
      'pair:',
      `${result.config.outputPair.left}-${result.config.outputPair.right}`
    );
    DomainEventBus.getInstance().emit(
      makeDomainEvent(
        'audio-routing:applied',
        { outputPair: result.config.outputPair },
        userEventOptions()
      )
    );
    return { success: true };
  }));

  /**
   * Switch the engine's hardware output to the macOS system-default
   * device (follow-system-default). The renderer calls this on the
   * engine's `systemDefaultDeviceChanged` event and once at startup when
   * `config.followSystemDefault` is enabled. `switched: false` means the
   * engine was already on the default device.
   */
  ipcMain.handle('audioRouting:useSystemDefault', userIntentHandler('audioRouting:useSystemDefault', async () => {
    try {
      console.log('[IPC] audioRouting:useSystemDefault called');
      // D-825: a picked output device with follow off is the user's latest choice; a follow (at startup or on an OS
      // default change, possibly from stale renderer state) never moves the engine off it.
      if (await followBlockedByPick()) {
        console.log('[IPC] audioRouting:useSystemDefault skipped: a picked output device is in use');
        return { success: true, switched: false, skipped: 'pickedDevice' };
      }
      const engine = await getEngineForTransport();
      const result = await engine.useSystemDefaultAudioDevice();

      if (!result.ok || !result.data?.success) {
        const error = (!result.ok ? result.error : result.data?.error) ?? 'Engine refused device switch';
        console.warn('[IPC] audioRouting:useSystemDefault engine error:', error);
        return { success: false, error };
      }

      outputLossFollow().chosen(result.data.deviceName);
      // D-825: following the default: any picked device is forgotten (its launch flag with it).
      if ((await readPickedOutputDevice()) !== null) await forgetPickedOutputDevice();
      if (result.data.switched) {
        // New hardware = possibly a new negotiated sample rate; the cached
        // engine rate is stale (same invalidation applyConfig does).
        invalidateEngineSampleRateCache();
        console.log('[IPC] audioRouting:useSystemDefault switched to:', result.data.deviceName);
      }

      return {
        success: true,
        switched: result.data.switched ?? false,
        deviceName: result.data.deviceName,
      };
    } catch (error) {
      console.error('[IPC] audioRouting:useSystemDefault error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  }));

  /**
   * Get current audio routing configuration from store (normalized — configs
   * saved before the single-output collapse are migrated on read).
   */
  ipcMain.handle('audioRouting:getConfig', async () => {
    try {
      const config = await readAudioRoutingConfig();
      return { success: true, data: config };
    } catch (error) {
      console.error('[IPC] audioRouting:getConfig error:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  });
}
