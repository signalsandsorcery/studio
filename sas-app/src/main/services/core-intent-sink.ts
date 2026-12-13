/**
 * S-731 (Steve D-577 "Move it into the song"; Mac A's rulings on #68 and #74): the intent log of a project of the
 * engine core goes into the song package, never the music DB. The core holds the truth, its action log
 * `actions/log.jsonl` (`actions.append` / `get` / `info` / `compact`, sas-engine-core ADR 0006 amendment S-731, core
 * e760c737): opaque entries, the core reads only `kind`.
 *
 * - **Sessions.** One per adopted core project (`onCoreProjectStateChanged`, outside the opening window), ended when
 *   it closes or another is adopted. A Save As keeps the session (`onCoreProjectMoved` adds the copy's ref: the core
 *   moves the open document and copies the log into the copy), so the queue follows the ref across it (ruling 2). An
 *   intent's handle names the session it began in (`dest: 'sink'`): its outcome lands there or nowhere, never in the
 *   DB (ruling 1).
 * - **One terminal entry per intent** (`{kind: "intent", ...}`), queued at its end. A flush sends at most
 *   {@link FLUSH_MAX_ENTRIES} entries in one `actions.append`, one in flight at a time, {@link FLUSH_DELAY_MS} after the
 *   first queued entry: a busy UI costs at most about one core call a second. The queue is bounded
 *   ({@link QUEUE_MAX_ENTRIES}, {@link QUEUE_MAX_BYTES}): past it the oldest are dropped, with one warn line.
 * - **No provisional seqs (ruling 3).** A record has a seq only once its append answered (the core's). Entries still
 *   queued (or running) are read back as `pending: true`, without a seq, so a client's `since` cursor never skips.
 * - **Never the DB.** `ENGINE_BUSY` and `WRITER_BUSY` keep the batch queued and retry (a Save As). Any other refusal
 *   (the trial guard's `TRIAL_METHOD_REFUSED`, `READ_ONLY`, `MODEL_LIMIT_EXCEEDED`, a core without `actions.*`) drops it
 *   with one warn line per code per session, and the song's log is no longer durable for the session. #74 AMEND 1:
 *   observers (run timelines) still hear every dropped record (seq 0: never a read's seq), and the session takes no
 *   new intent (`accepts`): they go to the ring, whose observers hear them as before. A run's end flushes first
 *   (`IntentLog.flushSink`). Consent audit records never come here (ruling 3: the package is shareable).
 * - **The close.** The app-data close hook flushes before the close starts (bounded, as panel data): intents still
 *   running are appended as `status: "pending"`. Then the session ends; nothing is sent into the next project.
 * - **Compaction (Q3).** At {@link COMPACT_AT_BYTES} (the core caps the log at 64 MiB) the app appends
 *   `{kind: "compacted", droppedThrough}` and asks `actions.compact {throughSeq, markerSeq}`, keeping the newest half.
 *   `actions.info.compactionPending` keeps a second marker from stacking before the commit.
 * - **No autosave arm (ruling 4).** The core arms none for these lines: they ride the next commit and the close.
 */

import { getCurrentCoreProject, isCoreProjectClosing, isCoreProjectOpening, onCoreProjectMoved, onCoreProjectStateChanged } from './core-project-state';
import { addCoreAppDataCloseHook } from './core-app-data';
import { getEngineCapabilities } from './engine-capabilities';
import {
  IntentLog,
  serializeParams,
  type IntentOutcome,
  type IntentReadPage,
  type IntentReadRow,
  type IntentRecord,
  type IntentSinkPort,
  type IntentUndoFields,
  type NewIntent,
} from './intent-log';
import { isActor } from '../../shared/types/actor';

// ---------------------------------------------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------------------------------------------

export type ActionsResult<T> = { ok: true; value: T } | { ok: false; errorCode: string; error: string; details?: unknown };

/** One stored line, as `actions.get` serves it. */
export interface ActionsLine {
  seq: number;
  at: number;
  actor: string;
  batch?: { first: number; n: number };
  entry: Record<string, unknown>;
}

export interface ActionsPage {
  entries: ActionsLine[];
  firstSeq: number;
  lastSeq: number;
  nextSeq: number;
  openEpoch: string;
}

export interface ActionsInfo {
  firstSeq: number;
  lastSeq: number;
  bytes: number;
  compactionPending: boolean;
  openEpoch: string;
}

/** The core's four action-log methods (core-only, uncatalogued; `system.methods` lists them). */
export interface CoreActionsClient {
  append(entries: Array<Record<string, unknown>>, actor: string): Promise<ActionsResult<{ firstSeq: number; lastSeq: number }>>;
  get(fromSeq: number, limit?: number): Promise<ActionsResult<ActionsPage>>;
  info(): Promise<ActionsResult<ActionsInfo>>;
  compact(throughSeq: number, markerSeq: number): Promise<ActionsResult<{ accepted: boolean; firstSeq: number }>>;
}

/** The engine call the client sends through (`scene-project-midi.ts` `coreAppDataCall`, allow-listed). */
export interface CoreActionsEngine {
  coreAppDataCall(method: string, params: Record<string, unknown>): Promise<{ ok: boolean; data?: unknown; error?: string; errorCode?: string; details?: unknown }>;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const rec = (d: unknown): Record<string, unknown> | null => (d !== null && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : null);

export function makeCoreActionsClient(getEngine: () => Promise<CoreActionsEngine>): CoreActionsClient {
  const call = async <T>(method: string, params: Record<string, unknown>, parse: (d: unknown) => T | null): Promise<ActionsResult<T>> => {
    try {
      const engine = await getEngine();
      const r = await engine.coreAppDataCall(method, params);
      if (!r.ok) return { ok: false, errorCode: r.errorCode ?? 'ENGINE_ERROR', error: r.error ?? `${method} failed`, details: r.details };
      const v = parse(r.data);
      return v === null ? { ok: false, errorCode: 'REPLY_SHAPE', error: `${method}: an unexpected reply` } : { ok: true, value: v };
    } catch (err: unknown) {
      return { ok: false, errorCode: 'ENGINE_ERROR', error: err instanceof Error ? err.message : String(err) };
    }
  };
  return {
    append: (entries, actor) =>
      call('actions.append', { entries, actor }, (d) => {
        const o = rec(d);
        const f = num(o?.firstSeq);
        const l = num(o?.lastSeq);
        return f === null || l === null ? null : { firstSeq: f, lastSeq: l };
      }),
    get: (fromSeq, limit) =>
      call('actions.get', { fromSeq, ...(limit !== undefined ? { limit } : {}) }, (d) => {
        const o = rec(d);
        const f = num(o?.firstSeq);
        const l = num(o?.lastSeq);
        const n = num(o?.nextSeq);
        if (!o || !Array.isArray(o.entries) || f === null || l === null || n === null || typeof o.openEpoch !== 'string') return null;
        return { entries: o.entries as ActionsLine[], firstSeq: f, lastSeq: l, nextSeq: n, openEpoch: o.openEpoch };
      }),
    info: () =>
      call('actions.info', {}, (d) => {
        const o = rec(d);
        const f = num(o?.firstSeq);
        const l = num(o?.lastSeq);
        const b = num(o?.bytes);
        if (f === null || l === null || b === null || typeof o?.compactionPending !== 'boolean' || typeof o.openEpoch !== 'string') return null;
        return { firstSeq: f, lastSeq: l, bytes: b, compactionPending: o.compactionPending, openEpoch: o.openEpoch };
      }),
    compact: (throughSeq, markerSeq) =>
      call('actions.compact', { throughSeq, markerSeq }, (d) => {
        const o = rec(d);
        const f = num(o?.firstSeq);
        return o?.accepted === true && f !== null ? { accepted: true, firstSeq: f } : null;
      }),
  };
}

let clientOverride: CoreActionsClient | null = null;

/** The client over the shared engine (its `coreAppDataCall`), or the test seam's. */
export function coreActionsClient(): CoreActionsClient {
  if (clientOverride) return clientOverride;
  return makeCoreActionsClient(async (): Promise<CoreActionsEngine> => {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    return getSharedEngine() as unknown as CoreActionsEngine;
  });
}

/** Test seam. */
export function _setCoreActionsClientForTests(client: CoreActionsClient | null): void {
  clientOverride = client;
}

// ---------------------------------------------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------------------------------------------

/** A flush runs this long after the first queued entry (or at {@link FLUSH_MAX_ENTRIES}). */
export const FLUSH_DELAY_MS = 1_000;
/** The core's most entries in one `actions.append`. */
export const FLUSH_MAX_ENTRIES = 256;
/** The core's most bytes of one entry, canonical (an entry over it has its params cut to the truncation marker). */
export const ENTRY_MAX_BYTES = 64 * 1024;
/** `error` text kept in an entry. */
export const ERROR_MAX_CHARS = 2_048;
/** `eventTypes` kept in an entry. */
export const EVENT_TYPES_MAX = 64;
/** The queue's bound: past it the oldest entries are dropped (one warn line a session). */
export const QUEUE_MAX_ENTRIES = 4_096;
export const QUEUE_MAX_BYTES = 8 * 1024 * 1024;
/** Q3 (the core caps the log at 64 MiB): past this the app compacts, keeping the newest half. */
export const COMPACT_AT_BYTES = 32 * 1024 * 1024;
/** NIT 2: `actions.info` is asked after a flush only once this many bytes were appended since it was last asked. */
export const COMPACT_CHECK_BYTES = 1024 * 1024;
/** The core's page. */
const PAGE = 1_000;
/** A read waits at most this long for the flush in flight. */
export const READ_WAIT_MS = 1_000;
/** The refusals a batch waits out (retried): a Save As, a busy writer. */
const RETRYABLE = new Set(['ENGINE_BUSY', 'WRITER_BUSY']);

/** The record of an intent as it is appended (an `IntentRecord` without its seq). */
type Pending = Omit<IntentRecord, 'seq'>;

interface Queued {
  key: number;
  rec: Pending;
  bytes: number;
}

interface Session {
  id: number;
  /** The project refs (`core:<path>`) of this open: the adopted one, then each Save As copy's. */
  ids: Set<string>;
  /** Keys of the intents begun in this session and not yet queued (running). */
  running: Map<number, Pending>;
  queue: Queued[];
  queuedBytes: number;
  /** The codes this session warned about once. */
  warned: Set<string>;
  durable: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<void> | null;
  /** Entries sent and not yet answered (not served as pending: a page may already hold them). */
  sending: Queued[];
  compacting: boolean;
  /** NIT 2: bytes appended since the log's size was last asked (`actions.info` is asked at most every COMPACT_CHECK_BYTES). */
  sinceCheck: number;
  /** NIT 1: a compaction was refused in this session: no further marker is appended. */
  compactRefused: boolean;
}

function canonicalBytes(v: unknown): number {
  return Buffer.byteLength(JSON.stringify(v) ?? 'null', 'utf8');
}

/** The entry of one intent: bounded so the core always takes it (its params cut to the marker past 64 KiB). */
export function entryOf(r: Pending): Record<string, unknown> {
  const e: Record<string, unknown> = {
    kind: 'intent',
    intentId: r.intentId,
    actor: r.actor,
    tool: r.tool,
    params: r.params,
    status: r.status,
    error: r.error === null ? null : r.error.slice(0, ERROR_MAX_CHARS),
    eventTypes: r.eventTypes.slice(0, EVENT_TYPES_MAX),
    jobId: r.jobId,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    ...(r.fieldKeys ? { fieldKeys: r.fieldKeys } : {}),
    ...(r.inverse !== undefined ? { inverse: r.inverse } : {}),
    ...(r.coreProjectRef ? { coreProjectRef: r.coreProjectRef } : {}),
    ...(r.openAtClose ? { openAtClose: true } : {}),
  };
  if (canonicalBytes(e) > ENTRY_MAX_BYTES - 512) {
    const keys = r.params !== null && typeof r.params === 'object' ? Object.keys(r.params as Record<string, unknown>) : [];
    e.params = { _truncated: true, bytes: canonicalBytes(r.params), keys };
    delete e.inverse;
    delete e.fieldKeys;
  }
  return e;
}

/** A stored line back as a record (`IntentRecord`), or null when it is not an intent entry. */
export function recordOfLine(line: ActionsLine, ref: string): IntentRecord | null {
  const e = line.entry;
  if (e.kind === 'compacted') {
    return {
      seq: line.seq,
      intentId: `compacted_${line.seq}`,
      projectId: null,
      actor: { participantId: 'system', kind: 'system', surface: 'internal', verified: false },
      tool: '(compacted)',
      params: { droppedThrough: e.droppedThrough ?? null },
      status: 'applied',
      error: null,
      eventTypes: [],
      jobId: null,
      startedAt: new Date(line.at).toISOString(),
      endedAt: new Date(line.at).toISOString(),
      coreProjectRef: ref,
    };
  }
  if (e.kind !== 'intent' || typeof e.intentId !== 'string' || typeof e.tool !== 'string') return null;
  const status = e.status === 'pending' || e.status === 'applied' || e.status === 'failed' || e.status === 'refused' ? e.status : 'failed';
  const coreSeqs = rec(e.inverse)?.core !== undefined ? (rec(rec(e.inverse)?.core)?.seqs as number[] | undefined) : undefined;
  return {
    seq: line.seq,
    intentId: e.intentId,
    projectId: null,
    actor: isActor(e.actor) ? e.actor : { participantId: 'unknown', kind: 'system', surface: 'internal', verified: false },
    tool: e.tool,
    params: e.params ?? null,
    status,
    error: typeof e.error === 'string' ? e.error : null,
    eventTypes: Array.isArray(e.eventTypes) ? e.eventTypes.filter((t: unknown): t is string => typeof t === 'string') : [],
    jobId: typeof e.jobId === 'string' ? e.jobId : null,
    startedAt: typeof e.startedAt === 'string' ? e.startedAt : new Date(line.at).toISOString(),
    endedAt: typeof e.endedAt === 'string' ? e.endedAt : null,
    ...(rec(e.fieldKeys) ? { fieldKeys: e.fieldKeys as IntentRecord['fieldKeys'] } : {}),
    ...(e.inverse !== undefined ? { inverse: e.inverse } : {}),
    ...(Array.isArray(coreSeqs) ? { coreSeqs } : {}),
    ...(e.openAtClose === true ? { openAtClose: true } : {}),
    coreProjectRef: ref,
  };
}

export interface CoreIntentSinkOptions {
  client?: () => CoreActionsClient;
  /**
   * Whether the core may be asked to compact (default: not while the trial allowlist is on, whose every mode denies
   * `actions.compact`: no marker is appended for a compaction that would be refused).
   */
  compactAllowed?: () => boolean;
  /** Whether the open core serves `actions.*` (default: `system.methods` lists `actions.append`). */
  served?: () => boolean;
  warn?: (line: string) => void;
  now?: () => number;
  /** Test seam: timers. */
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (t: ReturnType<typeof setTimeout>) => void;
}

export class CoreIntentSink implements IntentSinkPort {
  private session: Session | null = null;
  private nextSession = 1;
  private nextKey = 1;
  private readonly client: () => CoreActionsClient;
  private readonly served: () => boolean;
  private readonly compactAllowed: () => boolean;
  private readonly warn: (line: string) => void;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (t: ReturnType<typeof setTimeout>) => void;
  /** Keys of the sessions that ended: an outcome for one is dropped (its session's close appended it pending). */
  private readonly ended = new Set<number>();

  constructor(opts: CoreIntentSinkOptions = {}) {
    this.client = opts.client ?? coreActionsClient;
    this.served = opts.served ?? ((): boolean => getEngineCapabilities().methods?.includes('actions.append') === true);
    this.compactAllowed =
      opts.compactAllowed ??
      ((): boolean => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
        const { trialAllowlistActive } = require('./trial-core-guards') as typeof import('./trial-core-guards');
        return !trialAllowlistActive();
      });
    this.warn = opts.warn ?? ((l: string): void => console.warn(l));
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((t) => clearTimeout(t));
  }

  /**
   * Follow the current core project (`onCoreProjectStateChanged`, which fires when one is adopted or closed, never at
   * an in-place update): no project ends the session; a project this session does not know starts a new one. The
   * opening window is skipped (the outgoing project is still current then).
   */
  sync(): void {
    if (isCoreProjectOpening()) return;
    const cur = getCurrentCoreProject();
    if (!cur) {
      this.end('the project closed');
      return;
    }
    if (this.session && !this.session.ids.has(cur.id)) this.end('another project was opened');
    if (!this.session) this.start(cur.id);
  }

  /** Save As moved the open document to `newId` (`saveCoreProjectAs`): the session continues on the copy (ruling 2). */
  movedTo(newId: string): void {
    this.session?.ids.add(newId);
  }

  /** The ref this session reads under: the current project's, when it is this session's. */
  private currentRef(): string | null {
    const id = getCurrentCoreProject()?.id ?? null;
    return id !== null && this.session?.ids.has(id) ? id : null;
  }

  private start(id: string): void {
    this.session = {
      id: this.nextSession++,
      ids: new Set([id]),
      running: new Map(),
      queue: [],
      queuedBytes: 0,
      warned: new Set(),
      durable: true,
      timer: null,
      inFlight: null,
      sending: [],
      compacting: false,
      // The first flush of a session asks once (the log may be large from an earlier session).
      sinceCheck: COMPACT_CHECK_BYTES,
      compactRefused: false,
    };
  }

  private end(why: string): void {
    const s = this.session;
    if (!s) return;
    if (s.timer) this.clearTimer(s.timer);
    const lost = s.queue.length + s.running.size;
    if (lost > 0) this.warn(`[IntentLog] ${lost} action(s) of the core song never reached its log (${why}); none was written anywhere else`);
    this.ended.add(s.id);
    this.session = null;
  }

  /**
   * AMEND 1 (#74): a session whose log refused a batch (not durable) takes no new intent: they go to the ring, whose
   * observers (run timelines) hear them as before. Mutation: the `durable` check dropped.
   */
  accepts(ref: string): boolean {
    return this.session !== null && this.session.durable && !isCoreProjectClosing() && this.served() && this.currentRef() === ref;
  }

  serves(ref: string): boolean {
    return this.session !== null && this.served() && this.currentRef() === ref;
  }

  isDurable(): boolean {
    return this.session !== null && this.served() && this.session.durable;
  }

  begin(intent: NewIntent): { key: number; session: number } | null {
    const s = this.session;
    if (!s) return null;
    const key = this.nextKey++;
    const rec: Pending = {
      intentId: intent.intentId,
      projectId: null,
      actor: intent.actor,
      tool: intent.tool,
      params: JSON.parse(serializeParams(intent.params)) as unknown,
      status: intent.status,
      error: intent.error ?? null,
      eventTypes: [],
      jobId: null,
      startedAt: intent.startedAt,
      endedAt: intent.status === 'pending' ? null : intent.startedAt,
      ...(intent.fieldKeys ? { fieldKeys: intent.fieldKeys } : {}),
      ...(intent.coreProjectRef ? { coreProjectRef: intent.coreProjectRef, inverse: { core: { ref: intent.coreProjectRef } } } : {}),
    };
    if (intent.status === 'pending') s.running.set(key, rec);
    else this.enqueue(s, key, rec);
    return { key, session: s.id };
  }

  complete(session: number, key: number, outcome: IntentOutcome): void {
    const s = this.session;
    if (!s || s.id !== session) {
      if (this.ended.has(session)) this.warnOnce(null, 'late', '[IntentLog] an action of a closed core song ended after its close: its outcome is not written (the song holds it as pending)');
      return;
    }
    const rec = s.running.get(key);
    if (!rec) return;
    s.running.delete(key);
    rec.status = outcome.status;
    rec.error = outcome.error ?? null;
    rec.eventTypes = outcome.eventTypes;
    rec.jobId = outcome.jobId ?? null;
    rec.endedAt = outcome.endedAt;
    this.enqueue(s, key, rec);
  }

  recordUndo(session: number, key: number, undo: IntentUndoFields): void {
    const s = this.session;
    if (!s || s.id !== session) return;
    const rec = s.running.get(key) ?? s.queue.find((q) => q.key === key)?.rec;
    if (!rec) {
      this.warnOnce(s, 'late-undo', '[IntentLog] an action\'s undo record came after its entry was sent: not written');
      return;
    }
    if (undo.fieldKeys !== undefined) rec.fieldKeys = undo.fieldKeys;
    if (undo.inverse !== undefined) rec.inverse = JSON.parse(JSON.stringify(undo.inverse)) as unknown;
    if (undo.checkpointId !== undefined) rec.checkpointId = undo.checkpointId;
    const q = s.queue.find((x) => x.key === key);
    if (q) {
      s.queuedBytes -= q.bytes;
      q.bytes = canonicalBytes(entryOf(rec));
      s.queuedBytes += q.bytes;
    }
  }

  private enqueue(s: Session, key: number, rec: Pending): void {
    // AMEND 1: a session whose log refused a batch sends no more (its intents still reach observers).
    if (!s.durable) {
      this.notifyDropped([{ key, rec, bytes: 0 }]);
      return;
    }
    const bytes = canonicalBytes(entryOf(rec));
    s.queue.push({ key, rec, bytes });
    s.queuedBytes += bytes;
    let dropped = 0;
    while (s.queue.length > QUEUE_MAX_ENTRIES || s.queuedBytes > QUEUE_MAX_BYTES) {
      const old = s.queue.shift();
      if (!old) break;
      s.queuedBytes -= old.bytes;
      dropped++;
      this.notifyDropped([old]);
    }
    if (dropped > 0) {
      s.durable = false;
      this.warnOnce(s, 'queue', `[IntentLog] the core song's action queue is full: the oldest actions were dropped (never written anywhere else)`);
    }
    if (s.queue.length >= FLUSH_MAX_ENTRIES) void this.flush();
    else if (!s.timer) s.timer = this.setTimer(() => void this.flush(), FLUSH_DELAY_MS);
  }

  private warnOnce(s: Session | null, code: string, line: string): void {
    if (s) {
      if (s.warned.has(code)) return;
      s.warned.add(code);
    }
    this.warn(line);
  }

  /** Send the queue, one `actions.append` at a time; resolves when nothing it could send is left. */
  flush(): Promise<void> {
    const s = this.session;
    if (!s) return Promise.resolve();
    if (s.timer) {
      this.clearTimer(s.timer);
      s.timer = null;
    }
    if (s.inFlight) return s.inFlight;
    if (s.queue.length === 0) return Promise.resolve();
    const run = (async (): Promise<void> => {
      while (this.session === s && s.queue.length > 0) {
        const batch = s.queue.splice(0, FLUSH_MAX_ENTRIES);
        s.queuedBytes -= batch.reduce((n, q) => n + q.bytes, 0);
        s.sending = batch;
        const r = await this.client().append(batch.map((q) => entryOf(q.rec)), 'app');
        s.sending = [];
        if (this.session !== s) return;
        if (r.ok) {
          s.sinceCheck += batch.reduce((n, q) => n + q.bytes, 0);
          for (const [i, q] of batch.entries()) IntentLog.getInstance().notifyRecord({ ...q.rec, seq: r.value.firstSeq + i });
          continue;
        }
        if (RETRYABLE.has(r.errorCode)) {
          // A Save As (or a busy writer): the batch waits at the head of the queue and is sent again.
          s.queue.unshift(...batch);
          s.queuedBytes += batch.reduce((n, q) => n + q.bytes, 0);
          if (!s.timer) s.timer = this.setTimer(() => void this.flush(), FLUSH_DELAY_MS);
          return;
        }
        s.durable = false;
        this.warnOnce(s, r.errorCode, `[IntentLog] the core song's action log refused ${batch.length} action(s) (${r.errorCode}: ${r.error}): dropped, never written to the music DB`);
        // AMEND 1: observers (run timelines) still hear them, unstored (seq 0, never a read's seq).
        this.notifyDropped(batch);
        // What is queued behind it goes the same way; new intents go to the ring (`accepts`).
        const rest = s.queue.splice(0);
        s.queuedBytes = 0;
        this.notifyDropped(rest);
      }
    })().finally(() => {
      s.inFlight = null;
      void this.maybeCompact(s);
    });
    s.inFlight = run;
    return run;
  }

  /** AMEND 1: records the song's log did not take, told to observers once, with seq 0 (no stored seq). */
  private notifyDropped(items: Queued[]): void {
    for (const q of items) {
      // #74 MERGE NIT 1: kept in the ring too, so a reader of the song (headless) still finds it.
      IntentLog.getInstance().keepUnstored(q.rec);
      IntentLog.getInstance().notifyRecord({ ...q.rec, seq: 0 });
    }
  }

  /**
   * Q3: past {@link COMPACT_AT_BYTES}, a marker and `actions.compact` keep the newest half (once per commit). NIT 2:
   * `actions.info` is asked at most once per {@link COMPACT_CHECK_BYTES} appended. NIT 1: never when the core would
   * refuse the compaction (the trial guard), nor again in a session where one was refused, so no stray marker stacks.
   */
  private async maybeCompact(s: Session): Promise<void> {
    if (s.compacting || this.session !== s || s.queue.length > 0 || !s.durable) return;
    if (s.compactRefused || s.sinceCheck < COMPACT_CHECK_BYTES || !this.compactAllowed()) return;
    s.compacting = true;
    s.sinceCheck = 0;
    try {
      const c = this.client();
      const i = await c.info();
      if (!i.ok || i.value.compactionPending || i.value.bytes <= COMPACT_AT_BYTES || this.session !== s) return;
      const held = i.value.lastSeq - i.value.firstSeq + 1;
      if (held < 2) return;
      const through = i.value.firstSeq + Math.floor(held / 2) - 1;
      const m = await c.append([{ kind: 'compacted', droppedThrough: through }], 'app');
      if (!m.ok || this.session !== s) return;
      const r = await c.compact(through, m.value.firstSeq);
      if (!r.ok) {
        s.compactRefused = true;
        this.warnOnce(s, `compact:${r.errorCode}`, `[IntentLog] the core song's action log could not be compacted (${r.errorCode}: ${r.error}); no further compaction this session`);
      }
    } finally {
      s.compacting = false;
    }
  }

  /** The close (the app-data close hook): what is running is appended as pending, then everything is sent. */
  async beforeClose(): Promise<void> {
    const s = this.session;
    if (!s) return;
    // Q2: still running at the close: kept as pending, labelled "open at close" for readers.
    for (const [key, rec] of s.running) this.enqueue(s, key, { ...rec, openAtClose: true });
    s.running.clear();
    await this.flush();
  }

  /** The project closed: the session ends (nothing is sent into the next project). */
  reset(): void {
    this.end('the project closed');
  }

  /**
   * Ruling 3: the song's records after `since` (the core's, each with its seq), then the ones not yet appended as
   * `pending: true` without a seq. Waits (bounded) for the batch in flight so no entry shows twice or not at all.
   */
  async read(q: { since: number; limit: number }): Promise<IntentReadPage> {
    const s = this.session;
    if (!s) return { rows: [] };
    if (s.inFlight) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([s.inFlight, new Promise<void>((resolve) => { timer = this.setTimer(resolve, READ_WAIT_MS); })]);
      if (timer) this.clearTimer(timer);
    }
    const out: IntentReadRow[] = [];
    const r = await this.client().get(q.since + 1, Math.min(Math.max(1, q.limit), PAGE));
    // NIT 3: a page the core could not serve is said, never a silent ok (the pending rows still follow).
    const failure = r.ok ? undefined : { errorCode: r.errorCode, error: r.error };
    if (r.ok) {
      for (const line of r.value.entries) {
        const x = recordOfLine(line, this.currentRef() ?? '');
        if (x) out.push(x);
        if (out.length >= q.limit) return { rows: out };
      }
    }
    const seen = new Set(out.map((x) => x.intentId));
    const pending = [...s.sending, ...s.queue].map((x) => x.rec).concat([...s.running.values()]);
    for (const p of pending) {
      if (out.length >= q.limit) break;
      if (!seen.has(p.intentId)) out.push({ ...p, pending: true });
    }
    return failure ? { rows: out, failure } : { rows: out };
  }
}

let wired: CoreIntentSink | null = null;

/** Boot wiring: the sink, its close hook and its session follower. Idempotent. */
export function wireCoreIntentSink(opts: CoreIntentSinkOptions = {}): CoreIntentSink {
  if (wired) return wired;
  const sink = new CoreIntentSink(opts);
  addCoreAppDataCloseHook({ flush: () => sink.beforeClose(), reset: () => sink.reset() });
  onCoreProjectStateChanged(() => sink.sync());
  onCoreProjectMoved((newId) => sink.movedTo(newId));
  IntentLog.getInstance().setSink(sink);
  wired = sink;
  return sink;
}

/** Test seam. */
export function _resetCoreIntentSinkForTests(): void {
  wired = null;
}
