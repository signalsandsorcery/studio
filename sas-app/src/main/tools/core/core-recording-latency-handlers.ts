import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { RecordingLatencyError, setCoreRecordingLatency } from '../../services/core-recording-latency';
import { mkRemediation } from '../../services/next-steps-engine';
import { makeDomainEvent } from '../../../shared/types/domain-events';

/** The settings key a durable latency write announces (the offset the Settings pane shows). */
export const RECORDING_LATENCY_SETTING_KEY = 'audioDevice.recordingLatencyOffsetSamples';
export async function recordingLatencyResult(params: Record<string, unknown>): Promise<OperationResult> {
  const action = 'input_set_latency';
  try {
    const changes = await setCoreRecordingLatency(params);
    return { success: true, action, message: changes.mode === 'measured'
      ? `The recording delay is ${changes.samples} samples (${(changes.samples / changes.sampleRate * 1000).toFixed(1)} ms). New recordings on this computer use it.`
      : `Recording latency durably set to ${changes.samples} samples (machine-global).`, changes,
      events: [makeDomainEvent('settings:changed', { key: RECORDING_LATENCY_SETTING_KEY })] };
  } catch (err) {
    const error = err instanceof RecordingLatencyError ? err.code : 'ENGINE_ERROR';
    const errorDetails = err instanceof RecordingLatencyError ? err.details : { applied: 'unknown', persisted: 'unknown' };
    const message = err instanceof Error ? err.message : String(err);
    if (errorDetails.measured === false) {
      return { success: false, action, message, error, errorDetails,
        remediation: mkRemediation('audio_device_unavailable', { reason: message, retryable: errorDetails.retryable === true, fix: message }) };
    }
    const category = error === 'INVALID_PARAMS' ? 'validation_failed'
      : error === 'NO_PROJECT' || error === 'PROJECT_CHANGED_WHILE_WAITING' ? 'no_project_bound'
        : error === 'NOT_AVAILABLE' || error === 'METHOD_NOT_FOUND' ? 'engine_feature_unavailable' : 'engine_unreachable';
    return { success: false, action, message, error, errorDetails,
      remediation: mkRemediation(category, { reason: message, retryable: false,
        fix: errorDetails.persisted === 'unknown'
          ? 'The durable outcome is unknown. Reconcile the original engine request; SETTINGS_COMMIT_UNCERTAIN requires an engine restart before further settings writes. Do not replay or roll back automatically.'
          : errorDetails.persisted === true ? 'The original write was durably acknowledged. Reconcile the current project and engine state without replaying that write.'
            : category === 'validation_failed' ? 'Pass a numeric integer samples value from 0 through 2147483647.'
              : 'Resolve the reported refusal before making a new explicit request; this result does not resolve earlier uncertain writes.',
      }) };
  }
}
export const CORE_RECORDING_LATENCY_TOOL_HANDLERS = { input_set_latency: recordingLatencyResult };
