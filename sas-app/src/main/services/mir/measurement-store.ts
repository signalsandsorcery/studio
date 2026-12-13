/**
 * S-389: the `measurements` table (migration 097) — the cache and record of Measurement envelopes.
 *
 * Every query is scoped `AND project_id = ?` (one DB holds every project). The table is created by
 * migration 097, which is registered only when mgmt applies the slice: until then (and on any older
 * DB) every read answers "nothing cached" and every write is a no-op, so measuring never depends on it.
 */

import type Database from 'better-sqlite3';

import {
  isMeasurementId,
  type Measurement,
  type MeasurementId,
} from '../../../shared/types/measurement.types';

interface MeasurementRow {
  envelope_json: string;
}

/** Whether the table exists in this DB. */
export function hasMeasurementsTable(db: Database.Database): boolean {
  try {
    const row = db.prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'measurements'`).get() as
      | { present: number }
      | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Structural check of a stored envelope (rows are data, never trusted blindly). */
export function isMeasurement(value: unknown): value is Measurement {
  if (!isRecord(value)) return false;
  if (!isMeasurementId(value.id)) return false;
  if (!isRecord(value.subject) || typeof value.subject.sha256 !== 'string') return false;
  if (!isRecord(value.producedBy) || typeof value.producedBy.command !== 'string') return false;
  if (!isRecord(value.params) || typeof value.paramsHash !== 'string') return false;
  if (!['ok', 'insufficient_signal', 'unsupported', 'error'].includes(String(value.status))) return false;
  if (value.values !== null && !isRecord(value.values)) return false;
  if (value.confidence !== null && typeof value.confidence !== 'number') return false;
  return typeof value.measuredAt === 'string';
}

function parseRow(row: MeasurementRow | undefined): Measurement | null {
  if (!row) return null;
  try {
    const parsed: unknown = JSON.parse(row.envelope_json);
    return isMeasurement(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Upsert one envelope. Returns false when the table is absent (nothing written). */
export function saveMeasurement(db: Database.Database, projectId: string, measurement: Measurement): boolean {
  if (!hasMeasurementsTable(db)) return false;
  db.prepare(
    `INSERT INTO measurements
       (project_id, subject_sha256, id, params_hash, subject_kind, scene_id, track_id, recipe, content_hash,
        status, envelope_json, measured_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id, subject_sha256, id, params_hash) DO UPDATE SET
       subject_kind = excluded.subject_kind, scene_id = excluded.scene_id, track_id = excluded.track_id,
       recipe = excluded.recipe, content_hash = excluded.content_hash, status = excluded.status,
       envelope_json = excluded.envelope_json, measured_at = excluded.measured_at`
  ).run(
    projectId,
    measurement.subject.sha256,
    measurement.id,
    measurement.paramsHash,
    measurement.subject.kind,
    measurement.subject.sceneId,
    measurement.subject.trackId,
    measurement.subject.recipe,
    measurement.subject.contentHash,
    measurement.status,
    JSON.stringify(measurement),
    measurement.measuredAt
  );
  return true;
}

/** The envelope for exactly this subject + id + params, or null. */
export function getMeasurement(
  db: Database.Database,
  projectId: string,
  subjectSha256: string,
  id: MeasurementId,
  paramsHash: string
): Measurement | null {
  if (!hasMeasurementsTable(db)) return null;
  const row = db
    .prepare(
      `SELECT envelope_json FROM measurements
       WHERE subject_sha256 = ? AND id = ? AND params_hash = ? AND project_id = ?`
    )
    .get(subjectSha256, id, paramsHash, projectId) as MeasurementRow | undefined;
  return parseRow(row);
}

export interface LatestMeasurementsQuery {
  sceneId: string;
  /** null = whole-scene subjects only; a string = that track only. */
  trackId: string | null;
  /** Limit to these ids (default: every id). */
  ids?: readonly MeasurementId[];
  /** Limit to subjects of this content hash (a render of the scene as it is now). */
  contentHash?: string;
}

/** The newest envelope per measurement id for a scene (or one of its tracks), ordered by id. */
export function latestMeasurements(db: Database.Database, projectId: string, query: LatestMeasurementsQuery): Measurement[] {
  if (!hasMeasurementsTable(db)) return [];
  const clauses = ['project_id = ?', 'scene_id = ?', query.trackId === null ? 'track_id IS NULL' : 'track_id = ?'];
  const args: string[] = [projectId, query.sceneId];
  if (query.trackId !== null) args.push(query.trackId);
  if (query.contentHash !== undefined) {
    clauses.push('content_hash = ?');
    args.push(query.contentHash);
  }
  const rows = db
    .prepare(
      `SELECT id, envelope_json FROM measurements WHERE ${clauses.join(' AND ')}
       ORDER BY measured_at DESC, rowid DESC`
    )
    .all(...args) as Array<MeasurementRow & { id: string }>;
  const wanted = query.ids ? new Set<string>(query.ids) : null;
  const seen = new Set<string>();
  const out: Measurement[] = [];
  for (const row of rows) {
    if (seen.has(row.id) || (wanted && !wanted.has(row.id))) continue;
    const parsed = parseRow(row);
    if (!parsed) continue;
    seen.add(row.id);
    out.push(parsed);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
