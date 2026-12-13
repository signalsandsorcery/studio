/**
 * S-504: the S7 fake core plus ADR 0006 D31 (S-486 track B) as sas-engine-core `l2-package` b8a228c serves it
 * (`crates/core/src/intent_batch.rs`, `control.rs` `batch_gate`; the B2 open epoch), on `intent.submit`:
 *   - every reply, `event.intentApplied` / `event.projectCommitted` and `project.snapshot` carry `openEpoch` (16 hex,
 *     a string); {@link FakeCoreS504.reopen} starts a new open (a new epoch, an empty reply store, F = the head; the
 *     kept-log index stays: it is lineage-safe);
 *   - `batchId` (D26 grammar) needs `firstBaseEpoch` (16 hex; else `-32602 /firstBaseEpoch`) and `firstBaseSeq`
 *     (defaulted from `baseSeq`; else `-32602 /firstBaseSeq`); either alone is `-32602 ... only allowed with batchId`;
 *   - the order at the turn: `firstBaseSeq > head` → `BATCH_ID_EXPIRED {reason: "aheadOfHead", head}`;
 *     `firstBaseSeq > baseSeq` → `-32602`; the lookup (kept index, then the store: an equal `req` replays the stored
 *     reply plus `replayed: true`, `currentHeadSeq` and the CURRENT `openEpoch`; another `req` is `BATCH_ID_REUSED
 *     {batchId, seq}`); the in-flight check (`inFlightTimes`: `BATCH_IN_FLIGHT {retryable: true}`); the CAS
 *     (`SEQ_CONFLICT`); the miss rule (another open's epoch → `BATCH_ID_EXPIRED {reason: "reopened", openEpoch}`; the
 *     floor: `firstBaseSeq < F`, or `== F` with head ≠ F → `{reason: "storeFloor"}`); then the work.
 *   - `req` is the digest of `{method, params}` without `batchId`, `baseSeq` and `actor` (`firstBaseSeq` filled in from
 *     `baseSeq`; `firstBaseEpoch` kept), canonical key order.
 *   - typed refusals are `data: {errorCode, details}` as the bridge delivers them (`{ok: false, errorCode, details}`).
 *   - r2 (S7): the reply store holds every outcome of the open (`line` or not, the 256 KiB null form via
 *     {@link FakeCoreS504.replyNotKept}); the kept-log index holds the lines (pruned below `firstKeptSeq`); the miss rule
 *     has `trimmed` (`firstBaseSeq + 1 < firstKeptSeq`) before the floor; {@link FakeCoreS504.evict} drops a store entry
 *     and raises F (`max`) for a no-line one.
 *   - knobs: `loseNextReply` commits the next batch and answers `RPC_TIMEOUT`; `dropNextReply` commits it and drops the
 *     link with no code (the bridge's maybe-applied `socket hang up`, read as `UNCERTAIN`); `inFlightTimes`;
 *     `beforeGate` answers a refusal before the batch gate (dispatch busy, the close barrier) `times` times; `hangNext`
 *     never answers the next batch request; `beforeBatch` runs at every batch-id request (another writer, a reopen).
 * Nothing opens a socket or touches the disk.
 */

import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { CoreProjectClient } from '../../core-project-client';
import { FakeCoreS7 } from './core-s7-fake-core';

type Json = Record<string, unknown>;

const GROUP = /^[A-Za-z0-9._:-]{1,64}$/;
const EPOCH = /^[0-9a-f]{16}$/;

function fail(errorCode: string, error: string, details?: unknown): BridgeResult<unknown> {
  return { ok: false, errorCode, error, ...(details !== undefined ? { details } : {}) };
}

function invalid(pointer: string, why: string): BridgeResult<unknown> {
  return fail('INVALID_PARAMS', `Invalid params: ${pointer}: ${why}`, { pointer, why });
}

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Json;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

function digest(params: Json): string {
  const p: Json = { ...params };
  delete p.batchId;
  delete p.baseSeq;
  delete p.actor;
  if (p.firstBaseSeq === undefined) p.firstBaseSeq = params.baseSeq;
  return canon({ method: 'intent.submit', params: p });
}

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

interface Kept {
  req: string;
  seq: number | null;
  /** null: the null form (a reply above the per-entry bound). */
  reply: Json | null;
  line: boolean;
}

export class FakeCoreS504 extends FakeCoreS7 {
  openEpoch = '0123456789abcdef';
  private opens = 0;
  /** F, the store floor: the opened seq, raised only by `max`. */
  floor: number;
  /** The kept-log index (lines; survives a reopen). */
  readonly keptIndex = new Map<string, Kept>();
  /** The reply store (per open). */
  readonly replyStore = new Map<string, Kept>();
  /** The intent log's first kept seq (lines below it are trimmed). */
  firstKeptSeq = 0;
  /** The next batch commits, and its reply is lost (`RPC_TIMEOUT`). */
  loseNextReply = false;
  /** The next batch commits, and the link drops with no code (`UNCERTAIN`). */
  dropNextReply = false;
  /** Answer this many batch-id requests `BATCH_IN_FLIGHT` first. */
  inFlightTimes = 0;
  /** Answer batch-id requests with this refusal before the gate, `times` times. */
  beforeGate: { errorCode: string; error: string; details?: unknown; times: number } | null = null;
  /** The next batch-id request never answers. */
  hangNext = false;
  /** Runs at the start of every batch-id request. */
  beforeBatch: (() => void) | null = null;
  /** The batch-id requests as sent, in order. */
  readonly batchSends: Json[] = [];

  constructor() {
    super();
    this.floor = this.seq;
  }

  /** A new open of the same package (a reopen, or the core's restart): a new epoch, an empty store, F = the head. */
  reopen(o: { lostLines?: number } = {}): void {
    // A kill -9 can lose replied lines (N7's window): the head the new open reads is lower.
    if (o.lostLines) this.seq -= o.lostLines;
    this.opens += 1;
    this.openEpoch = `fedcba98765432${String(this.opens).padStart(2, '0')}`;
    this.replyStore.clear();
    this.floor = this.seq;
  }

  override projectClient(): CoreProjectClient {
    const base = super.projectClient();
    const snapshot = base.snapshot;
    return {
      ...base,
      ...(snapshot
        ? {
            snapshot: async () => {
              const r = await snapshot();
              if (!r.ok) return r;
              return { ok: true, data: { head: { ...r.data.head, openEpoch: this.openEpoch }, raw: { ...(r.data.raw as Json), openEpoch: this.openEpoch } } };
            },
          }
        : {}),
    };
  }

  override initialSnapshot(): Json {
    return { ...super.initialSnapshot(), openEpoch: this.openEpoch };
  }

  protected override publish(name: string, params: Json): void {
    super.publish(name, name === 'intentApplied' || name === 'projectCommitted' ? { ...params, openEpoch: this.openEpoch } : params);
  }

  /** The kept lines below `seq` are trimmed (their index entries go; the store keeps its own). */
  trimTo(seq: number): void {
    this.firstKeptSeq = seq;
    for (const [id, k] of this.keptIndex) if (k.seq !== null && k.seq < seq) this.keptIndex.delete(id);
  }

  /** The store's entry for `id` is evicted; a no-line one raises F to its head seq. */
  evict(id: string): void {
    const e = this.replyStore.get(id);
    if (!e) return;
    this.replyStore.delete(id);
    if (!e.line && e.seq !== null) this.floor = Math.max(this.floor, e.seq);
  }

  /** `id`'s stored reply is the null form and its line is gone: a hit is `BATCH_ID_EXPIRED {replyNotKept}`. */
  replyNotKept(id: string): void {
    const e = this.replyStore.get(id);
    if (e) this.replyStore.set(id, { ...e, reply: null });
    this.keptIndex.delete(id);
  }

  private withEpoch(r: BridgeResult<unknown>): BridgeResult<unknown> {
    if (!r.ok || typeof r.data !== 'object' || r.data === null) return r;
    return { ...r, data: { ...(r.data as Json), openEpoch: this.openEpoch } };
  }

  override async coreIntentStep(undo: boolean, params: Json): Promise<BridgeResult<unknown>> {
    return this.withEpoch(await super.coreIntentStep(undo, params));
  }

  override async coreIntentSubmit(params: Json): Promise<BridgeResult<unknown>> {
    if (params.batchId === undefined || params.batchId === null) {
      for (const k of ['firstBaseSeq', 'firstBaseEpoch']) {
        if (params[k] !== undefined && params[k] !== null) {
          this.calls.push({ method: 'intent.submit', params: clone(params) });
          return invalid(`/${k}`, 'only allowed with batchId');
        }
      }
      return this.withEpoch(await super.coreIntentSubmit(params));
    }
    this.batchSends.push(clone(params));
    this.beforeBatch?.();
    if (this.hangNext) {
      this.hangNext = false;
      return new Promise<BridgeResult<unknown>>(() => undefined);
    }
    if (this.beforeGate && this.beforeGate.times > 0) {
      this.beforeGate.times--;
      const g = this.beforeGate;
      this.calls.push({ method: 'intent.submit', params: clone(params) });
      return fail(g.errorCode, g.error, g.details);
    }
    const refuse = (r: BridgeResult<unknown>): BridgeResult<unknown> => {
      this.calls.push({ method: 'intent.submit', params: clone(params) });
      return r;
    };
    const id = params.batchId;
    if (typeof id !== 'string' || !GROUP.test(id)) return refuse(invalid('/batchId', '1-64 bytes of [A-Za-z0-9._:-]'));
    const base = typeof params.baseSeq === 'number' ? params.baseSeq : undefined;
    const first = typeof params.firstBaseSeq === 'number' ? params.firstBaseSeq : base;
    if (first === undefined) return refuse(invalid('/firstBaseSeq', 'required with batchId'));
    const epoch = params.firstBaseEpoch;
    if (epoch === undefined || epoch === null) return refuse(invalid('/firstBaseEpoch', 'required with batchId (the openEpoch read beside firstBaseSeq)'));
    if (typeof epoch !== 'string' || !EPOCH.test(epoch)) return refuse(invalid('/firstBaseEpoch', '16 hex digits (an openEpoch)'));
    if (first > this.seq) {
      return refuse(fail('BATCH_ID_EXPIRED', `firstBaseSeq ${first} is above the head ${this.seq}: resynchronise`, { reason: 'aheadOfHead', head: this.seq, batchId: id, retryable: false }));
    }
    if (base !== undefined && first > base) return refuse(invalid('/firstBaseSeq', 'above baseSeq'));
    const req = digest(params);
    // 1. the lookup: the store, then the kept-log index
    const replay = (reply: Json): BridgeResult<unknown> => refuse({ ok: true, data: { ...clone(reply), replayed: true, currentHeadSeq: this.seq, openEpoch: this.openEpoch } });
    const stored = this.replyStore.get(id);
    const kept = this.keptIndex.get(id);
    const hit = stored ?? kept;
    if (hit) {
      if (hit.req !== req) return refuse(fail('BATCH_ID_REUSED', `batchId "${id}" names another request`, { batchId: id, seq: hit.seq, retryable: false }));
      const reply = stored?.reply ?? kept?.reply ?? null;
      if (reply === null) return refuse(fail('BATCH_ID_EXPIRED', `batchId "${id}": its reply is no longer kept: resynchronise`, { reason: 'replyNotKept', batchId: id, retryable: false }));
      return replay(reply);
    }
    // 2. in flight
    if (this.inFlightTimes > 0) {
      this.inFlightTimes--;
      return refuse(fail('BATCH_IN_FLIGHT', `batchId "${id}" is still running: retry`, { batchId: id, retryable: true }));
    }
    // 3. the CAS
    if (base !== undefined && base !== this.seq) return refuse(fail('SEQ_CONFLICT', `baseSeq ${base} is not the document's seq ${this.seq}`, { seq: this.seq }));
    // 4. the miss rule
    if (epoch !== this.openEpoch) {
      return refuse(fail('BATCH_ID_EXPIRED', `firstBaseSeq ${first} was read in another open of the document: resynchronise`, { reason: 'reopened', batchId: id, openEpoch: this.openEpoch, retryable: false }));
    }
    if (first + 1 < this.firstKeptSeq) {
      return refuse(fail('BATCH_ID_EXPIRED', `lines after firstBaseSeq ${first} may be trimmed: resynchronise`, { reason: 'trimmed', batchId: id, firstKeptSeq: this.firstKeptSeq, retryable: false }));
    }
    if (first < this.floor || (first === this.floor && this.seq !== this.floor)) {
      return refuse(fail('BATCH_ID_EXPIRED', `a reply at or below seq ${this.floor} may be forgotten: resynchronise`, { reason: 'storeFloor', batchId: id, storeFloorSeq: this.floor, retryable: false }));
    }
    // 5. the work (the S4 fake applies it; its own call record is replaced by the request as sent)
    const work: Json = { ...params };
    delete work.batchId;
    delete work.firstBaseSeq;
    delete work.firstBaseEpoch;
    const before = this.seq;
    const r = this.withEpoch(await super.coreIntentSubmit(work));
    const last = this.calls[this.calls.length - 1];
    if (last) last.params = clone(params);
    if (!r.ok) return r;
    const reply = clone(r.data as Json);
    const line = this.seq > before;
    this.replyStore.set(id, { req, seq: this.seq, reply, line });
    if (line) this.keptIndex.set(id, { req, seq: this.seq, reply, line });
    if (this.loseNextReply) {
      this.loseNextReply = false;
      return { ok: false, errorCode: 'RPC_TIMEOUT', error: "Engine request 'intent.submit' timed out" };
    }
    if (this.dropNextReply) {
      this.dropNextReply = false;
      return { ok: false, error: "socket hang up ('intent.submit' was not retried: it may already have been applied — verify state and re-issue if needed)" };
    }
    return r;
  }
}
