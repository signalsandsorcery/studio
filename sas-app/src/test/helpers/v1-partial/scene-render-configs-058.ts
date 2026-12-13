/**
 * TEST-ONLY frozen fixture: the scene_render_configs table on a stub projects table.
 * Copied verbatim from the legacy music-DB migration 058_scene_render_configs.ts up() at sas-platform fa61ac5c (the last commit with the
 * migrations; identical at the pre-scrub tag pre-scrub-2026-12-04, d76c7921). The migrations are deleted (D-879); this
 * is the partial schema level the tests below build on a stub database, where the full frozen v1 schema
 * (convert/__tests__/helpers/v1-schema) does not fit. Pinned against that snapshot by
 * src/test/helpers/__tests__/v1-partial-fixtures.pin.test.ts. Used by: main/services/__tests__/scene-render-config-service.test.ts.
 */
import type Database from 'better-sqlite3';

/** 058's two statements, each run by its own exec() as the migration did (SQLite keeps each statement's text). */
export const SCENE_RENDER_CONFIGS_058_SQL: readonly string[] = [
  `
    CREATE TABLE IF NOT EXISTS scene_render_configs (
      project_id      TEXT NOT NULL,
      scene_id        TEXT NOT NULL,
      config_json     TEXT NOT NULL,
      config_version  INTEGER NOT NULL DEFAULT 1,
      applied_json    TEXT,
      applied_version INTEGER NOT NULL DEFAULT 0,
      updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, scene_id),
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    )
  `,
  `
    CREATE INDEX IF NOT EXISTS idx_scene_render_configs_project
    ON scene_render_configs(project_id)
  `,
];

/** scene_render_configs and its index (058's level), on a database that has a `projects` table. */
export function applySceneRenderConfigs058(db: Database.Database): void {
  for (const sql of SCENE_RENDER_CONFIGS_058_SQL) db.exec(sql);
}
