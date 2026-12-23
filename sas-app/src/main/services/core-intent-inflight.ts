import { hasCoreMutationObserver, assertCoreMutationContinuation } from './core-mutation-evidence';
import { retryOnBusySync } from '../../shared/retry-fs';
/**
 * S-504 (S-486 track B, ADR 0006 D31; doc 12 §8.4; App obligation 8 as amended by the 2026-11-06 openEpoch build
 * note; r2 after mgmt's red team `reviews/s504-intent-batch-red-team-2026-11-06.md` and mgmt's rulings B1-B2, S1-S7):
 * the app's writes to a core project, in ONE ordered lane per document, with every multi-intent `intent.batch`
 * applied exactly once across lost replies, timeouts and restarts.
 *
 *   - **The lane (B1, S6).** Every core write of a document (single intents, `intent.undo` / `intent.redo`, multi-intent
 *     batches, so also the chord and genre IPC) runs in that document's lane, one at a time, and FIRST drains the
 *     document's unresolved batch records. A write never overtakes an unresolved record: when the drain cannot resolve
 *     one within the call's budget, the new write is refused `BATCH_CONFIRMING` and NOT sent.
 *   - **The identity.** A multi-intent batch sent to a core that speaks track B carries `batchId` (`<launch nonce>:
 *     <counter>`, the S7 launch minter), `firstBaseSeq` (the highest seq learned in the current open; never above the
 *     caller's `baseSeq`, NN4) and `firstBaseEpoch` (that open's epoch).
 *   - **Persisted before it is sent.** The whole `intent.submit` request goes to a durable record (documentId +
 *     batchId) BEFORE the first send; every re-send is that request byte for byte (the epoch is never "fixed").
 *   - **Resolution** (core-intent-batch.ts `classifyIntentBatchReply`):
 *       - a commit or a replay ends it;
 *       - `BATCH_IN_FLIGHT`, the busy codes and the maybe-applied failures re-send the same request under a capped
 *         backoff (at most 2 s between tries) within the call's budget (S3: 20 s of wall clock, every try included;
 *         a try that outlives the budget is answered locally as a timeout and its late reply ignored);
 *       - `BATCH_ID_EXPIRED`, `BATCH_ID_REUSED`, a re-send's `-32602`, a re-send's unreadable reply and a re-send's
 *         `SEQ_CONFLICT` resolve it by resync by value (the document re-read, `BATCH_OUTCOME_UNKNOWN`). The re-send
 *         `SEQ_CONFLICT` reading was verified by mgmt's red team against `batch_gate` (the CAS runs before the miss
 *         rule, so a lookup miss there does not prove the batch never ran; re-basing would pass the caller's CAS);
 *       - on a FIRST send `EXPIRED` proves nothing ran: one more first send under a new id from the re-read base;
 *         `SEQ_CONFLICT` and `-32602` are plain refusals (N2: no re-read);
 *       - any other typed refusal is definite (the core's lookup and miss rule come before the work).
 *   - **Still unconfirmed (B2, S4).** A call that runs out of budget after the request may have been sent answers
 *     `BATCH_CONFIRMING` (never retryable; the envelope says re-read, never retry) and the record stays. The first
 *     write behind it answers `BATCH_CONFIRMING` too (not sent). When it has failed for the budget in three separate
 *     calls (its own and two behind it), or at the next open of its document, it is resolved by a re-read
 *     (`BATCH_OUTCOME_UNKNOWN`, one notice) and dropped; a dropped record is never re-sent. An explicit reload is an
 *     open, so it abandons it too.
 *   - **Restart.** At a core open the records of that document (same documentId; the same package, or any package once
 *     the identity is `ok`) are re-sent exactly: the new open's epoch differs, so a kept line replays and a miss is
 *     `BATCH_ID_EXPIRED {reason: "reopened"}`.
 *   - **Not in the lane (r3 ruling):** `entity.putData` (core-entity-data.ts), side data with no seq CAS; its order
 *     against a batch does not matter.
 *   - **N3 (r3):** a caller's `baseSeq` comes with the epoch it was read under (`baseEpoch`); when that is not the
 *     current open's, nothing is sent (`ENGINE_BUSY`, "being re-read"): a seq of another open proves nothing.
 *   - **A core before track B** (no `openEpoch` on the open state nor in the read model, S2): no lane, no file, no ids:
 *     exactly the requests S4 sent.
 *   - **The store (S1).** One JSON file in userData, temp + fsync + rename + directory fsync. An unreadable file is set
 *     aside (never overwritten); a read error that is not "absent" never blocks writes: each document is re-read once,
 *     writes go on without persistence, and nothing is written over the file. A failed marker write is logged loudly.
 *   - **r4 (mgmt's re-read of r3):**
 *       - S-A: when a drain CONFIRMS an older record (a commit or a replay), the document moved under the gated write:
 *         it is refused unsent (`EARLIER_CHANGE_LANDED`, not retryable: "re-read before this one");
 *       - S-B: the open project (same documentId, same open: `openedAt` and epoch) is re-checked inside the lane before
 *         the drain, before every try and again before the send; otherwise `PROJECT_CHANGED_WHILE_WAITING`, nothing sent,
 *         the record left for its document's next open. A first send's `EXPIRED {reopened}` is such a change too;
 *       - S-C: the 20 s budget starts when the write is issued (the lane wait included); a write queued past it is
 *         refused unsent (`ENGINE_BUSY {why: queuedPastBudget}`), and every in-lane re-read is bounded by it;
 *       - N-a: every refusal of a write that waited behind a record carries `details.behind: true` (nothing of it was
 *         sent); N-b: a paired `baseEpoch` while the read model holds none is refused "being re-read"; N-c: the
 *         failed-call count also lives in memory; N-d: a record last answered `BATCH_IN_FLIGHT` is never abandoned on
 *         the count (it holds the lane until a re-send shows its fate; an open still resolves it).
 *   - N6: a failure before the wire (a thrown engine getter, "Not connected") counts as sent: conservative (a later
 *     re-send's `SEQ_CONFLICT` is then `BATCH_OUTCOME_UNKNOWN`, never a rebuild).
 */

import * as fs from 'fs';
import * as path from 'path';

import { launchBatchIdMinter, type BatchIdMinter } from '../../audio-engine/arrangement-batch-ids';
import { classifyIntentBatchReply, intentBatchIdentity } from './core-intent-batch';
import {
  buildIntentBatchRequest,
  coreIntentClient,
  readOnlyRefusal,
  type CoreIntent,
  type CoreIntentClient,
  type CoreSubmitReply,
  type CoreWriteFailure,
  type CoreWriteOptions,
  type CoreWriteResult,
} from './core-intents';
import type { CoreDocumentStore } from './core-document-store';
import { peekCoreDocumentStore } from './core-document-runtime';
import { currentBindingRevision, getCurrentCoreProject, type CoreProjectState } from './core-project-state';

export const INTENT_INFLIGHT_VERSION = 1;
/** The backoff between re-sends: from 100 ms, doubling, at most 2 s (R2-S4's cap). */
export const RESEND_BASE_MS = 100;
export const RESEND_MAX_MS = 2_000;
/** S3: one call's budget, wall clock, every try included (the drain and the call's own send share it). */
export const RESEND_BUDGET_MS = 20_000;
/** A try always gets at least this long, even when the budget is spent (one try per record per call). */
export const MIN_TRY_MS = 1_000;
export const RESEND_MAX_TRIES = 8;
/**
 * S4 (r3 ruling): a record that failed for the budget in this many separate calls (its own call counts as the first) is
 * resolved by a re-read and dropped: the first write behind it answers `BATCH_CONFIRMING` (not sent), the next failing
 * call abandons it.
 */
export const MAX_FAILED_CALLS = 3;
/** N5: a record older than this is dropped (logged), never re-sent. */
export const RECORD_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

/** The caller's code when a batch's fate cannot be known (resynchronised by value). */
export const BATCH_OUTCOME_UNKNOWN = 'BATCH_OUTCOME_UNKNOWN';
/** B2: the change is still being confirmed (this call's own, or an earlier one this write waited behind). */
export const BATCH_CONFIRMING = 'BATCH_CONFIRMING';

export const OUTCOME_UNKNOWN_MESSAGE =
  'The engine could not confirm whether a change landed (its reply was lost and the engine can no longer tell). The project was re-read: check it before making the change again.';
/** B2 (mgmt's words): a write refused behind an unconfirmed one. */
export const CONFIRMING_MESSAGE = "Your previous change is still being confirmed by the engine; don't repeat it. Nothing new was sent.";
/** B2: the call whose own change is still unconfirmed. */
export const CONFIRMING_OWN_MESSAGE = "This change is still being confirmed by the engine; don't repeat it. Re-read the project in a moment to see whether it landed.";
/** S5: the read model is between a new open and its re-read: nothing was sent. */
export const REREADING_MESSAGE = 'The project is being re-read after the engine reopened it; nothing was sent. Try again in a moment.';
/** r4 (S-A): a drain confirmed an older record, so the document moved under this write: it is not sent. */
export const EARLIER_CHANGE_LANDED = 'EARLIER_CHANGE_LANDED';
export const EARLIER_CHANGE_LANDED_MESSAGE = 'Your earlier change just landed; re-read before this one. Nothing new was sent.';
/** r4 (N-a): a write refused because an earlier change was resolved by a re-read (this write was never sent). */
export const BEHIND_UNKNOWN_MESSAGE =
  'An earlier change could not be confirmed, so the project was re-read; nothing of this call was sent. Look again, then make the change if still intended.';
/** r4 (S-B): the open project is not the one the write was issued against. */
export const PROJECT_CHANGED_WHILE_WAITING = 'PROJECT_CHANGED_WHILE_WAITING';
export const PROJECT_CHANGED_MESSAGE = 'The project changed while this call waited; nothing was written. Re-run against the open project only if still intended.';
/** r4 (S-C): the write waited in the lane past its budget: not sent. */
export const QUEUED_PAST_BUDGET_MESSAGE = 'The engine is still busy with an earlier change; nothing of this call was sent. Try again in a moment.';
const ABANDON_NOTICE = 'A change could not be confirmed by the engine; the project was re-read. Check it before making the change again.';

export interface IntentInFlightRecord {
  v: typeof INTENT_INFLIGHT_VERSION;
  documentId: string;
  packagePath: string;
  batchId: string;
  firstBaseSeq: number;
  firstBaseEpoch: string;
  /** The exact `intent.submit` params, re-sent unchanged. */
  request: Record<string, unknown>;
  savedAt: string;
  /** N7: this process's order of puts (ties of `savedAt`). */
  order?: number;
  /** S4: the calls whose budget this record outlived. */
  failedCalls?: number;
}

interface LostMarker {
  v: typeof INTENT_INFLIGHT_VERSION;
  kind: 'unreadable';
  why: string;
  savedAt: string;
}

type Stored = Record<string, IntentInFlightRecord | LostMarker>;

const LOST_KEY = '*';

function keyOf(documentId: string, batchId: string): string {
  return `${documentId}/${batchId}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInFlight(v: unknown): v is IntentInFlightRecord {
  return (
    isRecord(v) &&
    v.v === INTENT_INFLIGHT_VERSION &&
    typeof v.documentId === 'string' &&
    typeof v.packagePath === 'string' &&
    typeof v.batchId === 'string' &&
    typeof v.firstBaseSeq === 'number' &&
    typeof v.firstBaseEpoch === 'string' &&
    isRecord(v.request)
  );
}

function writeAll(fd: number, text: string): void {
  const buf = Buffer.from(text, 'utf8');
  let off = 0;
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

function errText(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code ?? (err instanceof Error ? err.message : String(err));
}

/** The persisted in-flight intent batches; durable writes (temp, fsync, rename, directory fsync). */
export class IntentInFlightStore {
  private cache: Stored | null = null;
  /** S1: why the file cannot be read now (not "absent"); null when it can. Never cached: the next call reads again. */
  private broken: string | null = null;
  /** S1: a loss is known this launch (the file was unreadable, or its marker could not be written). */
  private lost = false;
  /** S1: the documents re-read for the loss this launch (each once). */
  private readonly reread = new Set<string>();
  private order = 0;

  constructor(
    private readonly file: string,
    private readonly notice: (m: string) => void = (m: string): void => console.warn(m),
    private readonly loud: (m: string) => void = (m: string): void => console.error(m)
  ) {}

  private load(): Stored {
    if (this.cache) return this.cache;
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.broken = null;
        this.cache = {};
        return this.cache;
      }
      const why = `the in-flight intent file cannot be read (${errText(err)})`;
      if (this.broken !== why) this.notice(`[CoreIntents] ${why}: writes go on without it, each project is re-read once, and the file is left as it is`);
      this.broken = why;
      this.lost = true;
      return {};
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (!isRecord(raw)) throw new Error('not an object');
      this.broken = null;
      this.cache = raw as Stored;
      if (this.cache[LOST_KEY]) this.lost = true;
      return this.cache;
    } catch {
      const aside = `${this.file}.unreadable-${Date.now()}`;
      try {
        retryOnBusySync(() => fs.renameSync(this.file, aside));
      } catch (err) {
        // Never overwrite the evidence: run without the file (S1: never block writes on it).
        const why = `the in-flight intent file is unreadable and could not be set aside (${errText(err)})`;
        if (this.broken !== why) this.notice(`[CoreIntents] ${why}: writes go on without it, each project is re-read once`);
        this.broken = why;
        this.lost = true;
        return {};
      }
      this.lost = true;
      const why = `the in-flight intent file was unreadable (kept as ${path.basename(aside)})`;
      const marker: LostMarker = { v: INTENT_INFLIGHT_VERSION, kind: 'unreadable', why, savedAt: new Date().toISOString() };
      try {
        this.persist({ [LOST_KEY]: marker });
      } catch (err) {
        // S1: said loudly; the loss stays known for this launch (in memory), so every project is still re-read once.
        this.loud(`[CoreIntents] ${why}, and the marker of that loss could not be written (${errText(err)}): a restart now would forget it`);
        this.cache = {};
      }
      this.notice(`[CoreIntents] ${why}: a change sent just before may be unconfirmed; each project is re-read once`);
      return this.cache ?? {};
    }
  }

  private persist(next: Stored): void {
    const dir = path.dirname(this.file);
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(tmp, 'w');
    try {
      writeAll(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    retryOnBusySync(() => fs.renameSync(tmp, this.file));
    try {
      const dfd = fs.openSync(dir, 'r');
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    } catch {
      /* a directory fsync is not available everywhere */
    }
    this.cache = next;
  }

  /** The document's records, oldest first (none while the file cannot be read). */
  list(documentId: string): IntentInFlightRecord[] {
    return Object.values(this.load())
      .filter((r): r is IntentInFlightRecord => isInFlight(r) && r.documentId === documentId)
      .sort((a, b) => a.savedAt.localeCompare(b.savedAt) || (a.order ?? 0) - (b.order ?? 0));
  }

  /** Read-only admission: scoped compositions must never drain another operation's recovery. */
  recoveryPending(documentId: string): boolean {
    return this.list(documentId).length > 0 || !!this.broken || (this.lost && !this.reread.has(documentId));
  }

  /** Throws when the record cannot be made durable (S1: never over an unreadable file). */
  put(record: IntentInFlightRecord): void {
    const all = this.load();
    if (this.broken) throw new Error(this.broken);
    this.persist({ ...all, [keyOf(record.documentId, record.batchId)]: { order: ++this.order, ...record } });
  }

  remove(documentId: string, batchId: string): void {
    const all = this.load();
    if (this.broken) return;
    const k = keyOf(documentId, batchId);
    if (!(k in all)) return;
    const next = { ...all };
    delete next[k];
    this.persist(next);
  }

  /** S1: true once per document while a loss is known (the caller re-reads it); the file's marker is then cleared. */
  lossDue(documentId: string): boolean {
    const all = this.load();
    if (!this.lost || this.reread.has(documentId)) return false;
    this.reread.add(documentId);
    if (!this.broken && all[LOST_KEY]) {
      const next = { ...all };
      delete next[LOST_KEY];
      try {
        this.persist(next);
      } catch (err) {
        this.loud(`[CoreIntents] the in-flight loss marker could not be cleared (${errText(err)})`);
      }
    }
    return true;
  }
}

let store: IntentInFlightStore | null = null;

/** The app's store (`<userData>/core-intent-inflight.json`); tests install their own. */
export function intentInFlightStore(): IntentInFlightStore {
  if (!store) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { app } = require('electron') as typeof import('electron');
    store = new IntentInFlightStore(path.join(app.getPath('userData'), 'core-intent-inflight.json'));
  }
  return store;
}

export function _setIntentInFlightStoreForTests(next: IntentInFlightStore | null): void {
  store = next;
}

// ---------------------------------------------------------------------------------------------------------------
// The lane
// ---------------------------------------------------------------------------------------------------------------

const lanes = new Map<string, Promise<unknown>>();

/** Run `fn` after every earlier write of the document has finished (B1, S6: one ordered lane per document). */
function inDocumentLane<T>(documentId: string, fn: () => Promise<T>): Promise<T> {
  const prev = lanes.get(documentId) ?? Promise.resolve();
  const run = prev.then(fn);
  const tail = run.then(
    () => undefined,
    () => undefined
  );
  lanes.set(documentId, tail);
  void tail.then(() => {
    if (lanes.get(documentId) === tail) lanes.delete(documentId);
  });
  return run;
}

// ---------------------------------------------------------------------------------------------------------------
// The sender
// ---------------------------------------------------------------------------------------------------------------

export interface IntentBatchDeps {
  client: CoreIntentClient;
  /** Lazy: the app's store needs electron's userData, read only when a track-B core is open. */
  store: () => IntentInFlightStore;
  document: () => CoreDocumentStore | null;
  project: () => CoreProjectState | null;
  minter: () => BatchIdMinter;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** S3: a try's answer, or null when `ms` passed first (the late answer is then ignored). */
  within: <T>(p: Promise<T>, ms: number) => Promise<T | null>;
  /** S3: one call's budget (default {@link RESEND_BUDGET_MS}). */
  budgetMs: number;
  warn: (m: string) => void;
  /** S4: the one notice of a change resolved by a re-read. */
  notice: (m: string) => void;
}

function documentOf(state: CoreProjectState): string {
  return state.uuid;
}

/** r4 (S-B): the open a write was issued against (same documentId, same open: its `openedAt` and its epoch). */
interface OpenRef {
  binding: string;
  uuid: string;
  openedAt: number;
  epoch: string | null;
}

/** r4: one call: its budget (S-C: from when the write was issued, the lane wait included) and its open (S-B). */
interface Call {
  deadline: number;
  ref: OpenRef;
}

function openRefOf(deps: IntentBatchDeps, state: CoreProjectState): OpenRef {
  return { binding: currentBindingRevision(), uuid: state.uuid, openedAt: state.openedAt, epoch: deps.document()?.getOpenEpoch() ?? state.openEpoch ?? null };
}

/** r4 (S-B): null while the open project is still the call's; else the refusal (nothing sent). */
function stillOpen(deps: IntentBatchDeps, call: Call): CoreWriteFailure | null {
  const now = deps.project();
  const epoch = deps.document()?.getOpenEpoch() ?? now?.openEpoch ?? null;
  if (now && currentBindingRevision() === call.ref.binding && now.uuid === call.ref.uuid && now.openedAt === call.ref.openedAt && (call.ref.epoch === null || epoch === call.ref.epoch)) return null;
  return { ok: false, errorCode: PROJECT_CHANGED_WHILE_WAITING, error: PROJECT_CHANGED_MESSAGE, details: { behind: true }, retryable: false };
}

function callOf(deps: IntentBatchDeps, state: CoreProjectState): Call {
  return { deadline: deps.now() + deps.budgetMs, ref: openRefOf(deps, state) };
}

/** r4 (N-a): a refusal of a write that waited behind a record: nothing of this call was sent. */
function behind(r: CoreWriteFailure, message?: string): CoreWriteFailure {
  const d = typeof r.details === 'object' && r.details !== null ? (r.details as Record<string, unknown>) : {};
  return { ...r, ...(message !== undefined ? { error: message } : {}), details: { ...d, behind: true } };
}

/** r4 (N-c): the failed calls of each record this launch (a failed persist still counts). */
const failedInMemory = new Map<string, number>();

/** S2: the open core speaks track B (an epoch on the open state, or in the read model). */
function speaksTrackB(deps: IntentBatchDeps, state: CoreProjectState | null): state is CoreProjectState {
  if (!state) return false;
  return (typeof state.openEpoch === 'string' && state.openEpoch !== '') || (deps.document()?.getOpenEpoch() ?? null) !== null;
}

/** The record may be sent to the open package: the same documentId, and the same package unless the identity is ok. */
function mayResume(rec: IntentInFlightRecord, state: CoreProjectState): boolean {
  if (rec.documentId !== documentOf(state)) return false;
  return rec.packagePath === state.path || state.identity?.state === 'ok';
}

function outcomeUnknown(cause: CoreWriteFailure | null): CoreWriteFailure {
  return {
    ok: false,
    errorCode: BATCH_OUTCOME_UNKNOWN,
    error: OUTCOME_UNKNOWN_MESSAGE,
    ...(cause ? { details: { cause: cause.errorCode, ...(cause.details !== undefined ? { coreDetails: cause.details } : {}) } } : {}),
    retryable: false,
  };
}

function confirming(own: boolean, cause: CoreWriteFailure): CoreWriteFailure {
  return { ok: false, errorCode: BATCH_CONFIRMING, error: own ? CONFIRMING_OWN_MESSAGE : CONFIRMING_MESSAGE, details: { cause: cause.errorCode }, retryable: false };
}

function learn(deps: IntentBatchDeps, data: CoreSubmitReply): void {
  const doc = deps.document();
  if (!doc) return;
  doc.noteReply(data.seq, data.openEpoch);
  if (data.currentHeadSeq !== undefined) doc.noteReply(data.currentHeadSeq, data.openEpoch);
}

/**
 * Re-read the document. r4 (S-C): inside a call it is bounded by the call's remaining budget (past it, the read goes on
 * without the call waiting); a `project.snapshot` (60 s timeout) never stalls a write past its budget.
 */
async function resync(deps: IntentBatchDeps, deadline?: number): Promise<void> {
  const doc = deps.document();
  if (!doc?.getDocument()) return;
  const read = doc.resync().catch((err: unknown) => {
    deps.warn(`[CoreIntents] the re-read after an unconfirmed batch failed: ${err instanceof Error ? err.message : String(err)}`);
  });
  if (deadline === undefined) return read;
  const left = deadline - deps.now();
  if (left <= 0) return;
  await deps.within(read, left);
}

/** The record resolved: remove it (a failed removal is said; the next drain then confirms it again, harmlessly). */
function forget(deps: IntentBatchDeps, rec: IntentInFlightRecord): void {
  try {
    deps.store().remove(rec.documentId, rec.batchId);
  } catch (err) {
    deps.warn(`[CoreIntents] the in-flight record of batch ${rec.batchId} could not be removed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** S4: resolved by a re-read and dropped: never re-sent; one notice. */
async function abandon(deps: IntentBatchDeps, rec: IntentInFlightRecord, why: string, call: Call): Promise<void> {
  forget(deps, rec);
  failedInMemory.delete(rec.batchId);
  deps.warn(`[CoreIntents] batch ${rec.batchId} retired (${why}); it is never re-sent`);
  if (stillOpen(deps, call)) return;
  await resync(deps, call.deadline);
  if (!stillOpen(deps, call)) deps.notice(ABANDON_NOTICE);
}

type SendOutcome =
  | { kind: 'done'; reply: CoreWriteResult<CoreSubmitReply> & { ok: true } }
  | { kind: 'refused'; failure: CoreWriteFailure }
  | { kind: 'fresh'; failure: CoreWriteFailure }
  /** `first`: the reply that decided it answered the record's first send (nothing had been sent before). */
  | { kind: 'resync'; failure: CoreWriteFailure; first: boolean }
  /** `hold`: the app's own up-front refusal answered this try (nothing was sent this time). */
  | { kind: 'pending'; failure: CoreWriteFailure; sent: boolean; hold: boolean };

const BUDGET_TIMEOUT: CoreWriteFailure = { ok: false, errorCode: 'RPC_TIMEOUT', error: 'no reply within the call budget', retryable: false };

/**
 * Send one record's request until it resolves or the call's budget (`deadline`, wall clock, tries included) runs
 * out. `firstSend`: the record has never reached the wire before (its first try's refusals then prove nothing ran).
 */
async function sendRecord(deps: IntentBatchDeps, rec: IntentInFlightRecord, firstSend: boolean, call: Call): Promise<SendOutcome> {
  const deadline = call.deadline;
  let sent = !firstSend;
  for (let tries = 0; ; tries++) {
    // r4 (S-B): every try re-checks the open project; a record is never sent into another open (it waits for its own).
    const moved = stillOpen(deps, call);
    if (moved) return { kind: 'pending', failure: moved, sent, hold: true };
    const r = (await deps.within(deps.client.sendBatchRequest(rec.request), Math.max(deadline - deps.now(), MIN_TRY_MS))) ?? BUDGET_TIMEOUT;
    const first = !sent;
    const step = classifyIntentBatchReply(r, first);
    if (r.ok) return { kind: 'done', reply: r };
    if (step === 'hold') return { kind: 'pending', failure: r, sent, hold: true };
    sent = true;
    if (step === 'refused') return { kind: 'refused', failure: r };
    if (step === 'fresh') return { kind: 'fresh', failure: r };
    if (step === 'resync') return { kind: 'resync', failure: r, first };
    const wait = Math.min(RESEND_BASE_MS * 2 ** tries, RESEND_MAX_MS);
    if (tries + 1 >= RESEND_MAX_TRIES || deps.now() + wait >= deadline) return { kind: 'pending', failure: r, sent, hold: false };
    await deps.sleep(wait);
  }
}

type Phase = 'call' | 'drain' | 'open';

/** Apply one outcome to the record; the result for the call it belongs to. */
async function settle(deps: IntentBatchDeps, rec: IntentInFlightRecord, o: SendOutcome, phase: Phase, call: Call): Promise<CoreWriteResult<CoreSubmitReply>> {
  if (o.kind !== 'pending') failedInMemory.delete(rec.batchId);
  switch (o.kind) {
    case 'done':
      forget(deps, rec);
      // Retire the accepted request even when the user reopened the same
      // package. Its reply must only advance the original read model.
      if (!stillOpen(deps, call)) learn(deps, o.reply.data);
      return o.reply;
    case 'refused':
      forget(deps, rec);
      return o.failure;
    case 'fresh':
      forget(deps, rec);
      if (!stillOpen(deps, call)) await resync(deps, call.deadline);
      return o.failure;
    case 'resync':
      forget(deps, rec);
      if (!stillOpen(deps, call)) await resync(deps, call.deadline);
      // A first send's refusal proves nothing ran: the core's own code goes back.
      if (o.first) return o.failure;
      if (phase !== 'call' && !stillOpen(deps, call)) deps.notice(ABANDON_NOTICE);
      return outcomeUnknown(o.failure);
    case 'pending': {
      // Never sent (the app's own up-front refusal on the first try): nothing to confirm.
      if (!o.sent) {
        forget(deps, rec);
        return o.failure;
      }
      // A hold on a re-send (the close barrier, read-only, no project): nothing was sent this time, so it is no failed
      // call; the record waits, and the new write answers the same hold.
      if (o.hold) return o.failure;
      // Keep unresolved work for its own document's next recovery pass.
      const moved = stillOpen(deps, call);
      if (moved) return outcomeUnknown(o.failure);
      // r4 (N-c): the count also lives in memory, so a failed persist below still reaches the abandon.
      const failedCalls = Math.max(rec.failedCalls ?? 0, failedInMemory.get(rec.batchId) ?? 0) + 1;
      failedInMemory.set(rec.batchId, failedCalls);
      // r4 (N-d): a record whose last answer was BATCH_IN_FLIGHT is alive in the core: it holds the lane (the next
      // re-send shows its fate) and is never abandoned on the count. An open always resolves it (a new open has no
      // request in flight).
      const alive = o.failure.errorCode === 'BATCH_IN_FLIGHT';
      if (phase === 'open' || (failedCalls >= MAX_FAILED_CALLS && !alive)) {
        await abandon(deps, rec, phase === 'open' ? 'still unconfirmed at the open' : `unconfirmed in ${failedCalls} calls (${o.failure.errorCode})`, call);
        return outcomeUnknown(o.failure);
      }
      try {
        deps.store().put({ ...rec, failedCalls });
      } catch (err) {
        deps.warn(`[CoreIntents] could not record the unconfirmed call of batch ${rec.batchId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return confirming(phase === 'call', o.failure);
    }
  }
}

/**
 * B1: resolve the document's records before a write (or at an open). Null when the write may go on; else the refusal
 * the write answers (nothing sent): `BATCH_CONFIRMING` behind a record still unconfirmed, `BATCH_OUTCOME_UNKNOWN`
 * when a record was resolved by a re-read (the caller looks again before writing).
 */
async function drain(deps: IntentBatchDeps, state: CoreProjectState, call: Call, phase: 'drain' | 'open'): Promise<CoreWriteFailure | null> {
  const documentId = documentOf(state);
  const deadline = call.deadline;
  let records: IntentInFlightRecord[];
  try {
    if (deps.store().lossDue(documentId)) await resync(deps, deadline);
    records = deps.store().list(documentId);
  } catch (err) {
    // S1: never blocks writes.
    deps.warn(`[CoreIntents] the in-flight intent batches cannot be read: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  let refusal: CoreWriteFailure | null = null;
  let landed: string | null = null;
  for (const rec of records) {
    // r4 (S-B): never re-send a record into another open project.
    const moved = stillOpen(deps, call);
    if (moved) return moved;
    const old = deps.now() - Date.parse(rec.savedAt) > RECORD_MAX_AGE_MS;
    if (!mayResume(rec, state)) {
      if (old) {
        forget(deps, rec);
        deps.warn(`[CoreIntents] batch ${rec.batchId} of ${rec.packagePath} is older than 30 days and was never confirmed there: dropped`);
      }
      continue;
    }
    if (old) {
      await abandon(deps, rec, 'older than 30 days', call);
      refusal ??= behind(outcomeUnknown(null), BEHIND_UNKNOWN_MESSAGE);
      continue;
    }
    const o = await sendRecord(deps, rec, false, call);
    const r = await settle(deps, rec, o, phase, call);
    const switched = stillOpen(deps, call);
    if (switched) return switched;
    if (o.kind === 'done') landed ??= rec.batchId;
    if (o.kind === 'done') deps.warn(`[CoreIntents] batch ${rec.batchId} confirmed after a lost reply${o.reply.data.replayed ? ' (replayed by the core)' : ''}`);
    else if (o.kind === 'resync') deps.warn(`[CoreIntents] batch ${rec.batchId} could not be confirmed (${o.failure.errorCode}); the project was re-read`);
    // Still unconfirmed (BATCH_CONFIRMING), held (the close barrier ...), or just abandoned: the write is not sent.
    if (!r.ok && o.kind === 'pending') return behind(r, r.errorCode === BATCH_OUTCOME_UNKNOWN ? BEHIND_UNKNOWN_MESSAGE : undefined);
    if (!r.ok && r.errorCode === BATCH_OUTCOME_UNKNOWN) refusal ??= behind(r, BEHIND_UNKNOWN_MESSAGE);
  }
  // r4 (S-A): an older change just landed, so the document moved under the gated write: it is not sent.
  if (!refusal && landed !== null && phase === 'drain') {
    refusal = { ok: false, errorCode: EARLIER_CHANGE_LANDED, error: EARLIER_CHANGE_LANDED_MESSAGE, details: { behind: true, batchId: landed }, retryable: false };
  }
  return refusal;
}

/**
 * N3 (r3): the refusal of a write whose `baseSeq` was read under another open than the current one (nothing sent), or
 * null. Without a `baseEpoch` (an agent's own `baseSeq`, a core before track B) there is nothing to compare.
 */
export function epochMismatch<T>(baseEpoch: string | undefined, deps: Pick<IntentBatchDeps, 'document'> = defaultIntentBatchDeps()): CoreWriteResult<T> | null {
  if (baseEpoch === undefined) return null;
  const now = deps.document()?.getOpenEpoch() ?? null;
  // r4 (N-b): a paired epoch while the read model holds none (between a reset and the new open's snapshot) is refused.
  if (now === baseEpoch) return null;
  return { ok: false, errorCode: 'ENGINE_BUSY', error: REREADING_MESSAGE, details: { why: 'baseSeqOfAnotherOpen' }, retryable: true };
}

/**
 * r4: what every lane function checks first: the open project is still the call's (S-B), and the call has not waited
 * past its budget in the queue (S-C). Null: go on.
 */
function admit(deps: IntentBatchDeps, call: Call): CoreWriteFailure | null {
  const moved = stillOpen(deps, call);
  if (moved) return moved;
  if (deps.now() > call.deadline) return { ok: false, errorCode: 'ENGINE_BUSY', error: QUEUED_PAST_BUDGET_MESSAGE, details: { behind: true, why: 'queuedPastBudget' }, retryable: true };
  return null;
}

/**
 * B1: any core write of the open document (a single intent, an undo or redo), in the document's lane, after its
 * unresolved batch records. A core before track B: `send()` exactly as before.
 */
export async function inCoreWriteLane<T>(send: () => Promise<CoreWriteResult<T>>, deps: IntentBatchDeps = defaultIntentBatchDeps()): Promise<CoreWriteResult<T>> {
  const state = deps.project();
  if (!speaksTrackB(deps, state)) return send();
  const call = callOf(deps, state);
  return inDocumentLane(documentOf(state), async (): Promise<CoreWriteResult<T>> => {
    const shut = admit(deps, call);
    if (shut) return shut;
    if (hasCoreMutationObserver()) {
      assertCoreMutationContinuation();
      if (deps.store().recoveryPending(documentOf(state))) return { ok: false, errorCode: 'BATCH_CONFIRMING', error: 'Composition was not sent: an earlier operation needs recovery. Allow ordinary recovery to finish before retrying.', retryable: true };
      return send();
    }
    const gate = await drain(deps, state, call, 'drain');
    if (gate) return gate;
    const moved = stillOpen(deps, call);
    if (moved) return moved;
    return send();
  });
}

/**
 * At a core open (the session's hook): re-send the opened document's records; whatever stays unconfirmed is resolved
 * by a re-read and dropped (S4). True when nothing needed it.
 */
export async function resumeIntentBatches(deps: IntentBatchDeps = defaultIntentBatchDeps()): Promise<boolean> {
  const state = deps.project();
  if (!speaksTrackB(deps, state)) return true;
  const call = callOf(deps, state);
  const r = await inDocumentLane(documentOf(state), async (): Promise<CoreWriteFailure | null> => stillOpen(deps, call) ?? drain(deps, state, call, 'open'));
  return r === null;
}

/**
 * A multi-intent `intent.batch` with a D31 batch id (one seq, all or nothing), exactly once, in the document's lane.
 * A core before track B: the plain `batch()` request, unchanged.
 */
export async function submitIntentBatch(
  intents: readonly CoreIntent[],
  opts: CoreWriteOptions,
  deps: IntentBatchDeps = defaultIntentBatchDeps()
): Promise<CoreWriteResult<CoreSubmitReply>> {
  const state = deps.project();
  if (intents.length < 2 || !speaksTrackB(deps, state)) return deps.client.batch(intents, opts);
  // The up-front refusals and the member rules first: a refused batch never waits in the lane nor is persisted.
  const ro = readOnlyRefusal<CoreSubmitReply>();
  if (ro) return ro;
  const plain = buildIntentBatchRequest(intents, opts);
  if (!plain.ok) return plain;
  const call = callOf(deps, state);
  return inDocumentLane(documentOf(state), async (): Promise<CoreWriteResult<CoreSubmitReply>> => {
    const shut = admit(deps, call);
    if (shut) return shut;
    const gate = await drain(deps, state, call, 'drain');
    if (gate) return gate;
    return sendNew(intents, opts, deps, state, call, true);
  });
}

async function sendNew(
  intents: readonly CoreIntent[],
  opts: CoreWriteOptions,
  deps: IntentBatchDeps,
  state: CoreProjectState,
  call: Call,
  mayRetryFresh: boolean
): Promise<CoreWriteResult<CoreSubmitReply>> {
  const deadline = call.deadline;
  const doc = deps.document();
  let base = doc?.basePoint() ?? null;
  if (!base && doc?.getDocument()) {
    // S5: between a new open and its re-read; never an id-less send on a track-B core.
    await resync(deps, deadline);
    base = doc.basePoint();
  }
  // r4 (S-B): again right before the send.
  const moved = stillOpen(deps, call);
  if (moved) return moved;
  if (!base) return { ok: false, errorCode: 'ENGINE_BUSY', error: REREADING_MESSAGE, retryable: true };
  const mismatch = epochMismatch<CoreSubmitReply>(opts.baseEpoch, deps);
  if (mismatch) return mismatch;
  const firstBaseSeq = opts.baseSeq !== undefined ? Math.min(base.seq, opts.baseSeq) : base.seq;
  const identity = intentBatchIdentity(deps.minter().next(), { seq: firstBaseSeq, openEpoch: base.openEpoch });
  if (!identity) return { ok: false, errorCode: 'ENGINE_BUSY', error: REREADING_MESSAGE, retryable: true };
  const built = buildIntentBatchRequest(intents, opts, identity);
  if (!built.ok) return built;
  const rec: IntentInFlightRecord = {
    v: INTENT_INFLIGHT_VERSION,
    documentId: documentOf(state),
    packagePath: state.path,
    batchId: identity.batchId,
    firstBaseSeq: identity.firstBaseSeq,
    firstBaseEpoch: identity.firstBaseEpoch,
    request: built.request,
    savedAt: new Date(deps.now()).toISOString(),
  };
  try {
    deps.store().put(rec);
  } catch (err) {
    // The batch id still makes this call's own re-sends exact; only a restart could lose it. Said, not hidden.
    deps.warn(`[CoreIntents] the in-flight record of batch ${rec.batchId} could not be written (${err instanceof Error ? err.message : String(err)}); a restart before its reply would leave it unconfirmed`);
  }
  const o = await sendRecord(deps, rec, true, call);
  const result = await settle(deps, rec, o, 'call', call);
  // D31's progress note: a first send refused EXPIRED ran nothing; after the re-read, once more as a new first send.
  if (o.kind === 'fresh' && mayRetryFresh) return sendNew(intents, opts, deps, state, call, false);
  return result;
}

function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const t = setTimeout(() => resolve(null), ms);
    t.unref?.();
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

let depsOverride: Partial<IntentBatchDeps> | null = null;

/** Test seam: override parts of the app's deps (the clock, the sleep, the budget, the notices). */
export function _setIntentBatchDepsForTests(next: Partial<IntentBatchDeps> | null): void {
  depsOverride = next;
}

export function defaultIntentBatchDeps(): IntentBatchDeps {
  return {
    ...appDeps(),
    ...(depsOverride ?? {}),
  };
}

function appDeps(): IntentBatchDeps {
  return {
    client: coreIntentClient(),
    store: intentInFlightStore,
    document: (): CoreDocumentStore | null => peekCoreDocumentStore(),
    project: (): CoreProjectState | null => getCurrentCoreProject(),
    minter: launchBatchIdMinter,
    sleep: (ms: number): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    now: (): number => Date.now(),
    within,
    budgetMs: RESEND_BUDGET_MS,
    warn: (m: string): void => console.warn(m),
    notice: (m: string): void => {
      console.warn(`[CoreIntents] ${m}`);
      void import('../toast-helper')
        .then(({ showToast }) => showToast({ type: 'warning', title: 'A change could not be confirmed', message: m, duration: 8000 }))
        .catch(() => undefined);
    },
  };
}

/** The session's open hook (core-project-session.ts): confirm the opened document's records (never blocks the open). */
export function onCoreIntentSession(kind: 'opened' | 'closed'): void {
  if (kind !== 'opened') return;
  void resumeIntentBatches().catch((err: unknown) => console.warn(`[CoreIntents] resuming in-flight batches failed: ${err instanceof Error ? err.message : String(err)}`));
}

/** Test seam: forget the lanes and the in-memory failure counts. */
export function _resetIntentBatchLanesForTests(): void {
  lanes.clear();
  failedInMemory.clear();
}
