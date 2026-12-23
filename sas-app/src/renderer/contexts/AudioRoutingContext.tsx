/**
 * AudioRoutingContext - State management for the audio output + input
 *
 * Everything plays on ONE stereo pair (`config.outputPair`) of one output
 * device: both decks, the sample preview and the master monitor chain.
 *
 * Key behavior:
 * - `outputPair` is the user's PREFERENCE and is never rewritten when the
 *   device changes: on a device without that pair the engine falls back to
 *   the default output / channels 1-2 at runtime, and the preference is
 *   honoured again when the interface returns (the panel shows the
 *   effective pair via resolveOutputPairForDevice)
 * - Configuration persisted to electron-store (main normalizes legacy configs)
 * - Changes applied to C++ engine via IPC
 */

import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useMemo,
  type ReactNode,
} from 'react';
import { isUnsupportedOnWeb } from '../services/unsupportedOnWeb';
import { runTool } from '../utils/run-tool';
import type {
  AudioRoutingConfig,
  AudioDeviceCapabilities,
  ChannelPair,
} from '../../shared/types/audio-routing.types';
import {
  DEFAULT_AUDIO_ROUTING_CONFIG,
  normalizeAudioRoutingConfig,
} from '../../shared/types/audio-routing.types';
import { plainError } from '../../shared/plain-error';

/**
 * S-871 P12: the words of a failed audio-device reply. A refusal carries them in `message` (and in `error` for the
 * write gate's replies); a core tool's reply keeps its typed code in `error`, so `message` wins. Never the bare code.
 */
export function audioReplyFailureText(
  result: { error?: string; message?: string; userMessage?: string } | null | undefined,
  fallback: string
): string {
  return result?.message ?? result?.userMessage ?? result?.error ?? fallback;
}

/** The reply of a monitoring or clip-latch call: a refusal is shown, never only logged (S-871 P12). */
type AudioDeviceReply = { success?: boolean; error?: string; message?: string; errorCode?: string } | null | undefined;
function failedReplyText(result: AudioDeviceReply, fallback: string): string | null {
  if (!result || result.success !== false) return null;
  return audioReplyFailureText(result, fallback);
}

/**
 * S-903 (red team NIT): the preview refuses input monitoring in every state (D-714). The panel asks for it on mount
 * and on every device change, actions the user did not take, so that refusal is a notice (its words), not an error.
 */
export function monitorReplyNotice(result: AudioDeviceReply): string | null {
  if (!result || result.success !== false || result.errorCode !== 'unsupported_in_core_project') return null;
  return audioReplyFailureText(result, 'Input monitoring is not available in this preview');
}

/**
 * Context value interface
 */
interface AudioInputDeviceInfo {
  deviceId: string;
  label: string;
  isDefault: boolean;
  channelCount: number;
}

interface AudioRoutingContextValue {
  /** Current routing configuration */
  config: AudioRoutingConfig;
  /** Whether config is loading */
  isLoading: boolean;
  /** Error message if any */
  error: string | null;
  /** S-903: a notice the panel shows without an error style (the preview's monitoring refusal), or null */
  notice: string | null;
  /** Current device capabilities */
  deviceCapabilities: AudioDeviceCapabilities | null;
  /** Available audio input devices (Phase 8.3 — platform-owned). */
  inputDevices: AudioInputDeviceInfo[];
  /** True while a latency-calibration probe is running. */
  isCalibratingLatency: boolean;
  /** True while an auto-gain probe is running (Phase 8.8). */
  isAutoSettingGain: boolean;
  /** Live input level (dBFS), updated by the renderer's polling loop. */
  inputLevelDb: number;
  /** Latched clip indicator from the engine — user clears explicitly. */
  inputClipped: boolean;

  /**
   * Set the output device
   */
  setOutputDevice: (deviceId: string) => Promise<void>;

  /**
   * Set the stereo pair everything plays on (1-based, e.g. {left:3,right:4})
   */
  setOutputPair: (pair: ChannelPair) => Promise<void>;

  /**
   * Refresh device capabilities
   */
  refreshDeviceCapabilities: () => Promise<void>;

  /**
   * Toggle follow-system-default-output. Enabling immediately snaps the
   * engine to the current macOS default output device.
   */
  setFollowSystemDefault: (enabled: boolean) => Promise<void>;

  /**
   * D-825: play through a hardware output device by its id (`audio_list_output_devices`), or `"default"` to follow
   * the system default again. Through the tool registry (`audio_use_output_device`): the engine switches live, the
   * pick is saved for the next launch and follow-system-default turns off (on again for `"default"`).
   */
  pickOutputDevice: (id: string) => Promise<{ success: boolean; error?: string }>;

  /**
   * Set the audio input device (Phase 8.3). Persists in the engine and
   * the renderer's local config; recorder plugin reads via
   * host.getCurrentInputDevice() and host.startTrackRecording() with no
   * args.
   */
  setInputDevice: (deviceId: string) => Promise<void>;

  /**
   * Set the round-trip mic-to-output latency offset (Phase 8.3).
   * Typically set by `runLatencyCalibration` rather than the user.
   */
  setRecordingLatencyOffsetSamples: (samples: number) => Promise<void>;

  /**
   * Run a one-shot latency-calibration probe against the configured
   * input device. Captures audio for ~250ms while the loop is playing,
   * decodes the resulting WAV, finds the first sample exceeding a
   * noise-floor threshold, and stores that offset. Resolves with the
   * measured value (also returned via `config.recordingLatencyOffsetSamples`).
   */
  runLatencyCalibration: () => Promise<number>;

  /**
   * Set the recording input gain in dB (Phase 8.8). Persisted in
   * electron-store + engine memory; applied to every audio block
   * before the always-on -1dBFS hard limiter.
   */
  setRecordingInputGainDb: (db: number) => Promise<void>;

  /**
   * Read the input level for a moment (no recording), measure the peak, and choose a
   * gain that lands the peak at the target dBFS (default -6dBFS).
   * Persists the chosen gain. If the input is silent, returns the
   * existing gain unchanged.
   */
  runAutoSetInputGain: () => Promise<{
    db: number;
    measuredPeakDb?: number;
    adjusted: boolean;
    reason?: string;
  }>;

  /** Reset the latched clip indicator (e.g. user clicks the clip light). */
  clearInputClipIndicator: () => Promise<void>;

  /**
   * S-228 (D-095): a component that SHOWS the input meter subscribes while mounted; the input level is
   * polled only while at least one does. Returns the unsubscribe.
   */
  subscribeInputMeter: () => () => void;
}

const AudioRoutingContext = createContext<AudioRoutingContextValue | null>(null);

/**
 * Hook to access audio routing context
 */
export function useAudioRouting(): AudioRoutingContextValue {
  const context = useContext(AudioRoutingContext);
  if (!context) {
    throw new Error('useAudioRouting must be used within an AudioRoutingProvider');
  }
  return context;
}

interface AudioRoutingProviderProps {
  children: ReactNode;
}

/**
 * Audio Routing Provider
 */
/**
 * The settings:changed key a durable latency write announces (main: core-recording-latency-handlers.ts
 * RECORDING_LATENCY_SETTING_KEY; a test pins the two). It names the app's stored offset (input-settings-reapply.ts
 * LATENCY_OFFSET_KEY).
 */
export const RECORDING_LATENCY_SETTING_KEY = 'audioDevice.recordingLatencyOffsetSamples';

export function AudioRoutingProvider({ children }: AudioRoutingProviderProps): JSX.Element {
  const [config, setConfig] = useState<AudioRoutingConfig>(DEFAULT_AUDIO_ROUTING_CONFIG);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deviceCapabilities, setDeviceCapabilities] = useState<AudioDeviceCapabilities | null>(
    null
  );
  const [inputDevices, setInputDevices] = useState<AudioInputDeviceInfo[]>([]);
  const [isCalibratingLatency, setIsCalibratingLatency] = useState(false);
  const [isAutoSettingGain, setIsAutoSettingGain] = useState(false);
  const [inputLevelDb, setInputLevelDb] = useState(-120);
  const [inputClipped, setInputClipped] = useState(false);
  const [inputMeterSubscribers, setInputMeterSubscribers] = useState(0);

  // Load saved config on mount and auto-select default device if none configured
  useEffect(() => {
    async function loadConfig(): Promise<void> {
      try {
        setIsLoading(true);
        setError(null); // Clear any stale errors

        const result = await window.electronAPI.audioRouting.getConfig();
        // Main normalizes (and migrates legacy cue/main configs); normalize
        // again here so a partial/older payload still hydrates every key the
        // panel reads — otherwise it crashes on `.toFixed()`.
        let loadedConfig: AudioRoutingConfig = normalizeAudioRoutingConfig(
          result.success && result.data ? result.data : DEFAULT_AUDIO_ROUTING_CONFIG
        );

        console.log('[AudioRoutingContext] Loaded config from store:', {
          success: result.success,
          outputDeviceId: loadedConfig.outputDeviceId,
          outputPair: loadedConfig.outputPair,
        });

        // Follow-system-default: align the engine's hardware output with
        // the OS default BEFORE enumerating devices/capabilities, so
        // everything below sees the right hardware. The engine persists
        // its device across runs and the OS default may have changed
        // while S&S was closed.
        if (loadedConfig.followSystemDefault !== false) {
          try {
            const followResult = await window.electronAPI.audioRouting.useSystemDefault();
            if (followResult.success && followResult.switched) {
              console.log(
                '[AudioRoutingContext] Startup: engine moved to system default output:',
                followResult.deviceName
              );
            }
          } catch (followErr) {
            console.warn('[AudioRoutingContext] Startup useSystemDefault failed (continuing):', followErr);
          }
        }

        // Get available devices
        const devicesResult = await window.electronAPI.audioDevice.list();
        const devices = devicesResult.devices || [];

        // If no device is selected, auto-select the default device
        if (!loadedConfig.outputDeviceId && devices.length > 0) {
          console.log('[AudioRoutingContext] No device configured, auto-selecting default...');
          // Find the default device, or use the first one
          const defaultDevice = devices.find(
            (d: { isDefault: boolean }) => d.isDefault
          ) || devices[0];

          if (defaultDevice && defaultDevice.id) {
            console.log('[AudioRoutingContext] Auto-selecting device:', defaultDevice.name);
            loadedConfig = { ...loadedConfig, outputDeviceId: defaultDevice.id };
          }
        }

        // Get device capabilities so the panel knows which pairs exist. The
        // stored outputPair is NOT rewritten when this device lacks it — the
        // engine falls back at runtime and the preference survives a device
        // switch (e.g. interface 3-4 → laptop → back to the interface).
        let deviceCaps: AudioDeviceCapabilities | null = null;
        if (loadedConfig.outputDeviceId) {
          try {
            const capResult = await window.electronAPI.audioRouting.getDeviceCapabilities(
              loadedConfig.outputDeviceId
            );
            if (capResult.success && capResult.data) {
              deviceCaps = capResult.data;
              setDeviceCapabilities(capResult.data);
            }
          } catch (capErr) {
            // Non-critical: we'll try again when user interacts
            console.warn('[AudioRoutingContext] Could not get device capabilities:', capErr);
          }
        }

        // ALWAYS apply config on startup to ensure engine has correct routing
        if (loadedConfig.outputDeviceId) {
          try {
            console.log('[AudioRoutingContext] Applying routing config on startup:', {
              outputPair: loadedConfig.outputPair,
              deviceChannelCount: deviceCaps?.channelCount,
            });
            await window.electronAPI.audioRouting.applyConfig(loadedConfig);
            console.log('[AudioRoutingContext] Config applied to engine successfully');
          } catch (applyErr) {
            // Non-critical: engine might not be ready yet, config is still saved
            console.warn('[AudioRoutingContext] Could not apply config to engine (will retry on next change):', applyErr);
          }
        }

        setConfig(loadedConfig);

        // Config loaded successfully - ensure error is cleared
        setError(null);
      } catch (err) {
        console.error('[AudioRoutingContext] Error loading config:', err);
        setError(plainError(err));
      } finally {
        setIsLoading(false);
      }
    }
    loadConfig();
  }, []);

  // Subscribe to audio device changes from engine
  useEffect(() => {
    if (!window.electronAPI?.engine?.onAudioDevicesChanged) {
      return;
    }

    console.log('[AudioRoutingContext] Subscribing to audio device changes');

    const cleanup = window.electronAPI.engine.onAudioDevicesChanged((data: { devices: Array<{ id: string; name: string; isDefault: boolean; isEnabled: boolean }> }) => {
      // Without a list nothing is said about this output: an input was lost, or no output plays now (told as its own notice).
      if (!Array.isArray(data.devices)) return;
      console.log('[AudioRoutingContext] Audio devices changed:', data.devices.length, 'devices');

      // Check if current device still exists
      const currentDeviceExists = data.devices.some((d: { id: string }) => d.id === config.outputDeviceId);

      if (!currentDeviceExists && config.outputDeviceId) {
        console.log('[AudioRoutingContext] Current device no longer available:', config.outputDeviceId);

        // Find new device to use
        const defaultDevice = data.devices.find((d: { isDefault: boolean }) => d.isDefault) || data.devices[0];

        if (defaultDevice) {
          // Show toast notification
          window.electronAPI.toast.show({
            type: 'warning',
            title: 'Audio Device Disconnected',
            message: `Switched to: ${defaultDevice.name}`,
            duration: 5000
          });

          // Switch to new device - use the API directly to avoid stale closure.
          // outputPair is kept (the engine falls back when the device lacks it).
          window.electronAPI.audioRouting.applyConfig({
            ...config,
            outputDeviceId: defaultDevice.id
          }).then(() => {
            console.log('[AudioRoutingContext] Auto-switched to device:', defaultDevice.name);
            setConfig(prev => ({ ...prev, outputDeviceId: defaultDevice.id }));
          }).catch((err: Error) => {
            console.error('[AudioRoutingContext] Failed to switch device:', err);
          });
        } else {
          // No devices available
          window.electronAPI.toast.show({
            type: 'error',
            title: 'No Audio Devices',
            message: 'No audio output devices available',
            duration: 5000
          });
        }
      }
    });

    return cleanup;
  }, [config.outputDeviceId, config]);

  /**
   * Apply config changes to engine and persist
   */
  const applyConfig = useCallback(async (newConfig: AudioRoutingConfig): Promise<void> => {
    try {
      setError(null);
      console.log('[AudioRoutingContext] applyConfig:', {
        outputDeviceId: newConfig.outputDeviceId,
        outputPair: newConfig.outputPair,
      });
      const result = await window.electronAPI.audioRouting.applyConfig(newConfig);
      if (!result.success) {
        // Engine had issues but config was saved to store by IPC handler
        console.warn('[AudioRoutingContext] Engine returned error (config still saved):', result.error);
      }
      // Update local state - config was already persisted by IPC handler
      setConfig(newConfig);
    } catch (err) {
      console.error('[AudioRoutingContext] Error applying config:', err);
      // Only show user-actionable errors, not internal engine errors
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!errMsg.includes('deviceId is required') && !errMsg.includes('No audio output')) {
        setError(plainError(errMsg));
      }
      throw err;
    }
  }, []);

  /**
   * Set output device
   */
  const setOutputDevice = useCallback(
    async (deviceId: string): Promise<void> => {
      if (!deviceId) {
        console.warn('[AudioRoutingContext] setOutputDevice called with empty deviceId, ignoring');
        return;
      }

      setError(null); // Clear any existing errors

      // Refresh device capabilities for the new device
      try {
        const capResult = await window.electronAPI.audioRouting.getDeviceCapabilities(deviceId);
        if (capResult.success && capResult.data) {
          setDeviceCapabilities(capResult.data);
          await applyConfig({ ...config, outputDeviceId: deviceId });
        } else {
          // Log but don't fail - might be a timing issue with the engine
          console.warn('[AudioRoutingContext] Could not get device capabilities:', capResult.error);
          // Still try to apply the config
          await applyConfig({ ...config, outputDeviceId: deviceId });
        }
      } catch (err) {
        console.error('[AudioRoutingContext] Error setting output device:', err);
        // Only show user-actionable errors
        const errMsg = err instanceof Error ? err.message : String(err);
        if (!errMsg.includes('deviceId is required') && !errMsg.includes('No audio output')) {
          setError(plainError(errMsg));
          throw err;
        }
      }
    },
    [config, applyConfig]
  );

  /**
   * Re-validate a config against current hardware after the engine's
   * PHYSICAL output device changed (follow-system-default): refresh
   * capabilities and re-apply so the engine picks up the new device. The
   * outputPair preference is kept (engine falls back if the device lacks it).
   */
  const revalidateAfterHardwareSwitch = useCallback(
    async (baseConfig: AudioRoutingConfig): Promise<void> => {
      if (!baseConfig.outputDeviceId) return;
      try {
        const capResult = await window.electronAPI.audioRouting.getDeviceCapabilities(
          baseConfig.outputDeviceId
        );
        if (capResult.success && capResult.data) {
          setDeviceCapabilities(capResult.data);
          await applyConfig(baseConfig);
        } else {
          await applyConfig(baseConfig);
        }
      } catch (err) {
        console.warn('[AudioRoutingContext] Post-switch revalidation failed:', err);
      }
    },
    [applyConfig]
  );

  /** D-825: see {@link AudioRoutingContextValue.pickOutputDevice}. */
  const pickOutputDevice = useCallback(
    async (id: string): Promise<{ success: boolean; error?: string }> => {
      const r = await runTool('audio_use_output_device', { id });
      if (!r.success) {
        const why = typeof r.error === 'string' ? r.error : typeof r.message === 'string' ? r.message : 'The output device was not changed. Check that it is connected, then try again.';
        return { success: false, error: why };
      }
      // The tool stored the follow flag already; keep this state (and the stored routing config) the same, and
      // re-read the new device's channel pairs.
      const next: AudioRoutingConfig = { ...config, followSystemDefault: id === 'default' };
      if (next.outputDeviceId) await revalidateAfterHardwareSwitch(next);
      else await applyConfig(next);
      return { success: true };
    },
    [config, applyConfig, revalidateAfterHardwareSwitch]
  );

  /**
   * Toggle follow-system-default. Enabling immediately snaps the engine
   * to the current macOS default output device.
   */
  const setFollowSystemDefault = useCallback(
    async (enabled: boolean): Promise<void> => {
      const next: AudioRoutingConfig = { ...config, followSystemDefault: enabled };
      await applyConfig(next);
      if (!enabled) return;
      try {
        const result = await window.electronAPI.audioRouting.useSystemDefault();
        if (result.success && result.switched) {
          window.electronAPI.toast.show({
            type: 'info',
            title: 'Audio Output Switched',
            message: `Following system output: ${result.deviceName ?? 'system default'}`,
            duration: 5000,
          });
          await revalidateAfterHardwareSwitch(next);
        }
      } catch (err) {
        console.warn('[AudioRoutingContext] useSystemDefault after toggle failed:', err);
      }
    },
    [config, applyConfig, revalidateAfterHardwareSwitch]
  );

  // Follow the macOS system-default output device. The engine broadcasts
  // systemDefaultDeviceChanged on every OS-default switch (CoreAudio
  // watcher); when following is enabled we ask the engine to move its
  // hardware output, then re-validate routing against the new device.
  useEffect(() => {
    if (!window.electronAPI?.engine?.onSystemDefaultDeviceChanged) {
      return;
    }

    const cleanup = window.electronAPI.engine.onSystemDefaultDeviceChanged(
      (data: { deviceName: string; isCurrent: boolean }) => {
        if (config.followSystemDefault === false) {
          console.log(
            '[AudioRoutingContext] System default output changed (follow disabled):',
            data.deviceName
          );
          return;
        }
        if (data.isCurrent) {
          return; // Engine is already on the new default.
        }

        console.log('[AudioRoutingContext] Following system default output:', data.deviceName);
        window.electronAPI.audioRouting
          .useSystemDefault()
          .then(async (result) => {
            if (!result.success) {
              console.warn('[AudioRoutingContext] useSystemDefault failed:', result.error);
              return;
            }
            if (result.switched) {
              window.electronAPI.toast.show({
                type: 'info',
                title: 'Audio Output Switched',
                message: `Following system output: ${result.deviceName ?? data.deviceName}`,
                duration: 5000,
              });
              await revalidateAfterHardwareSwitch(config);
            }
          })
          .catch((err: Error) => {
            console.error('[AudioRoutingContext] useSystemDefault error:', err);
          });
      }
    );

    return cleanup;
  }, [config, revalidateAfterHardwareSwitch]);

  /**
   * Set the input device (Phase 8.3 — platform-owned).
   * Persists in the engine + electron-store + local config so plugins
   * can read it via host.getCurrentInputDevice().
   *
   * Phase 8.9: also (re)starts pre-record monitoring on the new device
   * so the level meter starts animating immediately.
   */
  const setInputDevice = useCallback(
    async (deviceId: string): Promise<void> => {
      setError(null);
      try {
        const result = await window.electronAPI.audioDevice.setInput(deviceId);
        if (!result.success) {
          throw new Error(audioReplyFailureText(result, 'The input device could not be set'));
        }
        setConfig((prev) => ({ ...prev, inputDeviceId: deviceId }));
        // Re-arm the monitor on the new device. Empty deviceId =
        // "no input configured" → stop monitoring instead. S-871 P12: a refused
        // monitor request is shown (it used to fail without a word).
        const monitor = deviceId
          ? await window.electronAPI.audioDevice.startInputMonitoring(deviceId).catch((err) => {
              console.warn('[AudioRoutingContext] startInputMonitoring failed:', err);
              return null;
            })
          : await window.electronAPI.audioDevice.stopInputMonitoring().catch(() => null);
        const monitorNotice = monitorReplyNotice(monitor);
        // In a browser the microphone opens with the meter, so there is nothing to start.
        const monitorFailure = monitorNotice || isUnsupportedOnWeb(monitor) ? null : failedReplyText(monitor, 'Input monitoring is not available');
        if (monitorNotice) setNotice(monitorNotice);
        if (monitorFailure) setError(plainError(monitorFailure));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(plainError(msg));
        throw err;
      }
    },
    []
  );

  /**
   * Set the round-trip mic-to-output latency offset (Phase 8.3).
   * Persists in the engine + electron-store + local config.
   */
  const setRecordingLatencyOffsetSamples = useCallback(
    async (samples: number): Promise<void> => {
      setError(null);
      try {
        const result = await window.electronAPI.audioDevice.setRecordingLatencyOffset(samples);
        if (!result.success) {
          throw new Error(audioReplyFailureText(result, 'The latency offset could not be set'));
        }
        setConfig((prev) => ({ ...prev, recordingLatencyOffsetSamples: samples }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(plainError(msg));
        throw err;
      }
    },
    []
  );

  /**
   * Run a one-shot latency-calibration probe. The main process records
   * ~250ms from the configured input, decodes the WAV in-process via
   * wav-internals, finds the first sample exceeding the noise-floor
   * threshold, and persists the result. We just update local state.
   *
   * Lives in the platform context (not the recorder plugin) so any
   * input-using plugin gets the calibrated offset for free.
   */
  const runLatencyCalibration = useCallback(async (): Promise<number> => {
    if (isCalibratingLatency) return config.recordingLatencyOffsetSamples;
    if (!config.inputDeviceId) {
      throw new Error('Configure an input device before calibrating');
    }
    setIsCalibratingLatency(true);
    setError(null);
    try {
      const result = await window.electronAPI.audioRouting.probeMicLatency({});
      if (result.error) {
        throw new Error(audioReplyFailureText(result, 'Latency calibration failed'));
      }
      const samples = result.samples ?? 0;
      // Main already persisted to engine + store; update local config so
      // the UI reflects the change without an extra round-trip.
      setConfig((prev) => ({ ...prev, recordingLatencyOffsetSamples: samples }));
      return samples;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(plainError(msg));
      throw err;
    } finally {
      setIsCalibratingLatency(false);
    }
  }, [config.inputDeviceId, config.recordingLatencyOffsetSamples, isCalibratingLatency]);

  /**
   * Set the recording input gain in dB (Phase 8.8). Persists in the
   * engine + electron-store + local config so the slider value
   * survives restarts.
   */
  const setRecordingInputGainDb = useCallback(
    async (db: number): Promise<void> => {
      setError(null);
      try {
        const result = await window.electronAPI.audioDevice.setInputGain(db);
        if (!result.success) {
          throw new Error(audioReplyFailureText(result, 'The input gain could not be set'));
        }
        setConfig((prev) => ({ ...prev, recordingInputGainDb: db }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(plainError(msg));
        throw err;
      }
    },
    []
  );

  /**
   * Run an auto-set probe (Phase 8.8). Records ~1.5s, finds the peak,
   * chooses a gain to land the peak at -6dBFS by default. Returns
   * whether an adjustment was made (silent input → no change).
   */
  const runAutoSetInputGain = useCallback(async (): Promise<{
    db: number;
    measuredPeakDb?: number;
    adjusted: boolean;
    reason?: string;
  }> => {
    if (isAutoSettingGain) {
      return { db: config.recordingInputGainDb, adjusted: false };
    }
    setIsAutoSettingGain(true);
    setError(null);
    try {
      const result = await window.electronAPI.audioDevice.autoSetInputGain({});
      if (result.error) {
        throw new Error(audioReplyFailureText(result, 'Auto-set input gain failed'));
      }
      setConfig((prev) => ({ ...prev, recordingInputGainDb: result.db }));
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(plainError(msg));
      throw err;
    } finally {
      setIsAutoSettingGain(false);
    }
  }, [config.recordingInputGainDb, isAutoSettingGain]);

  const subscribeInputMeter = useCallback((): (() => void) => {
    setInputMeterSubscribers((n: number): number => n + 1);
    let done = false;
    return (): void => {
      if (done) return;
      done = true;
      setInputMeterSubscribers((n: number): number => Math.max(0, n - 1));
    };
  }, []);

  const clearInputClipIndicator = useCallback(async (): Promise<void> => {
    try {
      const result = await window.electronAPI.audioDevice.clearInputClipIndicator();
      // S-871 P12: a refused clear is shown (the latch stays lit), never dropped without a word.
      const failure = failedReplyText(result, 'The clip indicator could not be cleared');
      if (failure) {
        setError(plainError(failure));
        return;
      }
      setInputClipped(false);
    } catch (err) {
      // Non-fatal; the latch will clear on its own once the audio
      // thread next sees a non-clipping block.
      console.warn('[AudioRoutingContext] clearInputClipIndicator failed:', err);
    }
  }, []);

  /**
   * Set the stereo pair everything plays on
   */
  const setOutputPair = useCallback(
    async (pair: ChannelPair): Promise<void> => {
      await applyConfig({ ...config, outputPair: { left: pair.left, right: pair.right } });
    },
    [config, applyConfig]
  );

  /**
   * Refresh device capabilities
   */
  const refreshDeviceCapabilities = useCallback(async (): Promise<void> => {
    if (!config.outputDeviceId) return;

    try {
      const result = await window.electronAPI.audioRouting.getDeviceCapabilities(
        config.outputDeviceId
      );
      if (result.success && result.data) {
        setDeviceCapabilities(result.data);
      }
    } catch (err) {
      console.error('[AudioRoutingContext] Error refreshing device capabilities:', err);
    }
  }, [config.outputDeviceId]);

  // Hydrate input devices + persisted input config on mount.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await window.electronAPI.audioDevice.listInputs();
        if (cancelled) return;
        if (!list.error && list.devices) {
          setInputDevices(list.devices);
        }
        const current = await window.electronAPI.audioDevice.getCurrentInput();
        if (!cancelled && !current.error && current.deviceId) {
          setConfig((prev) => ({ ...prev, inputDeviceId: current.deviceId ?? '' }));
          // Phase 8.9 — kick off pre-record monitoring so the meter
          // shows real values from app launch, not just after the user
          // hits Record.
          window.electronAPI.audioDevice
            .startInputMonitoring(current.deviceId)
            .then((monitor) => {
              const monitorNotice = monitorReplyNotice(monitor);
              const failure = monitorNotice || isUnsupportedOnWeb(monitor) ? null : failedReplyText(monitor, 'Input monitoring is not available');
              if (!cancelled && monitorNotice) setNotice(monitorNotice);
              if (!cancelled && failure) setError(plainError(failure));
            })
            .catch((err) => {
              console.warn('[AudioRoutingContext] initial startInputMonitoring failed:', err);
            });
        }
        const latency = await window.electronAPI.audioDevice.getRecordingLatencyOffset();
        if (!cancelled && !latency.error) {
          setConfig((prev) => ({
            ...prev,
            recordingLatencyOffsetSamples: latency.samples ?? 0,
          }));
        }
        const gain = await window.electronAPI.audioDevice.getInputGain();
        if (!cancelled && !gain.error) {
          setConfig((prev) => ({
            ...prev,
            recordingInputGainDb: gain.db ?? 0,
          }));
        }
      } catch (err) {
        console.warn('[AudioRoutingContext] Input device hydration failed:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // S-871 (jest-zero review LOW-1, D-475): an agent or CLI `input_set_latency` announces
  // settings:changed { key: RECORDING_LATENCY_SETTING_KEY }; an open Audio Routing panel re-reads the offset then,
  // so it never shows a stale value.
  useEffect(() => {
    const subscribe = (window as unknown as {
      electronAPI?: { events?: { onDomainEvent?: (type: string, cb: (event: { payload?: Record<string, unknown> }) => void) => () => void } };
    }).electronAPI?.events?.onDomainEvent;
    if (typeof subscribe !== 'function') return undefined;
    let live = true;
    const off = subscribe('settings:changed', (event) => {
      if (event?.payload?.key !== RECORDING_LATENCY_SETTING_KEY) return;
      void window.electronAPI.audioDevice
        .getRecordingLatencyOffset()
        .then((latency) => {
          if (live && !latency.error) setConfig((prev) => ({ ...prev, recordingLatencyOffsetSamples: latency.samples ?? 0 }));
        })
        .catch(() => undefined);
    });
    return () => {
      live = false;
      off();
    };
  }, []);

  // Phase 8.8 — poll the engine's input level to drive the level meter.
  // Runs at ~30Hz ONLY while a recording session is actually capturing
  // (engine sets `active: true`); backs off to ~2Hz when idle. The provider
  // is mounted app-wide (App.tsx), so a permanent 30Hz poll would fire a
  // renderer→main→engine RPC round-trip 30×/sec the whole time the app is
  // open, even when nobody is recording — the dominant idle-overhead source.
  // The 2Hz idle cadence is just enough to notice when capture starts.
  // S-228 (D-095): and only while a meter is on screen (`subscribeInputMeter` — the Settings
  // "Audio In / Out" meter is the one consumer of this level; the recorder panel polls its own).
  // Without one, nothing polls: the old idle 2Hz ran all session long.
  const inputMeterVisible = inputMeterSubscribers > 0;
  useEffect(() => {
    if (!inputMeterVisible) {
      setInputLevelDb(-120);
      return undefined;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async (): Promise<void> => {
      if (stopped) return;
      let active = false;
      try {
        const level = await window.electronAPI.audioDevice.getInputLevel();
        if (stopped) return;
        if (!level.error) {
          active = !!level.active;
          if (level.active) {
            setInputLevelDb(level.peakDb);
            if (level.clipped) setInputClipped(true);
          } else {
            // Engine isn't capturing — meter idles to floor.
            setInputLevelDb(-120);
          }
        }
      } catch {
        // Engine may not be up yet; just retry next tick.
      }
      if (!stopped) {
        // 30Hz while capturing for a smooth meter; 2Hz otherwise.
        timer = setTimeout(tick, active ? 33 : 500);
      }
    };
    tick();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [inputMeterVisible]);

  // Phase 8.9 — release the input device if the provider unmounts (app
  // shutdown). The engine's stopMonitoring is a no-op while a recording
  // session is active, so this is safe even mid-record.
  useEffect(() => {
    return () => {
      window.electronAPI.audioDevice.stopInputMonitoring().catch(() => {
        /* best-effort */
      });
    };
  }, []);

  const value = useMemo<AudioRoutingContextValue>(
    () => ({
      config,
      isLoading,
      error,
      notice,
      deviceCapabilities,
      inputDevices,
      isCalibratingLatency,
      isAutoSettingGain,
      inputLevelDb,
      inputClipped,
      setOutputDevice,
      setOutputPair,
      refreshDeviceCapabilities,
      setFollowSystemDefault,
      pickOutputDevice,
      setInputDevice,
      setRecordingLatencyOffsetSamples,
      runLatencyCalibration,
      setRecordingInputGainDb,
      runAutoSetInputGain,
      clearInputClipIndicator,
      subscribeInputMeter,
    }),
    [
      subscribeInputMeter,
      config,
      isLoading,
      error,
      notice,
      deviceCapabilities,
      inputDevices,
      isCalibratingLatency,
      isAutoSettingGain,
      inputLevelDb,
      inputClipped,
      setInputDevice,
      setRecordingLatencyOffsetSamples,
      runLatencyCalibration,
      setRecordingInputGainDb,
      runAutoSetInputGain,
      clearInputClipIndicator,
      setOutputDevice,
      setOutputPair,
      refreshDeviceCapabilities,
      setFollowSystemDefault,
      pickOutputDevice,
    ]
  );

  return <AudioRoutingContext.Provider value={value}>{children}</AudioRoutingContext.Provider>;
}

export default AudioRoutingContext;
