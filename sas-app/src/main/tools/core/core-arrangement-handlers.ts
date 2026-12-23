/**
 * S-502 r2 (L5 slice S7; mgmt ruling "wire the D12/D13 write side wherever a production path exists"): the agent
 * tools that step an EXISTING arrangement of a core project, `arrangement_undo` and `arrangement_redo`, through the
 * engine connection's ONE arrangement client with D12 batch ids (core-arrangement-doc.ts `coreArrangementClient`).
 *
 *   - Undo / redo send `baseSeq` and a `batchId`; an uncertain outcome (a lost reply, a dropped link) is re-sent
 *     EXACTLY once, so the core replays it if it committed and applies it once if not; still unsure → `write_fate_unknown`.
 *   - `fromOtherDevice: true` is "Undo these N" for the latest remote batch (the core's `{seq}`-less form, D-081). A
 *     split batch's set revert (`undoRemoteSet`, D13) needs the chunk seqs a sync records; no sync runs on core
 *     projects yet (the push needs renders), so nothing records them and this tool does not offer it.
 *   - S-516 r2 (mgmt ruling, D-403 parity first): `arrangement_start` makes the project's ONE arrangement through
 *     `createCoreArrangement` (`intent.submit arrangement.insert`, KI-7), seeded from the core's scenes. S-522: it then
 *     renders and registers the layer stems (D9) as an async job, so the arrangement plays (KI-8 closed).
 *   - S-522: play / stop / status / seek / loops / export run in core-transport-handlers.ts. S-636: the edits, the
 *     arrangement read and the scene level run in core-arrangement-edit-handlers.ts; sync and the cloud push stay
 *     unsupported on core projects (the push needs the sync pipeline).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation } from '../../services/next-steps-engine';
import type { ArrangementStepResult } from '../../../audio-engine/arrangement-doc-client';
import { CORE_ARRANGEMENT_ABSENCE_WORDS, coreArrangementClient, coreProjectArrangementId, createCoreArrangement } from '../../services/core-arrangement-doc';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { arrangementEditInTurn } from '../../services/core-arrangement-store';

export type CoreArrangementToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

function refuse(action: string, message: string, error: string, retryable: boolean): OperationResult {
  return {
    success: false,
    action,
    message,
    error,
    remediation: mkRemediation(error === 'project_not_loaded' ? 'no_project_bound' : error === 'no_arrangement' ? 'unsupported_value' : 'engine_unreachable', { reason: message, retryable }),
  };
}

async function stepTool(action: 'arrangement_undo' | 'arrangement_redo', params: Record<string, unknown>): Promise<OperationResult> {
  const active = activeCoreDocument();
  if (!active) return refuse(action, 'The project document is not loaded yet.', 'project_not_loaded', true);
  const which = coreProjectArrangementId(active.doc);
  if (!which.ok) return refuse(action, CORE_ARRANGEMENT_ABSENCE_WORDS[which.absence], which.absence === 'unreadable' ? 'engine_error' : 'no_arrangement', which.absence === 'unreadable');
  const client = await coreArrangementClient();
  const id = which.arrangementId;
  const remote = action === 'arrangement_undo' && params.fromOtherDevice === true;
  const send = (): Promise<ArrangementStepResult> => (remote ? client.undoRemoteBatch(id) : action === 'arrangement_undo' ? client.undo(id) : client.redo(id));
  const unsure = 'The arrangement step may or may not have applied; read the arrangement before trying again.';
  let r = await send();
  const maybeApplied = (x: ArrangementStepResult): boolean => !x.ok && x.resend !== undefined && (x.fate !== undefined || x.stillWorking === true);
  // Exact re-send of an uncertain step (the same batch id): replayed if it committed, applied once if not. r3
  // (R2-S3): never re-sent into another project (a copy or a Save As shares the arrangement id and head); the first
  // send may have committed in this one, so that is `write_fate_unknown`, never "nothing applied".
  if (maybeApplied(r)) {
    if (activeCoreDocument()?.state.id !== active.state.id) return refuse(action, unsure, 'write_fate_unknown', false);
    r = await client.retry(r);
  }
  if (activeCoreDocument()?.state.id !== active.state.id) {
    return r.ok || maybeApplied(r)
      ? refuse(action, `${unsure} The project changed while it ran.`, 'write_fate_unknown', false)
      : refuse(action, 'The project changed while the step ran; nothing was applied.', 'PROJECT_CHANGED_WHILE_WAITING', false);
  }
  if (!r.ok || !r.data) {
    if (r.fate !== undefined || r.stillWorking === true) {
      return refuse(action, unsure, 'write_fate_unknown', false);
    }
    return { ...refuse(action, r.error ?? 'The arrangement step was refused.', 'engine_error', r.retryable === true), changes: { coreErrorCode: r.errorCode ?? null } };
  }
  const top = client.knownUndoTop(id) ?? null;
  const nothing = r.data.stepped === false || (remote && r.data.seq === null && (r.data.keptRemote ?? 0) === 0);
  if (nothing) {
    const what = remote ? 'No change from another device is left to undo.' : action === 'arrangement_undo' ? 'Nothing to undo.' : 'Nothing to redo.';
    return { success: false, action, message: what, error: 'no_change', remediation: mkRemediation('unsupported_value', { reason: what }), changes: { arrangementId: id } };
  }
  const kept = r.data.keptRemote ?? 0;
  return {
    success: true,
    action,
    message: `${action === 'arrangement_undo' ? 'Undid' : 'Redid'} the last ${remote ? 'changes from another device' : 'arrangement step'}${kept > 0 ? ` (${kept} change${kept === 1 ? '' : 's'} from another device kept)` : ''}${r.replayed ? ' (it had already applied)' : ''}.`,
    events: [makeDomainEvent('arrangement:edited', { projectId: active.state.id, arrangementId: id, label: action })],
    changes: {
      arrangementId: id,
      seq: r.data.seq,
      headSeq: r.replayed ? r.data.currentHeadSeq ?? r.data.headSeq : r.data.headSeq,
      canUndo: top !== null,
      undoLabel: top?.label ?? null,
      ...(kept > 0 ? { keptRemote: kept } : {}),
      ...(r.replayed ? { replayed: true } : {}),
    },
  };
}

/**
 * S-522 (D9 part 2 + the core transport): `arrangement_start` makes the arrangement when it has none (S-516, KI-7),
 * then, as an async job like the legacy tool, cues it, renders and registers the layer stems the core reports missing
 * or stale (`scene.renderOnly {register}`), and cues it again: `arrangement_play` then plays it. KI-8 is gone.
 */
async function startTool(params: Record<string, unknown>): Promise<OperationResult> {
  const action = 'arrangement_start';
  const active = activeCoreDocument();
  if (!active) return refuse(action, 'The project document is not loaded yet.', 'project_not_loaded', true);
  const r = await createCoreArrangement();
  if (!r.ok) {
    const error = r.errorCode === 'NO_PROJECT' ? 'project_not_loaded' : r.errorCode === 'NO_ARRANGEMENT' ? 'no_arrangement' : 'engine_error';
    return { ...refuse(action, r.error, error, r.retryable), changes: { coreErrorCode: r.errorCode } };
  }
  // What the page's own button does: compose stops, the page says it is arranging, and it reads the stems when they are done.
  const { reloadWhenDone, setArranging, stopComposing } = await import('../../services/core-arrangement-pane');
  await stopComposing();
  const depsRaw = params.dependsOn;
  const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string') ? (depsRaw as string[]) : undefined;
  const { startAsyncJob } = await import('../../services/async-job-helper');
  const { startCoreArrangementStems } = await import('./core-transport-handlers');
  const job = startAsyncJob(
    {
      toolName: action,
      metadata: { projectId: active.state.id },
      etaSeconds: { min: 2, max: 600 },
      blockingDownstream: ['arrangement_play'],
      resultLabel: 'arrangement',
      dependsOn,
    },
    (reportProgress) => startCoreArrangementStems(r.arrangementId, r.created, r.instanceCount, reportProgress)
  );
  if (job.success) {
    setArranging(active.state.id);
    reloadWhenDone(job);
  }
  // The arrangement exists now, whatever the job does: a new one is announced with the job's envelope.
  return r.created && job.success
    ? { ...job, events: [makeDomainEvent('arrangement:edited', { projectId: active.state.id, arrangementId: r.arrangementId, label: 'Start arrangement' })] }
    : job;
}

export const CORE_ARRANGEMENT_TOOL_HANDLERS: Readonly<Record<string, CoreArrangementToolHandler>> = {
  arrangement_start: (params) => startTool(params),
  arrangement_undo: (params) => arrangementEditInTurn(() => stepTool('arrangement_undo', params)),
  arrangement_redo: (params) => arrangementEditInTurn(() => stepTool('arrangement_redo', params)),
};
