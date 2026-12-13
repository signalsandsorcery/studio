/**
 * S-477 (ADR 0008 amendment 2026-11-03, App obligations 1, 3, 4): the wire constants of the core's
 * arrangement document methods, `arrangement.applyOps`, `undo`, `redo`, `undoRemoteBatch` and `getDoc`.
 *
 * These methods are served only by the Rust core (sas-engine-core `crates/core/src/arr_ops.rs`); the C++
 * engine answers METHOD_NOT_FOUND for every one of them. Nothing here changes a method the C++ engine
 * serves: the longer timeout applies to the four mutating names only, and `getDoc` (a read the core
 * answers at once from its committed state) keeps the default.
 *
 * Type imports only: `engine-client-core.ts` reads {@link rpcTimeoutFor} on every request.
 */
import type { ArrangementDoc, DroppedOp, Op } from '@signalsandsorcery/arranger-contract';

/** `sendRequest`'s budget for every method that names none (unchanged). */
export const DEFAULT_RPC_TIMEOUT_MS = 5_000;

/**
 * App obligation 1: the core's `CLIENT_TIMEOUT_MS` (sas-contract `cost.rs`): twice the worst wait including
 * queueing, `(FIFO_MAX 8 + QUEUE_DEPTH 2 + 1) × WORST_WORKER_MS 400` = 4.4 s, so 9 s (measured 2026-11-05:
 * worst worker 313 ms against the 400 ms bound; derived need 6.9 s). The core's deadlines run from when IT read
 * the frame (`COMMIT_DEADLINE_MS` = 9,000 − 400); this timer runs from before the frame is written, so a frame
 * the socket held back can still commit after this client gave up. Hence the client's fates (a second re-read,
 * and a re-send that carries the original `baseSeq`), never "it cannot commit later".
 */
export const ARRANGEMENT_DOC_TIMEOUT_MS = 9_000;

/** The core's mutating arrangement document methods: each one moves the arrangement's head seq or leaves it. */
export const ARRANGEMENT_DOC_MUTATIONS: ReadonlySet<string> = new Set([
  'arrangement.applyOps',
  'arrangement.undo',
  'arrangement.redo',
  'arrangement.undoRemoteBatch',
]);

/** The core's read of an arrangement's committed state, `{seq, doc}` (`seq` = the head). */
export const ARRANGEMENT_GET_DOC = 'arrangement.getDoc';

/**
 * App obligation 4 / the core's hard bound (`MAX_BATCH_OPS`): an `applyOps` of more ops is refused whole
 * (`-32602 {limit, count}`). Remote batches are split at it; edit and seed batches are never split (one user
 * action is one undo step), so the core's refusal reaches their caller.
 */
export const MAX_ARRANGEMENT_BATCH_OPS = 16_384;

/** App obligation 3: the core's apply queue or the arrangement's FIFO was full; nothing ran (retryable). */
export const ENGINE_BUSY_ARR_APPLY = 'ENGINE_BUSY_ARR_APPLY';

/**
 * S-477 red team S2: the core's other retryable refusal of an arrangement step (the insert / removal hold, the
 * restore precondition, `arr_ops.rs` `held_busy` / `restore_uncommitted`); nothing ran.
 */
export const WRITER_BUSY = 'WRITER_BUSY';

/** The step's `baseSeq` is not the arrangement's head (`details: {seq, reason?}`); nothing changed. */
export const SEQ_MISMATCH = 'SEQ_MISMATCH';

/**
 * S-502 (S-486 D12): the core cannot prove the batch id's original never committed (its range was trimmed, the seq
 * is above the head after a crash `reason: "aheadOfHead"`, or another open); not retryable: resynchronise by value.
 */
export const BATCH_ID_EXPIRED = 'BATCH_ID_EXPIRED';
/** S-502 (D12): the batch id was logged for another request (`details: {batchId, seq}`); a client bug: resynchronise. */
export const BATCH_ID_REUSED = 'BATCH_ID_REUSED';
/**
 * S-502 (obligation 3, rev. 3 R2-S4): a request with this batch id is still running; NEVER terminal: keep the id and
 * keep retrying (the intent route, D31, answers it; the arrangement route holds a duplicate in its FIFO instead).
 */
export const BATCH_IN_FLIGHT = 'BATCH_IN_FLIGHT';
/** The core's `-32602` (`details: {pointer, why, ...}`): with a batch id, a client bug: resynchronise. */
export const INVALID_PARAMS = 'INVALID_PARAMS';
/** S-502 (D13): every member of the set was reverted before (an undone revert counts; redo is the way back). */
export const ALREADY_REVERTED = 'ALREADY_REVERTED';
/** D13: at most this many seqs in one `undoRemoteBatch {seqs}`. */
export const MAX_REVERT_SET = 256;

/** The core's `COMMIT_DEADLINE_MS` (`arr_ops.rs`): a step commits at most this long after the core read its frame. */
export const CORE_COMMIT_DEADLINE_MS = 8_600;

/**
 * The RPC budget for one request: the caller's (or the 5 s default), raised to
 * {@link ARRANGEMENT_DOC_TIMEOUT_MS} for the four mutating arrangement document methods only.
 */
export function rpcTimeoutFor(method: string, requestedMs?: number): number {
  const asked = requestedMs ?? DEFAULT_RPC_TIMEOUT_MS;
  return ARRANGEMENT_DOC_MUTATIONS.has(method) ? Math.max(asked, ARRANGEMENT_DOC_TIMEOUT_MS) : asked;
}

// ---------------------------------------------------------------------------------------------------------------
// The wire shapes (arr_ops.rs `parse_apply`, `prepare_parsed`, `Answer::send`, `get_doc`).
// ---------------------------------------------------------------------------------------------------------------

/** S-502 (D13 read side): the undo stack's top row; `null` when the stack is empty. */
export interface ArrangementUndoTop {
  seq: number;
  label: string | null;
}

/** `arrangement.getDoc {arrangementId}` → `{seq, doc, undoTop}` (`undoTop` since S-486 D13). */
export interface ArrangementDocReply {
  /** The arrangement's head seq: the next step's `baseSeq`. */
  seq: number;
  doc: ArrangementDoc | null;
  undoTop?: ArrangementUndoTop | null;
}

/**
 * S-502 (S-486 D12): the client batch id of a mutating step. `firstBaseSeq` is the `baseSeq` of the request's FIRST
 * attempt; this client always sends it with a `batchId` (re-sends keep it while `baseSeq` is re-based). On `undo`,
 * `redo` and `undoRemoteBatch` a `batchId` needs `baseSeq`, which this client always sends.
 */
export interface ArrangementBatchFields {
  batchId?: string;
  firstBaseSeq?: number;
}

/** `arrangement.applyOps`: `baseSeq` is required; `source` one of edit, seed, remote. */
export interface ArrangementApplyOpsParams extends ArrangementBatchFields {
  arrangementId: string;
  baseSeq: number;
  ops: readonly Op[];
  source: 'edit' | 'seed' | 'remote';
  label?: string;
  undoable?: boolean;
  contractVersion?: string;
}

/** `arrangement.undo` / `redo`: `baseSeq` is optional on the wire; this client always sends it (obligation 5). */
export interface ArrangementStepParams extends ArrangementBatchFields {
  arrangementId: string;
  baseSeq: number;
}

/**
 * `arrangement.undoRemoteBatch`: the latest remote batch, or `seq`'s; or (S-486 D13) a split batch's rows `seqs`
 * (1-256) as ONE edit, `only` a newest-first subset of them (a part).
 */
export interface ArrangementUndoRemoteParams extends ArrangementStepParams {
  seq?: number;
  seqs?: number[];
  only?: number[];
}

/**
 * A mutating reply. `seq` is the workspace's (null when nothing applied) and is NEVER the next `baseSeq`;
 * `headSeq` is (B4). `keptRemote` and `stepped` come on undo / redo / undoRemoteBatch only.
 */
export interface ArrangementMutationReply {
  seq: number | null;
  headSeq: number;
  applied: Op[];
  dropped: DroppedOp[];
  keptRemote?: number;
  stepped?: boolean;
  /** S-502 (D12): a retry the core answered from its record of the original (nothing applied again). */
  replayed?: boolean;
  /** S-502 (D12, obligation 6): on a replay, the head NOW (the next `baseSeq`); `headSeq` is the original's. */
  currentHeadSeq?: number;
  /** S-502 (D13): the undo stack's top after the call (current on a replay). */
  undoTop?: ArrangementUndoTop | null;
}
