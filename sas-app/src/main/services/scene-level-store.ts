/**
 * S-374 (D-166) — a scene's LEVEL: one gain (dB) for the whole scene, heard everywhere the scene
 * plays, like a panel bus's volume. Steve: "proportionally increase/decrease the volume of an entire
 * scene relative to other scenes in an arrangement".
 *
 * Leaf module (DB only — no engine, no electron) so the arrangement mix, the cloud push and the tools
 * can read it without the engine chain. Storage is a host-namespace `plugin_data` row, scope 'scene'
 * (the `sas.track-fx` precedent), so it needs no migration and rides everything scene-scoped rows
 * already ride: the .sas export / import (scope id remapped), scene duplicate (copied).
 *
 *   plugin_id 'sas.scene', scope 'scene', scope_id <loop_sections.id>, key 'level' → {"volumeDb": -3.5}
 *
 * No row = 0 dB: a project from before S-374 reads exactly as it did. Writing 0 dB deletes the row,
 * so a scene set back to unity leaves no trace (its export is byte-identical to before).
 *
 * D-167 (one truth): "Match scene levels" writes this level too, so the row may also say WHO set it
 * (`source`) and, for a match, its evidence (`match`, the contract's SceneGainMatch: what the
 * Match panel's "stale" check reads). A row without them is a hand-set level.
 */
import type Database from 'better-sqlite3';
import type { SceneGainMatch } from '@signalsandsorcery/arranger-contract';
import { v4 as uuidv4 } from 'uuid';

/** The host namespace (a scene's level belongs to the scene, not to a panel). */
export const SCENE_LEVEL_NS = 'sas.scene';
export const SCENE_LEVEL_KEY = 'level';

/** The panel-bus range (the same fader curve): −60 dB is silence, +6 dB the most boost. */
export const SCENE_LEVEL_MIN_DB = -60;
export const SCENE_LEVEL_MAX_DB = 6;

/** Clamp to the range and round to 0.01 dB (a fader's 0.01 slider step lands on odd decimals). */
export function clampSceneLevelDb(levelDb: number): number {
  if (!Number.isFinite(levelDb)) return 0;
  const clamped = Math.min(SCENE_LEVEL_MAX_DB, Math.max(SCENE_LEVEL_MIN_DB, levelDb));
  const rounded = Math.round(clamped * 100) / 100;
  return rounded === 0 ? 0 : rounded; // never −0
}

/** Who set a level: by hand (the fader, scene_set_level, arrangement_set_scene_gain) or by Match. */
export type SceneLevelSource = 'manual' | 'kick-match';

/** A stored level with its provenance (D-167). */
export interface SceneLevelEntry {
  volumeDb: number;
  source: SceneLevelSource;
  /** Match's evidence (source 'kick-match' only). */
  match?: SceneGainMatch;
}

function entryOf(value: string): SceneLevelEntry {
  try {
    const parsed = JSON.parse(value) as { volumeDb?: unknown; source?: unknown; match?: unknown } | null;
    const db = parsed?.volumeDb;
    const volumeDb = typeof db === 'number' && Number.isFinite(db) ? clampSceneLevelDb(db) : 0;
    if (parsed?.source !== 'kick-match') return { volumeDb, source: 'manual' };
    const match = parsed.match;
    return {
      volumeDb,
      source: 'kick-match',
      ...(match !== null && typeof match === 'object' && !Array.isArray(match) ? { match: match as SceneGainMatch } : {}),
    };
  } catch {
    return { volumeDb: 0, source: 'manual' }; // a malformed row is unity, never a failure
  }
}

function levelOf(value: string): number {
  return entryOf(value).volumeDb;
}

/** One scene's level (dB; 0 when unset, malformed, or the table is absent). */
export function readSceneLevelDb(db: Database.Database, projectId: string, sceneId: string): number {
  try {
    const row = db
      .prepare(
        `SELECT value FROM plugin_data
          WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
      )
      .get(SCENE_LEVEL_NS, projectId, sceneId, SCENE_LEVEL_KEY) as { value: string } | undefined;
    return row ? levelOf(row.value) : 0;
  } catch {
    return 0; // plugin_data absent (minimal DBs)
  }
}

/** Every scene of the project with a level other than 0 dB, by scene id. */
export function readSceneLevels(db: Database.Database, projectId: string): Map<string, number> {
  const out = new Map<string, number>();
  let rows: Array<{ scope_id: string; value: string }>;
  try {
    rows = db
      .prepare(
        `SELECT scope_id, value FROM plugin_data
          WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND key = ?`
      )
      .all(SCENE_LEVEL_NS, projectId, SCENE_LEVEL_KEY) as Array<{ scope_id: string; value: string }>;
  } catch {
    return out;
  }
  for (const row of rows) {
    const level = levelOf(row.value);
    if (level !== 0) out.set(row.scope_id, level);
  }
  return out;
}

/**
 * Every scene of the project with a level other than 0 dB, with its provenance — and a 0 dB level
 * Match set (its evidence is what makes a re-run "already matched").
 */
export function readSceneLevelEntries(db: Database.Database, projectId: string): Map<string, SceneLevelEntry> {
  const out = new Map<string, SceneLevelEntry>();
  let rows: Array<{ scope_id: string; value: string }>;
  try {
    rows = db
      .prepare(
        `SELECT scope_id, value FROM plugin_data
          WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND key = ?`
      )
      .all(SCENE_LEVEL_NS, projectId, SCENE_LEVEL_KEY) as Array<{ scope_id: string; value: string }>;
  } catch {
    return out;
  }
  for (const row of rows) {
    const entry = entryOf(row.value);
    if (entry.volumeDb !== 0 || entry.source === 'kick-match') out.set(row.scope_id, entry);
  }
  return out;
}

/**
 * Store a scene's level (clamped); 0 dB removes the row — unless Match set it (its evidence stays).
 * Returns the stored value. `provenance` (D-167): Match's source + evidence; absent = set by hand
 * (only `volumeDb` is stored, as S-374).
 */
export function writeSceneLevelDb(
  db: Database.Database,
  projectId: string,
  sceneId: string,
  levelDb: number,
  provenance?: { source: 'kick-match'; match?: SceneGainMatch }
): number {
  const level = clampSceneLevelDb(levelDb);
  if (level === 0 && !provenance) {
    db.prepare(
      `DELETE FROM plugin_data
        WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
    ).run(SCENE_LEVEL_NS, projectId, sceneId, SCENE_LEVEL_KEY);
    return 0;
  }
  db.prepare(
    `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value, updated_at)
     VALUES (?, ?, ?, 'scene', ?, ?, ?, datetime('now'))
     ON CONFLICT(plugin_id, project_id, scope, scope_id, key)
     DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).run(
    uuidv4(),
    SCENE_LEVEL_NS,
    projectId,
    sceneId,
    SCENE_LEVEL_KEY,
    JSON.stringify(provenance ? { volumeDb: level, source: provenance.source, ...(provenance.match ? { match: provenance.match } : {}) } : { volumeDb: level })
  );
  return level;
}

/** A scene's level row exactly as stored (provenance included), or null — to put it back verbatim. */
export function readSceneLevelRaw(db: Database.Database, projectId: string, sceneId: string): string | null {
  try {
    const row = db
      .prepare(
        `SELECT value FROM plugin_data
          WHERE plugin_id = ? AND project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ?`
      )
      .get(SCENE_LEVEL_NS, projectId, sceneId, SCENE_LEVEL_KEY) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

/** Put back a row `readSceneLevelRaw` read (null: no row). */
export function writeSceneLevelRaw(db: Database.Database, projectId: string, sceneId: string, raw: string | null): void {
  if (raw === null) {
    writeSceneLevelDb(db, projectId, sceneId, 0);
    return;
  }
  db.prepare(
    `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value, updated_at)
     VALUES (?, ?, ?, 'scene', ?, ?, ?, datetime('now'))
     ON CONFLICT(plugin_id, project_id, scope, scope_id, key)
     DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
  ).run(uuidv4(), SCENE_LEVEL_NS, projectId, sceneId, SCENE_LEVEL_KEY, raw);
}

/** dB → linear gain (0 dB = 1). */
export function sceneLevelLinear(levelDb: number): number {
  return levelDb === 0 ? 1 : Math.pow(10, levelDb / 20);
}
