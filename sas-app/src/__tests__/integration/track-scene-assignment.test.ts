/**
 * Integration test for Track Scene Assignment
 * Tests that tracks always receive a valid sceneId when created
 * and that orphaned track detection works correctly
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { applyV1Schema } from '../../main/services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

interface TrackRow {
  id: string;
  project_id: string;
  scene_id: string | null;
  display_name: string;
  engine_track_id: string | null;
  track_index: number | null;
}

describe('Track Scene Assignment', () => {
  let db: Database.Database;
  let dbPath: string;
  let testProjectId: string;

  beforeEach(async () => {
    // Create a temporary test database
    testProjectId = uuidv4();
    dbPath = path.join(__dirname, `test-scene-assignment-${testProjectId}.db`);

    // Initialize database with schema
    db = new Database(dbPath);
    applyV1Schema(db);

    // Create a test project
    db.prepare(`
      INSERT INTO projects (
        id, engine_project_id, project_path, name, tempo,
        time_signature_num, time_signature_den,
        created_at, updated_at, binding_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), 'bound')
    `).run(
      testProjectId,
      uuidv4(),
      '/test/path/test-project.rpp',
      'test-project',
      120,
      4,
      4
    );
  });

  afterEach(async () => {
    // Clean up
    if (db) {
      db.close();
    }
    if (fs.existsSync(dbPath)) {
      fs.unlinkSync(dbPath);
    }
  });

  describe('Track Creation with Scene Assignment', () => {
    it('should save track with valid sceneId', () => {
      // Create a scene first
      const sceneId = uuidv4();
      db.prepare(`
        INSERT INTO loop_sections (
          id, project_id, name, position, created_at
        ) VALUES (?, ?, ?, ?, datetime('now'))
      `).run(sceneId, testProjectId, 'Scene A', 0);

      // Create a track with scene assignment
      const trackId = uuidv4();
      db.prepare(`
        INSERT INTO tracks (
          id, project_id, scene_id, display_name, engine_track_id, track_index,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(trackId, testProjectId, sceneId, 'Test Track', 'guid-123', 0);

      // Verify track has sceneId
      const track = db.prepare(`
        SELECT * FROM tracks WHERE id = ?
      `).get(trackId) as TrackRow;

      expect(track).toBeDefined();
      expect(track.scene_id).toBe(sceneId);
      expect(track.display_name).toBe('Test Track');
    });

    it('should detect tracks without sceneId as orphans', () => {
      // Create a scene
      const sceneId = uuidv4();
      db.prepare(`
        INSERT INTO loop_sections (
          id, project_id, name, position, created_at
        ) VALUES (?, ?, ?, ?, datetime('now'))
      `).run(sceneId, testProjectId, 'Scene A', 0);

      // Create a track WITH sceneId
      const trackWithScene = uuidv4();
      db.prepare(`
        INSERT INTO tracks (
          id, project_id, scene_id, display_name, engine_track_id, track_index,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(trackWithScene, testProjectId, sceneId, 'Track With Scene', 'guid-1', 0);

      // Create a track WITHOUT sceneId (simulating legacy/orphan)
      const trackWithoutScene = uuidv4();
      db.prepare(`
        INSERT INTO tracks (
          id, project_id, scene_id, display_name, engine_track_id, track_index,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(trackWithoutScene, testProjectId, null, 'Orphan Track', 'guid-2', 1);

      // Query for orphaned tracks (tracks without sceneId in project with scenes)
      const orphanedTracks = db.prepare(`
        SELECT t.* FROM tracks t
        WHERE t.project_id = ?
          AND (t.scene_id IS NULL OR t.scene_id = '')
          AND EXISTS (SELECT 1 FROM loop_sections ls WHERE ls.project_id = t.project_id)
      `).all(testProjectId) as TrackRow[];

      expect(orphanedTracks).toHaveLength(1);
      expect(orphanedTracks[0].display_name).toBe('Orphan Track');
    });

    it('should not flag tracks as orphans when no scenes exist', () => {
      // Create a track WITHOUT sceneId but also no scenes in project
      // This is backward compatibility mode - should NOT be considered orphan
      const trackId = uuidv4();
      db.prepare(`
        INSERT INTO tracks (
          id, project_id, scene_id, display_name, engine_track_id, track_index,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(trackId, testProjectId, null, 'Legacy Track', 'guid-legacy', 0);

      // Query for orphaned tracks - should be empty since no scenes exist
      const orphanedTracks = db.prepare(`
        SELECT t.* FROM tracks t
        WHERE t.project_id = ?
          AND (t.scene_id IS NULL OR t.scene_id = '')
          AND EXISTS (SELECT 1 FROM loop_sections ls WHERE ls.project_id = t.project_id)
      `).all(testProjectId) as TrackRow[];

      expect(orphanedTracks).toHaveLength(0);
    });
  });

  describe('Track Deletion', () => {
    it('should completely remove track from database on deletion', () => {
      // Create a scene and track
      const sceneId = uuidv4();
      db.prepare(`
        INSERT INTO loop_sections (
          id, project_id, name, position, created_at
        ) VALUES (?, ?, ?, ?, datetime('now'))
      `).run(sceneId, testProjectId, 'Scene A', 0);

      const trackId = uuidv4();
      db.prepare(`
        INSERT INTO tracks (
          id, project_id, scene_id, display_name, engine_track_id, track_index,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(trackId, testProjectId, sceneId, 'Track to Delete', 'guid-delete', 0);

      // Verify track exists
      let track = db.prepare(`SELECT * FROM tracks WHERE id = ?`).get(trackId) as TrackRow | undefined;
      expect(track).toBeDefined();

      // Delete the track
      db.prepare(`DELETE FROM tracks WHERE id = ?`).run(trackId);

      // Verify track is gone
      track = db.prepare(`SELECT * FROM tracks WHERE id = ?`).get(trackId) as TrackRow | undefined;
      expect(track).toBeUndefined();
    });

    it('should not leave orphaned tracks when deleting scene', () => {
      // Create a scene and tracks
      const sceneId = uuidv4();
      db.prepare(`
        INSERT INTO loop_sections (
          id, project_id, name, position, created_at
        ) VALUES (?, ?, ?, ?, datetime('now'))
      `).run(sceneId, testProjectId, 'Scene to Delete', 0);

      const track1Id = uuidv4();
      const track2Id = uuidv4();

      db.prepare(`
        INSERT INTO tracks (
          id, project_id, scene_id, display_name, engine_track_id, track_index,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(track1Id, testProjectId, sceneId, 'Track 1', 'guid-1', 0);

      db.prepare(`
        INSERT INTO tracks (
          id, project_id, scene_id, display_name, engine_track_id, track_index,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(track2Id, testProjectId, sceneId, 'Track 2', 'guid-2', 1);

      // Verify tracks exist
      let tracks = db.prepare(`SELECT * FROM tracks WHERE scene_id = ?`).all(sceneId) as TrackRow[];
      expect(tracks).toHaveLength(2);

      // Delete tracks when scene is deleted (proper cascade behavior)
      db.prepare(`DELETE FROM tracks WHERE scene_id = ?`).run(sceneId);
      db.prepare(`DELETE FROM loop_sections WHERE id = ?`).run(sceneId);

      // Verify tracks are gone
      tracks = db.prepare(`SELECT * FROM tracks WHERE scene_id = ?`).all(sceneId) as TrackRow[];
      expect(tracks).toHaveLength(0);

      // Verify no orphans remain
      const orphans = db.prepare(`
        SELECT * FROM tracks
        WHERE project_id = ? AND (scene_id IS NULL OR scene_id = '')
      `).all(testProjectId) as TrackRow[];
      expect(orphans).toHaveLength(0);
    });
  });

  describe('Orphaned Track Cleanup', () => {
    it('should be able to delete all orphaned tracks', () => {
      // Create a scene
      const sceneId = uuidv4();
      db.prepare(`
        INSERT INTO loop_sections (
          id, project_id, name, position, created_at
        ) VALUES (?, ?, ?, ?, datetime('now'))
      `).run(sceneId, testProjectId, 'Scene A', 0);

      // Create mix of valid and orphaned tracks
      db.prepare(`
        INSERT INTO tracks (
          id, project_id, scene_id, display_name, engine_track_id, track_index,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(uuidv4(), testProjectId, sceneId, 'Valid Track', 'guid-valid', 0);

      // Create orphaned tracks
      for (let i = 0; i < 5; i++) {
        db.prepare(`
          INSERT INTO tracks (
            id, project_id, scene_id, display_name, engine_track_id, track_index,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
        `).run(uuidv4(), testProjectId, null, `Orphan ${i}`, `guid-orphan-${i}`, i + 1);
      }

      // Count orphans
      const orphanCountBefore = db.prepare(`
        SELECT COUNT(*) as count FROM tracks
        WHERE scene_id IS NULL OR scene_id = ''
      `).get() as { count: number };
      expect(orphanCountBefore.count).toBe(5);

      // Delete all orphaned tracks
      const result = db.prepare(`
        DELETE FROM tracks WHERE scene_id IS NULL OR scene_id = ''
      `).run();
      expect(result.changes).toBe(5);

      // Verify only valid track remains
      const remainingTracks = db.prepare(`
        SELECT * FROM tracks WHERE project_id = ?
      `).all(testProjectId) as TrackRow[];
      expect(remainingTracks).toHaveLength(1);
      expect(remainingTracks[0].display_name).toBe('Valid Track');
      expect(remainingTracks[0].scene_id).toBe(sceneId);
    });

    it('should count orphaned tracks correctly across multiple projects', () => {
      // Create second project
      const project2Id = uuidv4();
      db.prepare(`
        INSERT INTO projects (
          id, engine_project_id, project_path, name, tempo,
          time_signature_num, time_signature_den,
          created_at, updated_at, binding_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), 'unbound')
      `).run(project2Id, uuidv4(), '/test/path/project2.rpp', 'project2', 120, 4, 4);

      // Create scenes for both projects
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, created_at)
        VALUES (?, ?, ?, ?, datetime('now'))
      `).run(scene1Id, testProjectId, 'Scene 1', 0);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, created_at)
        VALUES (?, ?, ?, ?, datetime('now'))
      `).run(scene2Id, project2Id, 'Scene 2', 0);

      // Create orphaned tracks in both projects
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(uuidv4(), testProjectId, null, 'Orphan P1-1');

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(uuidv4(), testProjectId, null, 'Orphan P1-2');

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(uuidv4(), project2Id, null, 'Orphan P2-1');

      // Count orphans per project
      const orphansProject1 = db.prepare(`
        SELECT COUNT(*) as count FROM tracks
        WHERE project_id = ? AND (scene_id IS NULL OR scene_id = '')
      `).get(testProjectId) as { count: number };

      const orphansProject2 = db.prepare(`
        SELECT COUNT(*) as count FROM tracks
        WHERE project_id = ? AND (scene_id IS NULL OR scene_id = '')
      `).get(project2Id) as { count: number };

      expect(orphansProject1.count).toBe(2);
      expect(orphansProject2.count).toBe(1);

      // Total orphans
      const totalOrphans = db.prepare(`
        SELECT COUNT(*) as count FROM tracks
        WHERE scene_id IS NULL OR scene_id = ''
      `).get() as { count: number };
      expect(totalOrphans.count).toBe(3);
    });
  });

  describe('Scene ID Validation Scenarios', () => {
    it('should reject empty string sceneId due to foreign key constraint', () => {
      // Create a scene
      const sceneId = uuidv4();
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, created_at)
        VALUES (?, ?, ?, ?, datetime('now'))
      `).run(sceneId, testProjectId, 'Scene A', 0);

      // Attempting to create track with empty string sceneId should fail
      // because FK constraint requires valid scene_id or NULL
      const trackId = uuidv4();
      expect(() => {
        db.prepare(`
          INSERT INTO tracks (id, project_id, scene_id, display_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
        `).run(trackId, testProjectId, '', 'Empty SceneId Track');
      }).toThrow();
    });

    it('should reject "undefined" string sceneId due to foreign key constraint', () => {
      // Create a scene
      const sceneId = uuidv4();
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, created_at)
        VALUES (?, ?, ?, ?, datetime('now'))
      `).run(sceneId, testProjectId, 'Scene A', 0);

      // Attempting to create track with 'undefined' as sceneId should fail
      // because FK constraint requires valid scene_id or NULL
      const trackId = uuidv4();
      expect(() => {
        db.prepare(`
          INSERT INTO tracks (id, project_id, scene_id, display_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
        `).run(trackId, testProjectId, 'undefined', 'Undefined SceneId Track');
      }).toThrow();
    });

    it('should allow NULL sceneId for backward compatibility', () => {
      // Create a scene (but track won't use it)
      const sceneId = uuidv4();
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, created_at)
        VALUES (?, ?, ?, ?, datetime('now'))
      `).run(sceneId, testProjectId, 'Scene A', 0);

      // NULL sceneId should be allowed (FK constraint allows NULL)
      const trackId = uuidv4();
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, datetime('now'), datetime('now'))
      `).run(trackId, testProjectId, null, 'Legacy Track');

      // Track should exist with NULL sceneId
      const track = db.prepare(`SELECT * FROM tracks WHERE id = ?`).get(trackId) as TrackRow;
      expect(track).toBeDefined();
      expect(track.scene_id).toBeNull();
    });
  });
});
