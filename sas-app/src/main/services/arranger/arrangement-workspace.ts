/**
 * ArrangementWorkspace (S-055, local-arranger plan §1.3, §5.1-§5.4; D7, D11,
 * D12, D17): the desktop's arrangement truth.
 *
 * Every change is a batch of contract ops (`@signalsandsorcery/arranger-
 * contract`), applied by the SAME `applyOps` the cloud runs, in ONE SQLite
 * transaction together with its op-log row:
 *
 *   load doc → applyOps(doc, ops, {catalog}) → write the row diff
 *            → log {applied, inverse} → commit
 *
 * - The log records `applied` — the normalized ops that took effect — never
 *   the raw input; `dropped` ops (and why) go back to the caller.
 * - Undo applies the top entry's `inverse`; redo applies the inverse of that
 *   undo. Both are logged like any batch (the log is append-only: it is the
 *   Phase 7 sync queue), and the `stack` column holds the undo/redo stacks.
 *   A new edit clears the redo stack.
 * - Ops never mint ids: the workspace does (uuids), including for seeding.
 * - Several arrangements per project; each has its own undo history.
 *   delete_arrangement is a soft delete, so it can be undone.
 *
 * Every query is project-scoped. Synchronous (better-sqlite3), so a batch can
 * never interleave with another.
 */
import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import {
  CONTRACT_VERSION,
  applyOps,
  asArrangementId,
  fieldKeysOverlap,
  opFieldKeys,
  seedOps,
  type ArrangementDoc,
  type DroppedOp,
  type Op,
  type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';

import { buildSceneCatalog, seedSceneOrder } from './arrangement-catalog';
import { composerSilence } from './arrangement-mix';
import type { ComposerSilenceReason } from '../../../shared/types/arrangement-editor.types';
import {
  listArrangements,
  loadArrangement,
  projectArrangementIdOf,
  writeArrangement,
  type ArrangementSummary,
} from './arrangement-store';

export type OpSource = 'edit' | 'seed' | 'remote';

export interface WorkspaceResult {
  arrangementId: string;
  /** The arrangement after the batch (null once deleted). */
  doc: ArrangementDoc | null;
  /** The normalized ops that took effect (what the log recorded). */
  applied: Op[];
  /** Ops that did nothing, with the contract's reason. */
  dropped: DroppedOp[];
  /** The op-log row of this batch; null when nothing applied. */
  seq: number | null;
  /**
   * S-199 (D-081 own-only undo): inverse ops an undo LEFT OUT because a later change from another
   * device wrote the same field — the phone's change is kept (the editor says so).
   */
  keptRemote?: number;
}

/** A committed change to one arrangement (after its transaction). */
export interface WorkspaceChange {
  projectId: string;
  arrangementId: string;
  source: OpSource | 'undo' | 'redo';
  applied: Op[];
  doc: ArrangementDoc | null;
}

export type WorkspaceChangeListener = (change: WorkspaceChange) => void;

export interface UndoState {
  canUndo: boolean;
  canRedo: boolean;
  /** What Undo / Redo would do ("Insert Chorus"); null when unlabelled or empty. */
  undoLabel: string | null;
  redoLabel: string | null;
}

export interface ArrangementWorkspaceDeps {
  db: Database.Database;
  /** Id factory for arrangements, instances and variants (default uuid v4). */
  newId?: () => string;
}

/** The contract version recorded on every op-log row (Phase 7 pinning, plan §5.2 rule 7). */
export function contractVersion(): string {
  return CONTRACT_VERSION;
}

/**
 * S-105: the batch that created an arrangement ("Start arrangement") is never
 * undone — the project's one arrangement can't be undone out of existence (a
 * hidden legacy one would surface). It stays in the log, off the stacks.
 */
const NOT_CREATION = `ops_json NOT LIKE '%"op":"create_arrangement"%'`;

export class ArrangementWorkspace {
  private readonly db: Database.Database;
  private readonly newId: () => string;
  private readonly listeners = new Set<WorkspaceChangeListener>();

  constructor(deps: ArrangementWorkspaceDeps) {
    this.db = deps.db;
    this.newId = deps.newId ?? ((): string => uuidv4());
  }

  /**
   * Subscribe to committed changes (edits, seeding, undo, redo) — the
   * ArrangementPlaybackService replans from these. Listeners run after the
   * transaction commits; a throwing listener never affects the batch.
   */
  onChange(listener: WorkspaceChangeListener): () => void {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  private notify(change: WorkspaceChange): void {
    if (change.applied.length === 0) return;
    for (const listener of this.listeners) {
      try {
        listener(change);
      } catch (err) {
        console.error('[ArrangementWorkspace] change listener threw:', err);
      }
    }
  }

  /** The project's scenes and arrangeable layers, as the contract sees them. */
  /**
   * S-310: the arrangement's latest applied op batch — MAX(arrangement_ops.seq) — the export's
   * `arrangement.revision.seq` (strictly increasing, not dense, local to this machine). Null: no op recorded.
   */
  revisionSeq(projectId: string, arrangementId: string): number | null {
    const row = this.db
      .prepare('SELECT MAX(seq) AS seq FROM arrangement_ops WHERE project_id = ? AND arrangement_id = ?')
      .get(projectId, arrangementId) as { seq: number | null } | undefined;
    return typeof row?.seq === 'number' ? row.seq : null;
  }

  catalog(projectId: string): SceneCatalog {
    return buildSceneCatalog(this.db, projectId);
  }

  /** S-167 / S-192: the rows the COMPOSER silences — 'muted' (its own mute) or 'solo' (another track's solo). */
  composerSilence(projectId: string, catalog: SceneCatalog = this.catalog(projectId)): Record<string, ComposerSilenceReason> {
    return composerSilence(this.db, projectId, catalog);
  }

  list(projectId: string): ArrangementSummary[] {
    return listArrangements(this.db, projectId);
  }

  /**
   * S-105 (Steve, D-051): ONE arrangement per project, bound to its
   * composition — the most recently updated live one. A project that has more
   * (dev / test data from before S-105) keeps the others in the DB untouched,
   * just never shown or used (D-045: nothing is deleted).
   */
  projectArrangementId(projectId: string): string | null {
    return projectArrangementIdOf(this.db, projectId);
  }

  /** The project's arrangement, seeded ("Start arrangement": one instance per scene) when it has none. */
  getOrCreateProjectArrangement(projectId: string): string {
    return this.projectArrangementId(projectId) ?? this.createArrangement(projectId, { seed: true }).arrangementId;
  }

  load(projectId: string, arrangementId: string): ArrangementDoc | null {
    return loadArrangement(this.db, projectId, arrangementId);
  }

  /**
   * Create an arrangement. `seed: true` is "Start arrangement": one instance
   * per scene (the old performance-stack order when there is one, else
   * scene-list order), each a fresh all-on variant — deterministic, never AI.
   * One undoable batch either way.
   */
  createArrangement(projectId: string, opts: { name?: string; seed?: boolean } = {}): WorkspaceResult {
    const arrangementId = this.newId();
    const name = opts.name ?? 'Arrangement';
    const ops: Op[] = opts.seed
      ? seedOps(this.catalog(projectId), seedSceneOrder(this.db, projectId), {
          arrangementId: asArrangementId(arrangementId),
          projectId,
          name,
          newId: (): string => this.newId(),
        })
      : [{ op: 'create_arrangement', arrangementId: asArrangementId(arrangementId), projectId, name }];
    return this.apply(projectId, arrangementId, ops, opts.seed ? 'seed' : 'edit', opts.seed ? 'Start arrangement' : 'New arrangement');
  }

  /**
   * Apply one op batch as one undoable step; `label` names it ("Insert Chorus") for undo.
   * `undoable: false` (S-374 / D-167: a scene level absorbing a legacy scene gain) logs and syncs it
   * like any edit but puts nothing on the undo stack — an undo must never bring that gain back on
   * top of the level that replaced it.
   */
  apply(
    projectId: string,
    arrangementId: string,
    ops: readonly Op[],
    source: OpSource = 'edit',
    label?: string,
    opts: { undoable?: boolean } = {}
  ): WorkspaceResult {
    const result = this.applyInTransaction(projectId, arrangementId, ops, source, label ?? null, opts.undoable !== false);
    this.notify({ projectId, arrangementId, source, applied: result.applied, doc: result.doc });
    return result;
  }

  private applyInTransaction(
    projectId: string,
    arrangementId: string,
    ops: readonly Op[],
    source: OpSource,
    label: string | null,
    undoable = true
  ): WorkspaceResult {
    return this.db.transaction((): WorkspaceResult => {
      const result = this.applyAndWrite(projectId, arrangementId, ops);
      if (result.applied.length === 0) {
        return { arrangementId, doc: result.doc, applied: [], dropped: result.dropped, seq: null };
      }
      if (source === 'remote') {
        // S-196 (B5): another device's edit drops only the redo steps it overlaps (the same fields) —
        // redoing those would overwrite it. Redo survives web edits elsewhere.
        this.dropOverlappingRedo(projectId, arrangementId, result.applied);
      } else {
        // A new edit ends the redo branch.
        this.db
          .prepare(
            `UPDATE arrangement_ops SET stack = NULL
             WHERE project_id = ? AND arrangement_id = ? AND stack = 'redo'`
          )
          .run(projectId, arrangementId);
      }
      // S-199 (D-081): own-only undo — a batch from another device is not an undo entry (its own
      // "Undo these N" reverts it as a new edit: undoRemoteBatch).
      const seq = this.log(projectId, arrangementId, source, result.applied, result.inverse, source === 'remote' || !undoable ? null : 'undo', label);
      return { arrangementId, doc: result.doc, applied: result.applied, dropped: result.dropped, seq };
    })();
  }

  /** S-196 (B5): clear the redo steps whose ops (either direction) write a field `remote` writes. */
  private dropOverlappingRedo(projectId: string, arrangementId: string, remote: readonly Op[]): void {
    const remoteKeys = remote.flatMap(opFieldKeys);
    const rows = this.db
      .prepare(
        `SELECT seq, ops_json, inverse_json FROM arrangement_ops
         WHERE project_id = ? AND arrangement_id = ? AND stack = 'redo'`
      )
      .all(projectId, arrangementId) as Array<{ seq: number; ops_json: string; inverse_json: string }>;
    const clear = this.db.prepare(`UPDATE arrangement_ops SET stack = NULL WHERE seq = ? AND project_id = ?`);
    for (const row of rows) {
      const entryOps = [...(JSON.parse(row.ops_json) as Op[]), ...(JSON.parse(row.inverse_json) as Op[])];
      if (fieldKeysOverlap(entryOps.flatMap(opFieldKeys), remoteKeys)) clear.run(row.seq, projectId);
    }
  }

  /** Undo the arrangement's latest step; null when there is nothing to undo. */
  undo(projectId: string, arrangementId: string): WorkspaceResult | null {
    const result = this.step(projectId, arrangementId, 'undo');
    if (result) this.notify({ projectId, arrangementId, source: 'undo', applied: result.applied, doc: result.doc });
    return result;
  }

  /** Redo the latest undone step; null when there is nothing to redo. */
  redo(projectId: string, arrangementId: string): WorkspaceResult | null {
    const result = this.step(projectId, arrangementId, 'redo');
    if (result) this.notify({ projectId, arrangementId, source: 'redo', applied: result.applied, doc: result.doc });
    return result;
  }

  undoState(projectId: string, arrangementId: string): UndoState {
    const rows = this.db
      .prepare(
        `SELECT stack, COUNT(*) AS n FROM arrangement_ops
         WHERE project_id = ? AND arrangement_id = ? AND stack IS NOT NULL AND ${NOT_CREATION}
         GROUP BY stack`
      )
      .all(projectId, arrangementId) as Array<{ stack: 'undo' | 'redo'; n: number }>;
    const topLabel = (stack: 'undo' | 'redo'): string | null =>
      (
        this.db
          .prepare(
            `SELECT label FROM arrangement_ops
             WHERE project_id = ? AND arrangement_id = ? AND stack = ? AND ${NOT_CREATION}
             ORDER BY seq DESC LIMIT 1`
          )
          .get(projectId, arrangementId, stack) as { label: string | null } | undefined
      )?.label ?? null;
    const canUndo = rows.some((r: { stack: string; n: number }): boolean => r.stack === 'undo' && r.n > 0);
    const canRedo = rows.some((r: { stack: string; n: number }): boolean => r.stack === 'redo' && r.n > 0);
    return {
      canUndo,
      canRedo,
      undoLabel: canUndo ? topLabel('undo') : null,
      redoLabel: canRedo ? topLabel('redo') : null,
    };
  }

  /**
   * Pop the top of `from` ('undo' or 'redo'), apply its inverse, log the
   * result (source = the direction) and push it on the other stack.
   */
  private step(projectId: string, arrangementId: string, from: 'undo' | 'redo'): WorkspaceResult | null {
    return this.db.transaction((): WorkspaceResult | null => {
      const top = this.db
        .prepare(
          `SELECT seq, inverse_json, label FROM arrangement_ops
           WHERE project_id = ? AND arrangement_id = ? AND stack = ? AND ${NOT_CREATION}
           ORDER BY seq DESC LIMIT 1`
        )
        .get(projectId, arrangementId, from) as { seq: number; inverse_json: string; label: string | null } | undefined;
      if (!top) return null;
      let ops = JSON.parse(top.inverse_json) as Op[];
      // S-199 (D-081): undoing your own step never takes back what another device changed since —
      // an inverse op whose field a LATER remote batch wrote is left out (kept, and said).
      let keptRemote = 0;
      if (from === 'undo') {
        const later = this.laterFieldKeys(projectId, arrangementId, top.seq, true);
        if (later.length > 0) {
          const keep = ops.filter((op: Op): boolean => !fieldKeysOverlap(opFieldKeys(op), later));
          keptRemote = ops.length - keep.length;
          ops = keep;
        }
      }
      const result = this.applyAndWrite(projectId, arrangementId, ops);
      this.db.prepare(`UPDATE arrangement_ops SET stack = NULL WHERE seq = ? AND project_id = ?`).run(top.seq, projectId);
      const to = from === 'undo' ? 'redo' : 'undo';
      const seq =
        result.applied.length > 0
          ? this.log(projectId, arrangementId, from, result.applied, result.inverse, to, top.label)
          : null;
      return { arrangementId, doc: result.doc, applied: result.applied, dropped: result.dropped, seq, ...(keptRemote > 0 ? { keptRemote } : {}) };
    })();
  }

  /** S-199: the field keys written by the batches after `afterSeq` (only remote ones, or any). */
  private laterFieldKeys(projectId: string, arrangementId: string, afterSeq: number, remoteOnly: boolean): string[] {
    const rows = this.db
      .prepare(
        `SELECT ops_json FROM arrangement_ops
         WHERE project_id = ? AND arrangement_id = ? AND seq > ? ${remoteOnly ? "AND source = 'remote'" : ''}`
      )
      .all(projectId, arrangementId, afterSeq) as Array<{ ops_json: string }>;
    return rows.flatMap((r) => (JSON.parse(r.ops_json) as Op[]).flatMap(opFieldKeys));
  }

  /**
   * S-199 "Undo these N" (D-081): revert a batch that came from another device — the latest one, or
   * `seq`. Remote batches are not on the undo stack; this applies the batch's inverse as a NEW edit of
   * this desktop (undoable, synced), leaving out any field a later change (from anywhere) wrote since
   * (kept). Once reverted (an own edit labelled "Undo <its label>" follows it), it is not reverted
   * again. Null when there is nothing to revert.
   */
  undoRemoteBatch(projectId: string, arrangementId: string, seq?: number): WorkspaceResult | null {
    const row = (
      seq !== undefined
        ? this.db
            .prepare(`SELECT seq, inverse_json, label FROM arrangement_ops WHERE project_id = ? AND arrangement_id = ? AND seq = ? AND source = 'remote'`)
            .get(projectId, arrangementId, seq)
        : this.db
            .prepare(`SELECT seq, inverse_json, label FROM arrangement_ops WHERE project_id = ? AND arrangement_id = ? AND source = 'remote' ORDER BY seq DESC LIMIT 1`)
            .get(projectId, arrangementId)
    ) as { seq: number; inverse_json: string; label: string | null } | undefined;
    if (!row) return null;
    const label = `Undo ${row.label ?? 'changes from another device'}`;
    const reverted = this.db
      .prepare(`SELECT 1 FROM arrangement_ops WHERE project_id = ? AND arrangement_id = ? AND seq > ? AND source = 'edit' AND label = ? LIMIT 1`)
      .get(projectId, arrangementId, row.seq, label);
    if (reverted) return null;
    const later = this.laterFieldKeys(projectId, arrangementId, row.seq, false);
    const inverse = JSON.parse(row.inverse_json) as Op[];
    const ops = later.length > 0 ? inverse.filter((op: Op): boolean => !fieldKeysOverlap(opFieldKeys(op), later)) : inverse;
    const keptRemote = inverse.length - ops.length;
    if (ops.length === 0) {
      return { arrangementId, doc: this.load(projectId, arrangementId), applied: [], dropped: [], seq: null, ...(keptRemote > 0 ? { keptRemote } : {}) };
    }
    const result = this.apply(projectId, arrangementId, ops, 'edit', label);
    return { ...result, ...(keptRemote > 0 ? { keptRemote } : {}) };
  }

  /** Load, apply, write the row diff. Runs inside the caller's transaction. */
  private applyAndWrite(
    projectId: string,
    arrangementId: string,
    ops: readonly Op[]
  ): { doc: ArrangementDoc | null; applied: Op[]; inverse: Op[]; dropped: DroppedOp[] } {
    const before = loadArrangement(this.db, projectId, arrangementId);
    const result = applyOps(before, ops, { catalog: this.catalog(projectId) });
    if (result.doc && (result.doc.id !== arrangementId || result.doc.projectId !== projectId)) {
      throw new Error(
        `op batch for arrangement ${arrangementId} (project ${projectId}) produced arrangement ` +
          `${result.doc.id} of project ${result.doc.projectId}`
      );
    }
    if (result.applied.length > 0) writeArrangement(this.db, projectId, before, result.doc);
    return { doc: result.doc, applied: result.applied, inverse: result.inverse, dropped: result.dropped };
  }

  private log(
    projectId: string,
    arrangementId: string,
    source: OpSource | 'undo' | 'redo',
    applied: Op[],
    inverse: Op[],
    stack: 'undo' | 'redo' | null,
    label: string | null
  ): number {
    const info = this.db
      .prepare(
        `INSERT INTO arrangement_ops (arrangement_id, project_id, source, ops_json, inverse_json, stack, contract_version, label)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(arrangementId, projectId, source, JSON.stringify(applied), JSON.stringify(inverse), stack, contractVersion(), label);
    return Number(info.lastInsertRowid);
  }
}
