/**
 * Scene Render Config Service
 *
 * CRUD for `scene_render_configs` (migration 058). Holds per-scene
 * mastering settings (gain + brick limiter; future: compressor, EQ, …) as
 * a JSON blob, plus parallel "staged" and "applied" version counters used
 * to drive the UI's Render-button visibility and the atomic re-render's
 * optimistic concurrency guard.
 *
 * Per `sas-app/CLAUDE.md`: every query MUST include
 * `AND project_id = ?`. project_id is part of the primary key here, so
 * the rule is enforced at the schema level — but the helpers below also
 * scope explicitly by project_id for parity with the rest of the
 * codebase's CRUD pattern.
 */

import type Database from 'better-sqlite3';

import {
  DEFAULT_SCENE_RENDER_CONFIG,
  parseSceneRenderConfigJson,
  validateSceneRenderConfig,
  type SceneRenderConfig,
} from '../../shared/types/scene-render-config.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export interface SceneRenderConfigSnapshot {
  config: SceneRenderConfig;
  configVersion: number;
  appliedConfig: SceneRenderConfig | null;
  appliedVersion: number;
}

interface ConfigRow {
  config_json: string;
  config_version: number;
  applied_json: string | null;
  applied_version: number;
}

/**
 * Concurrency error raised when an atomic-applied update finds the
 * stored `applied_version` no longer matches the value the caller
 * passed (i.e. another re-render won the race). Caller surfaces this
 * to the UI as "render superseded" and the user can retry.
 */
export class SceneRenderConfigConcurrencyError extends Error {
  constructor(public readonly expected: number, public readonly actual: number) {
    super(
      `scene_render_configs concurrency conflict (expected applied_version=${expected}, found=${actual})`,
    );
    this.name = 'SceneRenderConfigConcurrencyError';
  }
}

function getDb(): Database.Database {
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('scene-render-config-service: the music DB rows');
}

/**
 * Read the staged config + applied snapshot for a scene. Returns the
 * default config (and version 0/0) when no row exists — callers do not
 * have to special-case absence.
 */
export function getSceneRenderConfig(
  projectId: string,
  sceneId: string,
): SceneRenderConfigSnapshot {
  const row = getDb()
    .prepare(
      `SELECT config_json, config_version, applied_json, applied_version
       FROM scene_render_configs
       WHERE project_id = ? AND scene_id = ?`,
    )
    .get(projectId, sceneId) as ConfigRow | undefined;

  if (!row) {
    return {
      config: { ...DEFAULT_SCENE_RENDER_CONFIG },
      configVersion: 0,
      appliedConfig: null,
      appliedVersion: 0,
    };
  }

  return {
    config: parseSceneRenderConfigJson(row.config_json),
    configVersion: row.config_version,
    appliedConfig: row.applied_json ? parseSceneRenderConfigJson(row.applied_json) : null,
    appliedVersion: row.applied_version,
  };
}

/**
 * Persist a new staged config (UI slider commit). Validates the value,
 * upserts the row, increments `config_version`. Does NOT touch
 * `applied_*` — that only changes after a successful re-render.
 */
export function setSceneRenderConfig(
  projectId: string,
  sceneId: string,
  config: SceneRenderConfig,
): { configVersion: number } {
  const validated = validateSceneRenderConfig(config);
  const json = JSON.stringify(validated);
  const now = new Date().toISOString();

  // Upsert: if no row, insert with version=1; if row exists, increment
  // version. Both paths update updated_at.
  const result = getDb()
    .prepare(
      `INSERT INTO scene_render_configs
         (project_id, scene_id, config_json, config_version, applied_json, applied_version, updated_at)
       VALUES (?, ?, ?, 1, NULL, 0, ?)
       ON CONFLICT(project_id, scene_id) DO UPDATE SET
         config_json = excluded.config_json,
         config_version = scene_render_configs.config_version + 1,
         updated_at = excluded.updated_at
       RETURNING config_version`,
    )
    .get(projectId, sceneId, json, now) as { config_version: number };

  return { configVersion: result.config_version };
}

/**
 * Mark the current staged config as applied. Used by the atomic
 * re-render's commit step. Optimistic concurrency: `expectedAppliedVersion`
 * must match the row's current `applied_version` or the update is rejected
 * (another re-render won the race). Operates within the caller's transaction
 * — pass `db` from the surrounding `db.transaction(...)`.
 *
 * Returns the new applied_version on success.
 */
export function commitSceneRenderConfigApplied(
  db: Database.Database,
  projectId: string,
  sceneId: string,
  expectedAppliedVersion: number,
): number {
  const row = db
    .prepare(
      `SELECT config_json, config_version, applied_version
       FROM scene_render_configs
       WHERE project_id = ? AND scene_id = ?`,
    )
    .get(projectId, sceneId) as
      | { config_json: string; config_version: number; applied_version: number }
      | undefined;

  if (!row) {
    throw new Error(
      `commitSceneRenderConfigApplied: no row for project=${projectId} scene=${sceneId}`,
    );
  }
  if (row.applied_version !== expectedAppliedVersion) {
    throw new SceneRenderConfigConcurrencyError(expectedAppliedVersion, row.applied_version);
  }

  const newAppliedVersion = row.config_version;
  db.prepare(
    `UPDATE scene_render_configs
     SET applied_json = config_json,
         applied_version = ?,
         updated_at = ?
     WHERE project_id = ? AND scene_id = ? AND applied_version = ?`,
  ).run(
    newAppliedVersion,
    new Date().toISOString(),
    projectId,
    sceneId,
    expectedAppliedVersion,
  );
  return newAppliedVersion;
}

/**
 * Test helper / cleanup path. Deletes the row entirely (caller resets
 * to defaults on next read). Scoped by project_id per the CRUD rule.
 */
export function deleteSceneRenderConfig(projectId: string, sceneId: string): void {
  getDb()
    .prepare('DELETE FROM scene_render_configs WHERE project_id = ? AND scene_id = ?')
    .run(projectId, sceneId);
}
