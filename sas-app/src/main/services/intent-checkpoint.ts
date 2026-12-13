/**
 * Scoped intent checkpoints (chat-to-DAW M0, S-391; design D invariant 5).
 *
 * The per-intent "scoped checkpoint" for commands whose effect is not one tool call away from reversed (a deleted
 * track, rewritten MIDI, a swapped preset). It snapshots ONLY the rows in the intent's scope, read before the handler
 * runs — never the whole project and never other tracks' preset blobs (the rule `undo-service.ts` set for the Cmd+Z
 * stack, whose scoped readers this mirrors: `readTrackSubtreePresent` / `readSceneSubtreePresent`). It is NOT pushed
 * on the user's Cmd+Z stack (that would change what Cmd+Z undoes) and NOT written to `checkpoints` (where
 * `sas_history_undo` restores a snapshot over the WHOLE project; a scoped snapshot there would delete every other
 * scene). Whole-project reversal keeps using `checkpoint-service.ts` (see `projectCheckpointId`).
 *
 * What a scoped checkpoint captures (DB rows, verbatim):
 * - track scope: the `tracks` row (MIDI in `midi_data`, preset in `preset_state`, FX in `fx_preset_data`, name, role,
 *   volume/pan/mute intent, alt-group membership).
 * - scene scope: the scene's `chord_progressions` row, its `loop_sections` row and every `tracks` row in it.
 * - scene row scope: the `chord_progressions` row and the `loop_sections` row only (bars / meter edits).
 * Not captured (same gaps as checkpoint-service and undo-service): plugin state inside the engine, FX topology,
 * `plugin_data`, `generation_versions`, transitions and deck assignments that cascade off a scene.
 *
 * M0 only RECORDS. `restoreIntentCheckpoint` is the DB half of a later undo (it upserts the rows back, parent first,
 * never deleting, so no ON DELETE CASCADE fires); the engine resync is M2's job (undo-engine-applier).
 */
import * as crypto from 'crypto';
import type Database from 'better-sqlite3';
import type { ScopeRef } from './command-fields';

/** Snapshot tables in parent-first order (chord_progressions ← loop_sections ← tracks). */
export const SNAPSHOT_TABLES = ['chord_progressions', 'loop_sections', 'tracks'] as const;
export type SnapshotTable = (typeof SNAPSHOT_TABLES)[number];

export type SnapshotRow = Record<string, unknown>;

export interface RowGroup {
  table: SnapshotTable;
  rows: SnapshotRow[];
}

export interface ScopedCheckpoint {
  id: string;
  projectId: string;
  intentId: string;
  scope: ScopeRef;
  groups: RowGroup[];
  createdAt: string;
}

/** A capture taken before the handler ran; it becomes a checkpoint only when the intent applied. */
export interface PendingCheckpoint {
  projectId: string;
  scope: ScopeRef;
  groups: RowGroup[];
}

// ─── scoped readers (read-only; every query scoped by project_id per the sas-app DB rule) ──────────────────────────

/** The `tracks` rows of the given DB track ids. */
export function readTrackRows(db: Database.Database, projectId: string, trackIds: readonly string[]): SnapshotRow[] {
  if (trackIds.length === 0) return [];
  const placeholders = trackIds.map(() => '?').join(', ');
  return db
    .prepare(`SELECT * FROM tracks WHERE id IN (${placeholders}) AND project_id = ?`)
    .all(...trackIds, projectId) as SnapshotRow[];
}

function readSceneAndChords(db: Database.Database, projectId: string, sceneId: string): RowGroup[] {
  const sceneRows = db.prepare('SELECT * FROM loop_sections WHERE id = ? AND project_id = ?').all(sceneId, projectId) as SnapshotRow[];
  const chordId = sceneRows[0]?.chord_progression_id;
  const chordRows =
    typeof chordId === 'string' && chordId !== ''
      ? (db.prepare('SELECT * FROM chord_progressions WHERE id = ? AND project_id = ?').all(chordId, projectId) as SnapshotRow[])
      : [];
  return [
    { table: 'chord_progressions', rows: chordRows },
    { table: 'loop_sections', rows: sceneRows },
  ];
}

/** One track (track scope). */
export function captureTrack(db: Database.Database, projectId: string, trackId: string, engineId?: string): PendingCheckpoint {
  return {
    projectId,
    scope: { kind: 'track', id: trackId, ...(engineId ? { engineId } : {}) },
    groups: [{ table: 'tracks', rows: readTrackRows(db, projectId, [trackId]) }],
  };
}

/** A scene with its chord progression and every track in it (scene delete). */
export function captureSceneSubtree(db: Database.Database, projectId: string, sceneId: string, engineId?: string): PendingCheckpoint {
  const trackRows = db.prepare('SELECT * FROM tracks WHERE scene_id = ? AND project_id = ?').all(sceneId, projectId) as SnapshotRow[];
  return {
    projectId,
    scope: { kind: 'scene', id: sceneId, ...(engineId ? { engineId } : {}) },
    groups: [...readSceneAndChords(db, projectId, sceneId), { table: 'tracks', rows: trackRows }],
  };
}

/** A scene row and its chord progression only (bars / meter edits, which may clear the progression). */
export function captureSceneRow(db: Database.Database, projectId: string, sceneId: string, engineId?: string): PendingCheckpoint {
  return {
    projectId,
    scope: { kind: 'scene', id: sceneId, ...(engineId ? { engineId } : {}) },
    groups: readSceneAndChords(db, projectId, sceneId),
  };
}

export function rowCount(cp: PendingCheckpoint): number {
  return cp.groups.reduce((n: number, g: RowGroup) => n + g.rows.length, 0);
}

// ─── stores ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface IntentCheckpointStore {
  readonly durable: boolean;
  save(cp: ScopedCheckpoint): void;
  get(id: string): ScopedCheckpoint | undefined;
}

/** Scoped checkpoints held in memory are a bounded ring (the DB store is the real one). A storage bound, not taste. */
const MEMORY_CHECKPOINT_CAPACITY = 200;

export class MemoryIntentCheckpointStore implements IntentCheckpointStore {
  readonly durable = false;
  private rows: ScopedCheckpoint[] = [];

  save(cp: ScopedCheckpoint): void {
    this.rows.push(cp);
    if (this.rows.length > MEMORY_CHECKPOINT_CAPACITY) this.rows.splice(0, this.rows.length - MEMORY_CHECKPOINT_CAPACITY);
  }

  get(id: string): ScopedCheckpoint | undefined {
    return this.rows.find((r: ScopedCheckpoint) => r.id === id);
  }
}

interface CheckpointRowDb {
  id: string;
  project_id: string;
  intent_id: string;
  scope_json: string;
  groups_json: string;
  created_at: string;
}

function isScopeRef(v: unknown): v is ScopeRef {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o.kind === 'string' && typeof o.id === 'string';
}

function isRowGroup(v: unknown): v is RowGroup {
  if (typeof v !== 'object' || v === null) return false;
  const o = v as Record<string, unknown>;
  return (SNAPSHOT_TABLES as readonly string[]).includes(String(o.table)) && Array.isArray(o.rows);
}

export class SqliteIntentCheckpointStore implements IntentCheckpointStore {
  readonly durable = true;

  constructor(private readonly db: Database.Database) {}

  static tableExists(db: Database.Database): boolean {
    const row = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_intent_checkpoints'`)
      .get() as { name?: string } | undefined;
    return row?.name === 'session_intent_checkpoints';
  }

  save(cp: ScopedCheckpoint): void {
    this.db
      .prepare(
        `INSERT INTO session_intent_checkpoints (id, project_id, intent_id, scope_json, groups_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(cp.id, cp.projectId, cp.intentId, JSON.stringify(cp.scope), JSON.stringify(cp.groups), cp.createdAt);
  }

  get(id: string): ScopedCheckpoint | undefined {
    const row = this.db.prepare('SELECT * FROM session_intent_checkpoints WHERE id = ?').get(id) as CheckpointRowDb | undefined;
    if (!row) return undefined;
    let scope: unknown;
    let groups: unknown;
    try {
      scope = JSON.parse(row.scope_json) as unknown;
      groups = JSON.parse(row.groups_json) as unknown;
    } catch {
      return undefined;
    }
    if (!isScopeRef(scope) || !Array.isArray(groups) || !groups.every(isRowGroup)) return undefined;
    return { id: row.id, projectId: row.project_id, intentId: row.intent_id, scope, groups, createdAt: row.created_at };
  }
}

let store: IntentCheckpointStore = new MemoryIntentCheckpointStore();

export function setIntentCheckpointStore(next: IntentCheckpointStore): void {
  store = next;
}

export function getIntentCheckpointStore(): IntentCheckpointStore {
  return store;
}

/** Scoped checkpoint ids start with this; whole-project ones (checkpoint-service) with `PROJECT_CHECKPOINT_PREFIX`. */
export const SCOPED_CHECKPOINT_PREFIX = 'icp_';
export const PROJECT_CHECKPOINT_PREFIX = 'history:';

/** The checkpoint id an intent records for a whole-project checkpoint-service row (restorable by sas_history_undo). */
export function projectCheckpointId(checkpointName: string): string {
  return `${PROJECT_CHECKPOINT_PREFIX}${checkpointName}`;
}

/** Persist a pending capture as the intent's scoped checkpoint; returns its id. Throws on a store error. */
export function commitCheckpoint(pending: PendingCheckpoint, intentId: string): string {
  const id = `${SCOPED_CHECKPOINT_PREFIX}${crypto.randomUUID()}`;
  store.save({ id, projectId: pending.projectId, intentId, scope: pending.scope, groups: pending.groups, createdAt: new Date().toISOString() });
  return id;
}

// ─── restore (the DB half of a later undo) ──────────────────────────────────────────────────────────────────────────

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function upsertRow(db: Database.Database, table: SnapshotTable, row: SnapshotRow): void {
  const columns = Object.keys(row);
  if (columns.length === 0) return;
  const cols = columns.map(quoteIdent).join(', ');
  const placeholders = columns.map(() => '?').join(', ');
  const updates = columns.filter((c: string) => c !== 'id').map((c: string) => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`);
  const conflict = updates.length > 0 ? `DO UPDATE SET ${updates.join(', ')}` : 'DO NOTHING';
  db.prepare(`INSERT INTO ${quoteIdent(table)} (${cols}) VALUES (${placeholders}) ON CONFLICT(id) ${conflict}`).run(
    ...columns.map((c: string) => row[c] ?? null)
  );
}

/**
 * Put a scoped checkpoint's rows back (one transaction, parent first, upsert only). Rows the intent created are left
 * alone: reversing a creation is an inverse (a delete), not a checkpoint.
 */
export function restoreIntentCheckpoint(db: Database.Database, cp: ScopedCheckpoint): { rows: number } {
  let rows = 0;
  db.transaction(() => {
    for (const table of SNAPSHOT_TABLES) {
      for (const group of cp.groups) {
        if (group.table !== table) continue;
        for (const row of group.rows) {
          if (row.project_id !== undefined && row.project_id !== cp.projectId) continue; // never cross projects
          upsertRow(db, table, row);
          rows += 1;
        }
      }
    }
  })();
  return { rows };
}
