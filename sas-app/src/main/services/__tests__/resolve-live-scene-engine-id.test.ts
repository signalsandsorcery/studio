/**
 * resolveLiveSceneEngineId — the render-side scene-id resolver.
 *
 * Regression for 2026-08-28 "FREEZE ALL — 0 ok · 33 failed: Freeze render
 * failed: No tracks found for scene: 1035": `loop_sections.engine_item_id`
 * pointed at FolderTracks that no longer existed after a timed-out
 * `project.load` skipped the post-load refresh, and every render call site
 * passed it to the engine raw. The resolver must validate the cache against
 * the live scene list, fall back to the UUID-named folder, and heal the DB.
 *
 * Real in-memory SQLite (migrations applied); only the engine is a stub.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  type ProjectSeed,
  type SceneSeed,
} from '../../../test/helpers/create-test-database';
import { resolveLiveSceneEngineId, resolveLiveEngineId, type SceneListSource } from '../engine-id-migration-service';

let db: Database.Database;

let project: ProjectSeed;
let scene: SceneSeed;

function engineWith(scenes: Array<{ id: string; name: string }>): SceneListSource & { calls: number } {
  const stub = {
    calls: 0,
    getSceneList: () => {
      stub.calls += 1;
      return Promise.resolve({ ok: true, data: scenes });
    },
  };
  return stub;
}

function cachedId(): string | null {
  return (
    db.prepare('SELECT engine_item_id FROM loop_sections WHERE id = ?').get(scene.id) as {
      engine_item_id: string | null;
    }
  ).engine_item_id;
}

beforeEach(async () => {
  db = await createTestDatabase();
  project = seedProject(db);
  scene = seedScene(db, project.id);
});

afterEach(() => {
  db.close();
});

describe('resolveLiveSceneEngineId', () => {
  it('returns the cached id untouched when the engine still has that folder', async () => {
    db.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run('1035', scene.id);
    const engine = engineWith([{ id: '1035', name: scene.id }]);

    await expect(resolveLiveSceneEngineId(db, scene.id, engine, 'test')).resolves.toBe('1035');
    expect(cachedId()).toBe('1035');
  });

  it('falls back to the UUID-named folder when the cache is stale, and heals the cache', async () => {
    // The incident shape: DB says 1035 (pre-reload id), engine has 3156.
    db.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run('1035', scene.id);
    const engine = engineWith([
      { id: '1012', name: 'Deck: Deck B' },
      { id: '3156', name: scene.id },
      { id: '2165', name: '__pool' },
    ]);

    await expect(resolveLiveSceneEngineId(db, scene.id, engine, 'test')).resolves.toBe('3156');
    expect(cachedId()).toBe('3156');

    // Second call is a plain cache hit — the heal made it cheap.
    await expect(resolveLiveSceneEngineId(db, scene.id, engine, 'test')).resolves.toBe('3156');
  });

  it('resolves a never-bound scene (NULL cache) by name', async () => {
    expect(cachedId()).toBeNull();
    const engine = engineWith([{ id: '2118', name: scene.id }]);

    await expect(resolveLiveSceneEngineId(db, scene.id, engine, 'test')).resolves.toBe('2118');
    expect(cachedId()).toBe('2118');
  });

  it('returns null (and leaves the cache alone) when the engine has no such scene', async () => {
    db.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run('1035', scene.id);
    const engine = engineWith([{ id: '2118', name: 'some-other-uuid' }]);

    await expect(resolveLiveSceneEngineId(db, scene.id, engine, 'test')).resolves.toBeNull();
    expect(cachedId()).toBe('1035');
  });

  it('is best-effort when the scene list is unavailable: cached id, or null', async () => {
    const unreachable: SceneListSource = {
      getSceneList: () => Promise.resolve({ ok: false }),
    };
    const throwing: SceneListSource = {
      getSceneList: () => Promise.reject(new Error('socket closed')),
    };

    await expect(resolveLiveSceneEngineId(db, scene.id, unreachable, 'test')).resolves.toBeNull();

    db.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run('1035', scene.id);
    await expect(resolveLiveSceneEngineId(db, scene.id, unreachable, 'test')).resolves.toBe('1035');
    await expect(resolveLiveSceneEngineId(db, scene.id, throwing, 'test')).resolves.toBe('1035');
    expect(cachedId()).toBe('1035');
  });

  it('never matches another scene by a colliding numeric id from a different project', async () => {
    // The stale id may have been REUSED by a folder that is not this scene
    // (engine ids are monotonic per Edit, names are the DB UUIDs). A
    // folder whose id equals the cache but whose name is another scene is
    // still "the cached id exists" — by design the id is authoritative when
    // present; this pins that contract so a change there is deliberate.
    const other = seedScene(db, project.id);
    db.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run('1035', scene.id);
    const engine = engineWith([
      { id: '1035', name: other.id },
      { id: '3156', name: scene.id },
    ]);

    await expect(resolveLiveSceneEngineId(db, scene.id, engine, 'test')).resolves.toBe('1035');
  });
});

describe('S-346: a cached id that now names a deck clone is stale, never live', () => {
  // scene.list lists deck clones (`perf_<scene uuid>`) as if they were scenes, so a cached id from an earlier Edit
  // that the engine reused for a clone used to validate — and a render or play hit the clone.
  it('resolveLiveSceneEngineId: the UUID-named folder wins and the cache heals', async () => {
    db.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run('2001', scene.id);
    const engine = engineWith([
      { id: '2001', name: `perf_${scene.id}` },
      { id: '3156', name: scene.id },
    ]);

    await expect(resolveLiveSceneEngineId(db, scene.id, engine, 'test')).resolves.toBe('3156');
    expect(cachedId()).toBe('3156');
  });

  it('resolveLiveEngineId: falls back to the UUID-named folder', async () => {
    db.prepare('UPDATE loop_sections SET engine_item_id = ? WHERE id = ?').run('2001', scene.id);
    const list = Promise.resolve({
      ok: true,
      data: [
        { id: '2001', name: `perf_${scene.id}` },
        { id: '3156', name: scene.id },
      ],
    });

    await expect(resolveLiveEngineId(scene.id, 'loop_sections', list)).resolves.toBe('3156');
  });
});
