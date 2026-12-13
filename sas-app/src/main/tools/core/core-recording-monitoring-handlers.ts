/** Acknowledgments only: neither legacy nor Rust monitoring provides audible loopback. */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { mkRemediation } from '../../services/next-steps-engine';
import { CoreOperationCancelledError } from '../../services/core-operation-guard';
import { requestCoreInputMonitoring, type MonitoringAction } from '../../services/core-recording-monitoring';

export async function recordingMonitoringResult(action: MonitoringAction, params: Record<string, unknown>): Promise<OperationResult> {
  try {
    await requestCoreInputMonitoring(action, params);
    return { success: true, action, message: action === 'input_monitoring_start'
      ? 'Input metering request acknowledged; this does not route input audio to the output.'
      : 'Stop input metering request acknowledged; active recording may keep input monitoring open.',
    changes: { acknowledged: true } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const reason = err instanceof PluginError ? err.details?.reason : undefined;
    const wireCode = err !== null && typeof err === 'object' && 'errorCode' in err && typeof err.errorCode === 'string' ? err.errorCode : undefined;
    const error = err instanceof CoreOperationCancelledError ? 'PROJECT_CHANGED_WHILE_WAITING'
      : typeof reason === 'string' ? reason : wireCode ?? 'ENGINE_ERROR';
    const category = error === 'NO_PROJECT' || error === 'PROJECT_CHANGED_WHILE_WAITING' ? 'no_project_bound'
      : error === 'INVALID_PARAMS' ? 'validation_failed'
        : error === 'METHOD_NOT_FOUND' || error === 'NOT_AVAILABLE' ? 'engine_feature_unavailable' : 'engine_unreachable';
    return { success: false, action, message, error, remediation: mkRemediation(category, {
      reason: message, retryable: false,
      fix: category === 'validation_failed' ? 'Supply a string deviceId or omit it for the configured/default input.'
        : category === 'no_project_bound' ? 'Check the current core project before issuing another metering request.'
          : 'Inspect the input meter and recording state before another request; a sent request may have applied.',
    }) };
  }
}
type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;
export const CORE_RECORDING_MONITORING_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  input_monitoring_start: params => recordingMonitoringResult('input_monitoring_start', params),
  input_monitoring_stop: params => recordingMonitoringResult('input_monitoring_stop', params),
};
