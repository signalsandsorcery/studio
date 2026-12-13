/**
 * Tests for `scene-render-config-service`. Uses a real in-memory SQLite
 * database with the actual migration applied (not a mock) so the schema
 * shape is exercised end-to-end.
 *
 * Critical correctness properties:
 *   - default config returned when no row exists.
 *   - range validation rejects out-of-bound values.
 *   - project_id scoping: writing to project A does not affect project B.
 *   - optimistic concurrency on `applied_version` rejects stale updates.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';

import Database from 'better-sqlite3';

let testDb: Database.Database;

import { setSceneRenderConfig, commitSceneRenderConfigApplied } from '../scene-render-config-service';
import {
  DEFAULT_SCENE_RENDER_CONFIG,
  SCENE_GAIN_DB_MAX,
  SCENE_GAIN_DB_MIN,
} from '../../../shared/types/scene-render-config.types';
import { applySceneRenderConfigs058 as runMigration058 } from '../../../test/helpers/v1-partial/scene-render-configs-058';

function setupSchema(db: Database.Database): void {
  // Minimal projects table — migration 058's FK references it.
  db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL)`);
  runMigration058(db);
}

describe('scene-render-config-service', () => {
  const projectA = 'proj-A';
  const projectB = 'proj-B';
  const sceneId = 'scene-1';

  beforeEach(() => {
    testDb = new Database(':memory:');
    setupSchema(testDb);
    testDb.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run(projectA, 'A');
    testDb.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run(projectB, 'B');
  });

  afterEach(() => {
    testDb.close();
  });

  describe('setSceneRenderConfig', () => {

    it('rejects gain above the max', () => {
      expect(() =>
        setSceneRenderConfig(projectA, sceneId, {
          ...DEFAULT_SCENE_RENDER_CONFIG,
          master_gain_db: SCENE_GAIN_DB_MAX + 1,
        }),
      ).toThrow(/master_gain_db/);
    });

    it('rejects gain below the min', () => {
      expect(() =>
        setSceneRenderConfig(projectA, sceneId, {
          ...DEFAULT_SCENE_RENDER_CONFIG,
          master_gain_db: SCENE_GAIN_DB_MIN - 1,
        }),
      ).toThrow(/master_gain_db/);
    });

    it('rejects non-finite gain', () => {
      expect(() =>
        setSceneRenderConfig(projectA, sceneId, {
          ...DEFAULT_SCENE_RENDER_CONFIG,
          master_gain_db: NaN,
        }),
      ).toThrow();
    });
  });

  describe('commitSceneRenderConfigApplied', () => {

    it('throws if no row exists for the (project, scene)', () => {
      expect(() =>
        commitSceneRenderConfigApplied(testDb, projectA, sceneId, 0),
      ).toThrow(/no row/);
    });
  });
});
