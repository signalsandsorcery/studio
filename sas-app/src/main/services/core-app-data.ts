import { beginCoreMutation, assertCoreMutationContinuation, CoreMutationUncertainError } from './core-mutation-evidence';
/**
 * S-496 (L5 slice S6, doc 12 §2.3 C-8 rows, §8, §8.1; ADR 0006 D27, D28, D30): the engine core's app-data methods
 * beyond plain intents, as the app calls them: entity data reads, the project journal (`notes.md`), arrangement-scope
 * panel data (the song lyrics), `project.resolveIdentity`, and side-write durability.
 *
 * Wire facts (the core data, side-object and control handlers):
 *   - `entity.getData {target, keys}` -> `{values: {key: value | null}, refs: {key: ref | null}, pending?: [key],
 *     missing?: [key]}`: the latest ACCEPTED value of each key (pending puts included: read-your-writes).
 *   - `journal.get {}` -> `{body, sha}` (`{body: "", sha: null}` with no `notes.md`); `journal.put {body, ifSha?}`.
 *     `ifSha` (`side.rs` `if_sha`): absent = no check; `null` = the path must not exist (a create); a sha = CAS. The
 *     app sends `ifSha` whenever the caller gave one, `null` included (rework S1: a create is never unchecked).
 *   - `pluginData.get {pluginId, scope: "arrangement", scopeId, keys}` -> `{values: {key: {value, sha} | null}}`;
 *     `pluginData.put {pluginId, scope: "arrangement", scopeId, key, value | delete: true, ifSha?}`.
 *   - Side writes (§8.1) are answered at ACCEPTANCE: `{sha, committed: false}` (`staged: true` too inside a render
 *     window). They are durable only after `event.sideFileChanged {path, sha, committed: true, generation}`, once per
 *     path per commit, after `event.projectCommitted`; puts before one commit coalesce (only the last one's sha is
 *     announced). A failed commit announces `{path, sha, committed: false, failed: true}` for each side write it lost.
 *     `SIDE_CONFLICT {sha}` on a stale `ifSha`; `ENGINE_BUSY {retryable}` during a save-as; `ENGINE_BUSY {why:
 *     "closing"}` at the close barrier (-> `PROJECT_CLOSING`, core-intents.ts).
 *   - `project.resolveIdentity {keep}` -> `{success, projectId, identity}`.
 *   - S-527 (core `s506-aclip` 02cc131, S-520; D-400): `project.emptyTrash {confirm: true}` -> `{success, files,
 *     bytes}`, the params EXACTLY that (no actor: the core refuses any other field as INVALID_PARAMS). Refused:
 *     NO_PROJECT, READ_ONLY, ENGINE_BUSY `{why: "closing"}`, TRASH_NOT_EMPTIED `{why}`. Sent only on the user's
 *     explicit confirm (core-project-session.ts `emptyCoreProjectTrash`).
 *   - S-655 (`data.rs` `data_put` / `data_get`, ADR 0006 D27 / D30): `data.put {value}` -> `{ref, blobs, ids, warnings}`
 *     (a content-addressed value in the package's `data/` store, at most 1 MiB; a dedup put returns the same ref and
 *     touches its mtime); `data.get {refs}` (at most 1024) -> `{values: {ref: value}, missing: [ref]}` (a ref that did
 *     not fit the 6 MiB reply, or that the package does not hold, is `missing`). core-data-blobs.ts uses them to keep a
 *     large base64 field of an entity data value in its own blob.
 *   - Goals (`goals.append/get/info/compact`) hold the package ledger (D35); the app folds it in private memory.
 *
 * The close barrier: every write here refuses up front once S2 starts a close (`readOnlyRefusal`), and every pending
 * durability wait is answered `abandoned` when the project closes.
 */

import { assertCoreOperationCurrent } from './core-operation-guard';
import { createHash } from 'crypto';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { coreWriteFailure, readOnlyRefusal, refuse, type CoreWriteResult } from './core-intents';
import { parseSetAsideList, parseSetAsideRestore } from './core-set-aside';
import type { SetAsideList, SetAsideRestored } from '../../shared/types/set-aside';
import { parseCoreIdentity, type CoreIdentity } from './core-identity';

/** The core-only app-data methods the engine client forwards (engine-mixins/scene-project-midi.ts allow-lists them). */
export const CORE_APP_DATA_METHODS = [
  'entity.getData',
  'journal.get',
  'journal.put',
  'pluginData.get',
  'pluginData.put',
  'project.resolveIdentity',
  'project.emptyTrash',
  'project.setAside.list',
  'project.setAside.restore',
  'data.put',
  'data.get',
  // S-652: the goal ledger's methods (sent by main/services/goals/core-goal-ledger.ts through the same forwarder).
  'goals.append',
  'goals.get',
  'goals.info',
  'goals.compact',
  // S-731: the song's action log (sent by main/services/core-intent-sink.ts through the same forwarder; uncatalogued,
  // listed by `system.methods`).
  'actions.append',
  'actions.get',
  'actions.info',
  'actions.compact',
] as const;
export type CoreAppDataMethod = (typeof CORE_APP_DATA_METHODS)[number];

export interface CoreAppDataEngine {
  coreAppDataCall(method: CoreAppDataMethod, params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
}

export type DataTargetKind = 'project' | 'scene' | 'track';

export interface DataTarget {
  kind: DataTargetKind;
  id?: string;
}

export interface EntityDataRead {
  values: Record<string, unknown>;
  refs: Record<string, string | null>;
  pending: string[];
  missing: string[];
}

export interface SideWriteReply {
  sha: string | null;
  /** Always false at acceptance; durability comes as `sideFileChanged`. */
  committed: boolean;
  staged: boolean;
}

export interface JournalRead {
  body: string;
  sha: string | null;
}

export interface ResolveIdentityReply {
  projectId: string;
  identity: CoreIdentity | null;
}

/** The journal's path in the package (`side.rs` `JOURNAL`). */
export const JOURNAL_PATH = 'notes.md';
/** A side value's (or the journal's) most bytes (`side.rs` `VALUE_BYTES`). */
export const SIDE_VALUE_MAX_BYTES = 1 << 20;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function shape<T>(method: string, why: string): CoreWriteResult<T> {
  return { ok: false, errorCode: 'REPLY_SHAPE', error: `${method}: the core's reply has an unexpected shape (${why})`, retryable: false };
}

function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === 'string') : [];
}

function targetParam(t: DataTarget): Record<string, unknown> {
  return t.kind === 'project' ? { kind: 'project' } : { kind: t.kind, id: t.id };
}

export function parseEntityDataRead(r: BridgeResult<unknown>): CoreWriteResult<EntityDataRead> {
  const m = 'entity.getData';
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || !isRecord(d.values)) return shape(m, 'values');
  const refs: Record<string, string | null> = {};
  if (d.refs !== undefined && d.refs !== null) {
    if (!isRecord(d.refs)) return shape(m, 'refs');
    for (const [k, v] of Object.entries(d.refs)) refs[k] = typeof v === 'string' ? v : null;
  }
  return { ok: true, data: { values: { ...d.values }, refs, pending: strList(d.pending), missing: strList(d.missing) } };
}

export function parseSideWriteReply(method: string, r: BridgeResult<unknown>): CoreWriteResult<SideWriteReply> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shape(method, 'not an object');
  if (d.sha !== null && typeof d.sha !== 'string') return shape(method, 'sha');
  return { ok: true, data: { sha: d.sha, committed: d.committed === true, staged: d.staged === true } };
}

export function parseJournalRead(r: BridgeResult<unknown>): CoreWriteResult<JournalRead> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || typeof d.body !== 'string') return shape('journal.get', 'body');
  if (d.sha !== null && typeof d.sha !== 'string') return shape('journal.get', 'sha');
  return { ok: true, data: { body: d.body, sha: d.sha } };
}

export function parsePluginDataRead(r: BridgeResult<unknown>): CoreWriteResult<Record<string, { value: unknown; sha: string } | null>> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || !isRecord(d.values)) return shape('pluginData.get', 'values');
  const out: Record<string, { value: unknown; sha: string } | null> = {};
  for (const [k, v] of Object.entries(d.values)) {
    if (v === null) out[k] = null;
    else if (isRecord(v) && typeof v.sha === 'string') out[k] = { value: v.value, sha: v.sha };
    else return shape('pluginData.get', `values.${k}`);
  }
  return { ok: true, data: out };
}

export function parseResolveIdentityReply(r: BridgeResult<unknown>): CoreWriteResult<ResolveIdentityReply> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || typeof d.projectId !== 'string' || d.projectId === '') return shape('project.resolveIdentity', 'projectId');
  return { ok: true, data: { projectId: d.projectId, identity: parseCoreIdentity(d.identity) } };
}

/** S-655: `data.put`'s reply (the fields core-data-blobs.ts uses). */
export interface DataPutReply {
  ref: string;
  blobs: string[];
}

/** S-655: `data.get`'s reply: values by ref, and the refs that did not come. */
export interface DataGetReply {
  values: Record<string, unknown>;
  missing: string[];
}

/** D27: a data ref is `data/<sha256>.json`. */
export const DATA_REF = /^data\/[0-9a-f]{64}\.json$/;
/** D30: `data.get`'s most refs. */
export const DATA_GET_REFS_MAX = 1024;

export function parseDataPutReply(r: BridgeResult<unknown>): CoreWriteResult<DataPutReply> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || typeof d.ref !== 'string' || !DATA_REF.test(d.ref)) return shape('data.put', 'ref');
  return { ok: true, data: { ref: d.ref, blobs: strList(d.blobs) } };
}

export function parseDataGetReply(r: BridgeResult<unknown>): CoreWriteResult<DataGetReply> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || !isRecord(d.values)) return shape('data.get', 'values');
  return { ok: true, data: { values: { ...d.values }, missing: strList(d.missing) } };
}

export interface EmptyTrashReply {
  files: number;
  bytes: number;
}

export function parseEmptyTrashReply(r: BridgeResult<unknown>): CoreWriteResult<EmptyTrashReply> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || d.success !== true) return shape('project.emptyTrash', 'success');
  if (typeof d.files !== 'number' || !Number.isFinite(d.files) || d.files < 0) return shape('project.emptyTrash', 'files');
  if (typeof d.bytes !== 'number' || !Number.isFinite(d.bytes) || d.bytes < 0) return shape('project.emptyTrash', 'bytes');
  return { ok: true, data: { files: d.files, bytes: d.bytes } };
}

export interface CoreAppDataClient {
  getEntityData(target: DataTarget, keys: readonly string[]): Promise<CoreWriteResult<EntityDataRead>>;
  journalGet(): Promise<CoreWriteResult<JournalRead>>;
  journalPut(body: string, opts: { actor: string; ifSha?: string | null }): Promise<CoreWriteResult<SideWriteReply>>;
  pluginDataGet(pluginId: string, scopeId: string, keys: readonly string[]): Promise<CoreWriteResult<Record<string, { value: unknown; sha: string } | null>>>;
  pluginDataPut(
    pluginId: string,
    scopeId: string,
    key: string,
    value: unknown,
    opts: { actor: string; ifSha?: string | null; delete?: boolean }
  ): Promise<CoreWriteResult<SideWriteReply>>;
  resolveIdentity(keep: boolean, opts: { actor: string }): Promise<CoreWriteResult<ResolveIdentityReply>>;
  /** S-527: deletes the package's whole trash; call it only after the user confirmed (D-400). */
  emptyTrash(): Promise<CoreWriteResult<EmptyTrashReply>>;
  /** The edits that an open set aside, and which of them can come back now. */
  setAsideList(): Promise<CoreWriteResult<SetAsideList>>;
  /** Run these edits again as one new step. Sent by core-write-context.ts `bringBackSetAside`, which knows the lane and the Undo. */
  setAsideRestore(saved: string, seqs: readonly number[], opts: { actor: string }): Promise<CoreWriteResult<SetAsideRestored & { seq: number | null; openEpoch?: string }>>;
  /** S-655: put one value in the package's `data/` store (`data.put`); its ref keeps it alive once a value names it. */
  dataPut(value: unknown): Promise<CoreWriteResult<DataPutReply>>;
  /** S-655: read values by ref (`data.get`, at most {@link DATA_GET_REFS_MAX}). */
  dataGet(refs: readonly string[]): Promise<CoreWriteResult<DataGetReply>>;
}

export function makeCoreAppDataClient(getEngine: () => Promise<CoreAppDataEngine>): CoreAppDataClient {
  const call = async <T>(method: CoreAppDataMethod, params: Record<string, unknown>, parse: (r: BridgeResult<unknown>) => CoreWriteResult<T>): Promise<CoreWriteResult<T>> => {
    try {
      const engine = await getEngine();
      assertCoreOperationCurrent();
      const received = method === 'data.put' || method === 'project.setAside.restore' ? beginCoreMutation(method, params) : undefined;
      const reply = parse(await engine.coreAppDataCall(method, params));
      received?.(reply);
      assertCoreMutationContinuation();
      return reply;
    } catch (err: unknown) {
      return { ok: false, errorCode: err instanceof CoreMutationUncertainError ? 'UNCERTAIN' : 'ENGINE_ERROR', error: err instanceof Error ? err.message : String(err), retryable: false };
    }
  };
  return {
    getEntityData: (target, keys) => call('entity.getData', { target: targetParam(target), keys: [...keys] }, parseEntityDataRead),
    journalGet: () => call('journal.get', {}, parseJournalRead),
    async journalPut(body, opts): Promise<CoreWriteResult<SideWriteReply>> {
      const ro = readOnlyRefusal<SideWriteReply>();
      if (ro) return ro;
      if (Buffer.byteLength(body, 'utf8') > SIDE_VALUE_MAX_BYTES) return refuse('MODEL_LIMIT_EXCEEDED', 'the journal holds at most 1 MiB', { kind: 'side' });
      return call('journal.put', { body, actor: opts.actor, ...(opts.ifSha !== undefined ? { ifSha: opts.ifSha } : {}) }, (r) => parseSideWriteReply('journal.put', r));
    },
    pluginDataGet: (pluginId, scopeId, keys) => call('pluginData.get', { pluginId, scope: 'arrangement', scopeId, keys: [...keys] }, parsePluginDataRead),
    async pluginDataPut(pluginId, scopeId, key, value, opts): Promise<CoreWriteResult<SideWriteReply>> {
      const ro = readOnlyRefusal<SideWriteReply>();
      if (ro) return ro;
      if (!opts.delete && (value === null || value === undefined)) return refuse('INVALID_PARAMS', 'a side value is never null: delete the key instead');
      const params: Record<string, unknown> = { pluginId, scope: 'arrangement', scopeId, key, actor: opts.actor, ...(opts.ifSha !== undefined ? { ifSha: opts.ifSha } : {}) };
      if (opts.delete) params.delete = true;
      else params.value = value;
      return call('pluginData.put', params, (r) => parseSideWriteReply('pluginData.put', r));
    },
    async resolveIdentity(keep, opts): Promise<CoreWriteResult<ResolveIdentityReply>> {
      return call('project.resolveIdentity', { keep, actor: opts.actor }, parseResolveIdentityReply);
    },
    async emptyTrash(): Promise<CoreWriteResult<EmptyTrashReply>> {
      const ro = readOnlyRefusal<EmptyTrashReply>();
      if (ro) return ro;
      return call('project.emptyTrash', { confirm: true }, parseEmptyTrashReply);
    },
    setAsideList: () => call('project.setAside.list', {}, parseSetAsideList),
    async setAsideRestore(saved, seqs, opts) {
      const ro = readOnlyRefusal<SetAsideRestored & { seq: number | null }>();
      if (ro) return ro;
      return call('project.setAside.restore', { saved, seqs: [...seqs], actor: opts.actor }, parseSetAsideRestore);
    },
    async dataPut(value): Promise<CoreWriteResult<DataPutReply>> {
      const ro = readOnlyRefusal<DataPutReply>();
      if (ro) return ro;
      if (value === null || value === undefined) return refuse('INVALID_PARAMS', 'null is not a data value');
      return call('data.put', { value }, parseDataPutReply);
    },
    async dataGet(refs): Promise<CoreWriteResult<DataGetReply>> {
      if (refs.length > DATA_GET_REFS_MAX) return refuse('INVALID_PARAMS', `data.get reads at most ${DATA_GET_REFS_MAX} refs`);
      const bad = refs.find((r) => !DATA_REF.test(r));
      if (bad !== undefined) return refuse('INVALID_PARAMS', `${bad} is not a data ref (data/<sha256>.json)`);
      return call('data.get', { refs: [...refs] }, parseDataGetReply);
    },
  };
}

let clientOverride: CoreAppDataClient | null = null;

/** The app's client over the shared engine (lazily imported: this module stays out of the engine's load graph). */
export function coreAppDataClient(): CoreAppDataClient {
  if (clientOverride) return clientOverride;
  return makeCoreAppDataClient(async (): Promise<CoreAppDataEngine> => {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    return getSharedEngine();
  });
}

/** Test seam. */
export function _setCoreAppDataClientForTests(client: CoreAppDataClient | null): void {
  clientOverride = client;
}

// ---------------------------------------------------------------------------------------------------------------
// Side-write durability (§8.1): a side write is durable only after `event.sideFileChanged {committed: true}`
// ---------------------------------------------------------------------------------------------------------------

/** How a side write ended: committed; superseded by a later write to the same file that committed (or failed); lost. */
export type SideWriteFate = 'committed' | 'superseded' | 'failed' | 'abandoned' | 'timeout';

/**
 * The core's directory name of one side-path component (`side.rs` `side_dir` over `sas_package::dir_of`): the string
 * itself when it is `[a-z0-9_-]{1,64}` and not a Windows reserved device name, else `h.` + the first 32 hex digits
 * of its sha256.
 */
export function sideDir(s: string): string {
  const plain = s.length >= 1 && s.length <= 64 && /^[a-z0-9_-]+$/.test(s);
  const reserved = /^(con|prn|aux|nul)$/.test(s) || /^(com|lpt)[1-9]$/.test(s);
  return plain && !reserved ? s : `h.${createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 32)}`;
}

/** The package path of an arrangement-scope value (`side.rs` `plugin_data_path`). */
export function pluginDataPath(pluginId: string, scopeId: string, key: string): string {
  return `plugin-data/${sideDir(pluginId)}/arrangement/${sideDir(scopeId)}/${sideDir(key)}.json`;
}

interface PendingSide {
  path: string;
  /** null for a delete. */
  sha: string | null;
  order: number;
  settle: (fate: SideWriteFate) => void;
  done: boolean;
}

/**
 * Tracks the side writes the app sent until the core says they are durable (rework S3). Keyed by the PACKAGE PATH
 * (`notes.md`, or {@link pluginDataPath}): the core's `sideFileChanged {path, sha, committed}` names the path and the
 * LAST bytes a commit carried (puts before one commit coalesce). So an event settles every pending write of that path
 * up to the newest one with the announced sha (A -> B -> A: the third), or every one when the sha is null (a delete
 * was last): the last of them is `committed` (or `failed`), the earlier ones `superseded`.
 */
export class SideWriteTracker {
  private pending: PendingSide[] = [];
  private order = 0;

  /** Start tracking a write the core accepted (`sha` null: a delete); the promise settles once (never rejects). */
  track(path: string, sha: string | null): Promise<SideWriteFate> {
    return new Promise<SideWriteFate>((resolve) => {
      const p: PendingSide = {
        path,
        sha,
        order: this.order++,
        done: false,
        settle: (fate: SideWriteFate): void => {
          if (p.done) return;
          p.done = true;
          resolve(fate);
        },
      };
      this.pending.push(p);
    });
  }

  /** `event.sideFileChanged {path, sha, committed, failed?}`. */
  onSideFileChanged(params: Record<string, unknown>): void {
    if (typeof params.path !== 'string') return;
    const path = params.path;
    const sha = typeof params.sha === 'string' ? params.sha : null;
    const ofPath = this.pending.filter((p) => p.path === path && !p.done);
    // The newest pending write of this path whose bytes the commit carried.
    let last: PendingSide | undefined;
    for (const p of ofPath) if (p.sha === sha && (!last || p.order > last.order)) last = p;
    if (!last) return; // nothing of ours (another client's write, or one already settled)
    const failed = params.failed === true || params.committed !== true;
    for (const p of ofPath) {
      if (p.order > last.order) continue; // written after the announced bytes: a later commit says
      p.settle(p === last ? (failed ? 'failed' : 'committed') : failed ? 'failed' : 'superseded');
    }
    this.pending = this.pending.filter((p) => !p.done);
  }

  /** The project closed or switched: whatever has not been announced is abandoned (the caller reports it). */
  abandonAll(): number {
    const n = this.pending.length;
    for (const p of this.pending) p.settle('abandoned');
    this.pending = [];
    return n;
  }

  size(): number {
    return this.pending.length;
  }
}

const tracker = new SideWriteTracker();

export function sideWriteTracker(): SideWriteTracker {
  return tracker;
}

/** Every core event reaches here from the session (core-project-session.ts `attachEvents`). */
export function coreAppDataOnEvent(eventName: string, params: Record<string, unknown>): void {
  if (eventName === 'sideFileChanged') tracker.onSideFileChanged(params);
}

/** What holds app-side data writes that have not reached the core yet (the panel-data writer). */
export interface CoreAppDataCloseHook {
  /** Send everything still waiting now (ignoring the per-key interval) and resolve when answered. */
  flush(): Promise<void>;
  /** Send now what waits only for its turn, and resolve when it is answered. */
  sendWaiting?(): Promise<void>;
  /** Drop everything still waiting (never sent into the next project). */
  reset(): void;
}

const closeHooks = new Set<CoreAppDataCloseHook>();

export function addCoreAppDataCloseHook(hook: CoreAppDataCloseHook): () => void {
  closeHooks.add(hook);
  return (): void => {
    closeHooks.delete(hook);
  };
}

/** Before a tool answers: what its panel still holds is in the history, so that the next edit comes after it. Bounded. */
export async function coreAppDataSendWaiting(boundMs: number = 1_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all([...closeHooks].map((h) => h.sendWaiting?.())),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, boundMs); }),
  ]).finally(() => clearTimeout(timer));
}

/** How long a close waits for queued panel-data writes to be sent before it starts (§8.1: none is sent after). */
export const CORE_DATA_FLUSH_BOUND_MS = 1_000;

/**
 * Before the session starts a close (doc 12 §8.1: no panel data write is sent after a close starts): send what the
 * host still holds, bounded. Nothing to wait for when no writer holds anything.
 */
export function coreAppDataBeforeClose(boundMs: number = CORE_DATA_FLUSH_BOUND_MS): Promise<void> | null {
  if (closeHooks.size === 0) return null; // nothing registered: the close starts in the same tick, as before S6
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    Promise.all([...closeHooks].map((h) => h.flush().catch(() => undefined))).then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, boundMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/** The project closed (session `closeNow`): no durability is waited for past it, and nothing queued is sent. */
export function coreAppDataOnClose(): void {
  tracker.abandonAll();
  for (const h of closeHooks) h.reset();
}

/** Wait (bounded) for a tracked write; `timeout` when the core did not say within `ms`. */
export async function awaitDurable(fate: Promise<SideWriteFate>, ms: number): Promise<SideWriteFate> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([fate, new Promise<SideWriteFate>((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The user-facing words for a side write's fate (null: nothing to say). */
export function sideFateNote(fate: SideWriteFate): string | null {
  switch (fate) {
    case 'committed':
    case 'superseded':
      return null;
    case 'timeout':
      return 'Accepted; it is saved with the next autosave (within a few seconds).';
    case 'failed':
      return 'The project could not save this change: it is lost if the project closes now. Check the disk, then write it again.';
    case 'abandoned':
      return 'The project closed before this change was confirmed saved; reopen the project to check it.';
    default:
      return null;
  }
}
