/**
 * S-477: the app's client of the core's arrangement document methods, carrying the ADR 0008 amendment's
 * App obligations (sas-engine-core 1d9260f, re-read S-a), reworked after mgmt's red team
 * (`sas-app-mgmt/docs/programs/engine-replacement/reviews/s477-red-team-2026-11-05.md`):
 *
 *  1. the timeout: 9 s for `applyOps` / `undo` / `redo` / `undoRemoteBatch` (in `sendRequest`, through
 *     `rpcTimeoutFor`, so every caller of those names gets it);
 *  2. the fate of an uncertain step (a timeout, or a link that dropped after the frame may have left): the client
 *     re-reads `arrangement.getDoc`, reports a {@link StepFate}, and NEVER advances or forgets the head on it. The head
 *     stays the step's ORIGINAL `baseSeq`, so the caller's next step, or {@link ArrangementDocClient.retry}, carries it:
 *     if the first send did commit, the core answers `SEQ_MISMATCH` and nothing applies twice (B2);
 *  3. `ENGINE_BUSY_ARR_APPLY` and `WRITER_BUSY` (nothing ran) are re-sent with bounded backoff and no toast; the
 *     bound is wall-clock and includes the sends (S2, S6);
 *  4. a remote batch is split at the core's hard bound, 16,384 ops; each chunk is its own remote row with its own
 *     label (`… (part k of n)`), so the core's once-only rule (`Undo <label>`, `history.rs` `undo_remote_batch`)
 *     lets every chunk be reverted, and {@link ArrangementDocClient.undoRemoteBatches} reverts them all (B1);
 *  5. the next `baseSeq` is the last `headSeq` of a mutating reply, `getDoc`'s `seq`, or a `SEQ_MISMATCH`'s
 *     `details.seq` (S5), never the reply's row `seq`; `baseSeq` goes on every `undo`, `redo` and `undoRemoteBatch`.
 *
 * Steps on one arrangement run one at a time in one client. Use ONE client per engine connection
 * ({@link arrangementDocClientOf}); a client clears its heads when the engine instance it reads changes, and on
 * {@link noteArrangementSessionChanged} (project open, close or switch) (S4).
 *
 * S-502 (L5 slice S7; S-486 D12/D13, obligations 6-8 as amended): a client built with a {@link BatchIdMinter}
 * (the core project's, `arrangementDocClientOf(engine, {batchIds})`) sends a `batchId` and its `firstBaseSeq` with
 * every step, so a re-send is exact: the core answers a step it already committed from its record (`replayed`),
 * never applying it twice. Then:
 *  - a retry (and a remote chunk, {@link ArrangementDocClient.sendExact}) that meets `SEQ_MISMATCH` re-bases
 *    `baseSeq` on the head the refusal names and re-sends the SAME id and `firstBaseSeq` (bounded);
 *  - a replay's next `baseSeq` is `currentHeadSeq`, never the original's `headSeq` (obligation 6);
 *  - `BATCH_IN_FLIGHT` is retried like the busy codes and is never terminal: past the bound the result says
 *    `stillWorking` and carries `resend` with the same id;
 *  - `BATCH_ID_EXPIRED`, `BATCH_ID_REUSED` and `-32602` resolve the step as `resolution: 'resync'`: the caller
 *    resynchronises by value (core-arrangement-remote.ts), never re-sends under a fresh id;
 *  - every reply's `undoTop` is kept ({@link ArrangementDocClient.knownUndoTop}): "Undo these N" reverts a split
 *    batch as one edit or in parts ({@link ArrangementDocClient.undoRemoteSet}) and its Undo chains
 *    `arrangement.undo` while `undoTop.seq` is one of the recorded part seqs, never by label (obligation 7).
 * A client built without a minter sends exactly what S-477 sent.
 *
 * Legacy (the C++ engine): it serves none of these methods; nothing in the app reaches this client on a C++
 * project. Its answer is METHOD_NOT_FOUND, but from its message thread (un-curated methods queue there), so during
 * a plugin stall a call can time out first (9 s for a step, then 5 s for the re-read) and come back RPC_TIMEOUT
 * with an `uncertain` fate (N2). It never sends `ENGINE_BUSY_ARR_APPLY` or `WRITER_BUSY`, so there is no busy re-send.
 */
import type { Op } from '@signalsandsorcery/arranger-contract';

import { RPC_TIMEOUT, type BridgeResult } from './bridge-interface';
import { REPLY_SHAPE } from './reply-schemas';
import { epochOnArrangementStep, type BatchIdMinter } from './arrangement-batch-ids';
import {
  ALREADY_REVERTED,
  ARRANGEMENT_DOC_TIMEOUT_MS,
  BATCH_ID_EXPIRED,
  BATCH_ID_REUSED,
  BATCH_IN_FLIGHT,
  INVALID_PARAMS,
  MAX_REVERT_SET,
  CORE_COMMIT_DEADLINE_MS,
  ENGINE_BUSY_ARR_APPLY,
  MAX_ARRANGEMENT_BATCH_OPS,
  SEQ_MISMATCH,
  WRITER_BUSY,
  type ArrangementApplyOpsParams,
  type ArrangementDocReply,
  type ArrangementMutationReply,
  type ArrangementStepParams,
  type ArrangementUndoRemoteParams,
  type ArrangementUndoTop,
} from './arrangement-doc-rpc';

/** What the client needs of the engine (the arrangement mixin's pass-throughs). */
export interface ArrangementDocTransport {
  arrangementGetDoc(arrangementId: string): Promise<BridgeResult<ArrangementDocReply>>;
  arrangementApplyOps(params: ArrangementApplyOpsParams): Promise<BridgeResult<ArrangementMutationReply>>;
  arrangementUndo(params: ArrangementStepParams): Promise<BridgeResult<ArrangementMutationReply>>;
  arrangementRedo(params: ArrangementStepParams): Promise<BridgeResult<ArrangementMutationReply>>;
  arrangementUndoRemoteBatch(params: ArrangementUndoRemoteParams): Promise<BridgeResult<ArrangementMutationReply>>;
}

/** The four steps, as the client re-sends them (opaque to callers: pass the result to `retry`). */
export type StepRequest =
  | { method: 'arrangement.applyOps'; params: ArrangementApplyOpsParams }
  | { method: 'arrangement.undo'; params: ArrangementStepParams }
  | { method: 'arrangement.redo'; params: ArrangementStepParams }
  | { method: 'arrangement.undoRemoteBatch'; params: ArrangementUndoRemoteParams };

/**
 * What happened to a step the client could not see answered (obligation 2), or to a retried one.
 *  - `not_applied`: two re-reads, the second one past the core's commit deadline counted from this client's
 *    timeout, both showed the head still at `baseSeq`. Assumes the core read the frame before this client's timer
 *    fired (a socket stuck that long is a dead link). `retry` is still the only safe re-send.
 *  - `uncertain`: the step may have committed (the head moved, a re-read failed, or the link dropped). The client's
 *    head stays `baseSeq`; `retry` re-sends with it, and the core commits at most one of the two.
 *  - `already_applied`: a `retry` was refused `SEQ_MISMATCH` (not `reason: "catalog"`): the first send committed,
 *    PROBABLY (another writer moving the head looks the same). `headSeq` is the core's head now; reload the document.
 */
export type StepFate =
  | { kind: 'not_applied'; baseSeq: number; headSeq: number }
  | {
      kind: 'uncertain';
      baseSeq: number;
      cause: 'timeout' | 'link_drop';
      /** What the re-reads saw: the head moved, a re-read failed, or it was unchanged once and then moved / failed. */
      reread: 'moved' | 'failed' | 'unchanged_then_moved' | 'unchanged_then_failed';
      /** The last head a re-read showed (absent when no re-read succeeded). */
      headSeq?: number;
    }
  | { kind: 'already_applied'; baseSeq: number; headSeq: number };

export interface ArrangementStepResult extends BridgeResult<ArrangementMutationReply> {
  /** The `baseSeq` the step was sent with (absent when the head could not be learned first). */
  baseSeq?: number;
  /** Set when the outcome was not a plain answer (obligation 2), or a retry met SEQ_MISMATCH. */
  fate?: StepFate;
  /** S5: a SEQ_MISMATCH's head and reason (`"catalog"`: the head did NOT move; `retry` may commit). */
  seqMismatch?: { headSeq?: number; reason?: string };
  /** The busy refusals re-sent before this result (0 when the first answer stood). */
  busyRetries?: number;
  /** Present when `retry(result)` is meaningful: an uncertain / not-applied step, or a catalog refusal. */
  resend?: StepRequest;
  /** S-502 (D12): the core answered from its record of the original: nothing applied again. */
  replayed?: boolean;
  /** S-502 (obligation 8): EXPIRED, REUSED or -32602 on a batch-id step: resynchronise by value; never re-send. */
  resolution?: 'resync';
  /** S-502 (obligation 3): `BATCH_IN_FLIGHT` past the bound: still working; `retry` re-sends the same id. */
  stillWorking?: boolean;
  /** S-502: the step's batch id (absent on a client without a minter). */
  batchId?: string;
}

/** One remote batch, split at the hard bound (obligation 4). */
export interface ArrangementRemoteResult {
  ok: boolean;
  /** One result per chunk sent in this call; the failed one is last. */
  chunks: ArrangementStepResult[];
  /** How many chunks the WHOLE batch splits into (a resume keeps the numbering). */
  chunkCount: number;
  /**
   * S3: input ops of the batch in chunks that committed, counted from the batch's start (a resume's `consumedOps`
   * included). A chunk with an uncertain fate is NOT counted: `retry(chunks.at(-1))` it first, then resume past it.
   */
  consumedOps: number;
  /** Every committed chunk's applied ops, in order (this call only). */
  applied: Op[];
  /** S3 / N6: each committed chunk's core row seq (null when that chunk applied nothing): `undoRemoteBatches` targets. */
  seqs: (number | null)[];
  error?: string;
  errorCode?: string;
}

export interface BusyBackoff {
  /** Waits between re-sends; the last one repeats. */
  delaysMs: readonly number[];
  /**
   * Wall-clock bound from the first send, sends included (S6): a re-send goes only when its wait plus a whole
   * step budget (9 s) still fits, so the caller hears back within this.
   */
  deadlineMs: number;
}

/** Obligation 3: quick first re-sends, then ~2 s apart; never longer than 20 s in all. */
export const ARR_APPLY_BUSY_BACKOFF: BusyBackoff = {
  delaysMs: [100, 200, 400, 800, 1600, 2000],
  deadlineMs: 20_000,
};

/**
 * The busy refusals the core answers only for a step that never ran (re-sending with the same baseSeq is safe), and
 * S-502's `BATCH_IN_FLIGHT` (the same id still running: re-send the same id; never terminal).
 */
const BUSY_CODES: ReadonlySet<string> = new Set([ENGINE_BUSY_ARR_APPLY, WRITER_BUSY, BATCH_IN_FLIGHT]);

/** S-502 (obligation 8): the refusals that resolve a batch-id step by resynchronising (never a re-send). */
const RESYNC_CODES: ReadonlySet<string> = new Set([BATCH_ID_EXPIRED, BATCH_ID_REUSED]);

/**
 * r2 (N9): `-32602` resolves an EXACT re-send (sendExact / retry of a batch-id step) by resync: the request was sent
 * as persisted, so a refusal of its shape is a client bug. D13's bound and scan refusals (`fits`, `limitScanOps`) are
 * never a resync, and an own first send's `-32602` (bad ops from a tool) is the caller's to report.
 */
function invalidParamsIsResync(details: unknown): boolean {
  if (details === null || typeof details !== 'object') return true;
  const d = details as { fits?: unknown; limitScanOps?: unknown };
  return d.fits === undefined && d.limitScanOps === undefined;
}

/** r2 (B2): how many times one uncertain set-revert part is re-sent exactly before the call hands it back. */
export const MAX_PART_RETRIES = 5;

/** S-502: how many times one exact re-send is re-based on `SEQ_MISMATCH` before it is handed back (other writers). */
export const MAX_BATCH_REBASES = 8;

export interface ArrangementDocClientOptions {
  /** S-502: send a client batch id with every step (the core project's client; legacy builds none). */
  batchIds?: BatchIdMinter;
  backoff?: BusyBackoff;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** A failed read as a step's failure (no data: the step was never sent). */
function failureOf(r: BridgeResult<unknown>): ArrangementStepResult {
  return {
    ok: false,
    error: r.error ?? 'arrangement.getDoc failed',
    ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}),
    ...(r.retryable !== undefined ? { retryable: r.retryable } : {}),
    ...(r.details !== undefined ? { details: r.details } : {}),
  };
}

function undoTopOf(v: unknown): ArrangementUndoTop | null | undefined {
  if (v === null) return null;
  if (v === undefined || typeof v !== 'object') return undefined;
  const o = v as { seq?: unknown; label?: unknown };
  if (!isSeq(o.seq)) return undefined;
  return { seq: o.seq, label: typeof o.label === 'string' ? o.label : null };
}

/** S-502 (D13): one part of a set revert, and what the whole call did. */
export interface ArrangementSetRevertResult {
  ok: boolean;
  /** One result per request sent (each committed part is its own undo step). */
  parts: ArrangementStepResult[];
  /** The committed parts' row seqs: the seqs an Undo of the revert chains on (obligation 7). */
  revertSeqs: number[];
  /** The members reverted by this call. */
  reverted: number[];
  keptRemote: number;
  /** D13's permanent refusal of a member (`limitScanOps`): "Undo these N" is greyed out with this. */
  tooMuchChanged?: string;
  error?: string;
  errorCode?: string;
}

/** A `-32602`'s JSON pointer (`details.pointer`), or null. */
function pointerOf(details: unknown): string | null {
  if (details === null || typeof details !== 'object') return null;
  const p = (details as { pointer?: unknown }).pointer;
  return typeof p === 'string' ? p : null;
}

/** D13: `ALREADY_REVERTED {seqs}`: the members of the part that are reverted (or ambiguous). */
function revertedOf(details: unknown): number[] {
  if (details === null || typeof details !== 'object') return [];
  const s = (details as { seqs?: unknown }).seqs;
  return Array.isArray(s) ? s.filter(isSeq) : [];
}

/** D13 bound refusal: `-32602 /seqs {limit, count, fits}` (`fits` >= 1: the newest prefix that fits). */
function fitsOf(details: unknown): number | null {
  if (details === null || typeof details !== 'object') return null;
  const f = (details as { fits?: unknown }).fits;
  return isSeq(f) && f >= 1 ? f : null;
}

function isScanRefusal(details: unknown): boolean {
  return details !== null && typeof details === 'object' && isSeq((details as { limitScanOps?: unknown }).limitScanOps);
}

/** D13 (NN10): the words the app shows for a set the core can never revert safely. */
export const TOO_MUCH_CHANGED = 'Too much has changed since these edits arrived to undo them safely';

/** S5: `SEQ_MISMATCH`'s `details: {seq, reason?}` (`arr_ops.rs` `seq_mismatch`). */
function seqMismatchOf(details: unknown): { headSeq?: number; reason?: string } {
  if (details === null || typeof details !== 'object') return {};
  const d = details as { seq?: unknown; reason?: unknown };
  return { ...(isSeq(d.seq) ? { headSeq: d.seq } : {}), ...(typeof d.reason === 'string' ? { reason: d.reason } : {}) };
}

/** Split `ops` into chunks of at most `max` (obligation 4); an empty batch is no chunk. */
export function splitRemoteBatch<T>(ops: readonly T[], max: number = MAX_ARRANGEMENT_BATCH_OPS): T[][] {
  if (!Number.isSafeInteger(max) || max < 1) throw new RangeError(`splitRemoteBatch: max must be a positive integer, got ${max}`);
  const out: T[][] = [];
  for (let i = 0; i < ops.length; i += max) out.push(ops.slice(i, i + max));
  return out;
}

/**
 * B1: a split batch's chunk label. The core reverts a remote row as `Undo <label>` and refuses any remote row that
 * has an edit row with that label after it, so chunks sharing a label could revert only the last one. A batch of
 * one chunk keeps its label unchanged.
 */
export function remoteChunkLabel(label: string | undefined, part: number, of: number): string | undefined {
  if (of <= 1) return label;
  return `${label ?? 'Changes from another device'} (part ${part} of ${of})`;
}

/** S4: bumped at every project open, close or switch; every client clears its heads when it sees a new value. */
let sessionGeneration = 0;

/** S4: call at project open / close / switch (the core's session generation moves then too). */
export function noteArrangementSessionChanged(): void {
  sessionGeneration += 1;
}

export class ArrangementDocClient {
  /** arrangementId → the head seq the next step sends as `baseSeq` (absent: unknown; the next step re-reads it). */
  private readonly heads = new Map<string, number>();
  /** S-502: arrangementId → the undo stack's top as the last reply or read showed it (null: empty). */
  private readonly undoTops = new Map<string, ArrangementUndoTop | null>();
  private readonly minter: BatchIdMinter | null;
  /** arrangementId → the tail of its step chain (steps on one arrangement run one at a time). */
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly backoff: BusyBackoff;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private seenTransport: ArrangementDocTransport | null = null;
  private seenGeneration = sessionGeneration;

  /** `engine` is read per call: the shared engine instance is replaced on reconnect (the heads go with it). */
  constructor(
    private readonly engine: () => ArrangementDocTransport,
    opts: ArrangementDocClientOptions = {}
  ) {
    this.minter = opts.batchIds ?? null;
    this.backoff = opts.backoff ?? ARR_APPLY_BUSY_BACKOFF;
    this.sleep = opts.sleep ?? realSleep;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m: string): void => console.warn(m));
  }

  /** The head the client would send as the next `baseSeq` (undefined: it re-reads first). */
  knownHeadSeq(arrangementId: string): number | undefined {
    this.checkSession();
    return this.heads.get(arrangementId);
  }

  /** S-502: the undo stack's top as last seen (undefined: not seen since the session began; null: empty). */
  knownUndoTop(arrangementId: string): ArrangementUndoTop | null | undefined {
    this.checkSession();
    return this.undoTops.get(arrangementId);
  }

  /** r2 (N1): the minter this client was built with. */
  minterOf(): BatchIdMinter | null {
    return this.minter;
  }

  /** S-502: whether this client sends batch ids (the core project's). */
  sendsBatchIds(): boolean {
    return this.minter !== null;
  }

  /** Forget one arrangement's head, or every head. */
  forget(arrangementId?: string): void {
    if (arrangementId === undefined) {
      this.heads.clear();
      this.undoTops.clear();
    } else {
      this.heads.delete(arrangementId);
      this.undoTops.delete(arrangementId);
    }
  }

  /** `arrangement.getDoc`: the committed state; its `seq` becomes the next `baseSeq`. */
  async getDoc(arrangementId: string): Promise<BridgeResult<ArrangementDocReply>> {
    const res = await this.read(arrangementId);
    if (res.ok && res.data) {
      this.heads.set(arrangementId, res.data.seq);
      const top = undoTopOf(res.data.undoTop);
      if (top !== undefined) this.undoTops.set(arrangementId, top);
    }
    return res;
  }

  /** S-502: the head the next step would send (a `getDoc` when it is not known); null when the read failed. */
  async headFor(arrangementId: string): Promise<BridgeResult<number>> {
    this.checkSession();
    const known = this.heads.get(arrangementId);
    if (known !== undefined) return { ok: true, data: known };
    const r = await this.getDoc(arrangementId);
    if (!r.ok || !r.data) return { ok: false, error: r.error ?? 'arrangement.getDoc failed', ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}) };
    return { ok: true, data: r.data.seq };
  }

  /**
   * S-502 (obligation 8): send a step EXACTLY as the caller persisted it: its `batchId` and `firstBaseSeq` unchanged,
   * `baseSeq` the head known now (re-based on `SEQ_MISMATCH`). The in-flight remote chunk is re-sent through this until
   * it resolves (a commit, a replay, or `resolution: 'resync'`). Needs a batch id in `req.params`.
   */
  sendExact(req: StepRequest): Promise<ArrangementStepResult> {
    const p = req.params;
    if (p.batchId === undefined || p.firstBaseSeq === undefined) {
      return Promise.resolve({ ok: false, error: 'sendExact: the request carries no batchId and firstBaseSeq', errorCode: 'NO_BATCH_ID' });
    }
    const arrangementId = p.arrangementId;
    return this.serial(arrangementId, async (): Promise<ArrangementStepResult> => {
      const head = this.heads.get(arrangementId);
      const base = head !== undefined && head >= p.firstBaseSeq! ? head : p.firstBaseSeq!;
      return this.step(arrangementId, (): StepRequest => rebased(req, base), base, false, true);
    });
  }

  /**
   * An own edit or a seed: ONE request whatever its length (one action = one undo step; the core bounds it).
   * S-636: `baseSeq` pins the step to the head the caller planned it on (a read-then-write): when the arrangement
   * moved since, the core answers `SEQ_MISMATCH` and nothing applies. Absent: the head this client knows.
   */
  applyOps(
    arrangementId: string,
    ops: readonly Op[],
    opts: { source: 'edit' | 'seed'; label?: string; undoable?: boolean; contractVersion?: string; baseSeq?: number }
  ): Promise<ArrangementStepResult> {
    const { baseSeq: planned, ...rest } = opts;
    return this.serial(arrangementId, () =>
      this.step(
        arrangementId,
        (baseSeq: number): StepRequest => ({
          method: 'arrangement.applyOps',
          params: { arrangementId, baseSeq, ops, ...rest, ...this.batchFields(baseSeq) },
        }),
        planned
      )
    );
  }

  /**
   * Obligation 4: a remote batch (the sync's `ops_since`), split at the hard bound and sent in order, each chunk on
   * the head the last one left and with its own label (B1). Stops at the first chunk that did not commit.
   *
   * S3 resume: call again with the SAME `ops` and `resume: {consumedOps}` from the last result; the chunks before it
   * are skipped and the numbering is kept. If the failed chunk carries `resend` (an uncertain fate), `retry` it
   * first; on ok or `already_applied` add its length to `consumedOps`.
   *
   * N4: the arrangement's chain is taken per chunk, so an Undo pressed during a long sync runs between chunks.
   */
  async applyRemote(
    arrangementId: string,
    ops: readonly Op[],
    opts: { label?: string; contractVersion?: string; resume?: { consumedOps: number } } = {}
  ): Promise<ArrangementRemoteResult> {
    const chunks = splitRemoteBatch(ops);
    const start = opts.resume?.consumedOps ?? 0;
    const onBoundary = start === ops.length || start % MAX_ARRANGEMENT_BATCH_OPS === 0;
    if (!Number.isSafeInteger(start) || start < 0 || start > ops.length || !onBoundary) {
      throw new RangeError(`applyRemote: resume.consumedOps ${start} is not a chunk boundary of a ${ops.length}-op batch`);
    }
    const out: ArrangementRemoteResult = { ok: true, chunks: [], chunkCount: chunks.length, consumedOps: start, applied: [], seqs: [] };
    for (let k = Math.ceil(start / MAX_ARRANGEMENT_BATCH_OPS); k < chunks.length; k++) {
      const chunk = chunks[k];
      const label = remoteChunkLabel(opts.label, k + 1, chunks.length);
      const r = await this.serial(arrangementId, () =>
        this.step(arrangementId, (baseSeq: number): StepRequest => ({
          method: 'arrangement.applyOps',
          params: {
            arrangementId,
            baseSeq,
            ops: chunk,
            source: 'remote',
            ...(label !== undefined ? { label } : {}),
            ...(opts.contractVersion !== undefined ? { contractVersion: opts.contractVersion } : {}),
            ...this.batchFields(baseSeq),
          },
        }))
      );
      out.chunks.push(r);
      if (!r.ok || !r.data) {
        out.ok = false;
        out.error = r.error;
        if (r.errorCode !== undefined) out.errorCode = r.errorCode;
        break;
      }
      out.consumedOps += chunk.length;
      out.applied.push(...r.data.applied);
      out.seqs.push(r.data.seq);
    }
    return out;
  }

  undo(arrangementId: string): Promise<ArrangementStepResult> {
    return this.serial(arrangementId, () =>
      this.step(arrangementId, (baseSeq: number): StepRequest => ({ method: 'arrangement.undo', params: { arrangementId, baseSeq, ...this.batchFields(baseSeq) } }))
    );
  }

  redo(arrangementId: string): Promise<ArrangementStepResult> {
    return this.serial(arrangementId, () =>
      this.step(arrangementId, (baseSeq: number): StepRequest => ({ method: 'arrangement.redo', params: { arrangementId, baseSeq, ...this.batchFields(baseSeq) } }))
    );
  }

  /** S-199 "Undo these N": revert the latest remote batch, or the row `seq`'s, as a new own edit. */
  undoRemoteBatch(arrangementId: string, seq?: number): Promise<ArrangementStepResult> {
    return this.serial(arrangementId, () =>
      this.step(arrangementId, (baseSeq: number): StepRequest => ({
        method: 'arrangement.undoRemoteBatch',
        params: seq === undefined ? { arrangementId, baseSeq, ...this.batchFields(baseSeq) } : { arrangementId, baseSeq, seq, ...this.batchFields(baseSeq) },
      }))
    );
  }

  /**
   * B1: "Undo these N" for a split batch: revert each chunk's row (`seqs` from `applyRemote`), newest first, each as
   * its own `Undo <chunk label>` edit. Stops at the first that fails. The core's rule still holds per chunk: an op
   * whose field a LATER row wrote (a later chunk of the same batch included) is kept, not reverted (`keptRemote`).
   */
  async undoRemoteBatches(
    arrangementId: string,
    seqs: readonly (number | null)[]
  ): Promise<{ ok: boolean; results: ArrangementStepResult[]; keptRemote: number }> {
    const results: ArrangementStepResult[] = [];
    let keptRemote = 0;
    const targets = seqs.filter(isSeq).sort((a: number, b: number): number => b - a);
    for (const seq of targets) {
      const r = await this.undoRemoteBatch(arrangementId, seq);
      results.push(r);
      if (!r.ok) return { ok: false, results, keptRemote };
      keptRemote += r.data?.keptRemote ?? 0;
    }
    return { ok: true, results, keptRemote };
  }

  /**
   * B2: re-send a step whose result carries `resend` (an uncertain / not-applied fate, or a catalog refusal) with
   * its ORIGINAL `baseSeq`. If the first send committed, the core refuses this one `SEQ_MISMATCH` and the result's
   * fate is `already_applied`; nothing applies twice.
   *
   * S-636 (mgmt B1): `rebase: false` keeps a batch-id step on its ORIGINAL `baseSeq` (a step planned against the
   * document at that head). The core looks the batch id up before the `baseSeq` CAS, so a `SEQ_MISMATCH` on that
   * re-send proves the first send never committed: it is answered as a plain refusal (nothing applied), never
   * re-based onto a newer head.
   */
  retry(previous: ArrangementStepResult, opts: { rebase?: boolean } = {}): Promise<ArrangementStepResult> {
    const req = previous.resend;
    if (!req) {
      return Promise.resolve({ ok: false, error: 'retry: this result has nothing to re-send (it was answered)', errorCode: 'NOTHING_TO_RETRY' });
    }
    const arrangementId = req.params.arrangementId;
    // S-502: a batch-id step re-bases on SEQ_MISMATCH (the same id and firstBaseSeq): the core replays it if the first
    // send committed and applies it once if not. Without an id the S-477 rule stands (the original baseSeq).
    const rebase = req.params.batchId !== undefined && opts.rebase !== false;
    return this.serial(arrangementId, () => this.step(arrangementId, (): StepRequest => req, req.params.baseSeq, true, rebase));
  }

  /**
   * S-502 (D13, D-352; r2 B2): "Undo these N" for a split remote batch (its chunks' row `seqs`, S). Each part is
   * computed from S minus the members the CORE says are already reverted, re-read before every part (a resume after
   * a quit included), never from what this call remembers:
   *  1. probe `{seqs: S, only: L}` with L = S \ R as last known (L = S at first). The core either reverts all of L as
   *     one edit, or answers `ALREADY_REVERTED {seqs}` (those members are in R or ambiguous: L shrinks and the probe
   *     goes again), or `-32602 {fits: k}` (the longest newest prefix of S \ R that fits: the next part is the k
   *     newest of L);
   *  2. each part is its own undo step; an uncertain part (a timeout, a dropped link) is re-sent EXACTLY (the same
   *     batch id and firstBaseSeq, `retry`) until it resolves, so a committed part is replayed and its revert seq is
   *     never lost; past {@link MAX_PART_RETRIES} the call stops and the next call resumes from the core's state.
   * `ALREADY_REVERTED` for the whole set at the first probe is the user pressing it twice. A member the core can never
   * revert safely (`limitScanOps`) comes back as `tooMuchChanged`.
   */
  async undoRemoteSet(arrangementId: string, seqs: readonly (number | null)[]): Promise<ArrangementSetRevertResult> {
    const set = [...new Set(seqs.filter(isSeq))].sort((a: number, b: number): number => a - b);
    const out: ArrangementSetRevertResult = { ok: true, parts: [], revertSeqs: [], reverted: [], keptRemote: 0 };
    if (set.length === 0) return out;
    if (set.length > MAX_REVERT_SET) {
      return { ...out, ok: false, error: `undoRemoteSet: at most ${MAX_REVERT_SET} rows in one set, got ${set.length}`, errorCode: INVALID_PARAMS };
    }
    let left = [...set];
    let already = 0;
    const send = (only: readonly number[]): Promise<ArrangementStepResult> =>
      this.serial(arrangementId, () =>
        this.step(arrangementId, (baseSeq: number): StepRequest => ({
          method: 'arrangement.undoRemoteBatch',
          params: { arrangementId, baseSeq, seqs: [...set], only: [...only], ...this.batchFields(baseSeq) },
        }))
      );
    // Every round reverts a part, learns at least one reverted member, or narrows a part: bounded by 3 × |S|.
    for (let round = 0; round <= 3 * set.length && left.length > 0; round++) {
      let r = await send(left);
      let part = [...left];
      const fits = r.errorCode === INVALID_PARAMS ? fitsOf(r.details) : null;
      if (fits !== null) {
        part = left.slice(-Math.min(fits, left.length));
        r = await send(part);
      }
      for (let i = 0; i < MAX_PART_RETRIES && r.resend !== undefined && (r.fate !== undefined || r.stillWorking === true); i++) r = await this.retry(r);
      // r3 (R2-N2): a probe that timed out without committing can come back from its exact re-send as the bound.
      const lateFits = part.length === left.length && r.errorCode === INVALID_PARAMS ? fitsOf(r.details) : null;
      if (lateFits !== null && lateFits < part.length) {
        part = left.slice(-lateFits);
        r = await send(part);
        for (let i = 0; i < MAX_PART_RETRIES && r.resend !== undefined && (r.fate !== undefined || r.stillWorking === true); i++) r = await this.retry(r);
      }
      out.parts.push(r);
      if (r.ok && r.data) {
        out.reverted.push(...part);
        left = left.filter((m: number) => !part.includes(m));
        if (isSeq(r.data.seq)) out.revertSeqs.push(r.data.seq);
        out.keptRemote += r.data.keptRemote ?? 0;
        continue;
      }
      if (r.errorCode === ALREADY_REVERTED) {
        const named = revertedOf(r.details).filter((m: number) => left.includes(m));
        if (named.length === 0) return this.setFailure(out, r);
        already += named.length;
        left = left.filter((m: number) => !named.includes(m));
        continue;
      }
      return this.setFailure(out, r);
    }
    if (left.length > 0) return { ...out, ok: false, error: 'The changes could not all be undone yet; try again.', errorCode: 'UNRESOLVED' };
    if (out.reverted.length === 0 && already > 0) {
      return { ...out, ok: false, error: 'These changes were already undone (redo is the way back).', errorCode: ALREADY_REVERTED };
    }
    return out;
  }

  private setFailure(out: ArrangementSetRevertResult, r: ArrangementStepResult): ArrangementSetRevertResult {
    const f: ArrangementSetRevertResult = { ...out, ok: false, error: r.error, ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}) };
    if (r.errorCode === INVALID_PARAMS && isScanRefusal(r.details)) f.tooMuchChanged = TOO_MUCH_CHANGED;
    if (r.errorCode === ALREADY_REVERTED) f.error = 'These changes were already undone (redo is the way back).';
    // r3 (R2-N1): an ambiguous member (an older revert line the core cannot attribute) stays in the core's order, so
    // the newest-first rule refuses what is left: say it in words.
    if (r.errorCode === INVALID_PARAMS && pointerOf(r.details) === '/only') f.error = 'Some of these changes were already undone another way, so the rest cannot be undone as a set.';
    return f;
  }

  /**
   * S-502 (obligation 7; r2 S2): Undo of a set revert. Chains `arrangement.undo` while the undo stack's top is one of
   * the revert's recorded part seqs, never by label. The top check and its undo run in ONE step of the arrangement's
   * chain with the head read beside that top as `baseSeq`, so an own edit queued meanwhile is never the one undone
   * (and another writer's edit fails the CAS).
   */
  async undoRevertChain(arrangementId: string, revertSeqs: readonly number[]): Promise<{ ok: boolean; results: ArrangementStepResult[] }> {
    const recorded = new Set(revertSeqs);
    const results: ArrangementStepResult[] = [];
    for (let i = 0; i < recorded.size; i++) {
      const r = await this.serial(arrangementId, async (): Promise<ArrangementStepResult | 'stop' | 'read_failed'> => {
        let top = this.knownUndoTop(arrangementId);
        if (top === undefined || this.heads.get(arrangementId) === undefined) {
          const read = await this.getDoc(arrangementId);
          if (!read.ok) return 'read_failed';
          top = this.knownUndoTop(arrangementId);
        }
        if (!top || !recorded.has(top.seq)) return 'stop';
        return this.step(arrangementId, (baseSeq: number): StepRequest => ({ method: 'arrangement.undo', params: { arrangementId, baseSeq, ...this.batchFields(baseSeq) } }));
      });
      if (r === 'stop') break;
      if (r === 'read_failed') return { ok: false, results };
      results.push(r);
      if (!r.ok) return { ok: false, results };
    }
    return { ok: true, results };
  }

  /** S-502: a step's batch fields (none without a minter): a fresh id, and the first attempt's base. */
  private batchFields(baseSeq: number): { batchId?: string; firstBaseSeq?: number } {
    return this.minter ? { batchId: this.minter.next(), firstBaseSeq: baseSeq } : {};
  }

  /** Run `task` after every earlier step on this arrangement settled (one at a time per arrangement). */
  private serial<T>(arrangementId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(arrangementId) ?? Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.catch((): void => undefined);
    this.chains.set(arrangementId, tail);
    void tail.then((): void => {
      if (this.chains.get(arrangementId) === tail) this.chains.delete(arrangementId);
    });
    return run;
  }

  /** S4: a new engine instance, or a new project session, starts with no heads. */
  private checkSession(): ArrangementDocTransport {
    const t = this.engine();
    if (t !== this.seenTransport || this.seenGeneration !== sessionGeneration) {
      this.heads.clear();
      this.undoTops.clear();
      this.seenTransport = t;
      this.seenGeneration = sessionGeneration;
    }
    return t;
  }

  /** `getDoc` without touching the heads; an ok reply with no integer seq is a shape failure. */
  private async read(arrangementId: string): Promise<BridgeResult<ArrangementDocReply>> {
    const res = await this.checkSession().arrangementGetDoc(arrangementId);
    if (res.ok && !isSeq(res.data?.seq)) {
      return { ok: false, error: `arrangement.getDoc answered without a head seq for ${arrangementId}`, errorCode: REPLY_SHAPE };
    }
    return res;
  }

  private send(req: StepRequest): Promise<BridgeResult<ArrangementMutationReply>> {
    // r2 (N2, doc 12 §8.4): the arrangement steps refuse `firstBaseEpoch`; one is never sent.
    if (epochOnArrangementStep(req.params)) {
      return Promise.resolve({ ok: false, error: 'arrangement steps take no firstBaseEpoch; nothing was sent', errorCode: 'CLIENT_EPOCH_ON_ARRANGEMENT' });
    }
    const t = this.checkSession();
    switch (req.method) {
      case 'arrangement.applyOps':
        return t.arrangementApplyOps(req.params);
      case 'arrangement.undo':
        return t.arrangementUndo(req.params);
      case 'arrangement.redo':
        return t.arrangementRedo(req.params);
      case 'arrangement.undoRemoteBatch':
        return t.arrangementUndoRemoteBatch(req.params);
    }
  }

  /** One mutating step: learn the head, send with it, re-send on busy (3), read the fate when unsure (2). */
  private async step(
    arrangementId: string,
    build: (baseSeq: number) => StepRequest,
    fixedBase?: number,
    isRetry: boolean = false,
    rebase: boolean = false
  ): Promise<ArrangementStepResult> {
    this.checkSession();
    let baseSeq = fixedBase ?? this.heads.get(arrangementId);
    if (baseSeq === undefined) {
      const read = await this.getDoc(arrangementId);
      if (!read.ok || !read.data) return failureOf(read);
      baseSeq = read.data.seq;
    }
    const sentWith = baseSeq;
    let req = build(sentWith);
    const method = req.method;
    const batchId = req.params.batchId;

    // Obligation 3 (S2, S6): busy means nothing ran; the same request goes again, bounded in wall-clock time.
    const startedAt = this.now();
    const deadline = startedAt + this.backoff.deadlineMs;
    let res = await this.send(req);
    let busyRetries = 0;
    let rebases = 0;
    for (;;) {
      while (!res.ok && res.errorCode !== undefined && BUSY_CODES.has(res.errorCode)) {
        const wait = this.backoff.delaysMs[Math.min(busyRetries, this.backoff.delaysMs.length - 1)] ?? 2000;
        if (this.now() + wait + ARRANGEMENT_DOC_TIMEOUT_MS > deadline) {
          this.log(`[ArrangementDoc] ${method} ${arrangementId}: the core stayed busy (${res.errorCode}) after ${busyRetries} re-sends; giving up`);
          break;
        }
        await this.sleep(wait);
        busyRetries += 1;
        res = await this.send(req);
      }
      // S-502 (obligation 8): an exact re-send meets a moved head: re-base, keep the id and firstBaseSeq, send again.
      if (!(rebase && batchId !== undefined && !res.ok && res.errorCode === SEQ_MISMATCH && rebases < MAX_BATCH_REBASES)) break;
      const mm = seqMismatchOf(res.details);
      if (mm.headSeq === undefined) break;
      rebases += 1;
      this.heads.set(arrangementId, mm.headSeq);
      req = rebased(req, mm.headSeq);
      res = await this.send(req);
    }
    const base = { baseSeq: req.params.baseSeq, busyRetries, ...(batchId !== undefined ? { batchId } : {}) };

    if (res.ok) {
      // Obligation 5: the next baseSeq is headSeq, never seq. S-502 obligation 6: a replay's is `currentHeadSeq`.
      const replayed = res.data?.replayed === true;
      const head = replayed ? res.data?.currentHeadSeq : res.data?.headSeq;
      if (isSeq(head)) this.heads.set(arrangementId, head);
      else this.heads.delete(arrangementId);
      const top = undoTopOf(res.data?.undoTop);
      if (top !== undefined) this.undoTops.set(arrangementId, top);
      else this.undoTops.delete(arrangementId);
      return { ...res, ...base, ...(replayed ? { replayed: true } : {}) };
    }

    const resync =
      batchId !== undefined &&
      res.errorCode !== undefined &&
      (RESYNC_CODES.has(res.errorCode) || (rebase && res.errorCode === INVALID_PARAMS && invalidParamsIsResync(res.details)));
    if (resync) {
      // S-502 (obligation 8): the core cannot match this id to its original: resynchronise by value, never re-send.
      this.heads.delete(arrangementId);
      this.undoTops.delete(arrangementId);
      this.log(`[ArrangementDoc] ${method} ${arrangementId}: ${res.errorCode} for batch ${batchId}; resynchronise`);
      return { ...res, ...base, resolution: 'resync' };
    }

    if (batchId !== undefined && res.errorCode === BATCH_IN_FLIGHT) {
      // Obligation 3 (R2-S4): never terminal: the same id goes again later ("still working").
      return { ...res, ...base, stillWorking: true, resend: req };
    }

    if (res.errorCode === SEQ_MISMATCH) {
      // S5: the refusal names the core's head; nothing changed. `catalog`: the head did not move, a re-send may commit.
      const mm = seqMismatchOf(res.details);
      if (mm.headSeq !== undefined) this.heads.set(arrangementId, mm.headSeq);
      else this.heads.delete(arrangementId);
      if (mm.reason === 'catalog') return { ...res, ...base, seqMismatch: mm, resend: req };
      // r2 (N4): an exact re-send still mismatching after the re-base bound is unresolved, not refused.
      if (rebase && batchId !== undefined) return { ...res, ...base, seqMismatch: mm, retryable: true, resend: req };
      if (isRetry && batchId === undefined) {
        // B2: the retry of an uncertain step was refused on its original baseSeq: the first send committed (probably).
        return { ...res, ...base, seqMismatch: mm, fate: { kind: 'already_applied', baseSeq: sentWith, headSeq: mm.headSeq ?? sentWith } };
      }
      return { ...res, ...base, seqMismatch: mm };
    }

    // An untyped failure is a dropped link after the frame may have left (`callMethod` replays only frames it never
    // sent): as uncertain as a timeout (B2). N3: a typed refusal (INVALID_PARAMS, READ_ONLY, …) is the core's answer
    // to a request it refused before running anything, so the head stands.
    const cause = res.errorCode === RPC_TIMEOUT ? 'timeout' : res.errorCode === undefined ? 'link_drop' : null;
    if (cause === null) return { ...res, ...base };

    // Obligation 2 (B2): never advance or forget the head on an uncertain outcome: keep the base the LAST send carried
    // (the original one unless an exact re-send was re-based, r2 N3).
    const lastBase = req.params.baseSeq;
    this.heads.set(arrangementId, lastBase);
    const fate = await this.fateOf(arrangementId, lastBase, cause, startedAt);
    this.log(`[ArrangementDoc] ${method} ${arrangementId}: ${cause} at baseSeq ${lastBase}; fate ${fate.kind}`);
    return { ...res, ...base, fate, resend: req };
  }

  /**
   * B2 / S1: the re-reads. The head unchanged once is not final (the core may still commit a frame it read late),
   * so a second re-read waits until the core's commit deadline has passed, counted from this client's timeout.
   */
  private async fateOf(arrangementId: string, baseSeq: number, cause: 'timeout' | 'link_drop', startedAt: number): Promise<StepFate> {
    const first = await this.read(arrangementId);
    if (!first.ok || !first.data) return { kind: 'uncertain', baseSeq, cause, reread: 'failed' };
    if (first.data.seq !== baseSeq) return { kind: 'uncertain', baseSeq, cause, reread: 'moved', headSeq: first.data.seq };
    const wait = startedAt + ARRANGEMENT_DOC_TIMEOUT_MS + CORE_COMMIT_DEADLINE_MS - this.now();
    if (wait > 0) await this.sleep(wait);
    const second = await this.read(arrangementId);
    if (!second.ok || !second.data) return { kind: 'uncertain', baseSeq, cause, reread: 'unchanged_then_failed', headSeq: first.data.seq };
    if (second.data.seq !== baseSeq) return { kind: 'uncertain', baseSeq, cause, reread: 'unchanged_then_moved', headSeq: second.data.seq };
    return { kind: 'not_applied', baseSeq, headSeq: second.data.seq };
  }
}

/** S-502: the step re-sent on another base, its batch id and `firstBaseSeq` unchanged. */
function rebased(req: StepRequest, baseSeq: number): StepRequest {
  switch (req.method) {
    case 'arrangement.applyOps':
      return { method: req.method, params: { ...req.params, baseSeq } };
    case 'arrangement.undo':
    case 'arrangement.redo':
      return { method: req.method, params: { ...req.params, baseSeq } };
    case 'arrangement.undoRemoteBatch':
      return { method: req.method, params: { ...req.params, baseSeq } };
  }
}

const clients = new WeakMap<object, ArrangementDocClient>();

/**
 * S4: the ONE client of an engine connection (created on first use; a reconnect's new instance gets a new one).
 * S-502: `opts` (the core project's batch-id minter) apply when the client is created.
 */
export function arrangementDocClientOf(engine: ArrangementDocTransport, opts?: Pick<ArrangementDocClientOptions, 'batchIds'>): ArrangementDocClient {
  let client = clients.get(engine);
  if (!client) {
    client = new ArrangementDocClient(() => engine, opts?.batchIds ? { batchIds: opts.batchIds } : {});
    clients.set(engine, client);
  } else if (opts?.batchIds && client.minterOf() !== opts.batchIds) {
    // r2 (N1): a client built first without this minter would silently strip the batch ids.
    throw new Error('arrangementDocClientOf: this connection already has a client built with another (or no) batch-id minter');
  }
  return client;
}
