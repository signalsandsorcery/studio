/**
 * S-502 (L5 slice S7; ADR 0006 amendment D31, doc 12 §8.4, the 2026-11-06 openEpoch build note): the identity of an
 * intent batch sent with a client batch id, and how its reply resolves it.
 *
 * Track B (ADR 0006 D31, formatVersion 9) is in sas-engine-core `l2-package` e4f8a88 / b8a228c. S-504 wires it: the
 * S4 write path's multi-intent batches carry these (core-intent-inflight.ts), and {@link classifyIntentBatchReply} is
 * the one rule its sender follows (re-checked against `intent_batch.rs` and `data.rs` at b8a228c). Pure.
 *
 *   - Wire (a833d50 `crates/core/src/intent_batch.rs`): `batchId` (1-64 bytes of `[A-Za-z0-9._:-]`), `firstBaseSeq`
 *     (the document seq the client had seen when it FIRST sent the id) and `firstBaseEpoch` (the `openEpoch`, a
 *     16-hex string, read beside that seq; never a JS number) on `intent.submit` (incl. `{command: "intent.batch"}`),
 *     `intent.undo`, `intent.redo`, `scene.duplicate`, `track.copyToScene`.
 *   - The record is persisted with all three and re-sent UNCHANGED (doc 12 §8.4). Re-sending with the current epoch
 *     instead of the original answers `BATCH_ID_REUSED`: never "fix" the epoch.
 *   - Resolution: a commit or a replay ends it; `BATCH_ID_EXPIRED` (incl. `reason: "reopened"`, `"aheadOfHead"`),
 *     `BATCH_ID_REUSED` and `-32602` resolve it by resync (re-read the document; the caller re-plans by value);
 *     `BATCH_IN_FLIGHT`, `SEQ_CONFLICT` and the busy codes re-send the same record.
 *   - The four `arrangement.*` D12 methods take `batchId` + `firstBaseSeq` but REFUSE `firstBaseEpoch` (`-32602`):
 *     {@link assertNoEpochOnArrangementStep} is the guard the arrangement client's requests pass.
 */

import { epochOnArrangementStep, isBatchId } from '../../audio-engine/arrangement-batch-ids';

/** A833d50 `METHODS`: the intent routes that take a batch id. */
export const INTENT_BATCH_METHODS: readonly string[] = ['intent.submit', 'intent.undo', 'intent.redo', 'scene.duplicate', 'track.copyToScene'];

/** The `openEpoch` grammar: 64 random bits as 16 hex characters. */
export const OPEN_EPOCH_PATTERN = /^[0-9a-f]{16}$/;

export interface IntentBatchIdentity {
  batchId: string;
  firstBaseSeq: number;
  firstBaseEpoch: string;
}

export function isOpenEpoch(v: unknown): v is string {
  return typeof v === 'string' && OPEN_EPOCH_PATTERN.test(v);
}

/** The identity of a batch's first send: the seq and the epoch read together (one snapshot or one reply). */
export function intentBatchIdentity(batchId: string, seen: { seq: number; openEpoch: unknown }): IntentBatchIdentity | null {
  if (!isBatchId(batchId) || !Number.isSafeInteger(seen.seq) || seen.seq < 0 || !isOpenEpoch(seen.openEpoch)) return null;
  return { batchId, firstBaseSeq: seen.seq, firstBaseEpoch: seen.openEpoch };
}

/** The params a (re-)send carries: the record's three fields, exactly as persisted. */
export function intentBatchParams(id: IntentBatchIdentity): { batchId: string; firstBaseSeq: number; firstBaseEpoch: string } {
  return { batchId: id.batchId, firstBaseSeq: id.firstBaseSeq, firstBaseEpoch: id.firstBaseEpoch };
}

export type IntentBatchResolution = 'done' | 'resync' | 'resend';

/**
 * The fate of a send is unknown, or the core asked for the same request again: re-send it EXACTLY (S-504: the link's
 * maybe-applied failures `UNCERTAIN` / `RPC_TIMEOUT`, a thrown call `ENGINE_ERROR`, an unreadable reply `REPLY_SHAPE`,
 * and the retryable busy codes). `BATCH_IN_FLIGHT` is never terminal (R2-S4).
 */
export const INTENT_BATCH_RESEND_CODES: readonly string[] = ['BATCH_IN_FLIGHT', 'ENGINE_BUSY', 'WRITER_BUSY', 'RPC_TIMEOUT', 'UNCERTAIN', 'ENGINE_ERROR', 'REPLY_SHAPE'];

/** The refusals that resolve a batch by resync by value (obligation 8): the core cannot or will not say its fate. */
export const INTENT_BATCH_RESYNC_CODES: readonly string[] = ['BATCH_ID_EXPIRED', 'BATCH_ID_REUSED', 'INVALID_PARAMS'];

/**
 * The app's own up-front refusals (nothing is sent: no project, the close barrier, a read-only document). On a re-send
 * the record waits for the next open of its document; on a first send it was never sent.
 */
export const INTENT_BATCH_HOLD_CODES: readonly string[] = ['NO_PROJECT', 'PROJECT_CLOSING', 'READ_ONLY', 'PROJECT_CHANGED_WHILE_WAITING'];

/** How a reply resolves a persisted intent batch (doc 12 §8.4). */
export function resolveIntentBatchReply(r: { ok: boolean; errorCode?: string }): IntentBatchResolution {
  if (r.ok) return 'done';
  if (r.errorCode === undefined || r.errorCode === 'SEQ_CONFLICT' || INTENT_BATCH_RESEND_CODES.includes(r.errorCode)) return 'resend';
  if (INTENT_BATCH_RESYNC_CODES.includes(r.errorCode)) return 'resync';
  // A typed refusal of work the core ran nothing for (its miss rule passed first): the batch is over.
  return 'done';
}

/**
 * S-504: what the sender does with one reply.
 *   - `done`: a commit or a replay (the record is removed);
 *   - `refused`: a definite refusal (nothing ran: the core's lookup and miss rule come before the work; or, on the
 *     FIRST send, a `SEQ_CONFLICT` or a `-32602`, since nothing was ever sent before it);
 *   - `fresh`: a FIRST send refused `BATCH_ID_EXPIRED` (nothing ever ran; D31's progress note: re-read, then send again
 *     as a new first send under a new id and the re-read base);
 *   - `resync`: the fate is unknowable (a re-send's `EXPIRED` / `REUSED` / `-32602` / unreadable reply, and a re-send's `SEQ_CONFLICT`:
 *     the caller's `baseSeq` CAS stands, so the app re-reads instead of re-basing; see core-intent-inflight.ts);
 *   - `resend`: re-send exactly (busy, in flight, maybe-applied);
 *   - `hold`: the app's own up-front refusal; nothing was sent this time.
 */
export type IntentBatchStep = 'done' | 'refused' | 'fresh' | 'resync' | 'resend' | 'hold';

export function classifyIntentBatchReply(r: { ok: boolean; errorCode?: string }, firstSend: boolean): IntentBatchStep {
  if (r.ok) return 'done';
  const code = r.errorCode;
  if (code !== undefined && INTENT_BATCH_HOLD_CODES.includes(code)) return 'hold';
  // r2 (S4): a re-send whose reply the app again cannot read would re-send forever: its fate is resolved by a re-read.
  if (code === 'REPLY_SHAPE') return firstSend ? 'resend' : 'resync';
  // r2 (N2): a first send's -32602 is a definite refusal (a member's bad params): no re-read.
  if (code === 'INVALID_PARAMS' && firstSend) return 'refused';
  if (code === undefined || INTENT_BATCH_RESEND_CODES.includes(code)) return 'resend';
  if (code === 'SEQ_CONFLICT') return firstSend ? 'refused' : 'resync';
  if (code === 'BATCH_ID_EXPIRED') return firstSend ? 'fresh' : 'resync';
  if (INTENT_BATCH_RESYNC_CODES.includes(code)) return 'resync';
  return 'refused';
}

/**
 * The arrangement D12 methods refuse `firstBaseEpoch`: a request that carries one is a client bug. The arrangement
 * client checks every request with the same rule before it sends (arrangement-batch-ids.ts `epochOnArrangementStep`).
 */
export function assertNoEpochOnArrangementStep(params: Record<string, unknown>): void {
  if (epochOnArrangementStep(params)) throw new Error('arrangement.* steps take no firstBaseEpoch (the core refuses it -32602)');
}
