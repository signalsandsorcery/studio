/** Input metering only. A stop acknowledgment may be a no-op during capture. */
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { PluginError } from '../../shared/types/plugin-sdk.types';
import { getCurrentCoreProject } from './core-project-state';
import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, CoreOperationCancelledError, type CoreOperationGuard } from './core-operation-guard';

export type MonitoringAction = 'input_monitoring_start' | 'input_monitoring_stop';
function failure(reason: string, message: string): PluginError {
  return new PluginError('ENGINE_ERROR', message, { reason, retryable: false });
}
function assertAcknowledged(result: BridgeResult<unknown>): void {
  if (!result.ok) throw failure(result.errorCode ?? 'ENGINE_ERROR', result.error ?? 'Input metering request failed.');
  const data = result.data;
  if (data === null || typeof data !== 'object') throw failure('INVALID_ENGINE_RESPONSE', 'The engine did not acknowledge input metering.');
  if ('refused' in data) {
    throw failure(typeof data.refused === 'string' ? 'INPUT_MONITORING_REFUSED' : 'INVALID_ENGINE_RESPONSE',
      typeof data.refused === 'string' ? data.refused : 'Invalid input metering refusal.');
  }
  if ('success' in data && data.success === false) {
    throw failure('errorCode' in data && typeof data.errorCode === 'string' ? data.errorCode : 'INPUT_MONITORING_REFUSED',
      'error' in data && typeof data.error === 'string' ? data.error : 'The engine refused input metering.');
  }
  if (!('success' in data) || data.success !== true) throw failure('INVALID_ENGINE_RESPONSE', 'The input metering acknowledgment was not true.');
}

/** Private send path: no caller can omit the session guard. Never compensates or retries. */
async function send(action: MonitoringAction, deviceId: string, check: CoreOperationGuard): Promise<void> {
  let sent = false;
  try {
    check();
    const engine = await getSharedEngine();
    check();
    sent = true;
    const result = action === 'input_monitoring_start'
      ? await engine.startInputMonitoring(deviceId)
      : await engine.stopInputMonitoring();
    check();
    assertAcknowledged(result);
  } catch (err) {
    if (err instanceof CoreOperationCancelledError) {
      throw new PluginError('NO_PROJECT', sent
        ? 'The project session changed after the input metering request was sent; it may have applied and was not retried.'
        : 'The project session changed before the input metering request was sent.',
      { reason: 'PROJECT_CHANGED_WHILE_WAITING', sent, retryable: false });
    }
    throw err;
  }
}

export async function requestCoreInputMonitoring(action: MonitoringAction, params: Record<string, unknown>): Promise<void> {
  if (!getCurrentCoreProject()) throw new PluginError('NO_PROJECT', 'No core project is open for input metering.', { reason: 'NO_PROJECT', retryable: false });
  const check = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('Project changed during input metering.'));
  check();
  if (action === 'input_monitoring_start' && params.deviceId !== undefined && typeof params.deviceId !== 'string') {
    throw failure('INVALID_PARAMS', 'deviceId must be a string when supplied.');
  }
  await send(action, typeof params.deviceId === 'string' ? params.deviceId : '', check);
}
