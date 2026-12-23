/**
 * S-502 (L5 slice S7; ADR 0008 amendment, S-486 D12, App obligation 8 as amended in rev. 3; doc 12 §8.4; r2 after
 * mgmt's red team S3-S5, N6, N7): another device's arrangement edits (a cloud batch) applied to a core project's
 * arrangement, exactly once.
 *
 *   - A cloud batch is split at the core's hard bound (16,384 ops); each chunk carries the id
 *     `remote:<cloud batch id>:<firstOp>-<lastOp>` (arrangement-batch-ids.ts).
 *   - **One progress record per (documentId, arrangement)**, replaced atomically at every transition (r2 S3): the cloud
 *     batch, its op count, `nextOp` (the ops before it committed), the chunk in flight (id, range, params,
 *     `firstBaseSeq`) or none, and each committed chunk's `firstBaseSeq`. The chunk is in the record BEFORE it is
 *     sent; a commit or a replay advances the record only if the record still names THAT chunk's batch id (another
 *     applier's newer record is never cleared). After the last chunk the record stays as a tombstone (`done`) that
 *     also keeps the last finished cloud batch ids, so a re-delivered finished batch is answered from it and never
 *     sent again.
 *   - The chunk in flight resolves only on a commit or a replay; or on `BATCH_ID_EXPIRED`, `BATCH_ID_REUSED` or an
 *     exact re-send's `-32602`, which resynchronise by value (the cloud document fetched, `replaceDocOps(current,
 *     cloud)` applied as ONE fresh remote batch: idempotent). `SEQ_MISMATCH` and the busy codes never resolve it: the
 *     client re-bases and re-sends the same id and `firstBaseSeq`. With no way to fetch the cloud document (no lineage
 *     yet), the resync is recorded as due (`resyncDue`), never faked.
 *   - **An unreadable store** (r2 S4) is set aside and leaves a store-wide marker: every arrangement without a record of
 *     its own then reads as `resyncDue` (its chunk in flight may have been lost), and the loss is said once.
 *   - **Which project** (r2 S5; r3 R2-S1): the record holds the package path. While the identity is not settled a
 *     record of another package (a copy still carrying the original's id) is never sent; once the core says `ok` the
 *     documentId is the authority (the registry told a copy from a move), so a moved package's record is re-homed to
 *     the new path (CAS) and resumes. `stillOpen` is checked before every send.
 *   - **The cloud cursor** (r3 R2-S2): each batch carries the cloud's monotonic order for that arrangement
 *     (`ops_since`); the record keeps the highest finished one (`cursor`), and a batch at or below it is never sent
 *     again (it reads as already applied), however long ago it finished. A resync by value moves the cursor to the
 *     fetched cloud document's version (the caller's `fetchCloudDoc` returns it): every batch that document holds is
 *     then at or below the cursor. "Never seen" is never decided from the bounded `finished` list alone.
 *   - **The CAS** (`replaceIf`, r3 R2-N7) compares with this process's cache: it orders the appliers of ONE process.
 *     Two processes never share the store: Electron's single-instance lock is per userData directory, and the store
 *     lives in userData.
 *   - `openEpoch` / `firstBaseEpoch` belong to the intent route (D31); the arrangement methods refuse it (§8.4).
 *
 * The store is machine-local (doc 12 §2.1): one JSON file in userData. Its writes are temp file + fsync + rename +
 * directory fsync (no jest test can kill the process mid-write; the sequence is what makes a crash safe). With no
 * core project open nothing here runs.
 */

import * as fs from 'fs';
import { retryOnBusySync } from '../../shared/retry-fs';
import * as path from 'path';
import { replaceDocOps, type ArrangementDoc, type Op } from '@signalsandsorcery/arranger-contract';

import type { ArrangementStepResult, StepRequest } from '../../audio-engine/arrangement-doc-client';
import { remoteChunkLabel, splitRemoteBatch } from '../../audio-engine/arrangement-doc-client';
import { remoteChunkBatchId } from '../../audio-engine/arrangement-batch-ids';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { ArrangementDocReply } from '../../audio-engine/arrangement-doc-rpc';
import { MAX_ARRANGEMENT_BATCH_OPS } from '../../audio-engine/arrangement-doc-rpc';

/** The label of a resync batch (the legacy sync service's words for the same act). */
export const RESYNC_LABEL = 'Synced with the cloud version';
/** r2 (N6): the record format; a record of another version is not trusted (it reads as a due resync). */
export const INFLIGHT_RECORD_VERSION = 1;
/** How many finished cloud batch ids a tombstone keeps (a re-delivery older than these is a resync, never a re-send). */
export const FINISHED_KEPT = 64;

/** The chunk in flight. */
export interface InFlightChunk {
  batchId: string;
  /** 0-based input op indexes of the cloud batch, inclusive. */
  firstOp: number;
  lastOp: number;
  chunkIndex: number;
  /** The `baseSeq` of the chunk's first attempt; every re-send carries it unchanged. */
  firstBaseSeq: number;
  ops: Op[];
  label?: string;
  contractVersion?: string;
}

/** One (documentId, arrangement)'s remote stream. */
export interface BatchProgress {
  v: typeof INFLIGHT_RECORD_VERSION;
  kind: 'batch';
  documentId: string;
  arrangementId: string;
  packagePath: string;
  cloudBatchId: string;
  totalOps: number;
  chunkCount: number;
  /** The ops before this index committed. */
  nextOp: number;
  current: InFlightChunk | null;
  /** Each committed chunk's firstBaseSeq, in order. */
  chunkFirstBaseSeqs: number[];
  /** Tombstone: every chunk committed (or the batch was resynchronised by value). */
  done: boolean;
  /** The last finished cloud batch ids (this one once done). */
  finished: string[];
  /** r3 (R2-S2): this batch's cloud order (monotonic per arrangement). */
  cloudOrder: number;
  /** r3 (R2-S2): the highest cloud order known applied (finished batches, a resync's document version); null: none. */
  cursor: number | null;
  savedAt: string;
}

/** A resync the core asked for (or a lost store implies) that could not run yet. */
export interface ResyncDue {
  v: typeof INFLIGHT_RECORD_VERSION;
  kind: 'resyncDue';
  documentId: string;
  arrangementId: string;
  packagePath: string | null;
  why: string;
  cloudBatchId: string | null;
  finished: string[];
  cursor: number | null;
  savedAt: string;
}

export type InFlightRecord = BatchProgress | ResyncDue;

interface UnreadableMarker {
  v: typeof INFLIGHT_RECORD_VERSION;
  kind: 'unreadable';
  why: string;
  savedAt: string;
}

type StoredValue = InFlightRecord | UnreadableMarker;

const UNREADABLE_KEY = '*';

export function isResyncDue(r: InFlightRecord): r is ResyncDue {
  return r.kind === 'resyncDue';
}

function keyOf(documentId: string, arrangementId: string): string {
  return `${documentId}/${arrangementId}`;
}

/** r2 (N7): write every byte (`writeSync` may write fewer than asked). */
function writeAll(fd: number, text: string): void {
  const buf = Buffer.from(text, 'utf8');
  let off = 0;
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

/** The persisted remote streams; durable writes (temp, fsync, rename, dir fsync). */
export class InFlightChunkStore {
  private cache: Record<string, StoredValue> | null = null;
  private told = false;

  constructor(
    private readonly file: string,
    private readonly notice: (m: string) => void = (m: string): void => console.warn(m)
  ) {}

  private load(): Record<string, StoredValue> {
    if (this.cache) return this.cache;
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cache = {};
        return this.cache;
      }
      throw new Error(`the in-flight arrangement chunks cannot be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('not an object');
      this.cache = raw as Record<string, StoredValue>;
    } catch {
      // r2 (S4): set aside, never overwritten; every arrangement without a record of its own now owes a resync.
      const aside = `${this.file}.unreadable-${Date.now()}`;
      try {
        retryOnBusySync(() => fs.renameSync(this.file, aside));
      } catch (err) {
        // r3 (R2-N5): the evidence could not be set aside: never overwrite it. Refuse to run on this store.
        throw new Error(`the in-flight file is unreadable and could not be set aside (${(err as NodeJS.ErrnoException).code ?? String(err)}); nothing was overwritten`);
      }
      const marker: UnreadableMarker = {
        v: INFLIGHT_RECORD_VERSION,
        kind: 'unreadable',
        why: `the in-flight file was unreadable (kept as ${path.basename(aside)})`,
        savedAt: new Date().toISOString(),
      };
      this.persist({ [UNREADABLE_KEY]: marker });
      this.tell(marker.why);
    }
    return this.cache ?? {};
  }

  private tell(why: string): void {
    if (this.told) return;
    this.told = true;
    this.notice(`[CoreArrangement] ${why}: another device's arrangement edits in flight may be lost; each arrangement resynchronises with the cloud at its next sync`);
  }

  private persist(next: Record<string, StoredValue>): void {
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

  /** The arrangement's record; with none of its own, a due resync when the store was found unreadable. */
  get(documentId: string, arrangementId: string): InFlightRecord | null {
    const all = this.load();
    const own = all[keyOf(documentId, arrangementId)];
    if (own && own.kind !== 'unreadable') {
      if (own.v !== INFLIGHT_RECORD_VERSION) {
        return { v: INFLIGHT_RECORD_VERSION, kind: 'resyncDue', documentId, arrangementId, packagePath: null, why: `an in-flight record of version ${String(own.v)}`, cloudBatchId: null, finished: [], cursor: null, savedAt: '' };
      }
      return own;
    }
    const marker = all[UNREADABLE_KEY];
    if (marker && marker.kind === 'unreadable') {
      this.tell(marker.why);
      return { v: INFLIGHT_RECORD_VERSION, kind: 'resyncDue', documentId, arrangementId, packagePath: null, why: marker.why, cloudBatchId: null, finished: [], cursor: null, savedAt: marker.savedAt };
    }
    return null;
  }

  put(record: InFlightRecord): void {
    this.persist({ ...this.load(), [keyOf(record.documentId, record.arrangementId)]: record });
  }

  /**
   * r3 (R2-N5, mgmt ruling): a resync succeeded, so the store-wide marker of an earlier loss is cleared: arrangements
   * opened later (documents created after the loss included) no longer owe a resync each. The trade, stated: another
   * arrangement whose record was in the lost file and that has not resynced yet then reads clean; the marker could
   * never say what that record held, only that a resync by value repairs it, and the next sync's resync on a
   * BATCH_ID_REUSED / EXPIRED still does.
   */
  noteResyncedAfterLoss(): void {
    const all = this.load();
    if (!all[UNREADABLE_KEY]) return;
    const next = { ...all };
    delete next[UNREADABLE_KEY];
    this.persist(next);
  }

  /**
   * Replace the arrangement's record with `next` only if `expect` holds for the record stored now (compare-and-replace
   * in one durable write). False when another writer changed it first.
   */
  replaceIf(documentId: string, arrangementId: string, expect: (cur: InFlightRecord | null) => boolean, next: InFlightRecord): boolean {
    const all = this.load();
    const own = all[keyOf(documentId, arrangementId)];
    const cur = own && own.kind !== 'unreadable' ? own : null;
    if (!expect(cur)) return false;
    this.persist({ ...all, [keyOf(documentId, arrangementId)]: next });
    return true;
  }

  /** A fresh documentId (a re-identified copy, a Save As) starts with nothing in flight (doc 12 §8.2). */
  dropDocument(documentId: string): number {
    const all = this.load();
    const keep: Record<string, StoredValue> = {};
    let dropped = 0;
    for (const [k, v] of Object.entries(all)) {
      if (v.kind !== 'unreadable' && v.documentId === documentId) dropped++;
      else keep[k] = v;
    }
    if (dropped > 0) this.persist(keep);
    return dropped;
  }
}

let store: InFlightChunkStore | null = null;

/** The app's store (`<userData>/core-arrangement-inflight.json`); tests install their own. */
export function inFlightChunkStore(): InFlightChunkStore {
  if (!store) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { app } = require('electron') as typeof import('electron');
    store = new InFlightChunkStore(path.join(app.getPath('userData'), 'core-arrangement-inflight.json'));
  }
  return store;
}

export function _setInFlightChunkStoreForTests(next: InFlightChunkStore | null): void {
  store = next;
}

/** The session's fresh-id hook (core-project-session.ts `freshDocumentId`): nothing of the old id is sent for the new. */
export function dropInFlightForFreshDocumentId(documentId: string): number {
  return inFlightChunkStore().dropDocument(documentId);
}

// ---------------------------------------------------------------------------------------------------------------
// The applier
// ---------------------------------------------------------------------------------------------------------------

/** What the applier needs of the arrangement document client (arrangement-doc-client.ts, with a batch-id minter). */
export interface RemoteDocClient {
  headFor(arrangementId: string): Promise<BridgeResult<number>>;
  getDoc(arrangementId: string): Promise<BridgeResult<ArrangementDocReply>>;
  sendExact(req: StepRequest): Promise<ArrangementStepResult>;
}

/** A resync batch's landing (the client's `applyRemote`, own ids). */
export interface ResyncLanding {
  ok: boolean;
  applied: number;
  error?: string;
  errorCode?: string;
}

export interface CoreRemoteDeps {
  client: RemoteDocClient;
  store: InFlightChunkStore;
  /** The package of the open project: records of another package are never sent (r2 S5) unless `identityOk`. */
  packagePath: string;
  /**
   * r3 (R2-S1): the open project's identity is `ok` (the documentId is the authority): a record of another path is
   * this project's, moved, and is re-homed. False / absent: a record of another path is never sent.
   */
  identityOk?: boolean;
  /** False once the project the applier was built for is no longer the open one (checked before every send). */
  stillOpen?: () => boolean;
  /**
   * The cloud's current document of this arrangement and its version on the cursor's scale (the resync); absent: no
   * lineage yet (the resync is due). r3 (R2-S2): the version moves the cursor.
   */
  fetchCloudDoc?: () => Promise<{ doc: ArrangementDoc; cursor: number } | null>;
  /** A resync batch, sent with a fresh own id as a remote batch (idempotent by value). */
  sendResync?: (arrangementId: string, ops: readonly Op[], label: string) => Promise<ResyncLanding>;
  now?: () => Date;
  log?: (m: string) => void;
}

export type RemoteOutcome =
  /** Every chunk committed (or was replayed); `alreadyApplied`: a re-delivery the tombstone answered. */
  | { kind: 'applied'; chunks: number; replayed: number; applied: Op[]; seqs: (number | null)[]; alreadyApplied?: boolean }
  /** The core could not match a chunk's id: the arrangement was resynchronised by value instead. */
  | { kind: 'resynced'; why: string; applied: number }
  /** A resync is due but cannot run yet (no cloud document); recorded in the store. */
  | { kind: 'resync_due'; why: string }
  /** The chunk in flight is unresolved (a timeout, a dropped link, still working, busy past the bound). */
  | { kind: 'pending'; chunk: InFlightChunk; error: string; errorCode?: string }
  /** Another cloud batch is part-way: re-deliver it first (nothing is sent past it). */
  | { kind: 'blocked'; cloudBatchId: string; nextOp: number }
  /** The project changed, the record belongs to another package, or another applier replaced the record. */
  | { kind: 'superseded'; why: string }
  /** A refusal that is neither a resolution nor retryable (read-only, not found, a hard bound, ...). */
  | { kind: 'refused'; error: string; errorCode?: string };

function stepOf(arrangementId: string, c: InFlightChunk, baseSeq: number): StepRequest {
  return {
    method: 'arrangement.applyOps',
    params: {
      arrangementId,
      baseSeq,
      ops: c.ops,
      source: 'remote',
      ...(c.label !== undefined ? { label: c.label } : {}),
      ...(c.contractVersion !== undefined ? { contractVersion: c.contractVersion } : {}),
      batchId: c.batchId,
      firstBaseSeq: c.firstBaseSeq,
    },
  };
}

function withFinished(list: readonly string[], id: string | null): string[] {
  if (id === null) return [...list];
  return [...list.filter((x) => x !== id), id].slice(-FINISHED_KEPT);
}

/** Two reads of the same stored record (by content: the store replaces records whole). */
function sameRecord(a: InFlightRecord | null, b: InFlightRecord | null): boolean {
  if (a === null || b === null) return a === b;
  return JSON.stringify(a) === JSON.stringify(b);
}

function isBusy(code: string | undefined): boolean {
  return code === 'ENGINE_BUSY_ARR_APPLY' || code === 'WRITER_BUSY' || code === 'BATCH_IN_FLIGHT' || code === 'RPC_TIMEOUT';
}

type Sent = { kind: 'committed'; record: BatchProgress; replayed: boolean; applied: Op[]; seq: number | null } | { kind: 'other'; outcome: RemoteOutcome };

export class CoreRemoteApplier {
  private readonly now: () => Date;
  private readonly log: (m: string) => void;
  private readonly stillOpen: () => boolean;

  constructor(private readonly deps: CoreRemoteDeps) {
    this.now = deps.now ?? ((): Date => new Date());
    this.log = deps.log ?? ((m: string): void => console.warn(m));
    this.stillOpen = deps.stillOpen ?? ((): boolean => true);
  }

  /** The record for this arrangement, or null. */
  inFlight(documentId: string, arrangementId: string): InFlightRecord | null {
    return this.deps.store.get(documentId, arrangementId);
  }

  /**
   * At open (or the next cycle): re-send the chunk in flight exactly, or run a due resync. A batch whose remaining
   * chunks need its ops back answers `blocked` (the sync re-delivers it); `applied` with 0 chunks when nothing is due.
   */
  async resume(documentId: string, arrangementId: string): Promise<RemoteOutcome> {
    let rec = this.deps.store.get(documentId, arrangementId);
    if (!rec) return { kind: 'applied', chunks: 0, replayed: 0, applied: [], seqs: [] };
    if (isResyncDue(rec)) return this.resync(documentId, arrangementId, rec.cloudBatchId, rec.why, rec.finished, rec.cursor);
    const homed = this.rehome(rec);
    if (!homed) return { kind: 'superseded', why: 'the record belongs to another package' };
    rec = homed;
    if (rec.done) return { kind: 'applied', chunks: 0, replayed: 0, applied: [], seqs: [] };
    if (rec.current) {
      const r = await this.sendCurrent(rec, rec.current);
      if (r.kind !== 'committed') return r.outcome;
      if (r.record.done) return { kind: 'applied', chunks: 1, replayed: r.replayed ? 1 : 0, applied: r.applied, seqs: [r.seq] };
      return { kind: 'blocked', cloudBatchId: r.record.cloudBatchId, nextOp: r.record.nextOp };
    }
    return { kind: 'blocked', cloudBatchId: rec.cloudBatchId, nextOp: rec.nextOp };
  }

  /**
   * r3 (R2-S1): the record as this package's. Same path: as it is. Another path: re-homed with a CAS when the identity
   * is settled (a move), else null (a copy that may still carry the original's id: never sent).
   */
  private rehome(rec: BatchProgress): BatchProgress | null {
    if (rec.packagePath === this.deps.packagePath) return rec;
    if (this.deps.identityOk !== true) return null;
    const moved: BatchProgress = { ...rec, packagePath: this.deps.packagePath, savedAt: this.now().toISOString() };
    if (!this.deps.store.replaceIf(rec.documentId, rec.arrangementId, (cur) => sameRecord(cur, rec), moved)) return null;
    this.log(`[CoreArrangement] the remote stream of ${rec.arrangementId} follows its package to ${this.deps.packagePath}`);
    return moved;
  }

  /**
   * Apply one cloud batch (`ops` in the cloud's order; `cloudOrder` its monotonic order for this arrangement),
   * continuing a part-way record of the same batch. A batch at or below the cursor is never sent again.
   */
  async applyCloudBatch(input: {
    documentId: string;
    arrangementId: string;
    cloudBatchId: string;
    cloudOrder: number;
    ops: readonly Op[];
    label?: string;
    contractVersion?: string;
  }): Promise<RemoteOutcome> {
    const { documentId, arrangementId, cloudBatchId } = input;
    if (cloudBatchId.length === 0) return { kind: 'refused', error: 'a cloud batch needs an id', errorCode: 'NO_BATCH_ID' };
    if (!Number.isSafeInteger(input.cloudOrder) || input.cloudOrder < 0) return { kind: 'refused', error: 'a cloud batch needs its order', errorCode: 'NO_CLOUD_ORDER' };
    let prior = this.deps.store.get(documentId, arrangementId);
    if (prior && isResyncDue(prior)) return this.resync(documentId, arrangementId, cloudBatchId, prior.why, prior.finished, prior.cursor);
    if (prior) {
      const homed = this.rehome(prior);
      if (!homed) return { kind: 'superseded', why: 'the record belongs to another package' };
      prior = homed;
    }
    const cursor = prior?.cursor ?? null;
    if (prior && (prior.finished.includes(cloudBatchId) || (cursor !== null && input.cloudOrder <= cursor && !(prior.cloudBatchId === cloudBatchId && !prior.done)))) {
      // r3 (R2-S2): at or below the cursor: applied already (by its own chunks or by a resync's document), never sent.
      return { kind: 'applied', chunks: 0, replayed: 0, applied: [], seqs: [], alreadyApplied: true };
    }
    if (prior && !prior.done && prior.cloudBatchId !== cloudBatchId) {
      // Nothing is sent past another batch part-way: its chunk in flight first, then it must be re-delivered.
      const r = await this.resume(documentId, arrangementId);
      if (r.kind !== 'applied') return r;
      prior = this.deps.store.get(documentId, arrangementId);
    }
    let rec: BatchProgress;
    if (prior && !isResyncDue(prior) && !prior.done && prior.cloudBatchId === cloudBatchId) {
      if (prior.totalOps !== input.ops.length || prior.cloudOrder !== input.cloudOrder) {
        return this.resync(documentId, arrangementId, cloudBatchId, 'the re-delivered batch is not the one in flight', prior.finished, prior.cursor);
      }
      rec = prior;
    } else {
      const empty = input.ops.length === 0;
      rec = {
        v: INFLIGHT_RECORD_VERSION,
        kind: 'batch',
        documentId,
        arrangementId,
        packagePath: this.deps.packagePath,
        cloudBatchId,
        totalOps: input.ops.length,
        chunkCount: splitRemoteBatch(input.ops).length,
        nextOp: 0,
        current: null,
        chunkFirstBaseSeqs: [],
        done: empty,
        finished: withFinished(prior?.finished ?? [], empty ? cloudBatchId : null),
        cloudOrder: input.cloudOrder,
        cursor: empty ? Math.max(cursor ?? -1, input.cloudOrder) : cursor,
        savedAt: this.now().toISOString(),
      };
      const before = prior;
      if (!this.deps.store.replaceIf(documentId, arrangementId, (cur) => sameRecord(cur, before), rec)) return { kind: 'superseded', why: 'another applier replaced the record' };
      if (empty) return { kind: 'applied', chunks: 0, replayed: 0, applied: [], seqs: [] };
    }
    const out = { chunks: 0, replayed: 0, applied: [] as Op[], seqs: [] as (number | null)[] };
    for (let guard = 0; guard <= rec.chunkCount + 1 && !rec.done; guard++) {
      let chunk = rec.current;
      if (!chunk) {
        if (rec.nextOp % MAX_ARRANGEMENT_BATCH_OPS !== 0) {
          // A record from a version with another chunk size: never re-chunk around it.
          return this.resync(documentId, arrangementId, cloudBatchId, 'the in-flight batch does not resume on a chunk boundary of this version', rec.finished, rec.cursor);
        }
        const k = rec.nextOp / MAX_ARRANGEMENT_BATCH_OPS;
        const firstOp = rec.nextOp;
        const ops = input.ops.slice(firstOp, firstOp + MAX_ARRANGEMENT_BATCH_OPS);
        const lastOp = firstOp + ops.length - 1;
        const head = await this.deps.client.headFor(arrangementId);
        if (!head.ok || head.data === undefined) {
          return { kind: 'refused', error: head.error ?? 'the arrangement head could not be read', ...(head.errorCode !== undefined ? { errorCode: head.errorCode } : {}) };
        }
        const label = remoteChunkLabel(input.label, k + 1, rec.chunkCount);
        chunk = {
          batchId: remoteChunkBatchId(cloudBatchId, firstOp, lastOp),
          firstOp,
          lastOp,
          chunkIndex: k,
          firstBaseSeq: head.data,
          ops,
          ...(label !== undefined ? { label } : {}),
          ...(input.contractVersion !== undefined ? { contractVersion: input.contractVersion } : {}),
        };
        const next: BatchProgress = { ...rec, current: chunk, savedAt: this.now().toISOString() };
        const was = rec;
        // In the record BEFORE the send: a crash after the frame left is answered by the same id at the next open.
        if (!this.deps.store.replaceIf(documentId, arrangementId, (cur) => sameRecord(cur, was), next)) return { kind: 'superseded', why: 'another applier replaced the record' };
        rec = next;
      }
      const r = await this.sendCurrent(rec, chunk);
      if (r.kind !== 'committed') return r.outcome;
      rec = r.record;
      out.chunks += 1;
      if (r.replayed) out.replayed += 1;
      out.applied.push(...r.applied);
      out.seqs.push(r.seq);
    }
    return { kind: 'applied', ...out };
  }

  /** Send the record's chunk exactly and resolve it per obligation 8; the record advances only if it still names it. */
  private async sendCurrent(rec: BatchProgress, c: InFlightChunk): Promise<Sent> {
    if (!this.stillOpen()) return { kind: 'other', outcome: { kind: 'superseded', why: 'the project changed' } };
    const r = await this.deps.client.sendExact(stepOf(rec.arrangementId, c, c.firstBaseSeq));
    if (r.ok && r.data) {
      const nextOp = c.lastOp + 1;
      const done = nextOp >= rec.totalOps;
      const next: BatchProgress = {
        ...rec,
        current: null,
        nextOp,
        chunkFirstBaseSeqs: [...rec.chunkFirstBaseSeqs, c.firstBaseSeq],
        done,
        finished: done ? withFinished(rec.finished, rec.cloudBatchId) : rec.finished,
        cursor: done ? Math.max(rec.cursor ?? -1, rec.cloudOrder) : rec.cursor,
        savedAt: this.now().toISOString(),
      };
      const ok = this.deps.store.replaceIf(rec.documentId, rec.arrangementId, (cur) => cur?.kind === 'batch' && cur.current?.batchId === c.batchId, next);
      if (!ok) return { kind: 'other', outcome: { kind: 'superseded', why: 'another applier replaced the record' } };
      return { kind: 'committed', record: next, replayed: r.replayed === true, applied: r.data.applied, seq: r.data.seq };
    }
    if (r.resolution === 'resync') {
      const why = `${r.errorCode ?? 'refused'}: ${r.error ?? ''}`.trim();
      return { kind: 'other', outcome: await this.resync(rec.documentId, rec.arrangementId, rec.cloudBatchId, why, rec.finished, rec.cursor) };
    }
    if (r.fate !== undefined || r.stillWorking === true || r.resend !== undefined || r.errorCode === undefined || r.retryable === true || isBusy(r.errorCode)) {
      this.log(`[CoreArrangement] remote chunk ${c.batchId} unresolved (${r.errorCode ?? 'no answer'}); it stays in flight`);
      return { kind: 'other', outcome: { kind: 'pending', chunk: c, error: r.error ?? 'no answer', ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}) } };
    }
    // A typed refusal of a request the core ran nothing for: it stays in flight (nothing is sent past it).
    return { kind: 'other', outcome: { kind: 'refused', error: r.error ?? 'refused', ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}) } };
  }

  /** Resynchronise by value: the cloud document, diffed against the core's, applied as ONE fresh remote batch. */
  private async resync(
    documentId: string,
    arrangementId: string,
    cloudBatchId: string | null,
    why: string,
    finished: readonly string[],
    cursor: number | null
  ): Promise<RemoteOutcome> {
    const due: ResyncDue = {
      v: INFLIGHT_RECORD_VERSION,
      kind: 'resyncDue',
      documentId,
      arrangementId,
      packagePath: this.deps.packagePath,
      why,
      cloudBatchId,
      finished: [...finished],
      cursor,
      savedAt: this.now().toISOString(),
    };
    if (!this.deps.fetchCloudDoc || !this.deps.sendResync) {
      this.deps.store.put(due);
      return { kind: 'resync_due', why };
    }
    let cloud: { doc: ArrangementDoc; cursor: number } | null;
    try {
      cloud = await this.deps.fetchCloudDoc();
    } catch (err) {
      this.deps.store.put(due);
      return { kind: 'resync_due', why: `${why}; the cloud document could not be read (${err instanceof Error ? err.message : String(err)})` };
    }
    if (!this.stillOpen()) return { kind: 'superseded', why: 'the project changed' };
    const cur = await this.deps.client.getDoc(arrangementId);
    if (!cloud || !cur.ok || !cur.data || !cur.data.doc) {
      this.deps.store.put(due);
      return { kind: 'resync_due', why: `${why}; ${!cloud ? 'the cloud has no document' : 'the arrangement could not be read'}` };
    }
    const ops = replaceDocOps(cur.data.doc, cloud.doc);
    let applied = 0;
    if (ops.length > 0) {
      if (!this.stillOpen()) return { kind: 'superseded', why: 'the project changed' };
      const r = await this.deps.sendResync(arrangementId, ops, RESYNC_LABEL);
      if (!r.ok) {
        this.deps.store.put(due);
        return { kind: 'resync_due', why: `${why}; the resync batch did not land (${r.errorCode ?? r.error ?? 'no answer'})` };
      }
      applied = r.applied;
    }
    // The cloud document holds this batch: a tombstone, so its re-delivery is never sent.
    this.deps.store.put({
      v: INFLIGHT_RECORD_VERSION,
      kind: 'batch',
      documentId,
      arrangementId,
      packagePath: this.deps.packagePath,
      cloudBatchId: cloudBatchId ?? 'resync',
      totalOps: 0,
      chunkCount: 0,
      nextOp: 0,
      current: null,
      chunkFirstBaseSeqs: [],
      done: true,
      finished: withFinished(finished, cloudBatchId),
      // r3 (R2-S2): every batch the fetched document holds is now applied: the cursor moves to its version.
      cloudOrder: cloud.cursor,
      cursor: Math.max(cursor ?? -1, cloud.cursor),
      savedAt: this.now().toISOString(),
    });
    this.deps.store.noteResyncedAfterLoss();
    this.log(`[CoreArrangement] resynchronised ${arrangementId} by value (${why}): ${applied} ops`);
    return { kind: 'resynced', why, applied };
  }
}
