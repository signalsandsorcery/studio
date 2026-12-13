/** Recording reads served by the existing Rust wire, without legacy DB/settings access. */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { CoreOperationCancelledError } from '../../services/core-operation-guard';
import { mkRemediation } from '../../services/next-steps-engine';
import { recordingReader, recordingReadError, readInputDevices, readInputLevel, type RecordingReader } from '../../services/core-recording-reads';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;
async function read(action: string, query: (reader: RecordingReader) => Promise<Record<string, unknown>>): Promise<OperationResult> {
  try {
    const changes = await query(await recordingReader());
    return { success: true, action, message: 'Read recording device state', changes };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = err instanceof PluginError ? err.details?.reason : undefined;
    const error = err instanceof CoreOperationCancelledError ? 'PROJECT_CHANGED_WHILE_WAITING' : typeof reason === 'string' ? reason : 'ENGINE_ERROR';
    const remediation = error === 'INVALID_PARAMS'
      ? mkRemediation('validation_failed', { reason: message, fix: 'Correct the supplied arguments using the tool schema, then retry.', retryable: false })
      : mkRemediation(error === 'NO_PROJECT' || error === 'PROJECT_CHANGED_WHILE_WAITING' ? 'no_project_bound' : 'engine_unreachable', { reason: message, retryable: false });
    return { success: false, action, message, error, remediation };
  }
}
const audio_list_input_devices: Handler = async () => read('audio_list_input_devices', async reader => ({ devices: await readInputDevices(reader) }));
const recording_get_input_level: Handler = async () => read('recording_get_input_level', async reader => ({ ...await readInputLevel(reader) }));
const audio_get_device_capabilities: Handler = async params => read('audio_get_device_capabilities', async reader => {
  if (typeof params.deviceId !== 'string' || !params.deviceId) throw recordingReadError('INVALID_PARAMS', 'deviceId is required.');
  const deviceId = params.deviceId;
  const capabilities = await reader.read(e => e.getAudioDeviceCapabilities(deviceId), d => typeof d.deviceId === 'string' && typeof d.name === 'string' && Number.isInteger(d.channelCount) && d.channelCount >= 0 && Array.isArray(d.availablePairs) && d.availablePairs.every(p => p != null && Number.isInteger(p.left) && Number.isInteger(p.right) && p.left > 0 && p.right > 0));
  // Rust early.rs echoes deviceId unchecked and reports Unknown/0/[] with no output device.
  // Do not turn those answers into a validated device or an available stereo pair.
  const supportedOutputPairs = capabilities.availablePairs.some(p => p.left === 1 && p.right === 2) ? [{ left: 1, right: 2 }] : [];
  return { capabilities, deviceIdValidated: false, supportedOutputPairs, routingLimitation: 'Hardware capabilities do not validate the requested device id. Core routing is limited to pair 1–2, when available.' };
});
export const CORE_RECORDING_READ_HANDLERS: Readonly<Record<string, Handler>> = { audio_list_input_devices, recording_get_input_level, audio_get_device_capabilities };
