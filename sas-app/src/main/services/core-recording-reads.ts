/** Read-only recording RPCs. No settings, capture, or legacy project storage. */
import { getCurrentCoreProject } from './core-project-state';
import { getSharedEngine } from '../../audio-engine/engine-client';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { PluginError, type AudioInputDevice } from '../../shared/types/plugin-sdk.types';
import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, type CoreOperationGuard } from './core-operation-guard';
import { offeredInputDevices } from './input-device-requirements';

export function recordingReadGuard(): CoreOperationGuard {
  if (!getCurrentCoreProject()) throw new PluginError('NO_PROJECT', 'No core project is open for recording reads.', { reason: 'NO_PROJECT', retryable: false });
  const check = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('Project changed while reading recording state.'));
  check();
  return check;
}

export function recordingReadError(reason: string, message: string): PluginError {
  return new PluginError('ENGINE_ERROR', message, { reason });
}

export async function recordingReader(): Promise<{
  read: <T>(query: (engine: Awaited<ReturnType<typeof getSharedEngine>>) => Promise<BridgeResult<T>>, valid: (data: T) => boolean) => Promise<T>;
  check: CoreOperationGuard;
}> {
  const check = recordingReadGuard();
  const engine = await getSharedEngine();
  check();
  return {
    check,
    async read<T>(query: (engine: Awaited<ReturnType<typeof getSharedEngine>>) => Promise<BridgeResult<T>>, valid: (data: T) => boolean): Promise<T> {
      check();
      const result = await query(engine);
      check();
      if (!result.ok) throw new PluginError('ENGINE_ERROR', result.error ?? 'Recording read failed', { reason: result.errorCode ?? 'ENGINE_ERROR', retryable: result.retryable });
      if (result.data == null || !valid(result.data)) throw recordingReadError('INVALID_ENGINE_RESPONSE', 'The engine returned invalid recording data.');
      return result.data;
    },
  };
}

export type RecordingReader = Awaited<ReturnType<typeof recordingReader>>;
export function validInputDevice(d: AudioInputDevice): boolean {
  return d != null && typeof d.deviceId === 'string' && typeof d.label === 'string' && typeof d.isDefault === 'boolean' && Number.isInteger(d.channelCount) && d.channelCount >= 0;
}
export async function readInputDevices(reader: RecordingReader): Promise<{ devices: AudioInputDevice[] }> {
  return reader.read(e => e.listInputDevices(), d => {
    // Rust recording.rs also reports enumeration failure inside an otherwise successful RPC envelope.
    // An empty list without this field is valid (for example, a core with no input HAL).
    if (typeof d === 'object' && 'refused' in d) {
      if (typeof d.refused !== 'string' || !d.refused.trim()) {
        throw recordingReadError('INVALID_ENGINE_RESPONSE', 'The engine returned an invalid input-device refusal.');
      }
      throw recordingReadError('INPUT_DEVICE_LIST_REFUSED', `Input device enumeration refused: ${d.refused}`);
    }
    return Array.isArray(d.devices) && d.devices.every(validInputDevice);
  }).then((r) => ({ ...r, devices: offeredInputDevices(r.devices) }));
}
export async function readCurrentInput(reader: RecordingReader): Promise<{ deviceId: string | null; label: string | null }> {
  return reader.read(e => e.getCurrentAudioInputDevice(), d => (d.deviceId === null || typeof d.deviceId === 'string') && (d.label === null || typeof d.label === 'string'));
}
export async function readInputLevel(reader: RecordingReader): Promise<{ peakDb: number; peakLinear: number; clipped: boolean; active: boolean }> {
  return reader.read(e => e.getRecordingInputLevel(), d => Number.isFinite(d.peakDb) && Number.isFinite(d.peakLinear) && d.peakLinear >= 0 && typeof d.clipped === 'boolean' && typeof d.active === 'boolean');
}
