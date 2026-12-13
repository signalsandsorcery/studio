/** Optional bounded request history for core workflows. This is not another guard or async scope:
 * observers belong to the exact operation guard, so shared hydration/connection scopes cannot inherit them. */
import { currentCoreOperationGuard, type CoreOperationGuard } from './core-operation-guard';
import { getCurrentCoreProject } from './core-project-state';

export interface CoreMutationEvidence {
  request: number;
  method: string;
  outcome: 'unknown' | 'accepted' | 'refused';
  target?: string;
  batchId?: string;
  seq?: number;
  ref?: string | null;
  ids?: Record<string, string>;
  errorCode?: string;
  pluginIndex?: number;
  requestedIds?: Record<string, string>;
  firstBaseSeq?: number;
  firstBaseEpoch?: string;
  actor?: string;
  group?: string;
  projectId?: string;
  openedAt?: number;
  openEpoch?: string;
}
export class CoreMutationUncertainError extends Error {}
type Sink = (evidence: CoreMutationEvidence) => void;
const observers = new WeakMap<CoreOperationGuard, Sink>();
let serial = 0;
export function observeCoreMutations(guard: CoreOperationGuard, sink: Sink): void { observers.set(guard, sink); }
export function inheritCoreMutationObserver(parent: CoreOperationGuard | undefined, child: CoreOperationGuard): void {
  const sink = parent && observers.get(parent);
  if (sink) observers.set(child, sink);
}
export function hasCoreMutationObserver(): boolean { const guard = currentCoreOperationGuard(); return !!guard && observers.has(guard); }
export function assertCoreMutationContinuation(): void {
  const guard = currentCoreOperationGuard();
  if (guard && observers.has(guard)) guard();
}
const record = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
/** Call immediately before dispatch, after unsent gates. Only the reply to this captured request can settle it. */
export function beginCoreMutation(method: string, params: Record<string, unknown> = {}): ((reply: unknown) => void) | undefined {
  const guard = currentCoreOperationGuard();
  const sink = guard && observers.get(guard);
  if (!sink) return undefined;
  guard();
  const project = getCurrentCoreProject();
  const epoch = project?.openEpoch;
  const requestedIds: Record<string, string> = {};
  const requestParams = record(params.params);
  for (const key of ['scene', 'track', 'clip']) {
    const id = record(params[key] ?? requestParams[key]).id;
    if (typeof id === 'string' && id.length <= 128) requestedIds[`${key}Id`] = id;
  }
  const target = record(params.target);
  const item: CoreMutationEvidence = {
    request: ++serial, method, outcome: 'unknown',
    projectId: project?.id, openedAt: project?.openedAt, openEpoch: epoch ?? undefined,
    ...(Object.keys(requestedIds).length ? { requestedIds } : {}),
    ...(typeof params.actor === 'string' ? { actor: params.actor } : {}),
    ...(typeof params.group === 'string' ? { group: params.group } : {}),
    ...(typeof params.firstBaseSeq === 'number' ? { firstBaseSeq: params.firstBaseSeq } : {}),
    ...(typeof params.firstBaseEpoch === 'string' ? { firstBaseEpoch: params.firstBaseEpoch } : {}),
    ...(typeof target.id === 'string' ? { target: target.id } : typeof params.trackId === 'string' ? { target: params.trackId } : {}),
    ...(typeof params.batchId === 'string' ? { batchId: params.batchId } : {}),
  };
  sink(item);
  return (reply): void => {
    const r = record(reply); const d = record(r.data);
    // Parsed failures lacking a definite engine refusal cannot establish whether anything was applied.
    if (r.ok !== true) {
      const code = typeof r.errorCode === 'string' ? r.errorCode : '';
      if (['READ_ONLY', 'SEQ_CONFLICT', 'DATA_CONFLICT', 'INVALID_PARAMS', 'MODEL_LIMIT_EXCEEDED', 'NOT_FOUND', 'ID_IN_USE', 'BLOB_MISSING', 'PERSIST_MISMATCH', 'BATCH_ID_EXPIRED', 'BATCH_ID_REUSED', 'MASTER_MONITOR_UNAVAILABLE', 'METHOD_NOT_FOUND'].includes(code)) {
        sink({ ...item, outcome: 'refused', errorCode: code });
      }
      return;
    }
    const invalid = (): never => { throw new CoreMutationUncertainError(`UNCERTAIN: ${method} reply could not be attributed to the original request.`); };
    if (d.openEpoch !== undefined && d.openEpoch !== epoch) invalid();
    if (['scene.insert', 'track.insert', 'intent.batch', 'entity.setData'].includes(method) && d.openEpoch !== epoch) invalid();
    if (method === 'plugin.load') {
      if (typeof r.data !== 'number' || !Number.isInteger(r.data) || r.data < 0) invalid();
      sink({ ...item, outcome: 'accepted', pluginIndex: r.data as number }); return;
    }
    if (method === 'entity.putData') {
      const raw = record(d.raw);
      const count = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
      const applied = count(raw.seq) && Array.isArray(raw.scope) && raw.scope.every(s => typeof s === 'string') || raw.changed === false && count(raw.headSeq);
      const scopeMatches = raw.changed === false || Array.isArray(raw.scope) && raw.scope.some(s => typeof s === 'string' && (typeof target.id === 'string' ? (s === `${String(target.kind)}:${target.id}` || s.startsWith(`${String(target.kind)}:${target.id}:`)) : s.startsWith('project')));
      if (!applied || !scopeMatches || (params.value === null ? raw.ref !== null : !(typeof raw.ref === 'string' && /^data\/[0-9a-f]{64}\.json$/.test(raw.ref)))) invalid();
      if (raw.openEpoch !== epoch) invalid();
    }
    if (method === 'data.put' && !(typeof d.ref === 'string' && /^data\/[0-9a-f]{64}\.json$/.test(d.ref))) return;
    if (method === 'project.save' && typeof d.nothingToSave !== 'boolean') return;
    if (method !== 'data.put' && method !== 'project.save' && method !== 'entity.putData' && d.seq === undefined && d.success !== true && d.success !== false) invalid();
    if (d.success === false) { sink({ ...item, outcome: 'refused' }); return; }
    const result = record(d.result);
    for (const [key, requested] of Object.entries(requestedIds)) {
      if ((method === 'scene.insert' && key === 'sceneId' || method === 'track.insert' && key === 'trackId') ? result[key] !== requested : typeof result[key] === 'string' && result[key] !== requested) invalid();
    }
    const ids: Record<string, string> = {};
    for (const key of ['sceneId', 'trackId', 'clipId', 'panelId', 'slotId']) {
      const value = result[key] ?? d[key];
      if (typeof value === 'string' && value.length <= 128) ids[key] = value;
    }
    sink({ ...item, outcome: 'accepted',
      ...(typeof d.seq === 'number' ? { seq: d.seq } : {}),
      ...(typeof d.ref === 'string' || d.ref === null ? { ref: d.ref } : {}),
      ...(Object.keys(ids).length ? { ids } : {}),
    });
  };
}
