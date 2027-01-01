import { beginCoreMutation, assertCoreMutationContinuation, CoreMutationUncertainError } from './core-mutation-evidence';
/**
 * S-487 (L5 slice S4, doc 12 §2.4 and §8/§8.1): the app's write client for an engine-core project.
 *
 * Every app write to a core project is an intent: `intent.submit {command, params, baseSeq?, group?}` (one command or
 * an `intent.batch`), `intent.undo` / `intent.redo`, or a data write (`entity.putData`, or `entity.setData` through
 * `intent.submit`). Nothing here writes the music DB or calls a project-state façade method.
 *
 * Wire facts (the core intent handlers):
 *   - every request may carry `actor` (S-469 C-9, `crates/core/src/actor.rs`): `app`, `user`, `cli`, `mcp`,
 *     `agent:<id>` or `plugin:<id>`, `<id>` = `[A-Za-z0-9._:@/+-]+`, the whole at most 128 bytes. Anything else is
 *     `-32602 /actor` before the request runs, so the app normalises it here ({@link coreActorString}).
 *   - `intent.submit` answers `{seq, scope, result}` (`result`: the uuids an insert minted, `{sceneId}`,
 *     `{trackId, clipId}`, `{busId}`, `{slotId}`), or `{changed: false, headSeq}` when the value is unchanged.
 *   - `intent.undo` / `intent.redo` answer `{seq, scope, undoes | redoes, steps?}` (`steps`: every seq of a multi-entry
 *     step, D26).
 *   - `group` (D26): 1-64 bytes of `[A-Za-z0-9._:-]`; `plan:<runId>` makes an agent run one undo step (closed at
 *     `PLAN_MAX` = 4,096 entries: a longer run undoes as more than one step); any other token is a gesture (entries
 *     join within 1,500 ms of the step's last one).
 *   - `baseSeq`: refused `SEQ_CONFLICT {seq}` when it is not the document's seq.
 *   - typed refusals carry `data: {errorCode, details}` (`crates/wire/src/codes.rs` `typed`).
 *   - §8: data writes are never batch members and are never created inside another intent's params; `entity.setData`
 *     refuses `baseSeq`. §8.1: a side write (`journal.put`, `pluginData.put`) is answered at acceptance
 *     (`{sha, committed: false}`) and is durable only after `event.sideFileChanged {committed: true}`.
 *   - S-504 (D31 track B, `l2-package` e4f8a88): every reply carries `openEpoch` (16 hex, a string) beside its seq; a
 *     batch id's replay adds `replayed: true` and `currentHeadSeq`. A multi-intent batch may carry `batchId`,
 *     `firstBaseSeq` and `firstBaseEpoch` (core-intent-inflight.ts sends them; this client only builds and sends).
 *     `COPY_TOO_LARGE {bytes, limit}` is a definite refusal, worded by {@link copyTooLargeMessage}.
 *
 * Every reply is shape-checked (H1): a reply the app cannot read is `REPLY_SHAPE`, never an unchecked cast.
 */

import { assertCoreOperationCurrent } from './core-operation-guard';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { Actor } from '../../shared/types/actor';
import { getCurrentCoreProject, isCoreProjectClosing } from './core-project-state';
import { DATABASE_FILE_REFUSED, databaseFileRefused, databaseFileRefusedMessage } from './database-file-refused';

/** The data intent (`crates/model/src/command.rs` `ENTITY_SET_DATA`). */
export const ENTITY_SET_DATA = 'entity.setData';
export const INTENT_BATCH = 'intent.batch';
/** D26: a plan step closes at this many entries (`crates/model/src/log.rs` `PLAN_MAX`). */
export const PLAN_MAX_ENTRIES = 4096;
export const PLAN_GROUP_PREFIX = 'plan:';
/** C-9: an actor is at most this many bytes (`sas_model::log::ACTOR_MAX`). */
export const CORE_ACTOR_MAX = 128;
/** D26: a group token is at most this many bytes. */
export const CORE_GROUP_MAX = 64;

/** The core's typed write refusals the app maps (doc 12 §2.4, §8). */
export const CORE_WRITE_CODES = [
  'READ_ONLY',
  'SEQ_CONFLICT',
  'MODEL_LIMIT_EXCEEDED',
  'NOT_FOUND',
  'ID_IN_USE',
  'SCENE_IN_USE',
  'TRACK_IN_USE',
  'INVALID_PARAMS',
  'NOTHING_TO_UNDO',
  'NOTHING_TO_REDO',
  'BLOB_MISSING',
  'PERSIST_MISMATCH',
  'REPLY_TOO_LARGE',
  'REQUEST_TOO_LARGE',
  'DATA_CONFLICT',
  'WRITER_BUSY',
  'ENGINE_BUSY',
  'NO_PROJECT',
  // S-504 (D31, track B): the batch id refusals, and the copy bounds (S3 admission, R2-S4 deadline).
  'BATCH_ID_EXPIRED',
  'BATCH_ID_REUSED',
  'BATCH_IN_FLIGHT',
  'COPY_TOO_LARGE',
  'COPY_TIMEOUT',
] as const;

/** S-504: the open epoch's grammar (D31 B2: 64 random bits as 16 hex digits; never a JS number). */
const OPEN_EPOCH = /^[0-9a-f]{16}$/i;

/** The reply's `openEpoch`, or undefined when absent or not an epoch (a core before track B sends none). */
export function readOpenEpoch(d: Record<string, unknown>): string | undefined {
  return typeof d.openEpoch === 'string' && OPEN_EPOCH.test(d.openEpoch) ? d.openEpoch : undefined;
}

function mib(bytes: number): string {
  const m = bytes / (1024 * 1024);
  return `${m >= 10 ? Math.round(m) : Math.round(m * 10) / 10} MB`;
}

/**
 * S-504 (D31 S3): `COPY_TOO_LARGE {bytes, limit}` is a definite refusal at the copy's request (nothing was copied, no
 * retry can succeed); the words say what and why, never "retry".
 */
export function copyTooLargeMessage(details: unknown): string {
  const d = isRecord(details) ? details : {};
  const size = typeof d.bytes === 'number' && Number.isFinite(d.bytes) ? ` (${mib(d.bytes)} of panel and clip data)` : '';
  const limit = typeof d.limit === 'number' && Number.isFinite(d.limit) ? ` The limit for one copy is ${mib(d.limit)}.` : '';
  return `Nothing was copied: the copy is too large to make in one step${size}.${limit} Copy fewer tracks at a time, or remove unused data from the source first.`;
}

export type CoreWriteFailure = {
  ok: false;
  errorCode: string;
  error: string;
  details?: unknown;
  /** The core said the same call may succeed later (WRITER_BUSY, ENGINE_BUSY, `details.retryable`). */
  retryable: boolean;
};

export type CoreWriteResult<T> = { ok: true; data: T } | CoreWriteFailure;

/** One member of a batch, or a single intent. */
export interface CoreIntent {
  command: string;
  params: Record<string, unknown>;
}

export interface CoreWriteOptions {
  /** Local admission only. Never serialize, replay, or run after the write. */
  beforeSingleSubmit?: () => void;
  /** The C-9 actor string (already normalised). */
  actor: string;
  /** The D26 group token (already normalised). */
  group?: string;
  /** Refuse unless the document is still at this seq (a read-then-write agent step). */
  baseSeq?: number;
  /** The `openEpoch` `baseSeq` was read under: checked by the app on a submit, by the engine on an undo or redo. */
  baseEpoch?: string;
  /**
   * An undo with a base only: false when the app takes back its own failed step, which Redo then does not offer. An
   * engine without the option ignores it and undoes the step all the same.
   */
  redo?: false;
}

export interface CoreSubmitReply {
  /** The intent's seq, or the head seq when nothing changed. */
  seq: number;
  /** False when the core found the value unchanged (no log line, no event). */
  changed: boolean;
  scope: string[];
  /** The uuids an insert minted (`sceneId`, `trackId`, `clipId`, `busId`, `slotId`). */
  result: Record<string, string>;
  /**
   * S-504 (D31 B2, doc 12 §8.4): the open this seq belongs to (16 hex characters, kept as a string). Present only when
   * the core sent one (a core before track B sends none).
   */
  openEpoch?: string;
  /** S-504 (D31): a batch id's re-send answered from the core's store or kept log (the original's reply). */
  replayed?: true;
  /** S-504 (D31): on a replay, the head now (the original's `seq` is the commit's). */
  currentHeadSeq?: number;
}

export interface CoreStepReply {
  seq: number;
  scope: string[];
  /** The seq undone or redone (the newest of a multi-entry step). */
  target: number;
  /** Every seq of a multi-entry step (D26), else `[target]`. */
  steps: number[];
  /** S-504 (D31 B2): the open this seq belongs to, when the core sent one. */
  openEpoch?: string;
}

export interface CoreLogEntry {
  seq: number;
  actor: string;
  command: string;
  group: string | null;
  at: number | null;
  scope: string[];
  /**
   * S-516 (N-c R2): false for a line no undo can target: the open's `intent.skipped` placeholder (an edit set aside
   * because a file it depends on is missing). Absent on the core's ordinary lines (read as true).
   */
  undo: boolean;
  /** S-516: what an `intent.skipped` placeholder set aside, from its params; absent on every other line. */
  setAside?: CoreSetAsideLine;
}

/** S-516 (core `s506-aclip` 06a3e84, `skip.rs` `Placeholder::log_value`): the command of an open's placeholder line. */
export const INTENT_SKIPPED = 'intent.skipped';
/** Its actor (the core's open). */
export const INTENT_SKIPPED_ACTOR = 'core:open';

/** An `intent.skipped` line's params: `{reason, ref, dependsOn, orphanIds, why, saved}`. */
export interface CoreSetAsideLine {
  reason: string;
  /** The missing file the line named (null: it was set aside for depending on another skipped line). */
  ref: string | null;
  dependsOn: number[];
  orphanIds: string[];
  why: string;
  /** The trash file holding the original lines (null: a read-only open, nothing cut). */
  saved: string | null;
}

function setAsideLine(p: unknown): CoreSetAsideLine {
  const o = isRecord(p) ? p : {};
  return {
    reason: typeof o.reason === 'string' ? o.reason : '',
    ref: typeof o.ref === 'string' ? o.ref : null,
    dependsOn: Array.isArray(o.dependsOn) ? o.dependsOn.filter(isCount) : [],
    orphanIds: Array.isArray(o.orphanIds) ? o.orphanIds.filter((x): x is string => typeof x === 'string') : [],
    why: typeof o.why === 'string' ? o.why : '',
    saved: typeof o.saved === 'string' ? o.saved : null,
  };
}

export interface CoreLogPage {
  entries: CoreLogEntry[];
  firstSeq: number;
  lastSeq: number;
}

/** P4a (S-871, D-679): one entry of an `intent.history` step (crates/model/src/history_view.rs `step`). */
export interface CoreHistoryEntry {
  seq: number;
  actor: string;
  /** Unix ms. */
  at: number | null;
  command: string;
  group: string | null;
  batchId: string | null;
  /** An `intent.batch` entry: its member count and (up to 8) distinct member command names. */
  members?: number;
  memberCommands?: string[];
  folds: number;
}

/** P4a: one step of the undo or redo stack: what ONE `intent.undo` / `intent.redo` pops. */
export interface CoreHistoryStep {
  id: number;
  size: number;
  /** Newest first; absent past 256 entries (`seqsComplete` false). */
  seqs: number[] | null;
  folds: number;
  /** The step's newest (up to 8) entries, newest first. */
  entries: CoreHistoryEntry[];
  entriesComplete: boolean;
}

/** P4a: `intent.history`'s reply: each side top first (`undo[0]` is what the next undo pops). */
export interface CoreHistoryView {
  seq: number;
  /** The open `seq` belongs to; absent from an engine that sends none. */
  openEpoch?: string;
  undoDepth: number;
  redoDepth: number;
  undo: CoreHistoryStep[];
  undoMore: boolean;
  redo: CoreHistoryStep[];
  redoMore: boolean;
  readOnly: boolean;
  /** The first step still kept; above 1, older ones were dropped. */
  firstSeq?: number;
  /** Why they were, when this open knows. */
  cut?: string;
}

/** `intent.history`'s `limit` bound (history_view.rs `LIMIT_MAX`). */
export const CORE_HISTORY_LIMIT_MAX = 16;

export interface CorePutDataReply {
  /** The data ref the value was stored as (`data/<sha256>.json`), or null for a delete. */
  ref: string | null;
  seq: number | null;
  raw: Record<string, unknown>;
}

/** The engine surface the client needs (the shared EngineClient has it: `engine-mixins/scene-project-midi.ts`). */
export interface CoreIntentEngine {
  /** S-504: also carries a persisted `intent.batch` request re-sent exactly ({@link CoreIntentClient.resendBatch}). */
  coreIntentSubmit(params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
  coreIntentStep(undo: boolean, params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
  coreIntentLog(params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
  /** P4a (S-871): `intent.history {limit?, undoBefore?, redoAfter?}` (a read). Optional: an engine without it refuses. */
  coreIntentHistory?(params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
  coreEntityPutData(params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
}

// ---------------------------------------------------------------------------------------------------------------
// Actor and group normalisation (C-9, D26)
// ---------------------------------------------------------------------------------------------------------------

const ACTOR_ID_BAD = /[^A-Za-z0-9._:@/+-]/g;
const GROUP_BAD = /[^A-Za-z0-9._:-]/g;

function actorId(raw: string, prefix: string): string {
  const id = raw.replace(ACTOR_ID_BAD, '-').replace(/^-+|-+$/g, '');
  const room = CORE_ACTOR_MAX - prefix.length;
  return (id.length > 0 ? id : 'anonymous').slice(0, room);
}

/**
 * The app's structured actor → the core's actor string (C-9 grammar). The person at the app's UI and the app's own
 * code are `app` (the S3 store maps `app` back to the `user` provenance); the CLI is `cli`; MCP is `mcp`; a panel is
 * `plugin:<id>`; every other agent is `agent:<runId | participant>`. Never throws; the result always passes the
 * core's check.
 */
export function coreActorString(actor: Actor): string {
  if (actor.surface === 'mcp') return 'mcp';
  if (actor.surface === 'cli') return 'cli';
  if (actor.surface === 'plugin' || actor.participantId.startsWith('plugin:')) {
    return `plugin:${actorId(actor.participantId.replace(/^plugin:/, ''), 'plugin:')}`;
  }
  if (actor.kind === 'agent') return `agent:${actorId(actor.runId ?? actor.participantId, 'agent:')}`;
  return 'app';
}

/** A D26 group token from any string (unsafe bytes replaced, cut to 64 bytes); null when nothing is left. */
export function coreGroupToken(raw: string): string | null {
  const g = raw.replace(GROUP_BAD, '-').slice(0, CORE_GROUP_MAX);
  return g.replace(/-/g, '').length > 0 ? g : null;
}

/** An agent run's plan group (`plan:<runId>`): the run's intents undo as one step (up to 4,096 entries). */
export function planGroupFor(runId: string): string | null {
  const id = runId.replace(GROUP_BAD, '-').slice(0, CORE_GROUP_MAX - PLAN_GROUP_PREFIX.length);
  return id.replace(/-/g, '').length > 0 ? `${PLAN_GROUP_PREFIX}${id}` : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Reply parsing
// ---------------------------------------------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function shape<T>(method: string, why: string): CoreWriteResult<T> {
  return { ok: false, errorCode: 'REPLY_SHAPE', error: `${method}: the core's reply has an unexpected shape (${why})`, retryable: false };
}

function strings(v: unknown): string[] | null {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((s: unknown): s is string => typeof s === 'string')) return null;
  return v;
}

/**
 * The link dropped after the request left (engine-client-core.ts `callMethod`: ECONNRESET / socket hang up, "may
 * already have been applied"): the write's fate is unknown, like RPC_TIMEOUT. Red team S3: never "check the values".
 */
export const UNCERTAIN = 'UNCERTAIN';

/** The close barrier's code (§8.1 N-1; red team S10): never retryable, the next project may be open by then. */
export const PROJECT_CLOSING = 'PROJECT_CLOSING';
export const PROJECT_CLOSING_MESSAGE = 'The project is closing; re-run against the next project only if still intended.';

function uncertainFate(r: BridgeResult<unknown>): boolean {
  if (r.errorCode !== undefined) return false;
  if (r.unanswered !== undefined) return r.unanswered === 'unknown';
  const m = r.error ?? '';
  return /may already have been applied|ECONNRESET|socket hang up/i.test(m);
}

/**
 * S-600: the core's stream-cap check (sas-engine-core `stream_cap.rs`, S-610/S-617) answers `ENGINE_BUSY {retryable:
 * true, reason: "audioClassifying"}` while an audio file it just received is still being read (its class decides how
 * many streams the scene needs). Nothing was applied, and the same call succeeds a moment later: calm words, never
 * the core's "An audio file's class is still being read; retry".
 */
export const AUDIO_CLASSIFYING_MESSAGE = 'The audio is still loading. Try again in a moment.';

/**
 * S-614 (S-610, ADR 0007 R-S2): the core caps the audio streamed live per scene at 128 channel-streams (both decks'
 * scenes always fit the stream store) and refuses an intent past it: `MODEL_LIMIT_EXCEEDED {kind: "streamsPerScene",
 * limit, count}`. Nothing was applied; the same call cannot succeed until the scene streams less.
 */
export function isStreamsPerSceneLimit(code: string | undefined, details: unknown): boolean {
  return code === 'MODEL_LIMIT_EXCEEDED' && isRecord(details) && details.kind === 'streamsPerScene';
}

/** S-614: the streams-per-scene refusal in words (the count and the limit when the core sent them). */
export function streamsPerSceneMessage(details: unknown): string {
  const d = isRecord(details) ? details : {};
  const limit = typeof d.limit === 'number' && Number.isFinite(d.limit) ? d.limit : 128;
  const n = typeof d.count === 'number' && Number.isFinite(d.count) ? ` (this change needs ${d.count})` : '';
  return `Nothing was changed: a scene can stream at most ${limit} channels of long audio clips at once${n}. Remove or shorten a long audio clip in this scene, use mono files, or put some of the clips in another scene.`;
}

/** Whether a refusal is the core's "an audio file is still being read" busy answer. */
export function isAudioClassifyingBusy(code: string | undefined, details: unknown): boolean {
  return code === 'ENGINE_BUSY' && isRecord(details) && details.reason === 'audioClassifying';
}

/** What the musician reads when a plug-in was too slow to hand over what a copy needs. The engine copied nothing. */
export const PLUGIN_STILL_BUSY_MESSAGE = 'A plug-in is still handing over its latest settings, so nothing was copied. Try again in a moment.';

/** Whether a refusal is the engine's "a plug-in's latest settings are not here yet": it names the slots it waited for. */
export function isPluginStillBusy(code: string | undefined, details: unknown): boolean {
  return code === 'ENGINE_BUSY' && isRecord(details) && Array.isArray(details.sourceSlotIds);
}

/** A failed BridgeResult as a write failure (the typed code passes through; RPC_TIMEOUT means "maybe applied"). */
export function coreWriteFailure<T>(r: BridgeResult<unknown>): CoreWriteResult<T> {
  if (uncertainFate(r)) {
    return { ok: false, errorCode: UNCERTAIN, error: r.error ?? 'the link dropped after the write was sent', retryable: false };
  }
  const code = r.errorCode ?? 'ENGINE_ERROR';
  if (code === 'ENGINE_BUSY' && isRecord(r.details) && r.details.why === 'closing') {
    return { ok: false, errorCode: PROJECT_CLOSING, error: PROJECT_CLOSING_MESSAGE, details: r.details, retryable: false };
  }
  const detailsRetryable = isRecord(r.details) && r.details.retryable === true;
  if (isAudioClassifyingBusy(code, r.details)) {
    return { ok: false, errorCode: code, error: AUDIO_CLASSIFYING_MESSAGE, details: r.details, retryable: true };
  }
  if (isPluginStillBusy(code, r.details)) {
    return { ok: false, errorCode: code, error: PLUGIN_STILL_BUSY_MESSAGE, details: r.details, retryable: true };
  }
  if (isStreamsPerSceneLimit(code, r.details)) {
    return { ok: false, errorCode: code, error: streamsPerSceneMessage(r.details), details: r.details, retryable: false };
  }
  if (code === 'COPY_TOO_LARGE') {
    return { ok: false, errorCode: code, error: copyTooLargeMessage(r.details), ...(r.details !== undefined ? { details: r.details } : {}), retryable: false };
  }
  // S-747 (core S-743): a database file given where audio is expected: plain words, never retryable (the same file
  // is refused again)
  if (code === DATABASE_FILE_REFUSED) {
    const refusal = databaseFileRefused(r);
    return { ok: false, errorCode: code, error: databaseFileRefusedMessage(refusal), ...(r.details !== undefined ? { details: r.details } : {}), retryable: false };
  }
  return {
    ok: false,
    errorCode: code,
    error: r.error ?? 'the engine call failed',
    ...(r.details !== undefined ? { details: r.details } : {}),
    retryable: r.retryable === true || detailsRetryable || code === 'WRITER_BUSY' || code === 'ENGINE_BUSY',
  };
}

export function parseSubmitReply(method: string, r: BridgeResult<unknown>): CoreWriteResult<CoreSubmitReply> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shape(method, 'not an object');
  // S-504 (D31): additive, so a reply without them (a core before track B) parses exactly as before.
  const epoch = readOpenEpoch(d);
  const extra = {
    ...(epoch !== undefined ? { openEpoch: epoch } : {}),
    ...(d.replayed === true ? { replayed: true as const } : {}),
    ...(d.replayed === true && isCount(d.currentHeadSeq) ? { currentHeadSeq: d.currentHeadSeq } : {}),
  };
  if (d.changed === false) {
    if (!isCount(d.headSeq)) return shape(method, 'headSeq');
    return { ok: true, data: { seq: d.headSeq, changed: false, scope: [], result: {}, ...extra } };
  }
  if (!isCount(d.seq)) return shape(method, 'seq');
  const scope = strings(d.scope);
  if (!scope) return shape(method, 'scope');
  const result: Record<string, string> = {};
  if (d.result !== undefined && d.result !== null) {
    if (!isRecord(d.result)) return shape(method, 'result');
    for (const [k, v] of Object.entries(d.result)) {
      if (typeof v !== 'string') return shape(method, `result.${k}`);
      result[k] = v;
    }
  }
  return { ok: true, data: { seq: d.seq, changed: true, scope, result, ...extra } };
}

export function parseStepReply(undo: boolean, r: BridgeResult<unknown>): CoreWriteResult<CoreStepReply> {
  const method = undo ? 'intent.undo' : 'intent.redo';
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shape(method, 'not an object');
  if (!isCount(d.seq)) return shape(method, 'seq');
  const scope = strings(d.scope);
  if (!scope) return shape(method, 'scope');
  const target = undo ? d.undoes : d.redoes;
  if (!isCount(target)) return shape(method, undo ? 'undoes' : 'redoes');
  let steps: number[] = [target];
  if (d.steps !== undefined) {
    if (!Array.isArray(d.steps) || !d.steps.every(isCount)) return shape(method, 'steps');
    steps = d.steps;
  }
  const epoch = readOpenEpoch(d);
  return { ok: true, data: { seq: d.seq, scope, target, steps, ...(epoch !== undefined ? { openEpoch: epoch } : {}) } };
}

export function parseLogReply(r: BridgeResult<unknown>): CoreWriteResult<CoreLogPage> {
  const method = 'intent.log';
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || !Array.isArray(d.entries)) return shape(method, 'entries');
  if (!isCount(d.firstSeq) || !isCount(d.lastSeq)) return shape(method, 'firstSeq/lastSeq');
  const entries: CoreLogEntry[] = [];
  for (const [i, e] of d.entries.entries()) {
    if (!isRecord(e) || !isCount(e.seq) || typeof e.command !== 'string') return shape(method, `entries[${i}]`);
    // S-516 (N-c R2): an open's placeholder has no scope (it touched nothing: read as []) and is never an undo target.
    const skipped = e.command === INTENT_SKIPPED;
    const scope = strings(e.scope);
    if (!scope) return shape(method, `entries[${i}].scope`);
    entries.push({
      seq: e.seq,
      actor: typeof e.actor === 'string' ? e.actor : 'app',
      command: e.command,
      group: typeof e.group === 'string' ? e.group : null,
      at: typeof e.at === 'number' ? e.at : null,
      scope,
      undo: !skipped && e.undo !== false,
      ...(skipped ? { setAside: setAsideLine(e.params) } : {}),
    });
  }
  return { ok: true, data: { entries, firstSeq: d.firstSeq, lastSeq: d.lastSeq } };
}

function parseHistoryStep(method: string, v: unknown, where: string): CoreHistoryStep | CoreWriteFailure {
  const bad = (why: string): CoreWriteFailure => shape(method, `${where}${why}`) as CoreWriteFailure;
  if (!isRecord(v) || !isCount(v.id) || !isCount(v.size) || !Array.isArray(v.entries)) return bad('');
  const seqs = v.seqs === undefined ? null : Array.isArray(v.seqs) && v.seqs.every(isCount) ? (v.seqs as number[]) : undefined;
  if (seqs === undefined) return bad('.seqs');
  const entries: CoreHistoryEntry[] = [];
  for (const [i, e] of v.entries.entries()) {
    if (!isRecord(e) || !isCount(e.seq) || typeof e.command !== 'string') return bad(`.entries[${i}]`);
    entries.push({
      seq: e.seq,
      actor: typeof e.actor === 'string' ? e.actor : 'app',
      at: typeof e.at === 'number' ? e.at : null,
      command: e.command,
      group: typeof e.group === 'string' ? e.group : null,
      batchId: typeof e.batchId === 'string' ? e.batchId : null,
      ...(isCount(e.members) ? { members: e.members } : {}),
      ...(Array.isArray(e.memberCommands) ? { memberCommands: e.memberCommands.filter((c: unknown): c is string => typeof c === 'string') } : {}),
      folds: isCount(e.folds) ? e.folds : 0,
    });
  }
  return { id: v.id, size: v.size, seqs, folds: isCount(v.folds) ? v.folds : 0, entries, entriesComplete: v.entriesComplete !== false };
}

/** P4a (S-871): `intent.history`'s reply (crates/core/src/intent_history.rs `reply`). */
export function parseHistoryReply(r: BridgeResult<unknown>): CoreWriteResult<CoreHistoryView> {
  const method = 'intent.history';
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || !Array.isArray(d.undo) || !Array.isArray(d.redo)) return shape(method, 'undo/redo');
  if (!isCount(d.seq) || !isCount(d.undoDepth) || !isCount(d.redoDepth)) return shape(method, 'seq/undoDepth/redoDepth');
  const side = (list: unknown[], name: string): CoreHistoryStep[] | CoreWriteFailure => {
    const out: CoreHistoryStep[] = [];
    for (const [i, v] of list.entries()) {
      const s = parseHistoryStep(method, v, `${name}[${i}]`);
      if ('ok' in s) return s;
      out.push(s);
    }
    return out;
  };
  const undo = side(d.undo, 'undo');
  if (!Array.isArray(undo)) return undo;
  const redo = side(d.redo, 'redo');
  if (!Array.isArray(redo)) return redo;
  const epoch = readOpenEpoch(d);
  return {
    ok: true,
    data: { seq: d.seq, ...(epoch !== undefined ? { openEpoch: epoch } : {}), undoDepth: d.undoDepth, redoDepth: d.redoDepth, undo, undoMore: d.undoMore === true, redo, redoMore: d.redoMore === true, readOnly: d.readOnly === true,
      ...(isCount(d.firstSeq) ? { firstSeq: d.firstSeq } : {}), ...(typeof d.cut === 'string' ? { cut: d.cut } : {}) },
  };
}

export function parsePutDataReply(r: BridgeResult<unknown>): CoreWriteResult<CorePutDataReply> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d)) return shape('entity.putData', 'not an object');
  const ref = typeof d.ref === 'string' ? d.ref : null;
  const seq = isCount(d.seq) ? d.seq : null;
  return { ok: true, data: { ref, seq, raw: d } };
}

// ---------------------------------------------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------------------------------------------

/** The write-side refusals the app makes before it asks the core (each mirrors a core rule, so nothing is sent). */
export function refuse<T>(errorCode: string, error: string, details?: unknown): CoreWriteResult<T> {
  return { ok: false, errorCode, error, ...(details !== undefined ? { details } : {}), retryable: false };
}

/**
 * The up-front refusals of every write: no project; the close barrier (§8.1, mgmt ruling N-1: once S2 starts a close,
 * no write joins it; the core's own `ENGINE_BUSY {why: closing}` maps to the same `PROJECT_CLOSING`, never retryable,
 * red team S10); READ_ONLY on a
 * document the core opened read-only (doc 12 §2.2 Notices). Nothing is sent when one applies.
 */
export function readOnlyRefusal<T>(): CoreWriteResult<T> | null {
  const state = getCurrentCoreProject();
  if (!state) return refuse('NO_PROJECT', 'No core project is open.');
  if (isCoreProjectClosing()) {
    return { ok: false, errorCode: PROJECT_CLOSING, error: PROJECT_CLOSING_MESSAGE, details: { why: 'closing' }, retryable: false };
  }
  if (!state.readOnly) return null;
  const why = state.readOnlyWhy ?? state.mode;
  return refuse('READ_ONLY', `The project is read-only: ${why}`, { why });
}

function envelope(opts: CoreWriteOptions): Record<string, unknown> {
  return {
    actor: opts.actor,
    ...(opts.group !== undefined ? { group: opts.group } : {}),
    ...(opts.baseSeq !== undefined ? { baseSeq: opts.baseSeq } : {}),
  };
}

/** An undo or redo carries no group; its base goes with the open it was read in, which the engine checks. */
function stepEnvelope(opts: CoreWriteOptions): Record<string, unknown> {
  return {
    ...envelope({ actor: opts.actor, baseSeq: opts.baseSeq }),
    ...(opts.baseSeq !== undefined && opts.baseEpoch !== undefined ? { baseEpoch: opts.baseEpoch } : {}),
  };
}

export interface CoreIntentClient {
  /** One intent. A data intent (`entity.setData`) is refused here: use {@link CoreIntentClient.setData}. */
  submit(intent: CoreIntent, opts: CoreWriteOptions): Promise<CoreWriteResult<CoreSubmitReply>>;
  /** Several intents as ONE `intent.batch` (all or nothing, one seq). Data writes are never members (§8). */
  batch(intents: readonly CoreIntent[], opts: CoreWriteOptions): Promise<CoreWriteResult<CoreSubmitReply>>;
  /** `entity.setData {target, key, ref, ...}` through `intent.submit`; never with `baseSeq` (§8). */
  setData(params: Record<string, unknown>, opts: CoreWriteOptions, identity?: { batchId: string; firstBaseSeq: number; firstBaseEpoch: string }): Promise<CoreWriteResult<CoreSubmitReply>>;
  /** `entity.putData {target, key, value, ...}`; never with `baseSeq`. */
  putData(params: Record<string, unknown>, opts: CoreWriteOptions): Promise<CoreWriteResult<CorePutDataReply>>;
  undo(opts: CoreWriteOptions): Promise<CoreWriteResult<CoreStepReply>>;
  redo(opts: CoreWriteOptions): Promise<CoreWriteResult<CoreStepReply>>;
  log(fromSeq: number, limit: number): Promise<CoreWriteResult<CoreLogPage>>;
  /** P4a (S-871, D-679): the top of the undo and redo stacks (`intent.history`, a read; never moves either stack). */
  history(limit: number): Promise<CoreWriteResult<CoreHistoryView>>;
  /**
   * S-504 (D31, obligation 8): send an `intent.submit {command: "intent.batch"}` request EXACTLY as given (built by
   * {@link buildIntentBatchRequest} and persisted before its first send). Only the up-front refusals apply.
   */
  sendBatchRequest(request: Record<string, unknown>): Promise<CoreWriteResult<CoreSubmitReply>>;
}

/**
 * S-504: the `intent.submit` params of a multi-intent batch (one seq, one line), or the refusal of a member that may
 * not be in one. `batch` adds the D31 identity (`batchId`, `firstBaseSeq`, `firstBaseEpoch`); without it the params are
 * exactly what `batch()` sent before track B.
 */
export function buildIntentBatchRequest(
  intents: readonly CoreIntent[],
  opts: CoreWriteOptions,
  batch?: { batchId: string; firstBaseSeq: number; firstBaseEpoch: string }
): { ok: true; request: Record<string, unknown> } | CoreWriteFailure {
  if (intents.length < 2) return { ok: false, errorCode: 'INVALID_PARAMS', error: 'a batch request holds at least two intents', retryable: false };
  for (const [i, m] of intents.entries()) {
    if (m.command === INTENT_BATCH) return { ok: false, errorCode: 'INVALID_PARAMS', error: `intents[${i}]: a batch is never nested`, retryable: false };
    if (isDataCommand(m.command)) {
      return { ok: false, errorCode: 'INVALID_PARAMS', error: `intents[${i}]: ${m.command} is never a batch member: submit it alone`, retryable: false };
    }
  }
  return {
    ok: true,
    request: {
      command: INTENT_BATCH,
      params: { intents: intents.map((m) => ({ command: m.command, params: m.params })) },
      ...envelope(opts),
      ...(batch ? { batchId: batch.batchId, firstBaseSeq: batch.firstBaseSeq, firstBaseEpoch: batch.firstBaseEpoch } : {}),
    },
  };
}

function isDataCommand(command: string): boolean {
  return command === ENTITY_SET_DATA || command === 'entity.putData' || command === 'data.put';
}

/** The client over an engine getter (the shared engine is replaced on reconnect, so it is fetched per call). */
export function makeCoreIntentClient(getEngine: () => Promise<CoreIntentEngine>): CoreIntentClient {
  const call = async <T>(
    run: (e: CoreIntentEngine) => Promise<BridgeResult<unknown>>,
    parse: (r: BridgeResult<unknown>) => CoreWriteResult<T>,
    mutation?: { method: string; params: Record<string, unknown> },
    beforeSingleSubmit?: () => void
  ): Promise<CoreWriteResult<T>> => {
    try {
      const engine = await getEngine();
      assertCoreOperationCurrent();
      beforeSingleSubmit?.();
      const received = mutation && beginCoreMutation(mutation.method, mutation.params);
      const reply = parse(await run(engine));
      received?.(reply);
      assertCoreMutationContinuation();
      return reply;
    } catch (err: unknown) {
      return { ok: false, errorCode: err instanceof CoreMutationUncertainError ? 'UNCERTAIN' : 'ENGINE_ERROR', error: err instanceof Error ? err.message : String(err), retryable: false };
    }
  };
  return {
    async submit(intent: CoreIntent, opts: CoreWriteOptions): Promise<CoreWriteResult<CoreSubmitReply>> {
      if (intent.command === INTENT_BATCH) return refuse('INVALID_PARAMS', 'a batch is submitted with batch()');
      if (isDataCommand(intent.command)) return refuse('INVALID_PARAMS', `${intent.command} is a data write: use setData/putData`);
      const ro = readOnlyRefusal<CoreSubmitReply>();
      if (ro) return ro;
      return call(
        (e) => e.coreIntentSubmit({ command: intent.command, params: intent.params, ...envelope(opts) }),
        (r) => parseSubmitReply('intent.submit', r),
        { method: intent.command, params: { ...intent.params, ...envelope(opts) } },
        opts.beforeSingleSubmit
      );
    },
    async batch(intents: readonly CoreIntent[], opts: CoreWriteOptions): Promise<CoreWriteResult<CoreSubmitReply>> {
      if (intents.length === 0) return refuse('INVALID_PARAMS', 'a batch holds at least one intent');
      for (const [i, m] of intents.entries()) {
        if (m.command === INTENT_BATCH) return refuse('INVALID_PARAMS', `intents[${i}]: a batch is never nested`);
        if (isDataCommand(m.command)) {
          return refuse('INVALID_PARAMS', `intents[${i}]: ${m.command} is never a batch member: submit it alone`);
        }
      }
      const ro = readOnlyRefusal<CoreSubmitReply>();
      if (ro) return ro;
      if (intents.length === 1) return this.submit(intents[0] as CoreIntent, opts);
      const built = buildIntentBatchRequest(intents, opts);
      if (!built.ok) return built;
      return call((e) => e.coreIntentSubmit(built.request), (r) => parseSubmitReply('intent.batch', r), { method: INTENT_BATCH, params: built.request });
    },
    async sendBatchRequest(request: Record<string, unknown>): Promise<CoreWriteResult<CoreSubmitReply>> {
      if (request.command !== INTENT_BATCH) return refuse('INVALID_PARAMS', 'sendBatchRequest sends an intent.batch only');
      const ro = readOnlyRefusal<CoreSubmitReply>();
      if (ro) return ro;
      return call((e) => e.coreIntentSubmit(request), (r) => parseSubmitReply('intent.batch', r), { method: INTENT_BATCH, params: request });
    },
    async setData(params: Record<string, unknown>, opts: CoreWriteOptions, identity?: { batchId: string; firstBaseSeq: number; firstBaseEpoch: string }): Promise<CoreWriteResult<CoreSubmitReply>> {
      if (opts.baseSeq !== undefined) return refuse('INVALID_PARAMS', 'entity.setData orders by its key, never by baseSeq');
      const ro = readOnlyRefusal<CoreSubmitReply>();
      if (ro) return ro;
      return call(
        (e) => e.coreIntentSubmit({ command: ENTITY_SET_DATA, params, ...envelope({ actor: opts.actor, group: opts.group }), ...identity }),
        (r) => parseSubmitReply(ENTITY_SET_DATA, r),
        { method: ENTITY_SET_DATA, params: { ...params, ...envelope(opts), ...identity } }
      );
    },
    async putData(params: Record<string, unknown>, opts: CoreWriteOptions): Promise<CoreWriteResult<CorePutDataReply>> {
      if (opts.baseSeq !== undefined) return refuse('INVALID_PARAMS', 'entity.putData orders by its key, never by baseSeq');
      const ro = readOnlyRefusal<CorePutDataReply>();
      if (ro) return ro;
      return call(
        (e) => e.coreEntityPutData({ ...params, actor: opts.actor, ...(opts.group !== undefined ? { group: opts.group } : {}) }),
        parsePutDataReply,
        { method: 'entity.putData', params: { ...params, ...envelope(opts) } }
      );
    },
    async undo(opts: CoreWriteOptions): Promise<CoreWriteResult<CoreStepReply>> {
      const ro = readOnlyRefusal<CoreStepReply>();
      if (ro) return ro;
      return call((e) => e.coreIntentStep(true, { ...stepEnvelope(opts), ...(opts.redo === false && opts.baseSeq !== undefined && opts.baseEpoch !== undefined ? { redo: false } : {}) }), (r) => parseStepReply(true, r));
    },
    async redo(opts: CoreWriteOptions): Promise<CoreWriteResult<CoreStepReply>> {
      const ro = readOnlyRefusal<CoreStepReply>();
      if (ro) return ro;
      return call((e) => e.coreIntentStep(false, stepEnvelope(opts)), (r) => parseStepReply(false, r));
    },
    async log(fromSeq: number, limit: number): Promise<CoreWriteResult<CoreLogPage>> {
      return call((e) => e.coreIntentLog({ fromSeq, limit }), parseLogReply);
    },
    async history(limit: number): Promise<CoreWriteResult<CoreHistoryView>> {
      if (!Number.isInteger(limit) || limit < 1 || limit > CORE_HISTORY_LIMIT_MAX) return refuse('INVALID_PARAMS', `limit must be 1..${CORE_HISTORY_LIMIT_MAX}`);
      return call(
        (e) => (e.coreIntentHistory ? e.coreIntentHistory({ limit }) : Promise.resolve({ ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'this engine does not serve intent.history' })),
        parseHistoryReply
      );
    },
  };
}

let override: CoreIntentClient | null = null;

/** The app's client: the shared engine (lazily imported, so this module stays out of the engine's load graph). */
export function coreIntentClient(): CoreIntentClient {
  if (override) return override;
  return makeCoreIntentClient(async (): Promise<CoreIntentEngine> => {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    return getSharedEngine();
  });
}

/** Test seam: route every write to `client` (null: the shared engine). */
export function _setCoreIntentClientForTests(client: CoreIntentClient | null): void {
  override = client;
}
