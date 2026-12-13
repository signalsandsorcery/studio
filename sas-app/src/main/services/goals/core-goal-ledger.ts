/**
 * S-652 (sas-engine-core ADR 0006 amendment D35(g)): the goal ledger on a project of the engine core.
 *
 * The core holds the truth: one package log, `goals/ledger.jsonl`, of opaque entries (`goals.append` / `goals.get` /
 * `goals.info` / `goals.compact`). The app holds its fold: the same tables the legacy ledger keeps in the music DB
 * (`goals`, `goal_events`, `goal_scope_claims`, `memories`: goal-ledger-schema.ts, migration 096's shape), in a private in-memory SQLite database
 * that is never the music DB (D-452). So the legacy `GoalLedgerStore` and `MemoryStore` run unchanged over it, and
 * every tool, the briefing and the verifier read exactly what they read on a legacy project.
 *
 * - **Reads** come from the fold. It is loaded once per open (`goals.get` pages from `goals.info.firstSeq`) and
 *   advanced when `event.goalsAppended` names lines it does not hold.
 * - **Writes** run the legacy operation inside a transaction on the fold. The rows it wrote become the ledger
 *   entries: its goal events in order first (their seqs are the ledger's, because the fold's `goal_events` sequence
 *   follows the ledger's last seq), then its memory changes. They go out as **one** `goals.append` with
 *   `ifLastSeq: <the fold's lastSeq>`. The transaction commits only when the core has written them. On
 *   `GOALS_CONFLICT` the fold is refreshed and the operation re-runs once; a second conflict refuses as `conflict`.
 *   Any other refusal rolls the fold back and is reported.
 * - **Memories** become entries: `memory.written {memory}` (a new row, or a row upserted whole),
 *   `memory.superseded {id, by, updatedAt}` and `memory.retired {id, updatedAt}`.
 * - **Q5**: `producer` and `room` memories never enter a package (D28); a core project refuses them, saying why.
 * - **Compaction (Q2)**: "The app appends a `snapshot` and calls `goals.compact` when `goals.info.bytes` passes 64 MiB,
 *   at the next idle point. The core never compacts on its own." The snapshot is the fold's rows (the events, which
 *   the reducer re-folds a goal from, and the memories), in `snapshot` + `snapshot.part` entries of at most 48 KiB.
 * - **The claim-expiry sweep** stays the app's timer; on a core project it is one `goals.append`.
 */

import Database from 'better-sqlite3';
import { assertCoreOperationCurrent, captureCoreOperationGuard, composeCoreOperationGuards, coreOperationSessionKey, CoreOperationCancelledError, currentCoreOperationGuard, runInCoreOperationGuard, type CoreOperationGuard } from '../core-operation-guard';
import { getCurrentCoreProject, isCoreProjectClosing, isCoreProjectOpening, onCoreProjectStateChanged, type CoreProjectState } from '../core-project-state';
import type { GoalEventRow, MemoryRow } from './goal-ledger-rows';
import { createGoalLedgerTables } from './goal-ledger-schema';
import { canonicalJson } from './canonical-json';
import { GoalLedgerError, GoalLedgerStore, type AppendGoalEventInput, type GoalStoreOptions, type RebuildReport } from './goal-store';
import { MemoryStore, type WriteMemoryContext, type WriteMemoryInput, type WriteMemoryResult } from './memory-store';
import type { Memory } from '../../../shared/types/goal-ledger.types';
import { setCoreGoalsEventListener } from './core-goal-events';

// ---------------------------------------------------------------------------------------------------------------
// The wire
// ---------------------------------------------------------------------------------------------------------------

export type GoalsResult<T> = { ok: true; value: T } | { ok: false; errorCode: string; error: string; details?: unknown };

/** One stored line, as `goals.get` serves it (D35 as built, A1). */
export interface LedgerLine {
  seq: number;
  at: number;
  actor: string;
  batch?: { first: number; n: number };
  entry: Record<string, unknown>;
}

export interface GoalsPage {
  entries: LedgerLine[];
  nextSeq: number;
  lastSeq: number;
}

export interface GoalsInfo {
  firstSeq: number;
  lastSeq: number;
  bytes: number;
}

/** The core's four goals methods (core-only; `system.methods` lists them). */
export interface CoreGoalsClient {
  append(entries: Array<Record<string, unknown>>, ifLastSeq: number, actor: string): Promise<GoalsResult<{ firstSeq: number; lastSeq: number }>>;
  get(fromSeq: number, limit?: number): Promise<GoalsResult<GoalsPage>>;
  info(): Promise<GoalsResult<GoalsInfo>>;
  compact(snapshotSeq: number): Promise<GoalsResult<{ accepted: boolean; firstSeq: number }>>;
}

/** The engine call the client sends through (`scene-project-midi.ts` `coreAppDataCall`, allow-listed). */
export interface CoreGoalsEngine {
  coreAppDataCall(method: string, params: Record<string, unknown>): Promise<{ ok: boolean; data?: unknown; error?: string; errorCode?: string; details?: unknown }>;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function makeCoreGoalsClient(getEngine: () => Promise<CoreGoalsEngine>): CoreGoalsClient {
  const call = async <T>(method: string, params: Record<string, unknown>, parse: (d: unknown) => T | null): Promise<GoalsResult<T>> => {
    try {
      assertCoreOperationCurrent();
      const engine = await getEngine();
      assertCoreOperationCurrent();
      const r = await engine.coreAppDataCall(method, params);
      assertCoreOperationCurrent();
      if (!r.ok) return { ok: false as const, errorCode: r.errorCode ?? 'ENGINE_ERROR', error: r.error ?? `${method} failed`, details: r.details };
      const v = parse(r.data);
      return v === null ? { ok: false, errorCode: 'BAD_REPLY', error: `${method}: an unexpected reply` } : { ok: true, value: v };
    } catch (err: unknown) {
      return { ok: false as const, errorCode: err instanceof CoreOperationCancelledError ? 'PROJECT_CHANGED_WHILE_WAITING' : 'ENGINE_ERROR', error: err instanceof Error ? err.message : String(err) };
    }
  };
  const rec = (d: unknown): Record<string, unknown> | null => (d !== null && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, unknown>) : null);
  return {
    append: (entries, ifLastSeq, actor) =>
      call('goals.append', { entries, ifLastSeq, actor }, (d) => {
        const o = rec(d);
        const f = num(o?.firstSeq);
        const l = num(o?.lastSeq);
        return f === null || l === null ? null : { firstSeq: f, lastSeq: l };
      }),
    get: (fromSeq, limit) =>
      call('goals.get', { fromSeq, ...(limit !== undefined ? { limit } : {}) }, (d) => {
        const o = rec(d);
        const n = num(o?.nextSeq);
        const l = num(o?.lastSeq);
        if (!o || !Array.isArray(o.entries) || n === null || l === null) return null;
        return { entries: o.entries as LedgerLine[], nextSeq: n, lastSeq: l };
      }),
    info: () =>
      call('goals.info', {}, (d) => {
        const o = rec(d);
        const f = num(o?.firstSeq);
        const l = num(o?.lastSeq);
        const b = num(o?.bytes);
        return f === null || l === null || b === null ? null : { firstSeq: f, lastSeq: l, bytes: b };
      }),
    compact: (snapshotSeq) =>
      call('goals.compact', { snapshotSeq }, (d) => {
        const o = rec(d);
        const f = num(o?.firstSeq);
        return o?.accepted === true && f !== null ? { accepted: true, firstSeq: f } : null;
      }),
  };
}

let clientOverride: CoreGoalsClient | null = null;

/** The client over the shared engine (its `coreAppDataCall`), or the test seam's. */
export function coreGoalsClient(): CoreGoalsClient {
  if (clientOverride) return clientOverride;
  return makeCoreGoalsClient(async (): Promise<CoreGoalsEngine> => {
    const { getSharedEngine } = await import('../../../audio-engine/engine-client');
    return getSharedEngine() as unknown as CoreGoalsEngine;
  });
}

/** Test seam. */
export function _setCoreGoalsClientForTests(client: CoreGoalsClient | null): void {
  clientOverride = client;
}

// ---------------------------------------------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------------------------------------------

/** Q5: the memory scopes a package never holds (D28: they are the producer's and the room's, not the project's). */
export const CORE_REFUSED_MEMORY_SCOPES: readonly string[] = ['producer', 'room'];

export const CORE_MEMORY_SCOPE_REFUSAL =
  "producer and room memories are not kept in a project of the new engine: the project file holds only this project's goal and project memories (they travel with it), and a producer's or room's memory would follow one project around. Write it as a project memory, or keep it in a legacy project until producer memories have their own home.";

/** Q2's threshold: past it the app snapshots its fold and compacts the ledger at the next idle point. */
export const COMPACT_THRESHOLD_BYTES = 64 * 1024 * 1024;
/** A snapshot part's most bytes of rows (the core takes an entry of at most 64 KiB canonical). */
export const SNAPSHOT_PART_BYTES = 48 * 1024;
/** The core's most entries in one `goals.append`. */
export const APPEND_MAX_ENTRIES = 256;
/** `goals.get`'s page. */
const PAGE = 1000;

/** S-675: the core's refusal of an append past the ledger's byte cap (goals.rs `MODEL_LIMIT_EXCEEDED {kind: "goalsBytes"}`). */
export function isGoalsBytesRefusal(f: { errorCode: string; details?: unknown }): boolean {
  if (f.errorCode !== 'MODEL_LIMIT_EXCEEDED' || typeof f.details !== 'object' || f.details === null) return false;
  return (f.details as Record<string, unknown>).kind === 'goalsBytes';
}

type MemoryCols = Omit<MemoryRow, 'project_id'>;

function goalEventEntry(row: GoalEventRow): Record<string, unknown> {
  return {
    kind: row.kind,
    goalId: row.goal_id,
    payloadJson: row.payload_json,
    participantId: row.participant_id,
    provenance: row.provenance,
    actorJson: row.actor_json,
    runId: row.run_id,
    source: row.source,
    createdAt: row.created_at,
  };
}

function memoryCols(row: MemoryRow): MemoryCols {
  const { project_id: _p, ...rest } = row;
  void _p;
  return rest;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** The memory entries that turn `before` into `after` (both by id, in rowid order): new rows, then changed ones. */
export function memoryEntries(before: Map<string, MemoryRow>, after: MemoryRow[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const changed: Array<Record<string, unknown>> = [];
  for (const row of after) {
    const old = before.get(row.id);
    if (!old) {
      out.push({ kind: 'memory.written', memory: memoryCols(row) });
      continue;
    }
    if (canonicalJson(old) === canonicalJson(row)) continue;
    const same = (keys: Array<keyof MemoryRow>): boolean =>
      (Object.keys(row) as Array<keyof MemoryRow>).every((k) => keys.includes(k) || old[k] === row[k]);
    if (old.superseded_by === null && row.superseded_by !== null && same(['superseded_by', 'updated_at'])) {
      changed.push({ kind: 'memory.superseded', id: row.id, by: row.superseded_by, updatedAt: row.updated_at });
    } else if (old.status !== 'retired' && row.status === 'retired' && same(['status', 'updated_at'])) {
      changed.push({ kind: 'memory.retired', id: row.id, updatedAt: row.updated_at });
    } else {
      changed.push({ kind: 'memory.written', memory: memoryCols(row) });
    }
  }
  return [...out, ...changed];
}

// ---------------------------------------------------------------------------------------------------------------
// The fold
// ---------------------------------------------------------------------------------------------------------------

/** The fold's database: the goal ledger's tables (goal-ledger-schema.ts, migration 096's shape), plus the three music-DB tables the operations look up (filled from the core document). */
export function createFoldDatabase(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = OFF');
  db.pragma('temp_store = MEMORY');
  createGoalLedgerTables(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS loop_sections (id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tracks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scene_id TEXT);
    CREATE TABLE IF NOT EXISTS checkpoints (id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
  `);
  return db;
}

/** The scenes and tracks of the core document (what `assertScenesExist` and `parkGoal` look up). */
export interface FoldScope {
  scenes: Array<{ id: string; trackIds: string[] }>;
}

class FoldStore extends GoalLedgerStore {
  constructor(
    opts: GoalStoreOptions,
    private readonly fold: CoreGoalFold
  ) {
    super(opts);
  }

  override appendEvents(inputs: readonly AppendGoalEventInput[]): ReturnType<GoalLedgerStore['appendEvents']> {
    this.fold.assertWriting();
    return super.appendEvents(inputs);
  }

  override rebuild(projectId: string): RebuildReport {
    this.fold.assertWriting();
    return super.rebuild(projectId);
  }
}

class FoldMemories extends MemoryStore {
  constructor(
    store: GoalLedgerStore,
    private readonly fold: CoreGoalFold,
    opts: { newId?: () => string }
  ) {
    super(store, opts);
  }

  override write(input: WriteMemoryInput, ctx: WriteMemoryContext = {}): WriteMemoryResult {
    this.fold.assertWriting();
    if (CORE_REFUSED_MEMORY_SCOPES.includes(input.scope)) throw new GoalLedgerError('invalid', CORE_MEMORY_SCOPE_REFUSAL);
    return super.write(input, ctx);
  }

  override retire(projectId: string, memoryId: string): Memory {
    this.fold.assertWriting();
    return super.retire(projectId, memoryId);
  }
}

export interface CoreGoalFoldOptions {
  projectId: string;
  client?: CoreGoalsClient;
  /** ISO clock (tests inject one). */
  now?: () => string;
  /** Memory ids (tests inject one). */
  newId?: () => string;
  /** The core document's scenes and tracks, read before each write. */
  scope?: () => FoldScope;
  /** Q2's threshold (tests lower it). */
  compactThresholdBytes?: number;
  warn?: (msg: string) => void;
  /** Stable open-session constraint; caller constraints are captured separately for each queued operation. */
  guard?: CoreOperationGuard;
}

export type WriteFailure = { ok: false; errorCode: string; error: string; details?: unknown };

/** The fold of one open core project's ledger. */
export class CoreGoalFold {
  readonly projectId: string;
  db: Database.Database;
  store: GoalLedgerStore;
  memories: MemoryStore;
  firstSeq = 0;
  lastSeq = 0;
  bytes = 0;
  /** `event.goalsAppended` named lines past `lastSeq` (another writer): refreshed before the next use. */
  stale = false;
  private loaded = false;
  private closed = false;
  private observedLastSeq = 0;
  private writing = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly client: CoreGoalsClient;
  private readonly opts: CoreGoalFoldOptions;
  /** How many `goals.append` calls this fold sent (the tests' one-append check). */
  appendCalls = 0;
  private compactDue = false;

  constructor(opts: CoreGoalFoldOptions) {
    this.opts = opts;
    this.projectId = opts.projectId;
    const client = opts.client ?? coreGoalsClient();
    const checked = async <T>(call: () => Promise<T>): Promise<T> => {
      this.assertCurrent(); assertCoreOperationCurrent();
      const result = await call();
      this.assertCurrent(); assertCoreOperationCurrent();
      return result;
    };
    this.client = {
      info: () => checked(() => client.info()),
      get: (from, limit) => checked(() => client.get(from, limit)),
      append: (entries, seq, actor) => checked(() => client.append(entries, seq, actor)),
      compact: (seq) => checked(() => client.compact(seq)),
    };
    this.db = createFoldDatabase();
    ({ store: this.store, memories: this.memories } = this.makeStores(this.db));
  }

  private makeStores(db: Database.Database): { store: GoalLedgerStore; memories: MemoryStore } {
    const store = new FoldStore({ db, ...(this.opts.now ? { now: this.opts.now } : {}) }, this);
    return { store, memories: new FoldMemories(store, this, this.opts.newId ? { newId: this.opts.newId } : {}) };
  }

  /** Refused outside `write` (a goal write on a core project goes to the core, never only into the fold). */
  assertWriting(): void {
    this.assertCurrent(); assertCoreOperationCurrent();
    if (!this.writing) {
      throw new GoalLedgerError('invalid', 'On a project of the new engine a goal or memory write goes through the core ledger (a routed goal tool).');
    }
  }

  assertCurrent(): void {
    if (this.closed) throw new CoreOperationCancelledError('The core goal ledger closed while this operation was waiting.');
    this.opts.guard?.();
  }

  /** One queue per fold; preserve each caller's constraints through waits and release the DB only after it settles. */
  private serial<T>(fn: () => Promise<T>): Promise<T | WriteFailure> {
    const guard = composeCoreOperationGuards(currentCoreOperationGuard(), () => this.assertCurrent());
    const work = (): Promise<T | WriteFailure> => runInCoreOperationGuard(guard, async () => {
      try {
        guard();
        const value = await fn();
        guard();
        return value;
      } catch (err: unknown) {
        if (err instanceof CoreOperationCancelledError) return { ok: false as const, errorCode: 'PROJECT_CHANGED_WHILE_WAITING', error: err.message };
        throw err;
      }
    });
    const run = this.queue.then(work, work);
    this.queue = run.catch((): void => undefined);
    return run;
  }

  /** A failed replay stays stale; a notification received during replay stays pending until its seq is folded. */
  private async sync(): Promise<WriteFailure | null> {
    if (!this.loaded) {
      const info = await this.client.info();
      if (!info.ok) return info;
      const r = await this.replayFrom(info.value.firstSeq, this.db, true);
      if (r) { this.stale = true; return r; }
      this.bytes = info.value.bytes;
      this.firstSeq = info.value.firstSeq;
      this.loaded = true;
    } else if (this.stale) {
      const r = await this.replayFrom(this.lastSeq + 1, this.db, false);
      if (r) return r;
    }
    this.stale = this.observedLastSeq > this.lastSeq;
    return null;
  }

  /** Pages commit separately and yield. SQLite temp tables stage snapshots and restore the old fold on failure. */
  private async replayFrom(from: number, db: Database.Database, fresh: boolean): Promise<WriteFailure | null> {
    let next = Math.max(1, from);
    const replay = new PagedGoalReplay(db, this.projectId);
    const tables = ['goal_events', 'goals', 'goal_scope_claims', 'memories'];
    const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'goal_events'").get() as { seq: number } | undefined;
    for (const table of tables) db.exec(`CREATE TEMP TABLE replay_backup_${table} AS SELECT * FROM ${table}`);
    let done = false;
    try {
      if (fresh) db.transaction(() => { for (const table of tables) db.exec(`DELETE FROM ${table}`); })();
      for (;;) {
        const page = await this.client.get(next, PAGE);
        if (!page.ok) return page;
        const { entries, nextSeq, lastSeq } = page.value;
        if (entries.length > 0 && nextSeq <= next) return { ok: false as const, errorCode: 'BAD_REPLY', error: 'goals.get did not advance its cursor.' };
        replay.apply(entries);
        if (entries.length === 0 || nextSeq > lastSeq) {
          rebuildHeads(new GoalLedgerStore({ db }), this.projectId);
          this.lastSeq = Math.max(fresh ? 0 : this.lastSeq, lastSeq);
          done = true;
          return null;
        }
        next = nextSeq;
        await new Promise<void>((resolve) => setImmediate(resolve));
        this.assertCurrent(); assertCoreOperationCurrent();
      }
    } finally {
      if (!done) db.transaction(() => {
        for (const table of tables) { db.exec(`DELETE FROM ${table}`); db.exec(`INSERT INTO ${table} SELECT * FROM replay_backup_${table}`); }
        db.prepare("DELETE FROM sqlite_sequence WHERE name = 'goal_events'").run();
        if (sequence) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('goal_events', ?)").run(sequence.seq);
      })();
      for (const table of tables) db.exec(`DROP TABLE replay_backup_${table}`);
      replay.close();
    }
  }

  /** A read: the fold, advanced first. */
  read<T>(fn: () => Promise<T>): Promise<T | WriteFailure> {
    return this.serial(async () => {
      const f = await this.sync();
      if (f) return f;
      return fn();
    });
  }

  /**
   * A write: `fn` runs the legacy operation against the fold inside a transaction; the rows it wrote go to the core as
   * ONE `goals.append` (CAS on the fold's lastSeq), and the transaction commits only when the core wrote them.
   * `failed(result)` says whether `fn`'s own result is a refusal (then nothing is sent).
   */
  write<T>(fn: () => Promise<T>, actor: string, failed: (r: T) => boolean = (): boolean => false): Promise<T | WriteFailure> {
    return this.serial(async () => {
      for (let attempt = 0; ; attempt += 1) {
        const f = await this.sync();
        if (f) return f;
        const out = await this.attempt(fn, actor, failed);
        if (out.kind === 'done') return out.value;
        if (out.kind === 'failed') return out.failure;
        // Every conflict invalidates the cache, including the final refusal.
        this.stale = true;
        // GOALS_CONFLICT: refresh and re-run once.
        if (attempt >= 1) {
          return { ok: false as const, errorCode: 'GOALS_CONFLICT', error: 'Another writer changed the goal ledger twice while this write ran; retry it.' };
        }
        this.stale = true;
      }
    });
  }

  private async attempt<T>(
    fn: () => Promise<T>,
    actor: string,
    failed: (r: T) => boolean
  ): Promise<{ kind: 'done'; value: T } | { kind: 'failed'; failure: WriteFailure } | { kind: 'conflict' }> {
    const db = this.db;
    this.syncScope();
    const base = this.lastSeq;
    const memBefore = new Map((db.prepare(`SELECT * FROM memories ORDER BY rowid`).all() as MemoryRow[]).map((r) => [r.id, r]));
    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM sqlite_sequence WHERE name = 'goal_events'`).run();
      db.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES ('goal_events', ?)`).run(base);
      this.writing = true;
      const value = await fn();
      this.writing = false;
      this.assertCurrent(); assertCoreOperationCurrent();
      const events = db.prepare(`SELECT * FROM goal_events WHERE seq > ? ORDER BY seq`).all(base) as GoalEventRow[];
      const mems = memoryEntries(memBefore, db.prepare(`SELECT * FROM memories ORDER BY rowid`).all() as MemoryRow[]);
      const entries = [...events.map(goalEventEntry), ...mems];
      if (failed(value) || entries.length === 0) return { kind: 'done', value };
      // D35: an ordinary transaction is ONE atomic append, never a partially durable chain of batches.
      if (entries.length > APPEND_MAX_ENTRIES || entries.some((e) => Buffer.byteLength(canonicalJson(e), 'utf8') > 64 * 1024)) {
        return { kind: 'failed', failure: { ok: false, errorCode: 'INVALID_PARAMS', error: 'This goal change exceeds one atomic ledger append (256 entries, 64 KiB per entry). Make the change smaller and retry; nothing was appended.' } };
      }
      this.appendCalls += 1;
      // A failure can be an accepted append whose reply was lost. Never serve the old cache after uncertainty.
      this.stale = true;
      const sent = await this.client.append(entries, base, actor);
      if (!sent.ok) {
        if (sent.errorCode === 'GOALS_CONFLICT') return { kind: 'conflict' };
        // S-675 (core goals.rs, D28): the ledger is at its byte cap (`MODEL_LIMIT_EXCEEDED {kind: "goalsBytes"}`):
        // nothing was appended; Q2's compaction is scheduled now (it may have been missed). It can itself be refused at
        // the cap (the snapshot is an append), which the compaction's own warning says.
        if (isGoalsBytesRefusal(sent)) {
          this.opts.warn?.(`[CoreGoals] goals.append refused at the ledger's byte cap: ${sent.error}; compacting`);
          void this.noteBytes();
        }
        return { kind: 'failed', failure: sent };
      }
      if (sent.value.firstSeq !== base + 1) {
        this.stale = true;
        return { kind: 'failed', failure: { ok: false, errorCode: 'GOALS_SEQ_MISMATCH', error: 'The core gave other seqs than the fold expected; the fold re-reads the ledger.' } };
      }
      this.assertCurrent(); assertCoreOperationCurrent();
      db.exec('COMMIT');
      this.lastSeq = sent.value.lastSeq;
      this.stale = this.observedLastSeq > this.lastSeq;
      void this.noteBytes();
      return { kind: 'done', value };
    } finally {
      this.writing = false;
      if (db.inTransaction) db.exec('ROLLBACK');
    }
  }

  /** Only snapshots use multipart appends: incomplete snapshots are ignored during replay, never compacted. */
  private async sendSnapshot(entries: Array<Record<string, unknown>>, base: number, actor: string): Promise<GoalsResult<{ firstSeq: number; lastSeq: number }>> {
    if (entries.some((e) => Buffer.byteLength(canonicalJson(e), 'utf8') > 64 * 1024)) {
      return { ok: false as const, errorCode: 'INVALID_PARAMS', error: 'A snapshot entry exceeds 64 KiB; nothing was appended.' };
    }
    let first = 0;
    let last = base;
    for (let i = 0; i < entries.length; i += APPEND_MAX_ENTRIES) {
      this.appendCalls += 1;
      this.stale = true;
      const r = await this.client.append(entries.slice(i, i + APPEND_MAX_ENTRIES), last, actor);
      if (!r.ok) { this.stale = true; return r; }
      if (i === 0) first = r.value.firstSeq;
      last = r.value.lastSeq;
      this.lastSeq = last;
    }
    this.stale = this.observedLastSeq > this.lastSeq;
    return { ok: true, value: { firstSeq: first, lastSeq: last } };
  }

  /** The core document's scenes and tracks into the fold's lookup tables. */
  private syncScope(): void {
    const scope = this.opts.scope?.();
    if (!scope) return;
    const db = this.db;
    const tx = db.transaction((): void => {
      db.prepare(`DELETE FROM loop_sections`).run();
      db.prepare(`DELETE FROM tracks`).run();
      const s = db.prepare(`INSERT OR IGNORE INTO loop_sections (id, project_id) VALUES (?, ?)`);
      const t = db.prepare(`INSERT OR IGNORE INTO tracks (id, project_id, scene_id) VALUES (?, ?, ?)`);
      for (const scene of scope.scenes) {
        s.run(scene.id, this.projectId);
        for (const id of scene.trackIds) t.run(id, this.projectId, scene.id);
      }
    });
    tx();
  }

  /** After a write: the ledger's bytes, and Q2's compaction scheduled when they pass the threshold. */
  private async noteBytes(): Promise<void> {
    let info: GoalsResult<GoalsInfo>;
    try { info = await this.client.info(); } catch { return; }
    if (!info.ok) return;
    this.bytes = info.value.bytes;
    const threshold = this.opts.compactThresholdBytes ?? COMPACT_THRESHOLD_BYTES;
    if (this.bytes > threshold && !this.compactDue) {
      this.compactDue = true;
      // The next idle point: behind whatever is queued now.
      setImmediate((): void => {
        void this.compactNow()
          .then((r): void => {
            // S-675 (red team): a refused compaction was silent; at the core's byte cap the snapshot append itself is
            // refused (goals.rs applies the cap to every append), so say so.
            if ('ok' in r && r.ok === false) this.opts.warn?.(`[CoreGoals] compaction failed: ${r.errorCode}: ${r.error}`);
          })
          .catch((err: unknown) => this.opts.warn?.(String(err))).finally((): void => {
          this.compactDue = false;
        });
      });
    }
  }

  /** Q2: append the fold as a snapshot, then `goals.compact {snapshotSeq}` (both inside the queue: no write between). */
  compactNow(actor = 'app'): Promise<WriteFailure | { snapshotSeq: number; firstSeq: number }> {
    return this.serial(async () => {
      const f = await this.sync();
      if (f) return f;
      const entries = snapshotEntries(this.db);
      const base = this.lastSeq;
      const sent = await this.sendSnapshot(entries, base, actor);
      if (!sent.ok) return sent;
      this.lastSeq = sent.value.lastSeq;
      const c = await this.client.compact(sent.value.firstSeq);
      if (!c.ok) return c;
      this.firstSeq = c.value.firstSeq;
      const info = await this.client.info();
      if (info.ok) this.bytes = info.value.bytes;
      return { snapshotSeq: sent.value.firstSeq, firstSeq: c.value.firstSeq };
    });
  }

  /**
   * `goal_rebuild` on a core project: the fold re-read whole from the ledger into a fresh database, compared head by
   * head with the cached one, and swapped in. Legacy's report over the fold.
   */
  rebuildFromLedger(): Promise<RebuildReport | WriteFailure> {
    return this.serial(async () => {
      const info = await this.client.info();
      if (!info.ok) return info;
      const fresh = createFoldDatabase();
      const keep = this.lastSeq;
      let r: WriteFailure | null;
      try { r = await this.replayFrom(info.value.firstSeq, fresh, true); }
      catch (err) { fresh.close(); this.lastSeq = keep; throw err; }
      if (r) {
        fresh.close();
        this.lastSeq = keep;
        return r;
      }
      const fp = (db: Database.Database): Map<string, string> => {
        const out = new Map<string, string>();
        for (const g of db.prepare(`SELECT * FROM goals WHERE project_id = ? ORDER BY id`).all(this.projectId) as Array<{ id: string }>) {
          const claims = db.prepare(`SELECT * FROM goal_scope_claims WHERE project_id = ? AND goal_id = ? ORDER BY claimed_seq, scope_kind, scope_id`).all(this.projectId, g.id);
          out.set(g.id, canonicalJson({ g, claims }));
        }
        return out;
      };
      const before = fp(this.db);
      const after = fp(fresh);
      const changed = [...after.keys()].filter((id) => before.get(id) !== after.get(id)).sort();
      const orphans = [...before.keys()].filter((id) => !after.has(id)).sort();
      const old = this.db;
      this.db = fresh;
      ({ store: this.store, memories: this.memories } = this.makeStores(fresh));
      old.close();
      this.firstSeq = info.value.firstSeq;
      this.bytes = info.value.bytes;
      this.loaded = true;
      this.stale = this.observedLastSeq > this.lastSeq;
      return { goalCount: after.size, changedGoalIds: changed, orphanHeadIds: orphans };
    });
  }

  /** `event.goalsAppended {firstSeq, lastSeq}`: lines past the fold's are another writer's: read them before the next use. */
  onAppended(params: Record<string, unknown>): void {
    const last = num(params.lastSeq);
    if (last !== null) this.observedLastSeq = Math.max(this.observedLastSeq, last);
    if (this.observedLastSeq > this.lastSeq) this.stale = true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    // An awaiting transaction must roll back before its DB can close; queued operations observe closed immediately.
    void this.queue.then(() => { if (this.db.open) this.db.close(); });
  }
}

/** The fold's rows as entries: `snapshot {parts}` then `snapshot.part {events, memories}` of at most 48 KiB of rows each. */
export function snapshotEntries(db: Database.Database): Array<Record<string, unknown>> {
  const events = (db.prepare(`SELECT * FROM goal_events ORDER BY seq`).all() as GoalEventRow[]).map((r) => ({ seq: r.seq, ...goalEventEntry(r) }));
  const memories = (db.prepare(`SELECT * FROM memories ORDER BY rowid`).all() as MemoryRow[]).map(memoryCols);
  const parts: Array<{ events: unknown[]; memories: unknown[] }> = [];
  let cur = { events: [] as unknown[], memories: [] as unknown[] };
  let bytes = 0;
  const push = (key: 'events' | 'memories', row: unknown): void => {
    const n = Buffer.byteLength(canonicalJson(row), 'utf8');
    if (bytes + n > SNAPSHOT_PART_BYTES && cur.events.length + cur.memories.length > 0) {
      parts.push(cur);
      cur = { events: [], memories: [] };
      bytes = 0;
    }
    cur[key].push(row);
    bytes += n;
  };
  for (const e of events) push('events', e);
  for (const m of memories) push('memories', m);
  parts.push(cur);
  return [{ kind: 'snapshot', format: 1, parts: parts.length }, ...parts.map((p, i) => ({ kind: 'snapshot.part', part: i, ...p }))];
}

/** Insert one goal-event entry at `seq`. */
function insertEvent(db: Database.Database, projectId: string, seq: number, e: Record<string, unknown>, table: 'goal_events' | 'replay_snapshot_events' = 'goal_events'): void {
  db.prepare(
    `INSERT OR REPLACE INTO ${table}
       (seq, goal_id, project_id, kind, payload_json, participant_id, provenance, actor_json, run_id, source, synced, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
  ).run(
    seq,
    str(e.goalId) ?? '',
    projectId,
    str(e.kind) ?? '',
    str(e.payloadJson) ?? '{}',
    str(e.participantId),
    str(e.provenance),
    str(e.actorJson),
    str(e.runId),
    str(e.source) ?? 'local',
    str(e.createdAt) ?? ''
  );
}

function upsertMemory(db: Database.Database, projectId: string, m: Record<string, unknown>, table: 'memories' | 'replay_snapshot_memories' = 'memories'): void {
  const exists = db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(str(m.id) ?? '') !== undefined;
  const vals = [
    projectId,
    str(m.scope) ?? 'project',
    str(m.goal_id),
    str(m.kind) ?? 'fact',
    str(m.subject_json),
    str(m.tags_json) ?? '[]',
    str(m.statement) ?? '',
    str(m.source) ?? 'brain_inferred',
    typeof m.confidence === 'number' ? m.confidence : null,
    str(m.evidence_json) ?? '[]',
    str(m.superseded_by),
    str(m.status) ?? 'active',
    str(m.created_at) ?? '',
    str(m.updated_at) ?? '',
  ];
  if (exists) {
    db.prepare(
      `UPDATE ${table} SET project_id = ?, scope = ?, goal_id = ?, kind = ?, subject_json = ?, tags_json = ?, statement = ?, source = ?,
         confidence = ?, evidence_json = ?, superseded_by = ?, status = ?, created_at = ?, updated_at = ? WHERE id = ?`
    ).run(...vals, str(m.id) ?? '');
  } else {
    db.prepare(
      `INSERT INTO ${table} (project_id, scope, goal_id, kind, subject_json, tags_json, statement, source, confidence, evidence_json,
         superseded_by, status, created_at, updated_at, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(...vals, str(m.id) ?? '');
  }
}

/** Cross-page snapshots are staged inside SQLite, so an incomplete snapshot cannot erase the preceding ledger. */
class PagedGoalReplay {
  private pending: { parts: number; next: number } | null = null;
  constructor(private readonly db: Database.Database, private readonly projectId: string) {
    db.exec(`CREATE TEMP TABLE replay_snapshot_events AS SELECT * FROM goal_events WHERE 0;
      CREATE UNIQUE INDEX replay_snapshot_events_seq ON replay_snapshot_events(seq);
      CREATE TEMP TABLE replay_snapshot_memories AS SELECT * FROM memories WHERE 0;
      CREATE UNIQUE INDEX replay_snapshot_memories_id ON replay_snapshot_memories(id);`);
  }
  private complete(): void {
    this.db.exec(`DELETE FROM goal_events; DELETE FROM goals; DELETE FROM goal_scope_claims; DELETE FROM memories;
      INSERT INTO goal_events SELECT * FROM replay_snapshot_events;
      INSERT INTO memories SELECT * FROM replay_snapshot_memories;`);
    this.pending = null;
  }
  apply(lines: readonly LedgerLine[]): void {
    this.db.transaction(() => {
      for (const { seq, entry: e } of lines) {
        const kind = str(e.kind) ?? '';
        if (this.pending) {
          if (kind === 'snapshot.part' && e.part === this.pending.next) {
            for (const ev of (e.events as Array<Record<string, unknown>>) ?? []) insertEvent(this.db, this.projectId, num(ev.seq) ?? 0, ev, 'replay_snapshot_events');
            for (const m of (e.memories as Array<Record<string, unknown>>) ?? []) upsertMemory(this.db, this.projectId, m, 'replay_snapshot_memories');
            this.pending.next += 1;
            if (this.pending.next === this.pending.parts) this.complete();
            continue;
          }
          this.pending = null; // incomplete snapshot: keep its predecessor and process the new ordinary entry
        }
        if (kind === 'snapshot') {
          const n = num(e.parts);
          if (n === null || !Number.isSafeInteger(n) || n < 0) continue;
          this.db.exec('DELETE FROM replay_snapshot_events; DELETE FROM replay_snapshot_memories;');
          this.pending = { parts: n, next: 0 };
          if (n === 0) this.complete();
        } else if (kind === 'snapshot.part') {
          continue;
        } else if (kind === 'memory.written') {
          const m = e.memory;
          if (m && typeof m === 'object') upsertMemory(this.db, this.projectId, m as Record<string, unknown>);
        } else if (kind === 'memory.superseded') {
          this.db.prepare(`UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ?`).run(str(e.by), str(e.updatedAt) ?? '', str(e.id) ?? '');
        } else if (kind === 'memory.retired') {
          this.db.prepare(`UPDATE memories SET status = 'retired', updated_at = ? WHERE id = ?`).run(str(e.updatedAt) ?? '', str(e.id) ?? '');
        } else insertEvent(this.db, this.projectId, seq, e);
      }
    })();
  }
  close(): void { this.db.exec('DROP TABLE replay_snapshot_events; DROP TABLE replay_snapshot_memories;'); }
}

/** One supplied batch, kept for callers with a complete ledger; paged replay retains one parser across pages. */
export function applyLines(db: Database.Database, projectId: string, lines: readonly LedgerLine[]): void {
  const replay = new PagedGoalReplay(db, projectId);
  try { replay.apply(lines); } finally { replay.close(); }
}

/** Every head and claim re-folded from the fold's events (a plain store: the fold's own guards writes). */
function rebuildHeads(store: GoalLedgerStore, projectId: string): void {
  store.rebuild(projectId);
}

// ---------------------------------------------------------------------------------------------------------------
// The open project's fold
// ---------------------------------------------------------------------------------------------------------------

let active: { key: string; fold: CoreGoalFold } | null = null;
let foldFactory: ((projectId: string, guard: CoreOperationGuard) => CoreGoalFold) | null = null;

/** Test seam: how the open project's fold is made. */
export function _setCoreGoalFoldFactoryForTests(f: ((projectId: string, guard: CoreOperationGuard) => CoreGoalFold) | null): void {
  foldFactory = f;
  active?.fold.close();
  active = null;
}

/**
 * The fold of the open core project (made on first use; a new open makes a new one), or null when no core project is
 * open. `session` is keyed by id/openedAt/openEpoch, never by the mutable state object.
 */
export function coreGoalFoldFor(session: Pick<CoreProjectState, 'id' | 'openedAt' | 'openEpoch'> | null, projectId: string | null, scope?: () => FoldScope): CoreGoalFold | null {
  const key = coreOperationSessionKey(session);
  if (key === null || projectId === null) {
    active?.fold.close();
    active = null;
    return null;
  }
  if (active && active.key === key && active.fold.projectId === projectId) return active.fold;
  active?.fold.close();
  const guard = captureCoreOperationGuard('The project changed while the goal operation was waiting; nothing more was written.');
  const fold = foldFactory ? foldFactory(projectId, guard) : new CoreGoalFold({ projectId, guard, ...(scope ? { scope } : {}) });
  active = { key, fold };
  return fold;
}

/** The fold the legacy entry point (`openGoalLedger`) answers with while a core project's goal tool runs. */
export function activeCoreGoalFold(): CoreGoalFold | null {
  assertCoreOperationCurrent();
  active?.fold.assertCurrent();
  return active?.fold ?? null;
}

// A normal immutable state update keeps the same session. Close/reopen invalidates immediately, drains before DB close.
onCoreProjectStateChanged(() => {
  if (active && (active.key !== coreOperationSessionKey(getCurrentCoreProject()) || isCoreProjectClosing() || isCoreProjectOpening())) {
    active.fold.close(); active = null;
  }
});

// `event.goalsAppended`, through the leaf core-project-session.ts forwards every event to.
setCoreGoalsEventListener((_name: string, params: Record<string, unknown>): void => {
  active?.fold.onAppended(params);
});
