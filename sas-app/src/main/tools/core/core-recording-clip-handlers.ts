/** The one recording mutation enabled here is a bounded input clip-latch acknowledgment. */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { mkRemediation } from '../../services/next-steps-engine';
import { clearCoreRecordingInputClip } from '../../services/core-recording-clip-clear';

const ACTION = 'recording_clear_input_clip_indicator';
export async function recordingClipClearResult(work: () => Promise<void>): Promise<OperationResult> {
  try {
    await work();
    return { success: true, action: ACTION, message: 'Input clip clear acknowledged; a live input can clip again immediately.', changes: { acknowledged: true } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const detail = err instanceof PluginError ? err.details?.reason : undefined;
    const wireCode = err !== null && typeof err === 'object' && 'errorCode' in err && typeof err.errorCode === 'string' ? err.errorCode : undefined;
    const error = typeof detail === 'string' ? detail : wireCode ?? 'ENGINE_ERROR';
    const category = error === 'NO_PROJECT' || error === 'PROJECT_CHANGED_WHILE_WAITING' ? 'no_project_bound'
      : error === 'METHOD_NOT_FOUND' || error === 'NOT_AVAILABLE' ? 'engine_feature_unavailable' : 'engine_unreachable';
    return { success: false, action: ACTION, message, error, remediation: mkRemediation(category, {
      reason: message, retryable: false,
      fix: category === 'no_project_bound' ? 'Check the current project and its input meter before issuing another clear request.'
        : category === 'engine_feature_unavailable' ? 'This engine cannot clear the input clip indicator.'
          : 'Read the input meter before deciding to issue another clear request; the previous request may have applied.',
    }) };
  }
}

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;
export const CORE_RECORDING_CLIP_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  recording_clear_input_clip_indicator: async () => recordingClipClearResult(() => clearCoreRecordingInputClip()),
};
