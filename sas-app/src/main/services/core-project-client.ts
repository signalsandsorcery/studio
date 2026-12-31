import { beginCoreMutation, assertCoreMutationContinuation } from './core-mutation-evidence';
import { lostFilesOf, type LostFile } from './lost-files';
import { assertCoreOperationCurrent } from './core-operation-guard';
/**
 * S-483 (L5 slice S2, doc 12 §2.2): the engine core's package lifecycle as the app sees it.
 *
 * `CoreProjectClient` is the seam the core project session drives (so its tests run over a recorded transcript or a
 * fake socket, never a real engine). `engineCoreProjectClient()` implements it over the shared engine client's
 * core-only methods (`engine-mixins/scene-project-midi.ts`, `coreProject*`). Every reply is shape-checked here: a
 * reply the app cannot read is `REPLY_SHAPE`, never an unchecked cast.
 *
 * Wire facts (the core, `crates/core/src/control.rs` on `s479-c8a`):
 *   - `project.open {path}` and `project.new {name, path}` answer `{success, path, seq, committed: {generation,
 *     lastSeq}, replayed, mode, stale, notices}`; `mode` is `readWrite | recovery | reader | readOnly`.
 *   - `project.save {}` answers `{success: true, ...timings}`, or `{success: false, errorCode}` as a RESULT
 *     (`SAVE_NOTHING_TO_SAVE` = success; `SAVE_WRITE_FAILED {why}` on a read-only document).
 *   - `project.saveAs {path}` answers `{success, path, projectId, committed, fallback}`.
 *   - `project.close {}` answers `{success: true}`; it always commits first. S-614 (S-588 S8): when the close's commit
 *     did not land, `saved: false` with `refused: {code, path, why, generation}` + `unsavedCount`, or `failed: why`.
 *   - `project.snapshot` answers `{seq, committed, mode, readOnly: string|null, undo, session, stale, schedule,
 *     project: {id, name, tempo, ...}}`.
 *   - events `event.projectNotice {kind, ...}` and `event.projectCommitted {generation, lastSeq}`.
 *
 * S-496 (D32, S-488 on `l2-package` f6ee007): `project.new`, `open`, `saveAs` and `snapshot` also carry
 * `identity: {state, copiedFrom, why?, retryable?, otherPath?, errno?}` (core-identity.ts). It is kept only when the
 * reply has it (a core before D32 sends none). The cloud documentId is `project.id` (D-350): the earlier
 * `project.documentId` read (the superseded D-347 core ask) is gone.
 *
 * S-485 (S3) adds the full snapshot (`snapshot`: the head plus the raw result, which `CoreDocumentStore` parses) and
 * `project.clips {clipIds}` (`clips`). Both are optional on the interface so a client that only drives the lifecycle
 * (a lifecycle test's fake) still type-checks; the session falls back to `snapshotHead` without them.
 */

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { CoreDocumentMode, CoreProjectNotice } from './core-project-state';
import { parseCoreIdentity, type CoreIdentity } from './core-identity';

export type CoreCallResult<T> =
  | { ok: true; data: T }
  | { ok: false; errorCode: string; error: string; details?: unknown };

export interface CoreCommitted {
  generation: number;
  lastSeq: number;
}

export interface CoreOpenReply {
  path: string;
  seq: number;
  committed: CoreCommitted;
  replayed: number;
  mode: CoreDocumentMode;
  notices: CoreProjectNotice[];
  /** S-496: present only when the core sent one. */
  identity?: CoreIdentity | null;
  /** S-504 (D31 B2): this open's epoch (16 hex), present only when the core sent one. */
  openEpoch?: string;
}

export interface CoreSnapshotHead {
  /** S-823: present even for an empty set; absence means a legacy peer. */
  clipsUnheard?: readonly Record<string, unknown>[];
  seq: number;
  committed: CoreCommitted;
  mode: CoreDocumentMode;
  /** The core's read-only reason, or null when writable. */
  readOnly: string | null;
  /** `project.json`'s `id`: the cloud documentId too (D-350). */
  project: { id: string; name: string; tempo: number | null };
  /** S-496: present only when the core sent one. */
  identity?: CoreIdentity | null;
  /** S-504 (D31 B2): the open the snapshot's seq belongs to, present only when the core sent one. */
  openEpoch?: string;
  /**
   * S-614 (S-588 S2, Q3): the commit refusal in force (`refused: {code, path, why, generation}`), present only while
   * the core refuses commits; a reconnecting app restores the banner from it (the notice is one-shot).
   */
  refused?: CoreRefusal;
}

/** S-614: the core's refusal of a commit (ADR 0002 A10 `RefusalCode`, UPPER_SNAKE). */
export interface CoreRefusal {
  code: string;
  path: string;
  why: string;
  generation: number | null;
}

/** S-614 (S-588 S8): `project.close`'s reply: `{success: true, saved: false, refused, unsavedCount}` or `{..., failed}`. */
export interface CoreCloseReply {
  /** Raw close evidence was lost during compatibility parsing. Never authorize a relaunch on it. */
  incompleteReceipt?: true;
  /** False when the close's commit did not land; null when the core said nothing (a core before S-588). */
  saved: boolean | null;
  refused: boolean;
  code: string | null;
  /** The refusal's package-relative path ('' or null when it names none). */
  path: string | null;
  unsavedCount: number | null;
  failed: string | null;
  /** #233 item 10: the save point's warnings (present only when the core sent any). */
  warnings?: CoreSaveWarning[];
}

/**
 * #233 item 10: a save point's warning, as the core sent it (`{code, retryable, slotId, message}`; D-499: passed
 * through unchanged to API and MCP callers). `SAVE_EDITS_PENDING`: a plugin slot's latest parameter edits are not in
 * the saved state (kept in memory; play the scene or save again).
 */
export interface CoreSaveWarning {
  code: string;
  message?: string;
  slotId?: string;
  retryable?: boolean;
  [key: string]: unknown;
}

export const SAVE_EDITS_PENDING = 'SAVE_EDITS_PENDING';

/** #233 item 10: the reply's `warnings`, each a record with a code (anything else dropped), else nothing. */
export function saveWarningsOf(d: Record<string, unknown>): { warnings?: CoreSaveWarning[] } {
  if (!Array.isArray(d.warnings)) return {};
  const warnings = d.warnings.filter((w): w is CoreSaveWarning => isRecord(w) && typeof w.code === 'string' && w.code !== '');
  return warnings.length > 0 ? { warnings } : {};
}

export interface CoreSaveReply {
  /** True when the core had nothing to commit (`SAVE_NOTHING_TO_SAVE`). */
  nothingToSave: boolean;
  /** #233 item 10: present only when the core sent any. */
  warnings?: CoreSaveWarning[];
}

export interface CoreSaveAsReply {
  path: string;
  projectId: string;
  committed: CoreCommitted;
  fallback: boolean;
  /** S-496: present only when the core sent one. */
  identity?: CoreIdentity | null;
  /** #233 item 10: present only when the core sent any. */
  warnings?: CoreSaveWarning[];
  /** C-7 amendment 3: true when the copy took the name of an existing project (present only then). */
  replaced?: true;
  /** The copy was made of the open song, because the project's own files are not the ones it knows (present only then). */
  fromSession?: true;
  /** What was saved without, after `leaveOut` (present only when anything was). */
  leftOut?: LostFile[];
  /** Files that only an older Undo needs, and that are gone (present only when any). */
  undoMissing?: string[];
}

/** #233 item 10 follow-up: `project.export {dest}`'s answer. */
export interface CoreExportReply {
  path: string;
  /** Present only when the core sent any (the save point's rebuild warnings, D-499 unchanged). */
  warnings?: CoreSaveWarning[];
}

export type CoreProjectEventListener = (eventName: string, params: Record<string, unknown>) => void;

export interface CoreProjectClient {
  /** transport.stop; throws when the engine refused it. */
  stopTransport(): Promise<void>;
  open(packagePath: string): Promise<CoreCallResult<CoreOpenReply>>;
  create(packagePath: string, name: string, scene?: Record<string, unknown>): Promise<CoreCallResult<CoreOpenReply>>;
  save(): Promise<CoreCallResult<CoreSaveReply>>;
  /** `replace`: replace an existing project at that path; `leaveOut`: save without missing files (each sent only when true). */
  saveAs(packagePath: string, replace?: boolean, leaveOut?: boolean, cancelToken?: string): Promise<CoreCallResult<CoreSaveAsReply>>;
  /** #233 item 10 follow-up: `project.export {dest}` (optional: a lifecycle-only fake has none). */
  exportPackage?(dest: string): Promise<CoreCallResult<CoreExportReply>>;
  /** S-614: `data` is the close's outcome (undefined from a fake or a core that says nothing). */
  close(timeoutMs?: number): Promise<CoreCallResult<CoreCloseReply | void>>;
  snapshotHead(): Promise<CoreCallResult<CoreSnapshotHead>>;
  /** S-533: `plugin.getHostState`'s raw snapshot, or null (optional: a fake or the C++ engine has none). */
  pluginHostState?(): Promise<unknown>;
  /** S-485: one `project.snapshot`: its checked head and the raw result (the document store parses the rest). */
  snapshot?(): Promise<CoreCallResult<{ head: CoreSnapshotHead; raw: unknown }>>;
  /** S-485: `project.clips {clipIds}` (all clips when omitted); the raw result. */
  clips?(clipIds?: string[]): Promise<CoreCallResult<unknown>>;
  /** S-485 (red team S1b): `listener` runs after the engine link comes back (a socket heal, a reconnect, a restart). */
  onLinkRestored?(listener: () => void): () => void;
  /** Subscribe to the core's events (names without the `event.` prefix). */
  onEvent(listener: CoreProjectEventListener): () => void;
}

export const REPLY_SHAPE = 'REPLY_SHAPE';

const MODES: readonly CoreDocumentMode[] = ['readWrite', 'recovery', 'reader', 'readOnly'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function shapeError<T>(method: string, why: string): CoreCallResult<T> {
  return { ok: false, errorCode: REPLY_SHAPE, error: `${method}: the core's reply has an unexpected shape (${why})` };
}

function parseCommitted(v: unknown): CoreCommitted | null {
  if (!isRecord(v) || !isCount(v.generation) || !isCount(v.lastSeq)) return null;
  return { generation: v.generation, lastSeq: v.lastSeq };
}

/**
 * The document mode. S3 r3 N-3, consistent with the read model (`core-document.ts parseCoreSnapshot`): a mode string
 * this app does not know (a newer core's) opens READ-ONLY with a warning rather than failing the open; a non-string is
 * still a shape error. `unknown` names the unknown value so the caller can give the read-only reason.
 */
function parseMode(v: unknown): { mode: CoreDocumentMode; unknown?: string } | null {
  if (typeof v !== 'string') return null;
  if ((MODES as readonly string[]).includes(v)) return { mode: v as CoreDocumentMode };
  console.warn(`[CoreProject] unknown document mode '${v}' from the core; opened read-only`);
  return { mode: 'readOnly', unknown: v };
}

function parseNotices(v: unknown): CoreProjectNotice[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) return null;
  const out: CoreProjectNotice[] = [];
  for (const n of v) {
    if (!isRecord(n) || typeof n.kind !== 'string') return null;
    out.push({ ...n, kind: n.kind });
  }
  return out;
}

/** A failed BridgeResult as a CoreCallResult (the typed `errorCode` passes through). */
function fromBridgeFailure<T>(r: BridgeResult<unknown>): CoreCallResult<T> {
  return {
    ok: false,
    errorCode: r.errorCode ?? 'ENGINE_ERROR',
    error: r.error ?? 'the engine call failed',
    ...(r.details !== undefined ? { details: r.details } : {}),
  };
}

export function parseOpenReply(method: string, r: BridgeResult<unknown>): CoreCallResult<CoreOpenReply> {
  if (!r.ok) return fromBridgeFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shapeError(method, 'not an object');
  if (d.success !== true) {
    const code = typeof d.errorCode === 'string' ? d.errorCode : 'PROJECT_OPEN_FAILED';
    return { ok: false, errorCode: code, error: typeof d.why === 'string' ? d.why : `${method} failed: ${code}` };
  }
  const committed = parseCommitted(d.committed);
  const mode = parseMode(d.mode);
  const notices = parseNotices(d.notices);
  if (typeof d.path !== 'string') return shapeError(method, 'path');
  if (!isCount(d.seq)) return shapeError(method, 'seq');
  if (!committed) return shapeError(method, 'committed');
  if (!mode) return shapeError(method, 'mode');
  if (!notices) return shapeError(method, 'notices');
  return {
    ok: true,
    data: {
      path: d.path,
      seq: d.seq,
      committed,
      replayed: isCount(d.replayed) ? d.replayed : 0,
      mode: mode.mode,
      notices,
      ...(d.identity !== undefined ? { identity: parseCoreIdentity(d.identity) } : {}),
      ...epochOf(d),
    },
  };
}

/** S-504: `{openEpoch}` when the reply carries a well-formed one (16 hex digits, a string), else nothing. */
function epochOf(d: Record<string, unknown>): { openEpoch?: string } {
  return typeof d.openEpoch === 'string' && /^[0-9a-f]{16}$/i.test(d.openEpoch) ? { openEpoch: d.openEpoch } : {};
}

export function parseSnapshotHead(r: BridgeResult<unknown>): CoreCallResult<CoreSnapshotHead> {
  const method = 'project.snapshot';
  if (!r.ok) return fromBridgeFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shapeError(method, 'not an object');
  const committed = parseCommitted(d.committed);
  const mode = parseMode(d.mode);
  if (!isCount(d.seq)) return shapeError(method, 'seq');
  if (!committed) return shapeError(method, 'committed');
  if (!mode) return shapeError(method, 'mode');
  if (d.readOnly !== null && d.readOnly !== undefined && typeof d.readOnly !== 'string') return shapeError(method, 'readOnly');
  const p = d.project;
  if (!isRecord(p) || typeof p.id !== 'string' || p.id.length === 0) return shapeError(method, 'project.id');
  const schedule = d.schedule;
  const hasUnheard = isRecord(schedule) && Object.prototype.hasOwnProperty.call(schedule, 'clipsUnheard');
  const unheard = hasUnheard ? schedule.clipsUnheard : undefined;
  if (hasUnheard && (!Array.isArray(unheard) || !unheard.every(isRecord))) return shapeError(method, 'schedule.clipsUnheard');
  return {
    ok: true,
    data: {
      seq: d.seq,
      committed,
      mode: mode.mode,
      // N-3: an unknown mode is read-only with its reason, so every write path refuses up front.
      readOnly: typeof d.readOnly === 'string' ? d.readOnly : mode.unknown !== undefined ? `unknown document mode '${mode.unknown}'` : null,
      project: {
        id: p.id,
        name: typeof p.name === 'string' ? p.name : '',
        tempo: typeof p.tempo === 'number' && Number.isFinite(p.tempo) ? p.tempo : null,
      },
      ...(d.identity !== undefined ? { identity: parseCoreIdentity(d.identity) } : {}),
      ...epochOf(d),
      ...refusedOf(d.refused),
      ...(Array.isArray(unheard) ? { clipsUnheard: unheard.filter(isRecord) } : {}),
    },
  };
}

/** S-614: `{refused}` when the snapshot carries a well-formed refusal (a code string at least), else nothing. */
function refusedOf(v: unknown): { refused?: CoreRefusal } {
  if (!isRecord(v) || typeof v.code !== 'string' || v.code === '') return {};
  return {
    refused: {
      code: v.code,
      path: typeof v.path === 'string' ? v.path : '',
      why: typeof v.why === 'string' ? v.why : '',
      generation: isCount(v.generation) ? v.generation : null,
    },
  };
}

export function parseSaveReply(r: BridgeResult<unknown>): CoreCallResult<CoreSaveReply> {
  if (!r.ok) return fromBridgeFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shapeError('project.save', 'not an object');
  if (d.success === true) return { ok: true, data: { nothingToSave: false, ...saveWarningsOf(d) } };
  const code = typeof d.errorCode === 'string' ? d.errorCode : 'SAVE_FAILED';
  if (code === 'SAVE_NOTHING_TO_SAVE') return { ok: true, data: { nothingToSave: true } };
  const why = typeof d.why === 'string' ? `: ${d.why}` : '';
  // S-614 (S-588 S2): a refused commit keeps SAVE_WRITE_FAILED (Q2) and adds `refused: true, code`: the details say so.
  if (d.refused === true) {
    return {
      ok: false,
      errorCode: code,
      error: `project.save refused: ${typeof d.code === 'string' ? d.code : code}${why}`,
      details: { refused: true, code: typeof d.code === 'string' ? d.code : null, why: typeof d.why === 'string' ? d.why : null },
    };
  }
  return { ok: false, errorCode: code, error: `project.save failed: ${code}${why}` };
}

export function parseSaveAsReply(r: BridgeResult<unknown>): CoreCallResult<CoreSaveAsReply> {
  const method = 'project.saveAs';
  if (!r.ok) return fromBridgeFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shapeError(method, 'not an object');
  if (d.success !== true) {
    const code = typeof d.errorCode === 'string' ? d.errorCode : 'SAVE_AS_FAILED';
    return { ok: false, errorCode: code, error: `${method} failed: ${code}` };
  }
  const committed = parseCommitted(d.committed);
  if (typeof d.path !== 'string') return shapeError(method, 'path');
  if (typeof d.projectId !== 'string' || d.projectId.length === 0) return shapeError(method, 'projectId');
  if (!committed) return shapeError(method, 'committed');
  const leftOut = lostFilesOf(d.leftOut);
  const undoMissing = Array.isArray(d.undoMissing) ? d.undoMissing.filter((file): file is string => typeof file === 'string') : [];
  return {
    ok: true,
    data: {
      path: d.path,
      projectId: d.projectId,
      committed,
      fallback: d.fallback === true,
      ...(d.fromSession === true ? { fromSession: true as const } : {}),
      ...(leftOut.length > 0 ? { leftOut } : {}),
      ...(undoMissing.length > 0 ? { undoMissing } : {}),
      ...(d.identity !== undefined ? { identity: parseCoreIdentity(d.identity) } : {}),
      ...(d.replaced === true ? { replaced: true as const } : {}),
      ...saveWarningsOf(d),
    },
  };
}

/** #233 item 10 follow-up: `project.export`'s answer (`{success: true, path, generation, ..., warnings?}`). */
export function parseExportReply(r: BridgeResult<unknown>): CoreCallResult<CoreExportReply> {
  if (!r.ok) return fromBridgeFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shapeError('project.export', 'not an object');
  if (d.success !== true) {
    const code = typeof d.errorCode === 'string' ? d.errorCode : 'EXPORT_FAILED';
    return { ok: false, errorCode: code, error: `project.export failed: ${code}` };
  }
  if (typeof d.path !== 'string') return shapeError('project.export', 'path');
  return { ok: true, data: { path: d.path, ...saveWarningsOf(d) } };
}

export function parseCloseReply(r: BridgeResult<unknown>): CoreCallResult<CoreCloseReply | void> {
  if (!r.ok) return fromBridgeFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shapeError('project.close', 'not an object');
  if (d.success === true) {
    const parsed = saveWarningsOf(d);
    // Empty lists and omitted warnings are valid. Filtering out even one row loses save evidence.
    // The only known legacy acknowledgement is exactly { success: true }.
    const incomplete = (typeof d.saved !== 'boolean' && ('saved' in d || Object.keys(d).length !== 1)) ||
      (d.code != null && typeof d.code !== 'string') ||
      (d.warnings !== undefined &&
      (!Array.isArray(d.warnings) || d.warnings.length !== (parsed.warnings?.length ?? 0))) ||
      (d.unsavedCount != null && !isCount(d.unsavedCount)) ||
      (d.failed != null && typeof d.failed !== 'string') ||
      (d.refused != null && typeof d.refused !== 'boolean' && !isRecord(d.refused));
    return {
      ok: true,
      data: {
        ...(incomplete ? { incompleteReceipt: true as const } : {}),
        saved: typeof d.saved === 'boolean' ? d.saved : null,
        refused: d.refused === true || isRecord(d.refused),
        code: typeof d.code === 'string' ? d.code : isRecord(d.refused) && typeof d.refused.code === 'string' ? d.refused.code : null,
        path: isRecord(d.refused) && typeof d.refused.path === 'string' ? d.refused.path : null,
        unsavedCount: isCount(d.unsavedCount) ? d.unsavedCount : null,
        failed: typeof d.failed === 'string' ? d.failed : null,
        ...parsed,
      },
    };
  }
  const code = typeof d.errorCode === 'string' ? d.errorCode : 'CLOSE_FAILED';
  return { ok: false, errorCode: code, error: `project.close failed: ${code}` };
}

/** The engine surface the adapter needs (the shared EngineClient has all of it). */
export interface CoreProjectEngine {
  transportStop(): Promise<BridgeResult<unknown>>;
  /** S-533: the plugin host's state (optional: an engine seam without it reads nothing). */
  pluginGetHostState?(): Promise<BridgeResult<unknown>>;
  coreProjectOpen(packagePath: string): Promise<BridgeResult<unknown>>;
  coreProjectNew(packagePath: string, name: string, scene?: Record<string, unknown>): Promise<BridgeResult<unknown>>;
  coreProjectSave(): Promise<BridgeResult<unknown>>;
  coreProjectSaveAs(packagePath: string, replace?: boolean, leaveOut?: boolean, cancelToken?: string): Promise<BridgeResult<unknown>>;
  /** #233 item 10 follow-up (optional so a lifecycle-only fake still implements the interface). */
  coreProjectExport?(dest: string): Promise<BridgeResult<unknown>>;
  coreProjectClose(timeoutMs?: number): Promise<BridgeResult<unknown>>;
  coreProjectSnapshot(): Promise<BridgeResult<unknown>>;
  /** S-485: `project.clips` (optional so a lifecycle-only fake still implements the interface). */
  coreProjectClips?(clipIds?: string[]): Promise<BridgeResult<unknown>>;
}

/**
 * The client over an engine instance getter (the shared engine is replaced on reconnect, so it is fetched per call)
 * and the shared event fan-out (which survives reconnects).
 */
export function makeCoreProjectClient(
  getEngine: () => Promise<CoreProjectEngine>,
  subscribe: (listener: (event: { eventName: string; params: Record<string, unknown> }) => void) => () => void
): CoreProjectClient {
  return {
    async stopTransport(): Promise<void> {
      const r = await (await getEngine()).transportStop();
      if (!r.ok) throw new Error(`transport.stop failed: ${r.errorCode ?? ''} ${r.error ?? ''}`.trim());
    },
    async open(packagePath: string): Promise<CoreCallResult<CoreOpenReply>> {
      return parseOpenReply('project.open', await (await getEngine()).coreProjectOpen(packagePath));
    },
    async create(packagePath: string, name: string, scene?: Record<string, unknown>): Promise<CoreCallResult<CoreOpenReply>> {
      return parseOpenReply('project.new', await (await getEngine()).coreProjectNew(packagePath, name, scene));
    },
    async save(): Promise<CoreCallResult<CoreSaveReply>> {
      const engine = await getEngine();
      assertCoreOperationCurrent();
      const received = beginCoreMutation('project.save');
      const raw = await engine.coreProjectSave();
      const reply = parseSaveReply(raw);
      received?.(reply.ok && raw.ok && isRecord(raw.data) && raw.data.openEpoch !== undefined ? { ok: true, data: { ...reply.data, openEpoch: raw.data.openEpoch } } : reply);
      assertCoreMutationContinuation();
      return reply;
    },
    async saveAs(packagePath: string, replace = false, leaveOut = false, cancelToken?: string): Promise<CoreCallResult<CoreSaveAsReply>> {
      const engine = await getEngine();
      if (cancelToken) return parseSaveAsReply(await engine.coreProjectSaveAs(packagePath, replace, leaveOut, cancelToken));
      if (leaveOut) return parseSaveAsReply(await engine.coreProjectSaveAs(packagePath, replace, true));
      // Without `replace` the call is the old one, argument for argument.
      return parseSaveAsReply(replace ? await engine.coreProjectSaveAs(packagePath, true) : await engine.coreProjectSaveAs(packagePath));
    },
    async exportPackage(dest: string): Promise<CoreCallResult<CoreExportReply>> {
      const engine = await getEngine();
      if (!engine.coreProjectExport) return { ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'the engine client cannot export' };
      return parseExportReply(await engine.coreProjectExport(dest));
    },
    async close(timeoutMs?: number): Promise<CoreCallResult<CoreCloseReply | void>> {
      return parseCloseReply(await (await getEngine()).coreProjectClose(timeoutMs));
    },
    async snapshotHead(): Promise<CoreCallResult<CoreSnapshotHead>> {
      return parseSnapshotHead(await (await getEngine()).coreProjectSnapshot());
    },
    async pluginHostState(): Promise<unknown> {
      const e = await getEngine();
      if (!e.pluginGetHostState) return null;
      const r = await e.pluginGetHostState();
      return r.ok ? r.data : null;
    },
    async snapshot(): Promise<CoreCallResult<{ head: CoreSnapshotHead; raw: unknown }>> {
      const r = await (await getEngine()).coreProjectSnapshot();
      const head = parseSnapshotHead(r);
      if (!head.ok) return head;
      return { ok: true, data: { head: head.data, raw: r.ok ? r.data : null } };
    },
    async clips(clipIds?: string[]): Promise<CoreCallResult<unknown>> {
      const engine = await getEngine();
      if (!engine.coreProjectClips) return { ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'the engine client cannot read clips' };
      const r = await engine.coreProjectClips(clipIds);
      return r.ok ? { ok: true, data: r.data } : fromBridgeFailure(r);
    },
    onEvent(listener: CoreProjectEventListener): () => void {
      return subscribe((e) => listener(e.eventName, e.params ?? {}));
    },
  };
}

/** The app's client: the shared engine (lazily imported, so this module stays out of the engine's load graph). */
export function engineCoreProjectClient(): CoreProjectClient {
  const client = makeCoreProjectClient(
    async (): Promise<CoreProjectEngine> => {
      const { getSharedEngine } = await import('../../audio-engine/engine-client');
      return getSharedEngine();
    },
    (listener) => {
      let unsub: (() => void) | null = null;
      let cancelled = false;
      void import('../../audio-engine/engine-client').then(({ onSharedEngineEvent }) => {
        if (cancelled) return;
        unsub = onSharedEngineEvent((event) => listener({ eventName: event.eventName, params: event.params ?? {} }));
      });
      return (): void => {
        cancelled = true;
        unsub?.();
      };
    }
  );
  return {
    ...client,
    onLinkRestored(listener: () => void): () => void {
      let cancelled = false;
      let unsubConnected: (() => void) | null = null;
      void Promise.all([import('../../audio-engine/engine-client'), import('../../audio-engine/engine-client-core')])
        .then(([{ onSharedEngineConnected }, { EngineClientCore }]) => {
          if (cancelled) return;
          // A heal inside one client instance (onLinkEstablished), and a new shared instance (reconnect). A new
          // instance runs both, so the second resync folds into the read in flight.
          EngineClientCore.setLinkObserver(listener);
          unsubConnected = onSharedEngineConnected(() => listener());
        })
        .catch((err: unknown) => {
          console.warn(`[CoreProject] the engine link observer could not be installed: ${err instanceof Error ? err.message : String(err)}`);
        });
      return (): void => {
        cancelled = true;
        unsubConnected?.();
        void import('../../audio-engine/engine-client-core')
          .then(({ EngineClientCore }) => EngineClientCore.clearLinkObserver(listener))
          .catch(() => undefined);
      };
    },
  };
}
