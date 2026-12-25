/** B125 durable global latency, manual only. No legacy settings or capture. */
import { getSharedEngine } from '../../audio-engine/engine-client';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { LATENCY_CALIBRATION_OFF } from '../../shared/latency-calibration';
import { markRecordingOffset } from './recording-offset-mark';
import { getCurrentCoreProject } from './core-project-state';
import { captureCoreOperationGuard, composeCoreOperationGuards, currentCoreOperationGuard, runInCoreOperationGuard, CoreOperationCancelledError } from './core-operation-guard';

export class RecordingLatencyError extends Error {
  constructor(readonly code: string, message: string, readonly details: Record<string, unknown>) { super(message); }
}
const unknown = (): Record<string, unknown> => ({ applied: 'unknown', persisted: 'unknown' });
function record(v: unknown): v is Record<string, unknown> { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function evidence(result: BridgeResult<unknown>): Record<string, unknown> {
  const d = record(result.details) ? result.details : {};
  const expectedPersisted = result.errorCode === 'SETTINGS_COMMIT_UNCERTAIN' ? 'unknown' : false;
  const known = ['SETTINGS_WRITE_FAILED', 'SETTINGS_COMMIT_UNCERTAIN', 'SETTINGS_UNAVAILABLE'].includes(result.errorCode ?? '') &&
    d.applied === false && d.persisted === expectedPersisted;
  return { ...(known ? { applied: false, persisted: expectedPersisted } : unknown()),
    ...(typeof d.reason === 'string' ? { reason: d.reason } : {}),
    ...(typeof d.phase === 'string' ? { phase: d.phase } : {}) };
}
export async function setCoreRecordingLatency(params: Record<string, unknown>): Promise<{ samples: number; mode: 'manual'; persisted: true }> {
  let details: Record<string, unknown> = { applied: false, persisted: false };
  let dispatched = false;
  try {
    if (!getCurrentCoreProject()) throw new RecordingLatencyError('NO_PROJECT', 'No core project is open for recording latency.', details);
    const check = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('Project changed while setting recording latency.'));
    check();
    const hasSamples = params.samples !== undefined && params.samples !== null;
    const probe = params.probe === true || params.probe === 'true';
    if (hasSamples === probe) throw new RecordingLatencyError('INVALID_PARAMS', 'Pass samples only; probe and samples are mutually exclusive.', details);
    if (probe) throw new RecordingLatencyError('NOT_AVAILABLE', `${LATENCY_CALIBRATION_OFF} A known value can be set with samples.`, details);
    const samples = params.samples;
    if (typeof samples !== 'number' || !Number.isInteger(samples) || samples < 0 || samples > 2147483647) {
      throw new RecordingLatencyError('INVALID_PARAMS', 'samples must be a numeric integer from 0 through 2147483647.', details);
    }
    if (params.probe !== undefined && params.probe !== false) throw new RecordingLatencyError('INVALID_PARAMS', 'probe must be false or omitted for a manual offset.', details);
    const engine = await getSharedEngine();
    check();
    const peer = runInCoreOperationGuard(check, () => engine.captureCoreRecordingLatencyPeer());
    const current = (): void => { check(); peer.assertCurrent(); };
    current();
    dispatched = true;
    details = unknown();
    const result = await peer.setOnce(samples);
    if (!result.ok) {
      details = evidence(result);
      // The reply is evidence for the original request, even if its project changed meanwhile.
      throw new RecordingLatencyError(result.errorCode ?? 'ENGINE_ERROR', result.error ?? 'Recording latency update failed.', details);
    }
    if (!record(result.data) || result.data.success !== true || 'refused' in result.data || 'error' in result.data) {
      throw new RecordingLatencyError('INVALID_ENGINE_RESPONSE', 'The engine did not confirm durable recording latency.', details);
    }
    details = { applied: true, persisted: true };
    await markRecordingOffset();
    current();
    const readback = await peer.getOnce();
    current();
    if (!readback.ok || !record(readback.data) || !Number.isInteger(readback.data.samples) || readback.data.samples !== samples) {
      throw new RecordingLatencyError('LATENCY_READBACK_UNCONFIRMED', `The latency write was durably acknowledged, but runtime readback was not confirmed: ${readback.error ?? 'missing, invalid, or different samples'}.`, details);
    }
    return { samples, mode: 'manual', persisted: true };
  } catch (err) {
    if (err instanceof RecordingLatencyError) throw err;
    const code = err instanceof CoreOperationCancelledError ? 'PROJECT_CHANGED_WHILE_WAITING' : 'LATENCY_OPERATION_UNAVAILABLE';
    throw new RecordingLatencyError(code, `${err instanceof Error ? err.message : String(err)}${dispatched ? ' The original latency request was not retried or rolled back.' : ''}`, details);
  }
}
