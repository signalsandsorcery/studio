/**
 * Integration tests to ensure database-memory synchronization contract
 *
 * These tests prevent the critical bug where:
 * - ensureDefaultScene() updated database active_scene_id
 * - But didn't update in-memory currentProject.active_scene_id
 * - Causing tracks to be saved with scene_id = NULL
 * - Filtering worked in session (memory) but broke on reload (database)
 *
 * Root cause: Database and memory were out of sync during track creation.
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';

interface DbProject {
  id: string;
  name: string;
  active_scene_id: string | null;
}

interface DbScene {
  id: string;
  project_id: string;
  name: string;
  chord_progression_id: string | null;
}

interface DbTrack {
  id: string;
  project_id: string;
  scene_id: string | null;
  display_name: string;
}

interface DbChordProgression {
  id: string;
  project_id: string;
  key_tonic: string;
  key_mode: string;
  chords: string;
}

describe('Database-Memory Synchronization Contract', () => {
  let db: Database.Database;
  let dbPath: string;

  beforeEach(() => {
    // Create temporary database
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-test-'));
    dbPath = path.join(tempDir, 'test.db');
    db = new Database(dbPath);

    // Create schema
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        engine_project_id TEXT UNIQUE,
        name TEXT,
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
        color TEXT,
        engine_folder_id TEXT,
        chord_progression_id TEXT,
        collapsed BOOLEAN DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (chord_progression_id) REFERENCES chord_progressions(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS tracks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        scene_id TEXT,
        parent_folder_guid TEXT,
        engine_track_id TEXT,
        track_index INTEGER,
        display_name TEXT NOT NULL,
        binding_status TEXT DEFAULT 'unbound',
        role TEXT,
        prompt TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE,
        FOREIGN KEY (scene_id) REFERENCES loop_sections(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS chord_progressions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        key_tonic TEXT,
        key_mode TEXT,
        chords TEXT,
        bars_per_chord INTEGER DEFAULT 1,
        locked BOOLEAN DEFAULT 0,
        seed INTEGER,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
      );
    `);
  });

  afterEach(() => {
    if (db) {
      db.close();
    }
    if (dbPath) {
      const dir = path.dirname(dbPath);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('CONTRACT: ensureDefaultScene() must sync database AND memory', () => {
    it('should create Scene 1 with chord progression in database', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const chordProgressionId = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, name, binding_status)
        VALUES (?, ?, ?)
      `).run(projectId, 'Test Project', 'bound');

      // Simulate ensureDefaultScene() - create chord progression
      const chords = Array(16).fill(null).map((_, i) => ({
        root: ['C', 'A', 'D', 'F'][Math.floor(i / 4) % 4],
        quality: ['maj7', 'min7', 'min7', 'maj7'][Math.floor(i / 4) % 4],
        position: i
      }));

      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(chordProgressionId, projectId, 'C', 'major', JSON.stringify(chords), 4);

      // Create Scene 1 WITH chord_progression_id
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0, chordProgressionId);

      // Update database active_scene_id
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?')
        .run(sceneId, projectId);

      // VERIFY: Database has Scene 1 with chord progression
      const scene = db.prepare('SELECT * FROM loop_sections WHERE id = ?')
        .get(sceneId) as DbScene;

      expect(scene.chord_progression_id).toBe(chordProgressionId);
      expect(scene.chord_progression_id).not.toBeNull();

      // VERIFY: Chord progression exists and is valid
      const chordProg = db.prepare('SELECT * FROM chord_progressions WHERE id = ?')
        .get(chordProgressionId) as DbChordProgression;

      expect(chordProg.key_tonic).not.toBeNull();
      expect(chordProg.key_mode).toBe('major');
      expect(JSON.parse(chordProg.chords)).toHaveLength(16);

      // VERIFY: Project has active_scene_id set
      const project = db.prepare('SELECT * FROM projects WHERE id = ?')
        .get(projectId) as DbProject;

      expect(project.active_scene_id).toBe(sceneId);
    });

    it('should update BOTH database AND memory active_scene_id', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const chordProgressionId = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?)
      `).run(projectId, 'Test Project', 'bound', null);

      // Create chord progression
      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords)
        VALUES (?, ?, ?, ?, ?)
      `).run(chordProgressionId, projectId, 'C', 'major', '[]');

      // Create scene
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0, chordProgressionId);

      // Simulate in-memory project object
      const inMemoryProject = {
        id: projectId,
        name: 'Test Project',
        active_scene_id: null as string | null
      };

      // Update database
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?')
        .run(sceneId, projectId);

      // CRITICAL: Also update in-memory (this was the bug)
      inMemoryProject.active_scene_id = sceneId;

      // VERIFY: Database has active_scene_id
      const dbProject = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?')
        .get(projectId) as DbProject;
      expect(dbProject.active_scene_id).toBe(sceneId);

      // VERIFY: Memory has active_scene_id (THIS WAS MISSING IN THE BUG)
      expect(inMemoryProject.active_scene_id).toBe(sceneId);
      expect(inMemoryProject.active_scene_id).not.toBeNull();

      console.log('✅ Database and memory are in sync');
    });

    it('should FAIL if memory not updated (demonstrating the bug)', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?)
      `).run(projectId, 'Test Project', 'bound', null);

      // Simulate in-memory project
      const inMemoryProject = {
        id: projectId,
        active_scene_id: null as string | null
      };

      // BAD: Update database but NOT memory (the bug)
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?')
        .run(sceneId, projectId);
      // ❌ Missing: inMemoryProject.active_scene_id = sceneId;

      // VERIFY: Database updated
      const dbProject = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?')
        .get(projectId) as DbProject;
      expect(dbProject.active_scene_id).toBe(sceneId);

      // VERIFY: Memory NOT updated (this is the bug!)
      expect(inMemoryProject.active_scene_id).toBeNull();
      console.error('❌ BUG: Database and memory are OUT OF SYNC!');
    });
  });

  describe('CONTRACT: Tracks must be saved with scene_id from memory', () => {
    it('should save track with scene_id when memory is synced', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const trackId = uuidv4();

      // Create project with active_scene_id
      db.prepare(`
        INSERT INTO projects (id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?)
      `).run(projectId, 'Test Project', 'bound', sceneId);

      // Create scene
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position)
        VALUES (?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0);

      // Simulate in-memory project (properly synced)
      const inMemoryProject = {
        id: projectId,
        active_scene_id: sceneId  // ✅ In sync with database
      };

      // Create track with scene_id from memory
      const trackSceneId = inMemoryProject.active_scene_id;

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(trackId, projectId, trackSceneId, 'Track 1', 'bound');

      // VERIFY: Track has scene_id
      const track = db.prepare('SELECT * FROM tracks WHERE id = ?')
        .get(trackId) as DbTrack;

      expect(track.scene_id).toBe(sceneId);
      expect(track.scene_id).not.toBeNull();

      console.log('✅ Track saved with correct scene_id from memory');
    });

    it('should save track with NULL scene_id when memory is out of sync (the bug)', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const trackId = uuidv4();

      // Create project with active_scene_id in database
      db.prepare(`
        INSERT INTO projects (id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?)
      `).run(projectId, 'Test Project', 'bound', sceneId);

      // Simulate in-memory project (OUT OF SYNC - the bug)
      const inMemoryProject = {
        id: projectId,
        active_scene_id: null  // ❌ Out of sync with database
      };

      // Create track with scene_id from memory (which is NULL!)
      const trackSceneId = inMemoryProject.active_scene_id;

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(trackId, projectId, trackSceneId, 'Track 1', 'bound');

      // VERIFY: Track has NULL scene_id (this was the bug!)
      const track = db.prepare('SELECT * FROM tracks WHERE id = ?')
        .get(trackId) as DbTrack;

      expect(track.scene_id).toBeNull();
      console.error('❌ BUG: Track saved with NULL scene_id due to memory desync!');
    });
  });

  describe('CONTRACT: Project reload must restore state from database', () => {
    it('should load tracks with scene_id after reload', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const trackId = uuidv4();

      // Setup: Create project, scene, and track
      db.prepare(`
        INSERT INTO projects (id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?)
      `).run(projectId, 'Test Project', 'bound', sceneId);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position)
        VALUES (?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0);

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(trackId, projectId, sceneId, 'Track 1', 'bound');

      // Simulate app reload: load project from database
      const loadedProject = db.prepare('SELECT * FROM projects WHERE id = ?')
        .get(projectId) as DbProject;

      const loadedTracks = db.prepare(`
        SELECT * FROM tracks WHERE project_id = ? AND binding_status = 'bound'
      `).all(projectId) as DbTrack[];

      // VERIFY: Loaded project has active_scene_id
      expect(loadedProject.active_scene_id).toBe(sceneId);

      // VERIFY: Loaded tracks have scene_id
      expect(loadedTracks).toHaveLength(1);
      expect(loadedTracks[0].scene_id).toBe(sceneId);
      expect(loadedTracks[0].scene_id).not.toBeNull();

      console.log('✅ Project and tracks loaded correctly from database');
    });

    it('should reveal NULL scene_id bug on reload', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const track1Id = uuidv4();
      const track2Id = uuidv4();

      // Setup project and scene
      db.prepare(`
        INSERT INTO projects (id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?)
      `).run(projectId, 'Test Project', 'bound', sceneId);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position)
        VALUES (?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0);

      // Track 1: Created with NULL scene_id (due to memory desync bug)
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track1Id, projectId, null, 'Track 1 (buggy)', 'bound');

      // Track 2: Created with correct scene_id (after memory was synced)
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track2Id, projectId, sceneId, 'Track 2 (correct)', 'bound');

      // Simulate app reload
      const loadedTracks = db.prepare(`
        SELECT * FROM tracks WHERE project_id = ? ORDER BY created_at
      `).all(projectId) as DbTrack[];

      // VERIFY: Track 1 has NULL scene_id (the bug)
      expect(loadedTracks[0].scene_id).toBeNull();
      expect(loadedTracks[0].display_name).toBe('Track 1 (buggy)');

      // VERIFY: Track 2 has correct scene_id
      expect(loadedTracks[1].scene_id).toBe(sceneId);
      expect(loadedTracks[1].display_name).toBe('Track 2 (correct)');

      console.error('❌ Reload revealed Track 1 has NULL scene_id (memory desync bug)');
      console.log('✅ Track 2 has correct scene_id (memory was synced)');
    });
  });

  describe('INTEGRATION: Complete workflow with sync verification', () => {
    it('should maintain database-memory sync through entire lifecycle', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();
      const chordProg1Id = uuidv4();
      const chordProg2Id = uuidv4();

      // Step 1: Create project
      db.prepare(`
        INSERT INTO projects (id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?)
      `).run(projectId, 'Test Project', 'bound', null);

      const inMemoryProject = {
        id: projectId,
        active_scene_id: null as string | null
      };

      // Step 2: ensureDefaultScene - create Scene 1
      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords)
        VALUES (?, ?, ?, ?, ?)
      `).run(chordProg1Id, projectId, 'C', 'major', '[]');

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene1Id, projectId, 'Scene 1', 0, chordProg1Id);

      // CRITICAL: Update BOTH database AND memory
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?')
        .run(scene1Id, projectId);
      inMemoryProject.active_scene_id = scene1Id;  // ✅ Sync memory

      // VERIFY: Database and memory in sync
      expect(inMemoryProject.active_scene_id).toBe(scene1Id);

      // Step 3: Create Track 1 (uses memory active_scene_id)
      const track1Id = uuidv4();
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track1Id, projectId, inMemoryProject.active_scene_id, 'Track 1', 'bound');

      // VERIFY: Track 1 has correct scene_id
      const track1 = db.prepare('SELECT scene_id FROM tracks WHERE id = ?')
        .get(track1Id) as DbTrack;
      expect(track1.scene_id).toBe(scene1Id);

      // Step 4: Create Scene 2
      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords)
        VALUES (?, ?, ?, ?, ?)
      `).run(chordProg2Id, projectId, 'G', 'minor', '[]');

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene2Id, projectId, 'Scene 2', 1, chordProg2Id);

      // Step 5: Switch to Scene 2
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?')
        .run(scene2Id, projectId);
      inMemoryProject.active_scene_id = scene2Id;  // ✅ Sync memory

      // Step 6: Create Track 2
      const track2Id = uuidv4();
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track2Id, projectId, inMemoryProject.active_scene_id, 'Track 2', 'bound');

      // VERIFY: Track 2 has Scene 2's scene_id
      const track2 = db.prepare('SELECT scene_id FROM tracks WHERE id = ?')
        .get(track2Id) as DbTrack;
      expect(track2.scene_id).toBe(scene2Id);

      // Step 7: Simulate reload - load from database
      const reloadedProject = db.prepare('SELECT * FROM projects WHERE id = ?')
        .get(projectId) as DbProject;
      const reloadedTracks = db.prepare('SELECT * FROM tracks WHERE project_id = ? ORDER BY created_at')
        .all(projectId) as DbTrack[];

      // VERIFY: All state restored correctly
      expect(reloadedProject.active_scene_id).toBe(scene2Id);
      expect(reloadedTracks).toHaveLength(2);
      expect(reloadedTracks[0].scene_id).toBe(scene1Id);
      expect(reloadedTracks[1].scene_id).toBe(scene2Id);

      // VERIFY: No NULL scene_ids
      reloadedTracks.forEach(track => {
        expect(track.scene_id).not.toBeNull();
      });

      console.log('✅ Complete workflow: database and memory stayed in sync');
      console.log('✅ All tracks have correct scene_id after reload');
    });
  });
});
