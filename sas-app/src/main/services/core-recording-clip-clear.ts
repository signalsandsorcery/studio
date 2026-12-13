/** Clear only the session's input clip latch. No capture, settings, or project storage. */
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { PluginError } from '../../shared/types/plugin-sdk.types';
import type { CoreHostHandler } from './core-host-methods';
import { getCurrentCoreProject } from './core-project-state';
import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, CoreOperationCancelledError, type CoreOperationGuard } from './core-operation-guard';

function failure(reason: string, message: string): PluginError {
  return new PluginError('ENGINE_ERROR', message, { reason, retryable: false });
}

/** An RPC envelope alone is not an acknowledgment. Never coerce truthy values to success. */
function assertAcknowledged(result: BridgeResult<unknown>): void {
  if (!result.ok) throw failure(result.errorCode ?? 'ENGINE_ERROR', result.error ?? 'Input clip clear failed.');
  const data = result.data;
  if (data === null || typeof data !== 'object' || !('success' in data)) {
    throw failure('INVALID_ENGINE_RESPONSE', 'The engine did not acknowledge input clip clear.');
  }
  if (data.success === false) {
    const message = 'error' in data && typeof data.error === 'string' ? data.error : 'The engine refused input clip clear.';
    const code = 'errorCode' in data && typeof data.errorCode === 'string' ? data.errorCode : 'INPUT_CLIP_CLEAR_REFUSED';
    throw failure(code, message);
  }
  if (data.success !== true) throw failure('INVALID_ENGINE_RESPONSE', 'The input clip clear acknowledgment was not true.');
}

/** Private send path: every caller must supply the captured session guard. */
async function clearRecordingInputClip(check: CoreOperationGuard): Promise<void> {
  let sent = false;
  try {
    check();
    const engine = await getSharedEngine();
    check();
    sent = true;
    const result = await engine.clearRecordingInputClipIndicator();
    check();
    assertAcknowledged(result);
  } catch (err) {
    if (err instanceof CoreOperationCancelledError) {
      throw new PluginError('NO_PROJECT', sent
        ? 'The project session changed after input clip clear was sent; it may have applied and was not retried.'
        : 'The project session changed before input clip clear was sent.',
      { reason: 'PROJECT_CHANGED_WHILE_WAITING', sent, retryable: false });
    }
    throw err;
  }
}

export async function clearCoreRecordingInputClip(projectRef?: string): Promise<void> {
  const project = getCurrentCoreProject();
  if (!project || (projectRef !== undefined && project.id !== projectRef)) {
    throw new PluginError('NO_PROJECT', 'No matching core project is open for input clip clear.', { reason: 'NO_PROJECT', retryable: false });
  }
  const check = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('Project changed while clearing the input clip indicator.'));
  await clearRecordingInputClip(check);
}

/** Legacy clear has no audioCapture gate: clearing a latch does not open or record an input. */
const clearRecordingInputClipIndicator: CoreHostHandler = async call => clearCoreRecordingInputClip(call.projectRef);
export const CORE_RECORDING_CLIP_HOST_HANDLERS: Readonly<Record<string, CoreHostHandler>> = { clearRecordingInputClipIndicator };
