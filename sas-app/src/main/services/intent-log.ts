/**
 * IntentLog — the ONE append point for mutations (chat-to-DAW M0, S-387; design D invariant 1).
 *
 * `ToolRegistry.execute()` begins an intent for every top-level, non-readOnly call once its gates have passed, and
 * ends it with the outcome. Nested calls ride their parent's intent. The log NEVER breaks a tool call: a store error
 * is logged and the call goes on.
 *
 * Stores:
 * - `SqliteIntentStore` over `session_intents` (migration 095), wired at boot by `wireIntentLogStore()` once the DB is
 *   open. It checks the table exists and stays off otherwise (the migration registers only with the apply patch).
 * - `MemoryIntentStore`: a bounded in-process ring, the default (tests, a DB without the table). Its seq is per boot.
 *
 * S-731 (Steve D-577 "Move it into the song"; Mac A's rulings on #68 / #74): on a project of the engine core the log
 * goes into the song package, never the music DB. `begin()` picks each intent's destination once, and its handle
 * carries it (ruling 1): `end()` and `recordUndo()` go there and nowhere else.
 * - `sink`: the core song's action log (core-intent-sink.ts, `actions.*`), for an intent of the open core project.
 * - `ring`: a bounded in-memory ring (2,000), never durable (lost at a restart), for what may reach neither the DB nor
 *   the song. Its scope is the WHOLE core session, not only the open and close windows: an intent of a core project
 *   the sink does not take (no sink, a core without `actions.*`, a closing project, a song whose log refused a batch);
 *   any intent with no core ref begun while a core project is open (the whole session), opening or closing; and a
 *   consent audit record (`outOfSong`, #74 ruling 3) whenever a core project is open, opening or closing, whatever its
 *   ref. KNOWN ISSUE (#74 Q1): those records are not durable; the later fix is an app-level JSONL under the app's own
 *   folder, never the music DB.
 * - `store`: everything else, as before (the DB for a v1 project or none).
 * With a non-durable store (tests, no DB) nothing changes: intents with no sink stay in the store.
 */
import * as crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { Actor } from '../../shared/types/actor';
import { isActor } from '../../shared/types/actor';
import type { IntentFieldKeys } from './command-fields';
import { isCoreProjectClosing, isCoreProjectOpenOrOpening } from './core-project-state';

export type IntentStatus = 'pending' | 'applied' | 'failed' | 'refused';

export interface IntentRecord {
  seq: number;
  intentId: string;
  projectId: string | null;
  actor: Actor;
  tool: string;
  params: unknown;
  status: IntentStatus;
  error: string | null;
  eventTypes: string[];
  jobId: string | null;
  startedAt: string;
  endedAt: string | null;
  /** S-391: the concepts, resolved scope and instance keys the intent wrote (declared commands only). */
  fieldKeys?: IntentFieldKeys;
  /** S-391: `{ calls: [{ tool, params }] }` that undo it, or `{ unavailable: reason }`. */
  inverse?: unknown;
  /** S-391: `icp_<uuid>` (scoped checkpoint) or `history:<name>` (whole-project checkpoint). */
  checkpointId?: string;
  /**
   * S-487 (L5 S4, doc 12 §2.4): on a core project, the seqs the engine core gave this intent's writes (its undo is
   * the core's `intent.undo`). Stored in the `inverse` column as `{core: {seqs}}`, so no migration is needed.
   */
  coreSeqs?: number[];
  /**
   * S-487 (re-read NB1): the core project (`core:<path>`) this intent ran on. A core project has no `projects` row, so
   * `project_id` (a foreign key to `projects(id)`, migration 095) is NULL on its rows and the ref lives in the
   * free-form `inverse_json` as `{core: {ref, seqs?}}`. No migration.
   */
  coreProjectRef?: string;
  /**
   * S-731 (#74 Q2): a core song's intent that was still running when the song closed: kept as `pending`, its outcome
   * never written (readers label it "open at close").
   */
  openAtClose?: boolean;
}

/** S-487 (NB1): the `core:<path>` ref an intent's `inverse` records, or undefined. */
export function coreRefOf(inverse: unknown): string | undefined {
  if (typeof inverse !== 'object' || inverse === null) return undefined;
  const core = (inverse as Record<string, unknown>).core;
  if (typeof core !== 'object' || core === null) return undefined;
  const ref = (core as Record<string, unknown>).ref;
  return typeof ref === 'string' && ref.startsWith('core:') ? ref : undefined;
}

/** S-487: the core seqs an intent's `inverse` records (`{core: {seqs: number[]}}`), or undefined. */
export function coreSeqsOf(inverse: unknown): number[] | undefined {
  if (typeof inverse !== 'object' || inverse === null) return undefined;
  const core = (inverse as Record<string, unknown>).core;
  if (typeof core !== 'object' || core === null) return undefined;
  const seqs = (core as Record<string, unknown>).seqs;
  return Array.isArray(seqs) && seqs.every((n: unknown): n is number => typeof n === 'number') ? seqs : undefined;
}

/** S-731 (ruling 3): a record read back before its append answered: it has no seq yet. */
export type PendingIntentRecord = Omit<IntentRecord, 'seq'> & { pending: true };

/**
 * S-731 (#74 MERGE NIT 1): a core song's record its log did not take (a refused batch: listening mode), kept in the
 * in-memory ring and read back without a seq (the ring's seqs are another space).
 */
export type UnstoredIntentRecord = Omit<IntentRecord, 'seq'> & { unstored: true };

/** What a reader of the log gets: stored records, and (a core song's) pending and unstored ones. */
export type IntentReadRow = IntentRecord | PendingIntentRecord | UnstoredIntentRecord;

/** S-731: where an intent's record goes (chosen at `begin`, carried by its handle). */
export type IntentDest = 'store' | 'sink' | 'ring';

/** S-731: the core song's action log as the intent log sees it (core-intent-sink.ts implements it). */
export interface IntentSinkPort {
  /** Whether a session takes a new intent of the core project `ref` now. */
  accepts(ref: string): boolean;
  /** Whether the session reads the core project `ref`'s log. */
  serves(ref: string): boolean;
  begin(intent: NewIntent): { key: number; session: number } | null;
  complete(session: number, key: number, outcome: IntentOutcome): void;
  recordUndo(session: number, key: number, undo: IntentUndoFields): void;
  isDurable(): boolean;
  read(q: { since: number; limit: number }): Promise<IntentReadPage>;
  /** Send what is queued; resolves when nothing it could send is left. */
  flush(): Promise<void>;
}

/** S-731 (#74 NIT 3): a read of the log, and why it is incomplete when the song's log could not be read. */
export interface IntentReadPage {
  rows: IntentReadRow[];
  failure?: { errorCode: string; error: string };
}

/** S-391: what `IntentLog.recordUndo` writes into the reserved columns. */
export interface IntentUndoFields {
  fieldKeys?: IntentFieldKeys;
  inverse?: unknown;
  checkpointId?: string;
}

export interface NewIntent {
  intentId: string;
  projectId: string | null;
  actor: Actor;
  tool: string;
  params: unknown;
  status: IntentStatus;
  startedAt: string;
  error?: string;
  /** S-391: the concept field keys of a declared command (recorded at append, so refusals carry them too). */
  fieldKeys?: IntentFieldKeys;
  /** S-487 (NB1): set by `IntentLog.begin` for a core project's intent (its `projectId` is then null). */
  coreProjectRef?: string;
  /**
   * S-731 (#74 ruling 3): never into a song package, which is shareable: the consent ledger's audit records. On a core
   * project (or in its session's window) they go to the ring, never the song and never the DB.
   */
  outOfSong?: boolean;
}

export interface IntentOutcome {
  status: Exclude<IntentStatus, 'pending'>;
  error?: string;
  eventTypes: string[];
  jobId?: string;
  endedAt: string;
}

export interface IntentQuery {
  /** Rows with seq > since. */
  since?: number;
  /** S-487 (NB1): only the intents of this core project (`core:<path>`). */
  coreProjectRef?: string;
  /**
   * Scope to one project (undefined = every project; null = intents with no project and no core project). Ignored
   * when `coreProjectRef` is set.
   */
  projectId?: string | null;
  limit?: number;
}

export interface IntentLogStore {
  readonly durable: boolean;
  append(intent: NewIntent): number;
  complete(seq: number, outcome: IntentOutcome): void;
  query(q: IntentQuery): IntentRecord[];
  /** S-391 (optional, so stores written for S-387 still satisfy the interface): fill the reserved undo columns. */
  recordUndo?(seq: number, undo: IntentUndoFields): void;
}

/** Params bigger than this are stored as a truncation marker (MIDI note arrays, plans). A storage bound, not taste. */
export const INTENT_PARAMS_MAX_BYTES = 16 * 1024;
const DEFAULT_QUERY_LIMIT = 200;
const MAX_QUERY_LIMIT = 1000;
const MEMORY_CAPACITY = 2000;

/** Param keys whose values never reach the log. */
const SECRET_KEY = /(secret|token|password|passphrase|api[-_]?key|authorization|credential)/i;

export function redactParams(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v: unknown) => redactParams(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) ? '[redacted]' : redactParams(v, depth + 1);
  }
  return out;
}

/** Redacted, size-capped JSON for the log. */
export function serializeParams(params: unknown): string {
  let json: string;
  try {
    json = JSON.stringify(redactParams(params)) ?? 'null';
  } catch {
    return JSON.stringify({ _unserializable: true });
  }
  if (Buffer.byteLength(json, 'utf8') <= INTENT_PARAMS_MAX_BYTES) return json;
  const keys = params !== null && typeof params === 'object' ? Object.keys(params as Record<string, unknown>) : [];
  return JSON.stringify({ _truncated: true, bytes: Buffer.byteLength(json, 'utf8'), keys });
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return DEFAULT_QUERY_LIMIT;
  return Math.min(Math.floor(limit), MAX_QUERY_LIMIT);
}

export class MemoryIntentStore implements IntentLogStore {
  readonly durable = false;
  private seq = 0;
  private rows: IntentRecord[] = [];

  append(intent: NewIntent): number {
    this.seq += 1;
    this.rows.push({
      seq: this.seq,
      intentId: intent.intentId,
      projectId: intent.projectId,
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
      ...(intent.coreProjectRef ? { inverse: { core: { ref: intent.coreProjectRef } } } : {}),
    });
    if (this.rows.length > MEMORY_CAPACITY) this.rows.splice(0, this.rows.length - MEMORY_CAPACITY);
    return this.seq;
  }

  complete(seq: number, outcome: IntentOutcome): void {
    const row = this.rows.find((r) => r.seq === seq);
    if (!row) return;
    row.status = outcome.status;
    row.error = outcome.error ?? null;
    row.eventTypes = outcome.eventTypes;
    row.jobId = outcome.jobId ?? null;
    row.endedAt = outcome.endedAt;
  }

  recordUndo(seq: number, undo: IntentUndoFields): void {
    const row = this.rows.find((r) => r.seq === seq);
    if (!row) return;
    if (undo.fieldKeys !== undefined) row.fieldKeys = undo.fieldKeys;
    if (undo.inverse !== undefined) row.inverse = JSON.parse(JSON.stringify(undo.inverse)) as unknown;
    if (undo.checkpointId !== undefined) row.checkpointId = undo.checkpointId;
  }

  query(q: IntentQuery): IntentRecord[] {
    const since = q.since ?? 0;
    return this.rows
      .filter((r) => {
        if (r.seq <= since) return false;
        const ref = coreRefOf(r.inverse);
        if (q.coreProjectRef !== undefined) return r.projectId === null && ref === q.coreProjectRef;
        if (q.projectId === null) return r.projectId === null && ref === undefined;
        return q.projectId === undefined || r.projectId === q.projectId;
      })
      .slice(0, clampLimit(q.limit))
      .map((r) => ({ ...r, eventTypes: [...r.eventTypes] }));
  }
}

interface IntentRow {
  seq: number;
  intent_id: string;
  project_id: string | null;
  actor_json: string;
  tool: string;
  params_json: string | null;
  status: IntentStatus;
  error: string | null;
  event_types_json: string | null;
  job_id: string | null;
  started_at: string;
  ended_at: string | null;
  inverse_json?: string | null;
  checkpoint_id?: string | null;
  field_keys_json?: string | null;
}

function isIntentFieldKeys(v: unknown): v is IntentFieldKeys {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return Array.isArray(o.fields) && Array.isArray(o.scope) && Array.isArray(o.keys);
}

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

export class SqliteIntentStore implements IntentLogStore {
  readonly durable = true;

  constructor(private readonly db: Database.Database) {}

  /** True when migration 095 has run on this DB. */
  static tableExists(db: Database.Database): boolean {
    const row = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_intents'`)
      .get() as { name?: string } | undefined;
    return row?.name === 'session_intents';
  }

  append(intent: NewIntent): number {
    const info = this.db
      .prepare(
        `INSERT INTO session_intents
           (intent_id, project_id, participant_id, actor_json, tool, params_json, status, error, started_at, ended_at, field_keys_json, inverse_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        intent.intentId,
        intent.projectId,
        intent.actor.participantId,
        JSON.stringify(intent.actor),
        intent.tool,
        serializeParams(intent.params),
        intent.status,
        intent.error ?? null,
        intent.startedAt,
        intent.status === 'pending' ? null : intent.startedAt,
        intent.fieldKeys ? JSON.stringify(intent.fieldKeys) : null,
        intent.coreProjectRef ? JSON.stringify({ core: { ref: intent.coreProjectRef } }) : null
      );
    return Number(info.lastInsertRowid);
  }

  recordUndo(seq: number, undo: IntentUndoFields): void {
    const sets: string[] = [];
    const values: Array<string | number> = [];
    if (undo.fieldKeys !== undefined) {
      sets.push('field_keys_json = ?');
      values.push(JSON.stringify(undo.fieldKeys));
    }
    if (undo.inverse !== undefined) {
      sets.push('inverse_json = ?');
      values.push(JSON.stringify(undo.inverse));
    }
    if (undo.checkpointId !== undefined) {
      sets.push('checkpoint_id = ?');
      values.push(undo.checkpointId);
    }
    if (sets.length === 0) return;
    this.db.prepare(`UPDATE session_intents SET ${sets.join(', ')} WHERE seq = ?`).run(...values, seq);
  }

  complete(seq: number, outcome: IntentOutcome): void {
    this.db
      .prepare(
        `UPDATE session_intents SET status = ?, error = ?, event_types_json = ?, job_id = ?, ended_at = ? WHERE seq = ?`
      )
      .run(outcome.status, outcome.error ?? null, JSON.stringify(outcome.eventTypes), outcome.jobId ?? null, outcome.endedAt, seq);
  }

  query(q: IntentQuery): IntentRecord[] {
    const since = q.since ?? 0;
    const limit = clampLimit(q.limit);
    let rows: IntentRow[];
    // S-487 (NB1): a core project's rows have project_id NULL and the ref in inverse_json (json_valid guards legacy text).
    const CORE_REF = `(CASE WHEN json_valid(inverse_json) THEN json_extract(inverse_json, '$.core.ref') END)`;
    if (q.coreProjectRef !== undefined) {
      rows = this.db
        .prepare(`SELECT * FROM session_intents WHERE seq > ? AND project_id IS NULL AND ${CORE_REF} = ? ORDER BY seq LIMIT ?`)
        .all(since, q.coreProjectRef, limit) as IntentRow[];
    } else if (q.projectId === undefined) {
      rows = this.db.prepare(`SELECT * FROM session_intents WHERE seq > ? ORDER BY seq LIMIT ?`).all(since, limit) as IntentRow[];
    } else if (q.projectId === null) {
      rows = this.db
        .prepare(`SELECT * FROM session_intents WHERE seq > ? AND project_id IS NULL AND ${CORE_REF} IS NULL ORDER BY seq LIMIT ?`)
        .all(since, limit) as IntentRow[];
    } else {
      rows = this.db
        .prepare(`SELECT * FROM session_intents WHERE seq > ? AND project_id = ? ORDER BY seq LIMIT ?`)
        .all(since, q.projectId, limit) as IntentRow[];
    }
    return rows.map((r: IntentRow): IntentRecord => {
      const actor = parseJson(r.actor_json);
      const eventTypes = parseJson(r.event_types_json);
      const fieldKeys = parseJson(r.field_keys_json ?? null);
      const inverse = parseJson(r.inverse_json ?? null);
      return {
        seq: r.seq,
        intentId: r.intent_id,
        projectId: r.project_id,
        actor: isActor(actor) ? actor : { participantId: 'unknown', kind: 'system', surface: 'internal', verified: false },
        tool: r.tool,
        params: parseJson(r.params_json),
        status: r.status,
        error: r.error,
        eventTypes: Array.isArray(eventTypes) ? eventTypes.filter((t: unknown): t is string => typeof t === 'string') : [],
        jobId: r.job_id,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        ...(isIntentFieldKeys(fieldKeys) ? { fieldKeys } : {}),
        ...(inverse !== null ? { inverse } : {}),
        ...(r.checkpoint_id ? { checkpointId: r.checkpoint_id } : {}),
      };
    });
  }
}

/**
 * What `begin()` hands back; `end()` takes it. `seq` is null when the store failed to append. S-731: `dest` is where
 * the record went (absent: the store); for the sink `seq` is its key and `session` the session it began in.
 */
export interface IntentHandle {
  intentId: string;
  seq: number | null;
  dest?: IntentDest;
  session?: number;
}

export class IntentLog {
  private static instance: IntentLog | null = null;
  private store: IntentLogStore = new MemoryIntentStore();
  /** S-731: the core song's action log (wired at boot), and the ring for what may not reach the DB. */
  private sink: IntentSinkPort | null = null;
  private readonly ring = new MemoryIntentStore();
  private readonly observers = new Set<(intent: IntentRecord) => void>();

  static getInstance(): IntentLog {
    if (!IntentLog.instance) IntentLog.instance = new IntentLog();
    return IntentLog.instance;
  }

  /** Test seam. */
  static resetForTests(store?: IntentLogStore): IntentLog {
    IntentLog.instance = new IntentLog();
    if (store) IntentLog.instance.store = store;
    return IntentLog.instance;
  }

  setStore(store: IntentLogStore): void {
    this.store = store;
  }

  /** S-731: the core song's action log (core-intent-sink.ts `wireCoreIntentSink`). */
  setSink(sink: IntentSinkPort | null): void {
    this.sink = sink;
  }

  /** Durable for the open project: the song's log on a core project the sink serves, else the store. */
  isDurable(coreProjectRef?: string): boolean {
    if (coreProjectRef !== undefined) return this.sink?.serves(coreProjectRef) === true && this.sink.isDurable();
    return this.store.durable;
  }

  /**
   * S-731 (ruling 1): an intent's destination, once. A core ref goes to the sink when it takes it (never a consent
   * record, `outOfSong`), else to the ring whenever the store is the DB (durable); an intent with no core ref begun at
   * any time a core project is open (the whole session), opening or closing goes to the ring too.
   */
  private route(core: boolean, ref: string | null, outOfSong = false): IntentDest {
    if (core && !outOfSong && ref !== null && this.sink?.accepts(ref) === true) return 'sink';
    if (!this.store.durable) return 'store';
    if (core) return 'ring';
    const window = (isCoreProjectOpenOrOpening() || isCoreProjectClosing());
    return window ? 'ring' : 'store';
  }

  private storeOf(dest: IntentDest | undefined): IntentLogStore {
    return dest === 'ring' ? this.ring : this.store;
  }

  static newIntentId(): string {
    return `int_${crypto.randomUUID()}`;
  }

  /** Append an intent. Never throws. */
  begin(intent: Omit<NewIntent, 'startedAt' | 'intentId'> & { intentId?: string }): IntentHandle {
    const intentId = intent.intentId ?? IntentLog.newIntentId();
    // S-487 (NB1): a core project's id (`core:<path>`) is not a `projects` row: the row's project_id stays NULL (the
    // foreign key holds) and the ref is recorded beside it.
    const core = typeof intent.projectId === 'string' && intent.projectId.startsWith('core:');
    const row = core ? { ...intent, projectId: null, coreProjectRef: intent.projectId as string } : intent;
    const dest = this.route(core, core ? (intent.projectId as string) : null, intent.outOfSong === true);
    try {
      if (dest === 'sink' && this.sink) {
        const h = this.sink.begin({ ...row, intentId, startedAt: new Date().toISOString() });
        if (h) return { intentId, seq: h.key, dest: 'sink', session: h.session };
        // The session ended between the route and here: the ring, never the DB.
        return this.beginIn('ring', row, intentId, intent.status);
      }
      return this.beginIn(dest, row, intentId, intent.status);
    } catch (err: unknown) {
      // Never silent (re-read NB1): the log is the one append point for every mutation.
      console.error(
        `[IntentLog] append FAILED for ${intent.tool} (project ${intent.projectId ?? 'none'}): ${err instanceof Error ? err.message : String(err)}`
      );
      return { intentId, seq: null };
    }
  }

  private beginIn(dest: IntentDest, row: NewIntent | Omit<NewIntent, 'startedAt' | 'intentId'>, intentId: string, status: IntentStatus): IntentHandle {
    const seq = this.storeOf(dest).append({ ...(row as NewIntent), intentId, startedAt: new Date().toISOString() });
    if (status !== 'pending') this.notify(seq, dest);
    return dest === 'store' ? { intentId, seq } : { intentId, seq, dest };
  }

  /** Record the outcome. Never throws. S-731: only in the handle's own destination. */
  end(handle: IntentHandle, outcome: Omit<IntentOutcome, 'endedAt'>): void {
    if (handle.seq === null) return;
    const done = { ...outcome, endedAt: new Date().toISOString() };
    if (handle.dest === 'sink') {
      // The sink notifies observers when the song's log answers (with the core's seq).
      this.sink?.complete(handle.session ?? 0, handle.seq, done);
      return;
    }
    try {
      this.storeOf(handle.dest).complete(handle.seq, done);
    } catch (err: unknown) {
      console.warn('[IntentLog] complete failed:', err instanceof Error ? err.message : String(err));
      return;
    }
    this.notify(handle.seq, handle.dest);
  }

  /** S-731: the sink's record, once the song's log answered its append (its seq is the core's). */
  notifyRecord(record: IntentRecord): void {
    for (const observer of this.observers) {
      try {
        observer(record);
      } catch (err: unknown) {
        console.warn('[IntentLog] observer threw:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  /**
   * S-392: observe intents as they reach a terminal status (applied / failed / refused) — the RunRecorder's feed.
   * Observers get the stored record; their errors are swallowed. Returns an unsubscribe function.
   */
  observe(observer: (intent: IntentRecord) => void): () => void {
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  private notify(seq: number, dest?: IntentDest): void {
    if (this.observers.size === 0) return;
    let record: IntentRecord | undefined;
    try {
      record = this.storeOf(dest).query({ since: seq - 1, limit: 1 }).find((r: IntentRecord) => r.seq === seq);
    } catch {
      record = undefined;
    }
    if (!record) return;
    for (const observer of this.observers) {
      try {
        observer(record);
      } catch (err: unknown) {
        console.warn('[IntentLog] observer threw:', err instanceof Error ? err.message : String(err));
      }
    }
  }

  /** S-391: record the intent's field keys and its inverse / checkpoint. Never throws; no-op for a failed append. */
  recordUndo(handle: IntentHandle, undo: IntentUndoFields): void {
    if (handle.seq === null) return;
    if (handle.dest === 'sink') {
      this.sink?.recordUndo(handle.session ?? 0, handle.seq, undo);
      return;
    }
    const store = this.storeOf(handle.dest);
    if (!store.recordUndo) return;
    try {
      store.recordUndo(handle.seq, undo);
    } catch (err: unknown) {
      console.warn('[IntentLog] recordUndo failed:', err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * S-731: the readers' query. A core project the sink serves reads the song's log (`actions.get`, then its pending
   * records); every other query is {@link IntentLog.query}'s (the store; and the ring for a core project's records).
   */
  async read(q: IntentQuery): Promise<IntentReadRow[]> {
    return (await this.readPage(q)).rows;
  }

  /** {@link IntentLog.read}, with the failure when the song's log could not be read (#74 NIT 3: never a silent ok). */
  async readPage(q: IntentQuery): Promise<IntentReadPage> {
    if (q.coreProjectRef !== undefined && this.sink?.serves(q.coreProjectRef)) {
      const limit = clampLimit(q.limit);
      const page = await this.sink.read({ since: q.since ?? 0, limit });
      // #74 MERGE NIT 1 (D-499, headless): a session whose log refused keeps the rest in the ring; an API client sees
      // them too, without a seq. Mutation: the merge dropped.
      if (this.sink.isDurable()) return page;
      const unstored = this.ring
        .query({ coreProjectRef: q.coreProjectRef, limit: MAX_QUERY_LIMIT })
        .map(({ seq: _seq, ...r }): UnstoredIntentRecord => ({ ...r, coreProjectRef: q.coreProjectRef, unstored: true }));
      return { ...page, rows: [...page.rows, ...unstored].slice(0, limit) };
    }
    return { rows: this.query(q) };
  }

  /**
   * S-731 (#74 MERGE NIT 1): a core song record its log did not take, kept in the ring (completed, never durable) so
   * readers of the song still find it. No observer is told here (the sink tells them once).
   */
  keepUnstored(record: Omit<IntentRecord, 'seq'>): void {
    try {
      const seq = this.ring.append({
        intentId: record.intentId,
        projectId: null,
        actor: record.actor,
        tool: record.tool,
        params: record.params,
        status: record.status,
        startedAt: record.startedAt,
        ...(record.error !== null ? { error: record.error } : {}),
        ...(record.fieldKeys ? { fieldKeys: record.fieldKeys } : {}),
        ...(record.coreProjectRef ? { coreProjectRef: record.coreProjectRef } : {}),
      });
      if (record.status !== 'pending' && record.endedAt !== null) {
        this.ring.complete(seq, { status: record.status, ...(record.error !== null ? { error: record.error } : {}), eventTypes: record.eventTypes, ...(record.jobId ? { jobId: record.jobId } : {}), endedAt: record.endedAt });
      }
    } catch (err: unknown) {
      console.warn('[IntentLog] could not keep an unstored record:', err instanceof Error ? err.message : String(err));
    }
  }

  /** S-731 (#74 AMEND 1): send what the song's log still has queued (a run's end), bounded. Never throws. */
  async flushSink(boundMs = 1_000): Promise<void> {
    const sink = this.sink;
    if (!sink) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([sink.flush().catch(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, boundMs); })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  query(q: IntentQuery): IntentRecord[] {
    try {
      const fromRing = q.coreProjectRef !== undefined || q.projectId === null ? this.ring.query(q) : [];
      const rows = fromRing.length > 0 ? [...this.store.query(q), ...fromRing] : this.store.query(q);
      return rows.map((r: IntentRecord): IntentRecord => {
        const coreSeqs = coreSeqsOf(r.inverse);
        const coreProjectRef = coreRefOf(r.inverse);
        return coreSeqs || coreProjectRef ? { ...r, ...(coreSeqs ? { coreSeqs } : {}), ...(coreProjectRef ? { coreProjectRef } : {}) } : r;
      });
    } catch (err: unknown) {
      console.warn('[IntentLog] query failed:', err instanceof Error ? err.message : String(err));
      return [];
    }
  }
}

/**
 * Boot wiring: move the log onto the DB when migration 095 has run; otherwise keep the in-memory store and say so.
 * Returns whether the log is durable.
 */
export function wireIntentLogStore(db: Database.Database): boolean {
  try {
    if (SqliteIntentStore.tableExists(db)) {
      IntentLog.getInstance().setStore(new SqliteIntentStore(db));
      return true;
    }
    console.log('[IntentLog] session_intents table not present (migration 095 not applied) — in-memory log only');
  } catch (err: unknown) {
    console.warn('[IntentLog] wiring failed:', err instanceof Error ? err.message : String(err));
  }
  return false;
}
