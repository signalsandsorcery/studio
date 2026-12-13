/**
 * Tests for sanitizeCollidingEngineTrackIds.
 *
 * Regression: dup-test.sas repro, where tracks.engine_track_id got set to a
 * scene folder's itemID (e.g. 1046 for both an AudioTrack and a FolderTrack).
 * The sweep must null the corrupt row so the loader can re-acquire a fresh id.
 *
 * Uses a real in-memory SQLite DB with migrations — no DB mocks per
 * sas-app/CLAUDE.md "Prefer seed data over mocks" rule.
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type Database from 'better-sqlite3';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
} from '../../../../test/helpers/create-test-database';
import { sanitizeCollidingEngineTrackIds } from '../sanitize-colliding-engine-track-ids';

describe('sanitizeCollidingEngineTrackIds', () => {
  let db: Database.Database;

  beforeEach(async () => {
    db = await createTestDatabase();
  });

  afterEach(() => {
    db.close();
  });

  function setSceneEngineItemId(sceneId: string, engineItemId: string | null): void {
    db.prepare(`UPDATE loop_sections SET engine_item_id = ? WHERE id = ?`).run(engineItemId, sceneId);
  }

  it('returns an empty result when there are no collisions', () => {
    const project = seedProject(db);
    const scene = seedScene(db, project.id);
    setSceneEngineItemId(scene.id, '1046');
    seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: '1057', // non-colliding
      display_name: 'synth-a',
    });

    const result = sanitizeCollidingEngineTrackIds(db, project.id);

    expect(result.found).toHaveLength(0);
    expect(result.rowsNulled).toBe(0);

    const row = db
      .prepare(`SELECT engine_track_id FROM tracks WHERE project_id = ?`)
      .get(project.id) as { engine_track_id: string };
    expect(row.engine_track_id).toBe('1057');
  });

  it('nulls engine_track_id when it collides with a scene folder itemID in the same project', () => {
    const project = seedProject(db);
    const scene = seedScene(db, project.id);
    setSceneEngineItemId(scene.id, '1046');

    const colliding = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: '1046', // COLLIDES with scene folder
      display_name: 'synth-1775607831654',
    });
    const clean = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: '1057',
      display_name: 'synth-1775607831654-copy',
    });

    const result = sanitizeCollidingEngineTrackIds(db, project.id);

    expect(result.found).toHaveLength(1);
    expect(result.found[0].trackId).toBe(colliding.id);
    expect(result.found[0].displayName).toBe('synth-1775607831654');
    expect(result.found[0].engineTrackId).toBe('1046');
    expect(result.rowsNulled).toBe(1);

    // Colliding row nulled.
    const collidingAfter = db
      .prepare(`SELECT engine_track_id, engine_item_id FROM tracks WHERE id = ?`)
      .get(colliding.id) as { engine_track_id: string | null; engine_item_id: string | null };
    expect(collidingAfter.engine_track_id).toBeNull();
    expect(collidingAfter.engine_item_id).toBeNull();

    // Clean row untouched.
    const cleanAfter = db
      .prepare(`SELECT engine_track_id FROM tracks WHERE id = ?`)
      .get(clean.id) as { engine_track_id: string };
    expect(cleanAfter.engine_track_id).toBe('1057');
  });

  it('ignores collisions with scenes in OTHER projects (project scoping)', () => {
    const projectA = seedProject(db, { name: 'A' });
    const projectB = seedProject(db, { name: 'B' });

    // Scene in project A with engine_item_id 1046.
    const sceneA = seedScene(db, projectA.id);
    setSceneEngineItemId(sceneA.id, '1046');

    // Scene in project B so we can attach a track to it.
    const sceneB = seedScene(db, projectB.id);
    setSceneEngineItemId(sceneB.id, '9999');

    // Track in project B that "collides" with project A's scene id, but MUST NOT
    // be touched because the sweep is project-scoped.
    const trackB = seedTrack(db, {
      project_id: projectB.id,
      scene_id: sceneB.id,
      engine_track_id: '1046',
      display_name: 'unrelated-track',
    });

    const result = sanitizeCollidingEngineTrackIds(db, projectB.id);

    expect(result.found).toHaveLength(0);
    expect(result.rowsNulled).toBe(0);

    const after = db
      .prepare(`SELECT engine_track_id FROM tracks WHERE id = ?`)
      .get(trackB.id) as { engine_track_id: string };
    expect(after.engine_track_id).toBe('1046');
  });

  it('handles multiple colliding rows and multiple scenes', () => {
    const project = seedProject(db);

    const scene1 = seedScene(db, project.id, { name: 'scene-a' });
    const scene2 = seedScene(db, project.id, { name: 'scene-b' });
    setSceneEngineItemId(scene1.id, '1046');
    setSceneEngineItemId(scene2.id, '1059');

    const t1 = seedTrack(db, {
      project_id: project.id,
      scene_id: scene1.id,
      engine_track_id: '1046',
      display_name: 't1',
    });
    const t2 = seedTrack(db, {
      project_id: project.id,
      scene_id: scene2.id,
      engine_track_id: '1059',
      display_name: 't2',
    });
    const t3 = seedTrack(db, {
      project_id: project.id,
      scene_id: scene1.id,
      engine_track_id: '1100',
      display_name: 't3',
    });

    const result = sanitizeCollidingEngineTrackIds(db, project.id);

    expect(result.found).toHaveLength(2);
    expect(result.rowsNulled).toBe(2);
    const foundIds = new Set(result.found.map((r) => r.trackId));
    expect(foundIds.has(t1.id)).toBe(true);
    expect(foundIds.has(t2.id)).toBe(true);
    expect(foundIds.has(t3.id)).toBe(false);

    const t3After = db
      .prepare(`SELECT engine_track_id FROM tracks WHERE id = ?`)
      .get(t3.id) as { engine_track_id: string };
    expect(t3After.engine_track_id).toBe('1100');
  });

  it('does nothing when engine_track_id is NULL', () => {
    const project = seedProject(db);
    const scene = seedScene(db, project.id);
    setSceneEngineItemId(scene.id, '1046');

    const track = seedTrack(db, {
      project_id: project.id,
      scene_id: scene.id,
      engine_track_id: null,
      display_name: 'unmapped',
    });

    const result = sanitizeCollidingEngineTrackIds(db, project.id);

    expect(result.found).toHaveLength(0);
    expect(result.rowsNulled).toBe(0);

    const after = db
      .prepare(`SELECT engine_track_id FROM tracks WHERE id = ?`)
      .get(track.id) as { engine_track_id: string | null };
    expect(after.engine_track_id).toBeNull();
  });
});
