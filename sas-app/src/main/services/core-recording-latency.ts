/** B125 durable global latency: a number that is given, or one that the engine measures with clicks of its own. */
import { getSharedEngine } from '../../audio-engine/engine-client';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { DelayNotMeasuredError, measureRecordingDelay, type RecordingDelay } from './measure-recording-delay';
import { markRecordingOffset } from './recording-offset-mark';
import { recordingRefusalMessage, storeRecordingLab } from './store-recording-lab';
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
export async function setCoreRecordingLatency(params: Record<string, unknown>): Promise<{ samples: number; mode: 'manual'; persisted: true } | { samples: number; mode: 'measured'; persisted: true; sampleRate: number; uncertaintySamples: number }> {
  let details: Record<string, unknown> = { applied: false, persisted: false };
  let dispatched = false;
  try {
    if (!getCurrentCoreProject()) throw new RecordingLatencyError('NO_PROJECT', 'No core project is open for recording latency.', details);
    const check = composeCoreOperationGuards(currentCoreOperationGuard(), captureCoreOperationGuard('Project changed while setting recording latency.'));
    check();
    const hasSamples = params.samples !== undefined && params.samples !== null;
    const probe = params.probe === true || params.probe === 'true';
    if (hasSamples === probe) throw new RecordingLatencyError('INVALID_PARAMS', 'Pass either samples or probe=true, not both.', details);
    if (probe && !storeRecordingLab()) throw new RecordingLatencyError('NOT_AVAILABLE', recordingRefusalMessage(), details);
    const given = params.samples;
    if (!probe && (typeof given !== 'number' || !Number.isInteger(given) || given < 0 || given > 2147483647)) {
      throw new RecordingLatencyError('INVALID_PARAMS', 'samples must be a numeric integer from 0 through 2147483647.', details);
    }
    if (!probe && params.probe !== undefined && params.probe !== false) throw new RecordingLatencyError('INVALID_PARAMS', 'probe must be false or omitted for a manual offset.', details);
    const engine = await getSharedEngine();
    check();
    const peer = runInCoreOperationGuard(check, () => engine.captureCoreRecordingLatencyPeer());
    const current = (): void => { check(); peer.assertCurrent(); };
    current();
    const measured: RecordingDelay | null = probe ? await measureRecordingDelay(() => { current(); return peer.clickOnce(); }) : null;
    current();
    const samples = measured?.samples ?? given as number;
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
    await markRecordingOffset(measured?.measuredWith ?? null);
    current();
    const readback = await peer.getOnce();
    current();
    if (!readback.ok || !record(readback.data) || !Number.isInteger(readback.data.samples) || readback.data.samples !== samples) {
      throw new RecordingLatencyError('LATENCY_READBACK_UNCONFIRMED', `The latency write was durably acknowledged, but runtime readback was not confirmed: ${readback.error ?? 'missing, invalid, or different samples'}.`, details);
    }
    return measured
      ? { samples, mode: 'measured', persisted: true, sampleRate: measured.sampleRate, uncertaintySamples: measured.uncertaintySamples }
      : { samples, mode: 'manual', persisted: true };
  } catch (err) {
    if (err instanceof RecordingLatencyError) throw err;
    if (err instanceof DelayNotMeasuredError) throw new RecordingLatencyError(err.code, err.message, { ...details, measured: false, retryable: err.retryable });
    const code = err instanceof CoreOperationCancelledError ? 'PROJECT_CHANGED_WHILE_WAITING' : 'LATENCY_OPERATION_UNAVAILABLE';
    throw new RecordingLatencyError(code, `${err instanceof Error ? err.message : String(err)}${dispatched ? ' The original latency request was not retried or rolled back.' : ''}`, details);
  }
}
