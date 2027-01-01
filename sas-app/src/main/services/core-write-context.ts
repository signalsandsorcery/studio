import { randomUUID } from 'crypto';
import { assertCoreMutationContinuation, hasCoreMutationObserver } from './core-mutation-evidence';
/**
 * S-487 (L5 slice S4, doc 12 §2.4): who is writing to the core project, and as which undo step.
 *
 * `ToolRegistry.execute` opens one write context per TOP-LEVEL call on a core project (nested calls share it), so
 * every intent the call submits carries the same C-9 actor and the same D26 group. The app's groups are PLAN tokens
 * (`plan:` prefix: one step however long it takes, closed by the core only at 4,096 entries), never gesture tokens
 * (those join only within 1.5 s and 256 entries, `crates/model/src/log.rs` `joins`), so the step is exactly what the
 * app means (mgmt ruling on red team S1/S2):
 *   - an OPEN agent run (re-read NS3: `actor.kind === 'agent'`, and `RunRecorder.isOpen(actor.runId)`; a human or a
 *     stale `SAS_RUN_ID` never counts) → `plan:<runId>`: the run is one step, and an in-run `user_undo` is refused;
 *   - S-522: a panel's agent turn (`executeAppTool` opts.runId from the plugin door) → `plan:<runId>` likewise;
 *   - a caller's explicit gesture token (a UI drag, S5) → that token, as the caller chose it;
 *   - anything else → `plan:call-<intentId>`: one tool call is one undo step, whatever its timing.
 * The context also collects the seqs the call's intents got (the IntentLog's `coreSeqs`).
 *
 * Read-your-writes (red team B2): after each reply the write awaits the S3 store's `whenAtLeast(seq)` (event-driven,
 * real timers, bounded at 2 s). It never polls and never blocks the main process; on the bound the write still
 * succeeds and its reply says the view may lag (`caughtUp: false`).
 *
 * S-504 (D31, doc 12 §8.4): a multi-intent batch goes through `submitIntentBatch` (core-intent-inflight.ts: a batch id,
 * persisted before it is sent, re-sent exactly until it resolves); single intents and undo/redo run in the same
 * per-document lane after any unresolved batch (r2 B1). Every reply's seq is learned with its `openEpoch` into the read
 * model. A core that sends no epoch gets exactly the requests it got before.
 */

import type { Actor } from '../../shared/types/actor';
import {
  buildIntentBatchRequest,
  coreActorString,
  coreGroupToken,
  coreIntentClient,
  planGroupFor,
  type CoreIntent,
  type CoreStepReply,
  type CoreSubmitReply,
  type CoreWriteOptions,
  type CoreWriteResult,
} from './core-intents';
import { peekCoreDocumentStore, whenCoreDocumentAt } from './core-document-runtime';
import { fadesThatFollow } from './core-fade-timing';
import { nameCoreEdit, nameCoreStep, noteCoreGroupWrite } from './core-step-labels';
import { coreAppDataClient } from './core-app-data';
import type { SetAsideRestored } from '../../shared/types/set-aside';
import { epochMismatch, inCoreWriteLane, submitIntentBatch } from './core-intent-inflight';
import { coreOperationBindingKey } from './core-operation-guard';
import { getCurrentCoreProject } from './core-project-state';
import { RunRecorder } from './run-recorder';
import { isPageUndoStep } from '../../shared/utils/page-undo-step';
import { coreWriteStorage as storage, currentCoreWrite, type CoreWriteContext } from './core-write-store';

export { currentCoreWrite, type CoreWriteContext };

/** How long a write waits for the store to show it. */
export const READ_YOUR_WRITES_BOUND_MS = 2_000;

/** The note a reply carries when the store had not caught up within the bound. */
export const VIEW_MAY_LAG = 'The change is applied; the project view may take a moment to show it.';

/** The context a top-level call opens (see the header for the group rule). */
export function coreWriteContextFor(actor: Actor, intentId: string, gesture?: string, asked?: CoreWriteContext['asked']): CoreWriteContext {
  const explicit = gesture !== undefined ? coreGroupToken(gesture) : null;
  const runId =
    actor.kind === 'agent' && actor.runId !== undefined && actor.runId.trim() !== '' && (openRun(actor.runId) || pluginTurn(actor)) ? actor.runId : undefined;
  const plan = runId !== undefined ? planGroupFor(runId) : null;
  const group = explicit ?? plan ?? planGroupFor(`call-${intentId}`) ?? undefined;
  const projectRef = getCurrentCoreProject()?.id;
  return {
    actor: coreActorString(actor),
    ...(group ? { group } : {}),
    ...(runId !== undefined ? { runId } : {}),
    ...(runId !== undefined && pluginTurn(actor) ? { turn: true as const } : {}),
    ...(asked !== undefined ? { asked } : {}),
    ...(projectRef !== undefined ? { projectRef } : {}),
    seqs: [],
  };
}

/**
 * S-522 (SDK 3.26.0 `executeAppTool` opts.runId): a panel's agent turn. The chat plugin mints one id per turn and
 * passes it on every call of that turn; it is never a RunRecorder run, so the NS3 open-run check cannot apply. It
 * counts only from the plugin door (`surface: 'plugin'`, verified by the host) with the run-id grammar the host
 * already checked (host-services.ts `coreRunId`): a human, a CLI or a stale `SAS_RUN_ID` still never counts.
 */
function pluginTurn(actor: Actor): boolean {
  return actor.surface === 'plugin' && actor.verified === true && actor.participantId.startsWith('plugin:');
}

function openRun(runId: string): boolean {
  try {
    return RunRecorder.getInstance().isOpen(runId);
  } catch {
    return false;
  }
}

/** Re-read N9: the refusal of a write whose call started on another core project, or null. */
function projectMoved<T>(): CoreWriteResult<T> | null {
  const ctx = storage.getStore();
  if (!ctx || ctx.projectRef === undefined || getCurrentCoreProject()?.id === ctx.projectRef) return null;
  return {
    ok: false,
    errorCode: 'PROJECT_CHANGED_WHILE_WAITING',
    error: 'The project changed while this call ran; nothing more was written. Re-run against the open project only if still intended.',
    retryable: false,
  };
}

export function runInCoreWrite<R>(ctx: CoreWriteContext, fn: () => R): R {
  return storage.run(ctx, fn);
}

/** The undo step a page named, or undefined when it named none; a token of another shape is refused. */
export function pageUndoStep(undoStep: unknown): string | undefined {
  if (undoStep === undefined || undoStep === null) return undefined;
  if (!isPageUndoStep(undoStep)) throw new Error('The undo step of this save is not one a page may name; nothing was written.');
  return undoStep;
}

/**
 * #683 row 85 (D-1013: one action by the musician, one Undo). Run one save of a page action in the undo step the page
 * named (shared/utils/page-undo-step.ts): every write made inside carries the token as its D26 group, so the saves of
 * one action are one step of the Core's history, whatever their number and timing. An IPC save has no write context
 * of its own (actor `app`, no group: its own step); this opens one with the same actor and that group. Inside a call
 * that already has a context (a tool, a gateway command) that call's group stays. No token: `fn` runs as before. A
 * token of another shape is refused before anything is written: it could name an agent run's step.
 */
export function runInPageUndoStep<R>(undoStep: unknown, fn: () => R): R {
  const step = pageUndoStep(undoStep);
  if (step === undefined) return fn();
  if (storage.getStore()) return fn();
  const projectRef = getCurrentCoreProject()?.id;
  return storage.run({ actor: 'app', group: step, ...(projectRef !== undefined ? { projectRef } : {}), seqs: [] }, fn);
}

/**
 * The group a value set on a plug-in's parameter carries. The engine makes the step of such values itself, a moment after
 * the last one, and a new group ends the run: so a value on its own names none (one movement stays one step, however many
 * calls it took), and one that is part of a plan, of a page's gesture or of a call that writes more joins that step.
 */
export function groupOfSetValue(writesMore = false): string | undefined {
  const ctx = storage.getStore();
  if (ctx?.group === undefined) return undefined;
  return writesMore || ctx.partOfMore || ctx.wrote || !ctx.group.startsWith('plan:call-') ? ctx.group : undefined;
}

/** The options a write sends: the context's actor and group (an app-internal write outside any call: `app`). */
export function coreWriteOptions(baseSeq?: number, baseEpoch?: string): CoreWriteOptions {
  const ctx = storage.getStore();
  return {
    actor: ctx?.actor ?? 'app',
    ...(ctx?.group !== undefined ? { group: ctx.group } : {}),
    ...(baseSeq !== undefined ? { baseSeq } : {}),
    ...(baseSeq !== undefined && baseEpoch !== undefined ? { baseEpoch } : {}),
  };
}

/** S-504: a reply's seq, with its open, into the read model (a reply of another open re-reads it). */
function learnReply(seq: number, openEpoch: string | undefined): void {
  if (openEpoch !== undefined) peekCoreDocumentStore()?.noteReply(seq, openEpoch);
}

/** The panel turns that changed the document, newest last: Undo inside such a turn would take back its own work. */
const wroteInTurn = new Set<string>();
function noteTurn({ turn, group }: CoreWriteContext): void {
  if (!turn || group === undefined) return;
  wroteInTurn.delete(group);
  wroteInTurn.add(group);
  if (wroteInTurn.size > 64) wroteInTurn.delete(wroteInTurn.values().next().value!);
}

/** Whether Undo is refused here: in an agent's run, and in a panel's turn once it changed something itself. */
export function undoIsOwnWork(): boolean {
  const ctx = storage.getStore();
  if (ctx?.runId === undefined) return false;
  return !ctx.turn || (ctx.group !== undefined && wroteInTurn.has(ctx.group));
}

function note(seq: number): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  ctx.seqs.push(seq);
  if (ctx.group !== undefined) noteCoreGroupWrite(ctx.group, seq);
  ctx.wrote = true;
  noteTurn(ctx);
}

/** An Undo or Redo step is written too, but it is no work of the turn. */
function noteStep(seq: number): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  ctx.seqs.push(seq);
  ctx.wrote = true;
}

/** S-669: record an already parsed, guarded checkpoint acknowledgement without a default snapshot fetch. */
export function noteCoreCheckpointWrite(seq: number, check: () => void): void {
  check();
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Invalid checkpoint write sequence.');
  note(seq);
}

/** S-578: a façade write the core accepted (it carries no seq the app can note) marks the context as written. */
export function noteCoreWrite(): void {
  const ctx = storage.getStore();
  if (!ctx) return;
  ctx.wrote = true;
  noteTurn(ctx);
}

// A reply still belongs to the originating command after a reopen. Its
// sequence must never advance, refresh or confirm a different document.
function captureReadbackOwner(): () => boolean {
  const binding = coreOperationBindingKey();
  const store = peekCoreDocumentStore();
  return () => binding === coreOperationBindingKey() && store === peekCoreDocumentStore();
}

/**
 * Wait until the store's document holds `seq` (S3's `whenAtLeast`, bounded). Returns whether it caught up. A miss is
 * logged and a re-read is asked for; it is never an error (the write landed).
 */
export async function awaitCoreSeq(seq: number, boundMs: number = READ_YOUR_WRITES_BOUND_MS): Promise<boolean> {
  const current = captureReadbackOwner();
  const store = peekCoreDocumentStore();
  if (!store || !store.getDocument()) return false;
  if ((store.getDocument()?.seq ?? -1) >= seq) return true;
  try {
    await whenCoreDocumentAt(seq, boundMs);
    assertCoreMutationContinuation();
    return current();
  } catch (err: unknown) {
    assertCoreMutationContinuation();
    if (!current()) return false;
    console.warn(`[CoreWrite] read-your-writes: ${err instanceof Error ? err.message : String(err)}`);
    if (store.getDocument()) void store.resync();
    return false;
  }
}

/** Whether a failed write may still have landed (a timeout or a lost link: the core may have applied it). */
export function isUncertainWrite(r: { ok: false; errorCode: string }): boolean {
  return r.errorCode === 'UNCERTAIN' || r.errorCode === 'RPC_TIMEOUT';
}

/**
 * S-1118: the one resync after a write whose outcome is unknown. The held document (and with it Undo/Redo and the
 * next step's target) is re-read before the failure is reported, waiting at most `boundMs`; a definite refusal
 * applied nothing and reads nothing. Every write path that can answer UNCERTAIN calls this, and nothing else does.
 */
export async function resyncIfUncertain(r: { ok: false; errorCode: string }, boundMs: number = READ_YOUR_WRITES_BOUND_MS): Promise<void> {
  if (!isUncertainWrite(r)) return;
  const store = peekCoreDocumentStore();
  if (!store?.getDocument()) return;
  let cancel: (() => void) | undefined;
  const bound = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, boundMs);
    cancel = (): void => clearTimeout(t);
  });
  try {
    await Promise.race([store.resync().catch((): undefined => undefined), bound]);
  } finally {
    cancel?.();
  }
}

/** One intent (or a batch of several, as one seq), in the current context; waits (bounded) for the store to show it. */
export async function submitCoreIntents(
  intents: readonly CoreIntent[],
  opts: { baseSeq?: number; baseEpoch?: string | null; beforeSingleSubmit?: () => void } = {}
): Promise<CoreWriteResult<CoreSubmitReply & { caughtUp: boolean }>> {
  const moved = projectMoved<CoreSubmitReply & { caughtUp: boolean }>();
  if (moved) return moved;
  const current = captureReadbackOwner();
  const client = coreIntentClient();
  const o = coreWriteOptions(opts.baseSeq, opts.baseEpoch ?? undefined);
  if (opts.beforeSingleSubmit) {
    if (intents.length !== 1) return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Expected one guarded intent.', retryable: false };
    o.beforeSingleSubmit = opts.beforeSingleSubmit;
  }
  // A fade lasts as long as its scene: a new tempo, length or meter takes the fades with it, in the same step.
  const project = peekCoreDocumentStore()?.getDocument()?.project;
  const all = opts.beforeSingleSubmit || !project ? intents : [...intents, ...fadesThatFollow(project, intents)];
  // r2 (B1): every write of the document waits in its lane behind any unresolved batch (a core before track B: none).
  // Opted-in composites retain uncertain outcomes rather than creating a globally replayable outbox entry.
  // Cancellation must not let an ordinary later drain send this job's mutation into another session.
  const sendOnce = async (): Promise<CoreWriteResult<CoreSubmitReply>> => inCoreWriteLane(async () => {
    assertCoreMutationContinuation();
    const mismatch = epochMismatch<CoreSubmitReply>(o.baseEpoch);
    if (mismatch) return mismatch;
    const base = peekCoreDocumentStore()?.basePoint();
    if (!base) return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Composition requires a retry epoch.', retryable: false };
    const built = buildIntentBatchRequest(all, o, { batchId: randomUUID(), firstBaseSeq: o.baseSeq ?? base.seq, firstBaseEpoch: o.baseEpoch ?? base.openEpoch });
    return built.ok ? client.sendBatchRequest(built.request) : built;
  });
  const r = all.length === 1 ? await inCoreWriteLane(async () => epochMismatch<CoreSubmitReply>(o.baseEpoch) ?? (await client.submit(all[0] as CoreIntent, o))) : hasCoreMutationObserver() ? await sendOnce() : await submitIntentBatch(all, o);
  assertCoreMutationContinuation();
  if (!r.ok) {
    // Only the document this write was meant for is re-read: after a reopen the store is another owner's.
    if (current()) await resyncIfUncertain(r);
    return r;
  }
  if (!current()) {
    if (!('changed' in r.data) || r.data.changed) note(r.data.seq);
    return { ok: true, data: { ...r.data, caughtUp: false } };
  }
  learnReply(r.data.seq, r.data.openEpoch);
  if (!r.data.changed) return { ok: true, data: { ...r.data, caughtUp: true } };
  const stepName = currentCoreWrite()?.stepName;
  if (stepName !== undefined) nameCoreStep(r.data.seq, stepName);
  else nameCoreEdit(r.data.seq, intents);
  note(r.data.seq);
  return { ok: true, data: { ...r.data, caughtUp: await awaitCoreSeq(r.data.seq) } };
}

/**
 * `intent.undo` / `intent.redo` in the current context; waits (bounded) for the store to show it. With a `base` the
 * engine refuses the step when anything was written since that point was read. `redo: false`: the app takes back its own
 * failed step, and Redo does not bring it back.
 */
export async function stepCore(undo: boolean, base?: { seq: number; openEpoch: string; redo?: false }): Promise<CoreWriteResult<CoreStepReply & { caughtUp: boolean }>> {
  const moved = projectMoved<CoreStepReply & { caughtUp: boolean }>();
  if (moved) return moved;
  const current = captureReadbackOwner();
  const client = coreIntentClient();
  const o: CoreWriteOptions = { ...coreWriteOptions(base?.seq, base?.openEpoch), ...(base?.redo === false ? { redo: false } : {}) };
  const before = peekCoreDocumentStore()?.getDocument();
  const r = await inCoreWriteLane(() => (undo ? client.undo(o) : client.redo(o)));
  assertCoreMutationContinuation();
  if (!r.ok) {
    // Only the document this write was meant for is re-read: after a reopen the store is another owner's.
    if (current()) await resyncIfUncertain(r);
    return r;
  }
  if (!current()) {
    if (!('changed' in r.data) || r.data.changed) noteStep(r.data.seq);
    return { ok: true, data: { ...r.data, caughtUp: false } };
  }
  learnReply(r.data.seq, r.data.openEpoch);
  noteStep(r.data.seq);
  const caughtUp = await awaitCoreSeq(r.data.seq);
  if (before && caughtUp) await (await import('./scene-after-undo')).keepSceneSelected(before);
  return { ok: true, data: { ...r.data, caughtUp } };
}

/** What Undo calls the step that brought set-aside edits back. */
export const BRING_BACK_STEP = 'Bring back set-aside edits';

/** Bring back edits that an open set aside, in the current context; waits (bounded) for the store to show them. */
export async function bringBackSetAside(saved: string, seqs: readonly number[]): Promise<CoreWriteResult<SetAsideRestored & { seq: number | null; caughtUp: boolean }>> {
  type Back = SetAsideRestored & { seq: number | null; caughtUp: boolean };
  const moved = projectMoved<Back>();
  if (moved) return moved;
  const current = captureReadbackOwner();
  const r = await inCoreWriteLane(() => coreAppDataClient().setAsideRestore(saved, seqs, { actor: coreWriteOptions().actor }));
  assertCoreMutationContinuation();
  if (!r.ok) {
    if (current()) await resyncIfUncertain(r);
    return r;
  }
  const { openEpoch, ...back } = r.data;
  if (back.seq === null) return { ok: true, data: { ...back, caughtUp: true } };
  if (!current()) {
    note(back.seq);
    return { ok: true, data: { ...back, caughtUp: false } };
  }
  learnReply(back.seq, openEpoch);
  nameCoreStep(back.seq, BRING_BACK_STEP);
  note(back.seq);
  return { ok: true, data: { ...back, caughtUp: await awaitCoreSeq(back.seq) } };
}
