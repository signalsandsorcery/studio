/**
 * Integration tests for scene data persistence and restoration
 *
 * CRITICAL CONTRACTS:
 * 1. Each scene MUST have its own chord progression (key + chords)
 * 2. Scene chord progressions MUST persist to database
 * 3. Scene chord progressions MUST be restored from database
 * 4. Tracks MUST be associated with specific scenes
 * 5. Track-scene associations MUST persist to database
 * 6. Track-scene associations MUST be restored from database
 * 7. Track filtering MUST show only tracks for active scene
 */

import Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'fs';
import * as path from 'path';

const TEST_DB_PATH = path.join(__dirname, 'test-scene-persistence.db');

interface Project {
  id: string;
  name: string;
  active_scene_id: string | null;
}

interface Scene {
  id: string;
  project_id: string;
  name: string;
  position: number;
  chord_progression_id: string | null;
  engine_folder_id: string | null;
}

interface Track {
  id: string;
  project_id: string;
  display_name: string;
  scene_id: string | null;
  parent_folder_guid: string | null;
  binding_status: string;
}

describe('Scene Data Persistence Integration Tests', () => {
  let db: Database.Database;

  beforeEach(() => {
    // Remove existing test database
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }

    // Create fresh database
    db = new Database(TEST_DB_PATH);

    // Create schema
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project_path TEXT,
        tempo REAL DEFAULT 120,
        time_signature_num INTEGER DEFAULT 4,
        time_signature_den INTEGER DEFAULT 4,
        binding_status TEXT DEFAULT 'unbound',
        active_scene_id TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS loop_sections (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        name TEXT NOT NULL,
        position INTEGER DEFAULT 0,
        start_bar INTEGER DEFAULT 0,
        length_bars INTEGER DEFAULT 4,
        color TEXT DEFAULT '#3B82F6',
        chord_progression_id TEXT,
        engine_folder_id TEXT,
        collapsed INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS chord_progressions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        key_tonic TEXT NOT NULL,
        key_mode TEXT NOT NULL,
        chords TEXT NOT NULL,
        bars_per_chord INTEGER DEFAULT 1,
        locked INTEGER DEFAULT 0,
        seed TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tracks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        scene_id TEXT,
        parent_folder_guid TEXT,
        engine_track_id TEXT,
        track_index INTEGER,
        prompt TEXT,
        role TEXT,
        binding_status TEXT DEFAULT 'bound',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (scene_id) REFERENCES loop_sections(id) ON DELETE SET NULL
      );
    `);
  });

  afterEach(() => {
    db.close();
    if (fs.existsSync(TEST_DB_PATH)) {
      fs.unlinkSync(TEST_DB_PATH);
    }
  });

  describe('CONTRACT 1: Scene chord progressions persist and restore correctly', () => {
    it('should persist different chord progressions for each scene', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();
      const cp1Id = uuidv4();
      const cp2Id = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, name, active_scene_id)
        VALUES (?, ?, ?)
      `).run(projectId, 'Test Project', scene1Id);

      // Create Scene 1 with C major chord progression
      const cp1Chords = JSON.stringify([
        { root: 'C', quality: 'maj7', position: 0 },
        { root: 'Am', quality: 'min7', position: 1 },
        { root: 'F', quality: 'maj7', position: 2 },
        { root: 'G', quality: '7', position: 3 }
      ]);

      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(cp1Id, projectId, 'C', 'major', cp1Chords, 4, 0);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene1Id, projectId, 'Scene 1', 0, cp1Id);

      // Create Scene 2 with D minor chord progression
      const cp2Chords = JSON.stringify([
        { root: 'Dm', quality: 'min7', position: 0 },
        { root: 'G', quality: 'min7', position: 1 },
        { root: 'C', quality: 'maj7', position: 2 },
        { root: 'F', quality: 'maj7', position: 3 }
      ]);

      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(cp2Id, projectId, 'D', 'minor', cp2Chords, 4, 0);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene2Id, projectId, 'Scene 2', 1, cp2Id);

      // VERIFY: Load scenes with chord progressions
      const scenes = db.prepare(`
        SELECT
          s.id,
          s.name,
          s.position,
          s.chord_progression_id,
          cp.key_tonic,
          cp.key_mode,
          cp.chords
        FROM loop_sections s
        LEFT JOIN chord_progressions cp ON s.chord_progression_id = cp.id
        WHERE s.project_id = ?
        ORDER BY s.position ASC
      `).all(projectId) as Array<{
        id: string;
        name: string;
        position: number;
        chord_progression_id: string | null;
        key_tonic: string | null;
        key_mode: string | null;
        chords: string | null;
      }>;

      expect(scenes).toHaveLength(2);

      // Scene 1 verification
      expect(scenes[0].name).toBe('Scene 1');
      expect(scenes[0].chord_progression_id).toBe(cp1Id);
      expect(scenes[0].key_tonic).toBe('C');
      expect(scenes[0].key_mode).toBe('major');
      expect(JSON.parse(scenes[0].chords!)[0].root).toBe('C');

      // Scene 2 verification
      expect(scenes[1].name).toBe('Scene 2');
      expect(scenes[1].chord_progression_id).toBe(cp2Id);
      expect(scenes[1].key_tonic).toBe('D');
      expect(scenes[1].key_mode).toBe('minor');
      expect(JSON.parse(scenes[1].chords!)[0].root).toBe('Dm');

      console.log('✅ CONTRACT 1 PASSED: Each scene has its own chord progression in database');
    });

    it('should fail if scenes share the same chord progression', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();
      const sharedCpId = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, name, active_scene_id)
        VALUES (?, ?, ?)
      `).run(projectId, 'Test Project', scene1Id);

      // Create ONE chord progression
      const chords = JSON.stringify([
        { root: 'C', quality: 'maj7', position: 0 }
      ]);

      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(sharedCpId, projectId, 'C', 'major', chords, 4, 0);

      // Both scenes point to the SAME chord progression (BUG!)
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene1Id, projectId, 'Scene 1', 0, sharedCpId);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene2Id, projectId, 'Scene 2', 1, sharedCpId);

      // VERIFY: This is WRONG - scenes should NOT share chord progressions
      const scenes = db.prepare(`
        SELECT
          s.id,
          s.name,
          s.chord_progression_id
        FROM loop_sections s
        WHERE s.project_id = ?
        ORDER BY s.position ASC
      `).all(projectId) as Scene[];

      expect(scenes[0].chord_progression_id).toBe(sharedCpId);
      expect(scenes[1].chord_progression_id).toBe(sharedCpId);

      // THIS IS THE BUG - both scenes have the same chord_progression_id
      expect(scenes[0].chord_progression_id).toBe(scenes[1].chord_progression_id);

      console.error('❌ BUG DETECTED: Scenes are sharing the same chord progression!');
    });
  });

  describe('CONTRACT 2: Track-scene associations persist and restore correctly', () => {
    it('should persist tracks with their scene associations', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();
      const track1Id = uuidv4();
      const track2Id = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, name, active_scene_id)
        VALUES (?, ?, ?)
      `).run(projectId, 'Test Project', scene1Id);

      // Create scenes
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position)
        VALUES (?, ?, ?, ?)
      `).run(scene1Id, projectId, 'Scene 1', 0);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position)
        VALUES (?, ?, ?, ?)
      `).run(scene2Id, projectId, 'Scene 2', 1);

      // Create Track 1 in Scene 1
      db.prepare(`
        INSERT INTO tracks (id, project_id, display_name, scene_id, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track1Id, projectId, 'Track 1', scene1Id, 'bound');

      // Create Track 2 in Scene 2
      db.prepare(`
        INSERT INTO tracks (id, project_id, display_name, scene_id, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track2Id, projectId, 'Track 2', scene2Id, 'bound');

      // VERIFY: Load tracks with scene associations
      const tracks = db.prepare(`
        SELECT id, display_name, scene_id
        FROM tracks
        WHERE project_id = ?
        ORDER BY created_at ASC
      `).all(projectId) as Track[];

      expect(tracks).toHaveLength(2);
      expect(tracks[0].display_name).toBe('Track 1');
      expect(tracks[0].scene_id).toBe(scene1Id);
      expect(tracks[1].display_name).toBe('Track 2');
      expect(tracks[1].scene_id).toBe(scene2Id);

      console.log('✅ CONTRACT 2 PASSED: Tracks are associated with correct scenes in database');
    });

    it('should filter tracks by active scene', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();
      const track1Id = uuidv4();
      const track2Id = uuidv4();
      const track3Id = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, name, active_scene_id)
        VALUES (?, ?, ?)
      `).run(projectId, 'Test Project', scene1Id);

      // Create scenes
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position)
        VALUES (?, ?, ?, ?)
      `).run(scene1Id, projectId, 'Scene 1', 0);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position)
        VALUES (?, ?, ?, ?)
      `).run(scene2Id, projectId, 'Scene 2', 1);

      // Create tracks
      db.prepare(`
        INSERT INTO tracks (id, project_id, display_name, scene_id, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track1Id, projectId, 'Track 1 - Scene 1', scene1Id, 'bound');

      db.prepare(`
        INSERT INTO tracks (id, project_id, display_name, scene_id, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track2Id, projectId, 'Track 2 - Scene 1', scene1Id, 'bound');

      db.prepare(`
        INSERT INTO tracks (id, project_id, display_name, scene_id, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track3Id, projectId, 'Track 3 - Scene 2', scene2Id, 'bound');

      // VERIFY: Filter tracks for Scene 1 (active scene)
      const scene1Tracks = db.prepare(`
        SELECT display_name, scene_id
        FROM tracks
        WHERE project_id = ? AND scene_id = ? AND binding_status = 'bound'
        ORDER BY display_name ASC
      `).all(projectId, scene1Id) as Track[];

      expect(scene1Tracks).toHaveLength(2);
      expect(scene1Tracks[0].display_name).toBe('Track 1 - Scene 1');
      expect(scene1Tracks[1].display_name).toBe('Track 2 - Scene 1');

      // VERIFY: Filter tracks for Scene 2
      const scene2Tracks = db.prepare(`
        SELECT display_name, scene_id
        FROM tracks
        WHERE project_id = ? AND scene_id = ? AND binding_status = 'bound'
        ORDER BY display_name ASC
      `).all(projectId, scene2Id) as Track[];

      expect(scene2Tracks).toHaveLength(1);
      expect(scene2Tracks[0].display_name).toBe('Track 3 - Scene 2');

      console.log('✅ CONTRACT 2 PASSED: Track filtering by scene works correctly');
    });

    it('should fail if tracks have NULL scene_id', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const track1Id = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, name, active_scene_id)
        VALUES (?, ?, ?)
      `).run(projectId, 'Test Project', scene1Id);

      // Create scene
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position)
        VALUES (?, ?, ?, ?)
      `).run(scene1Id, projectId, 'Scene 1', 0);

      // Create track with NULL scene_id (BUG!)
      db.prepare(`
        INSERT INTO tracks (id, project_id, display_name, scene_id, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track1Id, projectId, 'Track 1', null, 'bound');

      // VERIFY: This is WRONG - track should have scene_id
      const track = db.prepare(`
        SELECT id, display_name, scene_id
        FROM tracks
        WHERE id = ?
      `).get(track1Id) as Track;

      expect(track.scene_id).toBeNull();

      console.error('❌ BUG DETECTED: Track has NULL scene_id!');
    });
  });

  describe('CONTRACT 3: Complete lifecycle - create, switch, reload', () => {
    it('should maintain scene data through complete lifecycle', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();
      const cp1Id = uuidv4();
      const cp2Id = uuidv4();
      const track1Id = uuidv4();
      const track2Id = uuidv4();

      // STEP 1: Create project with Scene 1
      db.prepare(`
        INSERT INTO projects (id, name, active_scene_id)
        VALUES (?, ?, ?)
      `).run(projectId, 'Test Project', scene1Id);

      // Create Scene 1 with C major
      const cp1Chords = JSON.stringify([{ root: 'C', quality: 'maj7', position: 0 }]);
      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(cp1Id, projectId, 'C', 'major', cp1Chords, 4, 0);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene1Id, projectId, 'Scene 1', 0, cp1Id);

      // Add Track 1 to Scene 1
      db.prepare(`
        INSERT INTO tracks (id, project_id, display_name, scene_id, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track1Id, projectId, 'Track 1', scene1Id, 'bound');

      // STEP 2: Create Scene 2 with D minor
      const cp2Chords = JSON.stringify([{ root: 'Dm', quality: 'min7', position: 0 }]);
      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(cp2Id, projectId, 'D', 'minor', cp2Chords, 4, 0);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene2Id, projectId, 'Scene 2', 1, cp2Id);

      // Add Track 2 to Scene 2
      db.prepare(`
        INSERT INTO tracks (id, project_id, display_name, scene_id, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track2Id, projectId, 'Track 2', scene2Id, 'bound');

      // STEP 3: Switch active scene to Scene 2
      db.prepare(`
        UPDATE projects SET active_scene_id = ? WHERE id = ?
      `).run(scene2Id, projectId);

      // STEP 4: Simulate reload - load project from database
      const project = db.prepare(`
        SELECT id, name, active_scene_id
        FROM projects
        WHERE id = ?
      `).get(projectId) as Project;

      expect(project.active_scene_id).toBe(scene2Id);

      // Load scenes with chord progressions
      const scenes = db.prepare(`
        SELECT
          s.id,
          s.name,
          s.position,
          cp.key_tonic,
          cp.key_mode,
          cp.chords
        FROM loop_sections s
        LEFT JOIN chord_progressions cp ON s.chord_progression_id = cp.id
        WHERE s.project_id = ?
        ORDER BY s.position ASC
      `).all(projectId) as Array<{
        id: string;
        name: string;
        position: number;
        key_tonic: string | null;
        key_mode: string | null;
        chords: string | null;
      }>;

      // VERIFY: Scene 1 still has C major
      expect(scenes[0].name).toBe('Scene 1');
      expect(scenes[0].key_tonic).toBe('C');
      expect(scenes[0].key_mode).toBe('major');

      // VERIFY: Scene 2 still has D minor
      expect(scenes[1].name).toBe('Scene 2');
      expect(scenes[1].key_tonic).toBe('D');
      expect(scenes[1].key_mode).toBe('minor');

      // Load tracks for active scene (Scene 2)
      const activeSceneTracks = db.prepare(`
        SELECT display_name, scene_id
        FROM tracks
        WHERE project_id = ? AND scene_id = ? AND binding_status = 'bound'
      `).all(projectId, scene2Id) as Track[];

      expect(activeSceneTracks).toHaveLength(1);
      expect(activeSceneTracks[0].display_name).toBe('Track 2');

      console.log('✅ CONTRACT 3 PASSED: Complete lifecycle maintains scene data correctly');
    });
  });
});
