/**
 * S-468 (S-462 / doc 12 R15): put the user's stored input settings back on a fresh engine.
 *
 * The input device, input gain and recording latency offset live only in engine memory. The app persists
 * them to electron-store (`audioDevice.selectedInputId`, `audioDevice.recordingInputGainDb`,
 * `audioDevice.recordingLatencyOffsetSamples`, written by the audio-device IPC handlers and the calibration
 * probes) but never read them back, so every launch and every engine restart silently reverted to the system
 * input, 0 dB and an uncalibrated 0-sample offset while Settings still showed the saved values.
 *
 * Best-effort: each setting is applied on its own, every failure is logged, nothing throws. A stored input
 * device is applied only if the engine still lists it (an unplugged interface is skipped, never forced).
 */

export const INPUT_DEVICE_KEY = 'audioDevice.selectedInputId';
export const INPUT_GAIN_KEY = 'audioDevice.recordingInputGainDb';
export const LATENCY_OFFSET_KEY = 'audioDevice.recordingLatencyOffsetSamples';

interface Res {
  ok: boolean;
  error?: string;
}

export interface InputReapplyEngine {
  listInputDevices(): Promise<Res & { data?: { devices?: Array<{ deviceId: string }> } }>;
  setAudioInputDevice(deviceId: string): Promise<Res & { data?: unknown }>;
  setRecordingInputGainDb(db: number): Promise<Res & { data?: unknown }>;
  setRecordingLatencyOffsetSamples(samples: number): Promise<Res & { data?: unknown }>;
}

export interface InputReapplyOutcome {
  applied: string[];
  skipped: Array<{ key: string; reason: string }>;
}

/** A `{success:false}` inside an ok reply is a refusal too. */
function refused(r: Res & { data?: unknown }): string | null {
  if (!r.ok) return r.error ?? 'engine refused';
  const d = r.data;
  if (d !== null && typeof d === 'object' && (d as { success?: unknown }).success === false) return 'engine answered success:false';
  return null;
}

export async function reapplyStoredInputSettings(
  engine: InputReapplyEngine,
  read: (key: string) => unknown
): Promise<InputReapplyOutcome> {
  const out: InputReapplyOutcome = { applied: [], skipped: [] };
  const skip = (key: string, reason: string): void => {
    out.skipped.push({ key, reason });
  };

  const deviceId = read(INPUT_DEVICE_KEY);
  if (typeof deviceId === 'string' && deviceId !== '') {
    try {
      const list = await engine.listInputDevices();
      const devices = list.ok && Array.isArray(list.data?.devices) ? list.data.devices : null;
      if (!devices) {
        skip(INPUT_DEVICE_KEY, `input devices could not be listed: ${list.error ?? 'no device list'}`);
      } else if (!devices.some((d) => d.deviceId === deviceId)) {
        skip(INPUT_DEVICE_KEY, `stored input "${deviceId}" is not connected`);
      } else {
        const why = refused(await engine.setAudioInputDevice(deviceId));
        if (why) skip(INPUT_DEVICE_KEY, why);
        else out.applied.push(INPUT_DEVICE_KEY);
      }
    } catch (err) {
      skip(INPUT_DEVICE_KEY, err instanceof Error ? err.message : String(err));
    }
  }

  const gainDb = read(INPUT_GAIN_KEY);
  if (typeof gainDb === 'number' && Number.isFinite(gainDb)) {
    try {
      const why = refused(await engine.setRecordingInputGainDb(gainDb));
      if (why) skip(INPUT_GAIN_KEY, why);
      else out.applied.push(INPUT_GAIN_KEY);
    } catch (err) {
      skip(INPUT_GAIN_KEY, err instanceof Error ? err.message : String(err));
    }
  }

  const offset = read(LATENCY_OFFSET_KEY);
  if (typeof offset === 'number' && Number.isInteger(offset) && offset >= 0) {
    try {
      const why = refused(await engine.setRecordingLatencyOffsetSamples(offset));
      if (why) skip(LATENCY_OFFSET_KEY, why);
      else out.applied.push(LATENCY_OFFSET_KEY);
    } catch (err) {
      skip(LATENCY_OFFSET_KEY, err instanceof Error ? err.message : String(err));
    }
  }

  if (out.applied.length > 0 || out.skipped.length > 0) {
    console.log(
      `[InputSettings] re-applied ${out.applied.join(', ') || 'nothing'} to the engine` +
        (out.skipped.length > 0 ? `; skipped ${out.skipped.map((s) => `${s.key} (${s.reason})`).join('; ')}` : '')
    );
  }
  return out;
}

/** Production wiring: read the app's electron-store (lazily, so this module stays jest-safe). */
export async function reapplyStoredInputSettingsFromStore(engine: InputReapplyEngine): Promise<InputReapplyOutcome> {
  const { store } = await import('../index');
  return reapplyStoredInputSettings(engine, (key: string): unknown => store.get(key));
}
