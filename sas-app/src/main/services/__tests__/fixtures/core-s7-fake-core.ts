/**
 * S-502 (L5 S7): the S6 fake core plus the arrangement document wire as sas-engine-core `l2-package` 1c723cd serves
 * it (`crates/core/src/arr_ops.rs`, ADR 0008 R1/R2 and S-486 D12/D13), over one arrangement of the S3 fixture project:
 *   - `arrangement.getDoc {arrangementId}` → `{doc, seq, undoTop}`; an unknown id is `NOT_FOUND`;
 *   - `arrangement.applyOps {arrangementId, baseSeq, ops, source, label?, batchId?, firstBaseSeq?}` → `{seq, headSeq,
 *     applied, dropped, undoTop}`, applied with the contract's own `applyOps` over the core's catalog rule;
 *   - `arrangement.undo` (own edits only; `stepped`), `arrangement.undoRemoteBatch {seqs, only?}` (D13: one edit, the
 *     newest members first, `revertBound` gives `-32602 /seqs {limit, count, fits}`, `ALREADY_REVERTED`);
 *   - D12, in the core's order: the id's syntax; `firstBaseSeq > head` → `BATCH_ID_EXPIRED {reason: "aheadOfHead"}`;
 *     the record lookup (equal digest → the original reply + `replayed`, `currentHeadSeq`, `undoTop`; another →
 *     `BATCH_ID_REUSED {batchId, seq}`); the `baseSeq` CAS (`SEQ_MISMATCH {seq, reason: "arrangement"}`); the expiry
 *     (`firstBaseSeq + 1 < firstKeptSeq` → `BATCH_ID_EXPIRED {firstKeptSeq}`). The digest drops `batchId`, `baseSeq`
 *     and `actor` and keeps `firstBaseSeq` (defaulted from `baseSeq`).
 *   - knobs: `arrFailNext` answers the next step with a refusal (once); `arrCommitThenTimeout` commits the next step
 *     and answers `RPC_TIMEOUT` (a lost reply); `busyTimes` answers `ENGINE_BUSY_ARR_APPLY` that many times first.
 * Nothing opens a socket or touches the disk.
 */

import { createHash } from 'crypto';
import {
  applyOps,
  asArrangementId,
  seedOps,
  type ArrangementDoc,
  type Op,
} from '@signalsandsorcery/arranger-contract';
import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { ArrangementDocTransport } from '../../../../audio-engine/arrangement-doc-client';
import type {
  ArrangementApplyOpsParams,
  ArrangementDocReply,
  ArrangementMutationReply,
  ArrangementStepParams,
  ArrangementUndoRemoteParams,
  ArrangementUndoTop,
} from '../../../../audio-engine/arrangement-doc-rpc';
import { coreSceneCatalog } from '../../core-arrangement-doc';
import { parseCoreSnapshot } from '../../core-document';
import { snapshot } from './core-s3-transcripts';
import { FakeCoreS6 } from './core-s6-fake-core';

type Json = Record<string, unknown>;

export const ARRANGEMENT_ID = '55555555-5555-4555-8555-555555555555';
/** r2 (B1): a second `midi` bus in the verse (the real generator type; panels are told apart by ownership). */
export const BASS_BUS = '66666666-6666-4666-8666-666666666666';

interface Row {
  seq: number;
  source: 'edit' | 'seed' | 'remote' | 'undo';
  label: string | null;
  applied: Op[];
  inverse: Op[];
}

function fail(errorCode: string, error: string, details?: unknown): BridgeResult<never> {
  return { ok: false, errorCode, error, ...(details !== undefined ? { details } : {}) };
}

/** The core's canon is sorted keys; the fake's is too (key order of a re-send is free, D12). */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Json;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canon(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

function digest(method: string, params: Json): string {
  const p: Json = { ...params };
  delete p.batchId;
  delete p.baseSeq;
  delete p.actor;
  if (p.firstBaseSeq === undefined) p.firstBaseSeq = params.baseSeq;
  return canon({ method, params: p });
}

export class FakeCoreS7 extends FakeCoreS6 implements ArrangementDocTransport {
  arrDoc: ArrangementDoc | null;
  arrHead = 0;
  /** The kept log's first seq (D12 expiry). */
  firstKeptSeq = 1;
  readonly rows: Row[] = [];
  readonly undoStack: number[] = [];
  readonly redoStack: number[] = [];
  readonly batches = new Map<string, { req: string; reply: ArrangementMutationReply }>();
  readonly reverted = new Set<number>();
  readonly arrCalls: Array<{ method: string; params: Json }> = [];
  arrFailNext: { method: string; errorCode: string; error: string; details?: unknown } | null = null;
  arrCommitThenTimeout = false;
  busyTimes = 0;
  /** D13: a part may revert at most this many members (beyond: `-32602 {limit, count, fits}` over S \\ R). */
  revertBound = Infinity;
  /** D13: every revert keeps this many ops for later writes (`keptRemote`). */
  keptRemotePerRevert = 0;
  /** Runs before each mutating step's checks (another writer landing mid-call), while it returns true. */
  beforeStep: (() => boolean) | null = null;
  /** The next undoRemoteBatch call throws (the app quit between parts). */
  quitAtNextRevert = false;
  private idCounter = 0;

  constructor() {
    super();
    // r2 (B1): the real shapes: buses carry the manifest's generator type ('midi'), panels own tracks (`app.owner`).
    const verse = this.scene('11111111-1111-4111-8111-111111111111') as Json;
    const buses = verse.buses as Json[];
    buses[0].generatorType = 'midi';
    buses.push({ id: BASS_BUS, generatorType: 'midi', levelDb: -3, muted: true, soloed: false, chain: [] });
    for (const t of verse.tracks as Json[]) {
      if (t.name === 'Drums') t.meta = { 'app.owner': 'sas-drum' };
      if (t.name === 'Bass') {
        t.meta = { 'app.owner': 'sas-bass' };
        t.busId = BASS_BUS;
      }
      if (t.name === 'Synth Lead') {
        t.meta = { 'app.owner': 'sas-synth' };
        t.busId = BASS_BUS;
      }
      if (t.name === 'Synth Lead 2') {
        t.meta = { 'app.owner': 'sas-synth' };
        t.busId = '44444444-4444-4444-8444-444444444444';
      }
    }
    const catalog = this.catalog();
    const seeded = applyOps(null, seedOps(catalog, null, {
      arrangementId: asArrangementId(ARRANGEMENT_ID),
      projectId: String(this.project.id),
      name: 'Arrangement',
      newId: (): string => `00000000-0000-4000-8000-${String(++this.idCounter).padStart(12, '0')}`,
    }), { catalog });
    this.arrDoc = seeded.doc;
    this.arrHead = 1;
  }

  /** The core's catalog of the fake's project (the app's mirror of `catalog_of`, which a test pins separately). */
  catalog(): ReturnType<typeof coreSceneCatalog> {
    const doc = parseCoreSnapshot(snapshot({ seq: this.seq, project: this.project }), 0);
    if (!doc.ok) throw new Error(`${doc.path}: ${doc.why}`);
    return coreSceneCatalog(doc.value.project);
  }

  instanceIds(): string[] {
    return this.arrDoc ? Object.keys(this.arrDoc.instances).sort() : [];
  }

  private undoTop(): ArrangementUndoTop | null {
    const top = this.undoStack[this.undoStack.length - 1];
    if (top === undefined) return null;
    return { seq: top, label: this.rows.find((r) => r.seq === top)?.label ?? null };
  }

  private enter(method: string, params: Json): BridgeResult<never> | null {
    this.arrCalls.push({ method, params: JSON.parse(JSON.stringify(params)) as Json });
    if (this.beforeStep && method !== 'arrangement.getDoc' && !this.beforeStep()) this.beforeStep = null;
    if (params.arrangementId !== ARRANGEMENT_ID) return fail('NOT_FOUND', `no arrangement ${String(params.arrangementId)}`, { kind: 'arrangement', id: params.arrangementId });
    if (this.readOnly) return fail('READ_ONLY', 'read-only', { why: this.readOnly });
    if (this.busyTimes > 0 && method !== 'arrangement.getDoc') {
      this.busyTimes--;
      return fail('ENGINE_BUSY_ARR_APPLY', 'The arrangement apply queue is full; retry');
    }
    if (this.arrFailNext && this.arrFailNext.method === method) {
      const f = this.arrFailNext;
      this.arrFailNext = null;
      return fail(f.errorCode, f.error, f.details);
    }
    return null;
  }

  /** D12's order up to the CAS; null = run it. */
  private batchGate(method: string, params: Json): BridgeResult<ArrangementMutationReply> | null {
    const id = params.batchId;
    if (params.firstBaseSeq !== undefined && id === undefined) return fail('INVALID_PARAMS', 'Invalid params', { pointer: '/firstBaseSeq', why: 'only with batchId' });
    if (id !== undefined) {
      if (typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(id)) return fail('INVALID_PARAMS', 'Invalid params', { pointer: '/batchId', why: '1-64 bytes of [A-Za-z0-9._:-]' });
      if (method !== 'arrangement.applyOps' && params.baseSeq === undefined) return fail('INVALID_PARAMS', 'Invalid params', { pointer: '/baseSeq', why: 'required with batchId' });
      const first = typeof params.firstBaseSeq === 'number' ? params.firstBaseSeq : (params.baseSeq as number);
      if (first > this.arrHead) return fail('BATCH_ID_EXPIRED', 'expired', { reason: 'aheadOfHead', head: this.arrHead, batchId: id, retryable: false });
      const hit = this.batches.get(id);
      if (hit) {
        if (hit.req !== digest(method, params)) return fail('BATCH_ID_REUSED', 'reused', { batchId: id, seq: hit.reply.seq, retryable: false });
        return { ok: true, data: { ...hit.reply, replayed: true, currentHeadSeq: this.arrHead, undoTop: this.undoTop() } };
      }
    }
    if (typeof params.baseSeq === 'number' && params.baseSeq !== this.arrHead) {
      // The core's applyOps CAS names no reason; the steps' says "arrangement".
      return fail('SEQ_MISMATCH', 'seq mismatch', method === 'arrangement.applyOps' ? { seq: this.arrHead } : { seq: this.arrHead, reason: 'arrangement' });
    }
    if (id !== undefined) {
      const first = typeof params.firstBaseSeq === 'number' ? params.firstBaseSeq : (params.baseSeq as number);
      if (first + 1 < this.firstKeptSeq) return fail('BATCH_ID_EXPIRED', 'expired', { firstKeptSeq: this.firstKeptSeq, batchId: id, retryable: false });
    }
    return null;
  }

  private finish(method: string, params: Json, reply: ArrangementMutationReply): BridgeResult<ArrangementMutationReply> {
    if (typeof params.batchId === 'string' && reply.seq !== null) this.batches.set(params.batchId, { req: digest(method, params), reply: { ...reply } });
    if (this.arrCommitThenTimeout) {
      this.arrCommitThenTimeout = false;
      return fail('RPC_TIMEOUT', 'timed out');
    }
    return { ok: true, data: reply };
  }

  private commitOps(ops: readonly Op[], source: Row['source'], label: string | null, undoable: boolean): { seq: number | null; applied: Op[]; dropped: ArrangementMutationReply['dropped'] } {
    const r = applyOps(this.arrDoc, ops, { catalog: this.catalog() });
    if (r.applied.length === 0) return { seq: null, applied: [], dropped: r.dropped };
    this.arrDoc = r.doc;
    this.arrHead += 1;
    this.rows.push({ seq: this.arrHead, source, label, applied: r.applied, inverse: r.inverse });
    if (undoable && (source === 'edit' || source === 'seed')) this.undoStack.push(this.arrHead);
    return { seq: this.arrHead, applied: r.applied, dropped: r.dropped };
  }

  async arrangementGetDoc(arrangementId: string): Promise<BridgeResult<ArrangementDocReply>> {
    this.arrCalls.push({ method: 'arrangement.getDoc', params: { arrangementId } });
    if (arrangementId !== ARRANGEMENT_ID) return fail('NOT_FOUND', `no arrangement ${arrangementId}`, { kind: 'arrangement', id: arrangementId });
    return { ok: true, data: { doc: JSON.parse(JSON.stringify(this.arrDoc)) as ArrangementDoc, seq: this.arrHead, undoTop: this.undoTop() } };
  }

  async arrangementApplyOps(params: ArrangementApplyOpsParams): Promise<BridgeResult<ArrangementMutationReply>> {
    const p = params as unknown as Json;
    const m = 'arrangement.applyOps';
    const refused = this.enter(m, p) ?? this.batchGate(m, p);
    if (refused) return refused;
    const c = this.commitOps(params.ops, params.source, params.label ?? null, params.undoable !== false);
    return this.finish(m, p, { seq: c.seq, headSeq: this.arrHead, applied: c.applied, dropped: c.dropped, undoTop: this.undoTop() });
  }

  async arrangementUndo(params: ArrangementStepParams): Promise<BridgeResult<ArrangementMutationReply>> {
    const p = params as unknown as Json;
    const m = 'arrangement.undo';
    const refused = this.enter(m, p) ?? this.batchGate(m, p);
    if (refused) return refused;
    const top = this.undoStack.pop();
    if (top === undefined) return { ok: true, data: { seq: null, headSeq: this.arrHead, applied: [], dropped: [], keptRemote: 0, stepped: false, undoTop: null } };
    const row = this.rows.find((r) => r.seq === top) as Row;
    const c = this.commitOps(row.inverse, 'undo', row.label, false);
    if (c.seq !== null) this.redoStack.push(c.seq);
    return this.finish(m, p, { seq: c.seq, headSeq: this.arrHead, applied: c.applied, dropped: c.dropped, keptRemote: 0, stepped: true, undoTop: this.undoTop() });
  }

  async arrangementRedo(params: ArrangementStepParams): Promise<BridgeResult<ArrangementMutationReply>> {
    const p = params as unknown as Json;
    const m = 'arrangement.redo';
    const refused = this.enter(m, p) ?? this.batchGate(m, p);
    if (refused) return refused;
    const top = this.redoStack.pop();
    if (top === undefined) return { ok: true, data: { seq: null, headSeq: this.arrHead, applied: [], dropped: [], keptRemote: 0, stepped: false, undoTop: this.undoTop() } };
    const row = this.rows.find((r) => r.seq === top) as Row;
    const c = this.commitOps(row.inverse, 'edit', row.label, true);
    return this.finish(m, p, { seq: c.seq, headSeq: this.arrHead, applied: c.applied, dropped: c.dropped, keptRemote: 0, stepped: true, undoTop: this.undoTop() });
  }

  async arrangementUndoRemoteBatch(params: ArrangementUndoRemoteParams): Promise<BridgeResult<ArrangementMutationReply>> {
    const p = params as unknown as Json;
    const m = 'arrangement.undoRemoteBatch';
    const refused = this.enter(m, p) ?? this.batchGate(m, p);
    if (refused) return refused;
    if (this.quitAtNextRevert) {
      this.quitAtNextRevert = false;
      throw new Error('the app quit');
    }
    // `{seq}` or neither: today's single-row form (the latest remote row when no seq is named).
    const latest = [...this.rows].reverse().find((r) => r.source === 'remote')?.seq;
    const set = params.seqs ?? (params.seq !== undefined ? [params.seq] : latest !== undefined ? [latest] : []);
    if (set.length === 0) return { ok: true, data: { seq: null, headSeq: this.arrHead, applied: [], dropped: [], keptRemote: 0, stepped: false, undoTop: this.undoTop() } };
    for (const s of set) {
      if (!this.rows.some((r) => r.seq === s && r.source === 'remote')) return fail('NOT_FOUND', 'not a remote row', { kind: 'remoteRow', seq: s });
    }
    // history.rs set_plan: rest = S \ R newest first; P = only, else rest; P ∩ R (or P empty: all of S) is ALREADY_REVERTED.
    const rest = set.filter((s) => !this.reverted.has(s)).sort((a, b) => b - a);
    const part = [...(params.only ?? rest)].sort((a, b) => b - a);
    const done = part.length === 0 ? [...set] : part.filter((s) => this.reverted.has(s));
    if (done.length > 0) return fail('ALREADY_REVERTED', 'already reverted', { seqs: [...done].sort((a, b) => a - b), retryable: false });
    if (rest.slice(0, part.length).join() !== part.join()) return fail('INVALID_PARAMS', 'Invalid params', { pointer: '/only', why: 'revert the newest members first' });
    if (part.length > 1 && part.length > this.revertBound) {
      const fits = Math.max(1, Math.min(this.revertBound, rest.length));
      return fail('INVALID_PARAMS', 'Invalid params: /seqs: too many ops to revert in one part', { pointer: '/seqs', why: 'too many ops to revert in one part', limit: this.revertBound, count: part.length, fits });
    }
    const ops = [...part].sort((a, b) => b - a).flatMap((s) => (this.rows.find((r) => r.seq === s) as Row).inverse);
    const label = this.rows.find((r) => r.seq === Math.max(...part))?.label ?? 'changes from another device';
    const c = this.commitOps(ops, 'edit', `Undo ${label}`, true);
    for (const s of part) this.reverted.add(s);
    return this.finish(m, p, { seq: c.seq, headSeq: this.arrHead, applied: c.applied, dropped: c.dropped, keptRemote: this.keptRemotePerRevert, stepped: true, undoTop: this.undoTop() });
  }

  /** Another device's edit landing outside the app (a foreign writer moving the head). */
  foreignEdit(ops: readonly Op[]): void {
    this.commitOps(ops, 'edit', 'Foreign', true);
  }
}

/** A label op on the n-th instance (sorted by id) of the fake's arrangement. */
export function labelOp(fake: FakeCoreS7, n: number, label: string): Op {
  return { op: 'set_instance_label', instanceId: fake.instanceIds()[n] as never, label };
}

/** The core's `dir_of(id)` (package.rs): the id itself for `^[a-z0-9_-]{1,64}$`, else `h.<32 hex>`. */
export function dirOf(id: string): string {
  if (/^[a-z0-9_-]{1,64}$/.test(id)) return id;
  return `h.${createHash('sha256').update(id).digest('hex').slice(0, 32)}`;
}

/** The manifest of a package holding these arrangements: `arrangements` maps DIRECTORY -> id (manifest.rs). */
export function manifestWith(ids: readonly string[]): string {
  return JSON.stringify({ schema: 'sas-project/1', formatVersion: 8, arrangements: Object.fromEntries(ids.map((id) => [dirOf(id), id])), files: {}, logs: {} });
}

/** S-516 (KI-7, core parity-1 acc3950): `project.snapshot.arrangements` listing these arrangements. */
export function listingWith(ids: readonly string[]): Array<{ id: string; name: string; headSeq: number; readOnly: string | null; addedSeq: number }> {
  return ids.map((id) => ({ id, name: 'Arrangement', headSeq: 0, readOnly: null, addedSeq: 0 }));
}
