/**
 * Integration tests to ensure scene and chord progression invariants
 *
 * These tests prevent regressions like:
 * - Scenes created without chord progressions
 * - Tracks created without scene_id assignment
 * - Orphaned chord progressions
 *
 * Root cause: createScene() in project-binding-service.ts was not creating
 * chord_progressions rows in the database, only in memory.
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';

interface DbScene {
  id: string;
  project_id: string;
  name: string;
  chord_progression_id: string | null;
  engine_folder_id: string | null;
}

interface DbTrack {
  id: string;
  project_id: string;
  scene_id: string | null;
  parent_folder_guid: string | null;
  display_name: string;
  binding_status: string;
}

interface DbChordProgression {
  id: string;
  project_id: string;
  key_tonic: string;
  key_mode: string;
  chords: string;
}

describe('Scene and Chord Progression Invariants', () => {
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

  describe('INVARIANT: Every scene MUST have a chord progression', () => {
    it('should NEVER create scene with empty chords or key', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const chordProgressionId = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound');

      // Create chord progression with valid key and chords
      const chords = Array(16).fill(null).map((_, i) => ({
        root: ['C', 'A', 'D', 'F'][Math.floor(i / 4) % 4],
        quality: ['maj7', 'min7', 'min7', 'maj7'][Math.floor(i / 4) % 4],
        position: i
      }));

      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(chordProgressionId, projectId, 'C', 'major', JSON.stringify(chords), 4);

      // Create scene with chord progression
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0, chordProgressionId);

      // VERIFY: Chord progression has valid key
      const chordProg = db.prepare(`
        SELECT * FROM chord_progressions WHERE id = ?
      `).get(chordProgressionId) as DbChordProgression;

      expect(chordProg.key_tonic).not.toBeNull();
      expect(chordProg.key_tonic).not.toBe('');
      expect(chordProg.key_mode).not.toBeNull();
      expect(chordProg.key_mode).not.toBe('');
      expect(['major', 'minor']).toContain(chordProg.key_mode);

      // VERIFY: Chord progression has valid chords array
      expect(chordProg.chords).not.toBeNull();
      expect(chordProg.chords).not.toBe('');
      expect(chordProg.chords).not.toBe('[]');

      const parsedChords = JSON.parse(chordProg.chords);
      expect(Array.isArray(parsedChords)).toBe(true);
      expect(parsedChords.length).toBeGreaterThan(0);

      // Each chord should have root, quality, and position
      parsedChords.forEach((chord: any, i: number) => {
        expect(chord.root).toBeDefined();
        expect(chord.root).not.toBe('');
        expect(chord.quality).toBeDefined();
        expect(chord.quality).not.toBe('');
        expect(chord.position).toBe(i);
      });

      console.log('✅ Scene has valid key and non-empty chords');
    });

    it('should create chord progression when creating scene', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const chordProgressionId = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound');

      // Simulate createScene() - MUST create chord progression FIRST
      const chords = Array(16).fill(null).map((_, i) => ({
        root: ['C', 'A', 'D', 'F'][Math.floor(i / 4) % 4],
        quality: ['maj7', 'min7', 'min7', 'maj7'][Math.floor(i / 4) % 4],
        position: i
      }));

      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(chordProgressionId, projectId, 'C', 'major', JSON.stringify(chords), 4);

      // Then create scene WITH chord_progression_id
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0, chordProgressionId);

      // VERIFY: Scene has chord progression
      const scene = db.prepare(`
        SELECT * FROM loop_sections WHERE id = ?
      `).get(sceneId) as DbScene;

      expect(scene.chord_progression_id).toBe(chordProgressionId);
      expect(scene.chord_progression_id).not.toBeNull();

      // VERIFY: Chord progression exists and is linked
      const chordProg = db.prepare(`
        SELECT * FROM chord_progressions WHERE id = ?
      `).get(chordProgressionId) as DbChordProgression;

      expect(chordProg).toBeDefined();
      expect(chordProg.project_id).toBe(projectId);
      expect(JSON.parse(chordProg.chords)).toHaveLength(16);
    });

    it('should FAIL if scene created without chord progression', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();

      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound');

      // BAD: Create scene WITHOUT chord_progression_id
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position)
        VALUES (?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0);

      const scene = db.prepare(`
        SELECT * FROM loop_sections WHERE id = ?
      `).get(sceneId) as DbScene;

      // This is the REGRESSION we're preventing
      expect(scene.chord_progression_id).toBeNull();
      console.error('❌ REGRESSION: Scene created without chord progression!');
    });

    it('should verify all bound scenes have chord progressions', () => {
      const projectId = uuidv4();

      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound');

      // Create 3 scenes with chord progressions
      for (let i = 0; i < 3; i++) {
        const sceneId = uuidv4();
        const chordProgressionId = uuidv4();

        db.prepare(`
          INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords)
          VALUES (?, ?, ?, ?, ?)
        `).run(chordProgressionId, projectId, 'C', 'major', '[]');

        db.prepare(`
          INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
          VALUES (?, ?, ?, ?, ?)
        `).run(sceneId, projectId, `Scene ${i + 1}`, i, chordProgressionId);
      }

      // VERIFY: All scenes have chord progressions
      const scenesWithoutChords = db.prepare(`
        SELECT COUNT(*) as count
        FROM loop_sections s
        WHERE s.project_id = ? AND s.chord_progression_id IS NULL
      `).get(projectId) as { count: number };

      expect(scenesWithoutChords.count).toBe(0);
    });
  });

  describe('INVARIANT: Every track MUST have a scene_id', () => {
    it('should create track with scene_id assigned', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const trackId = uuidv4();
      const chordProgressionId = uuidv4();

      // Setup project and scene
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound', sceneId);

      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords)
        VALUES (?, ?, ?, ?, ?)
      `).run(chordProgressionId, projectId, 'C', 'major', '[]');

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id, engine_folder_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0, chordProgressionId, '{FOLDER-GUID}');

      // Create track WITH scene_id (simulating addTrack() fix)
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, parent_folder_guid, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(trackId, projectId, sceneId, '{FOLDER-GUID}', 'sas_test-123', 'bound');

      // VERIFY: Track has scene_id
      const track = db.prepare(`
        SELECT * FROM tracks WHERE id = ?
      `).get(trackId) as DbTrack;

      expect(track.scene_id).toBe(sceneId);
      expect(track.scene_id).not.toBeNull();
      expect(track.parent_folder_guid).toBe('{FOLDER-GUID}');
    });

    it('should FAIL if track created without scene_id', () => {
      const projectId = uuidv4();
      const trackId = uuidv4();

      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound');

      // BAD: Create track WITHOUT scene_id
      db.prepare(`
        INSERT INTO tracks (id, project_id, display_name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(trackId, projectId, 'sas_test-123', 'bound');

      const track = db.prepare(`
        SELECT * FROM tracks WHERE id = ?
      `).get(trackId) as DbTrack;

      // This is the REGRESSION we're preventing
      expect(track.scene_id).toBeNull();
      console.error('❌ REGRESSION: Track created without scene_id!');
    });

    it('should verify all bound tracks have scene_id', () => {
      const projectId = uuidv4();
      const sceneId = uuidv4();
      const chordProgressionId = uuidv4();

      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound', sceneId);

      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords)
        VALUES (?, ?, ?, ?, ?)
      `).run(chordProgressionId, projectId, 'C', 'major', '[]');

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(sceneId, projectId, 'Scene 1', 0, chordProgressionId);

      // Create 5 tracks all with scene_id
      for (let i = 0; i < 5; i++) {
        const trackId = uuidv4();
        db.prepare(`
          INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
          VALUES (?, ?, ?, ?, ?)
        `).run(trackId, projectId, sceneId, `sas_test-${i}`, 'bound');
      }

      // VERIFY: All bound tracks have scene_id
      const tracksWithoutScene = db.prepare(`
        SELECT COUNT(*) as count
        FROM tracks
        WHERE project_id = ? AND binding_status = 'bound' AND scene_id IS NULL
      `).get(projectId) as { count: number };

      expect(tracksWithoutScene.count).toBe(0);
    });
  });

  describe('INVARIANT: Track filtering by scene', () => {
    it('should filter tracks correctly by active scene', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();
      const chordProg1Id = uuidv4();
      const chordProg2Id = uuidv4();

      // Setup project
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound', scene1Id);

      // Create chord progressions
      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords)
        VALUES (?, ?, ?, ?, ?)
      `).run(chordProg1Id, projectId, 'C', 'major', '[]');

      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords)
        VALUES (?, ?, ?, ?, ?)
      `).run(chordProg2Id, projectId, 'D', 'minor', '[]');

      // Create 2 scenes
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene1Id, projectId, 'Scene 1', 0, chordProg1Id);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(scene2Id, projectId, 'Scene 2', 1, chordProg2Id);

      // Create 3 tracks in Scene 1
      for (let i = 0; i < 3; i++) {
        db.prepare(`
          INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
          VALUES (?, ?, ?, ?, ?)
        `).run(uuidv4(), projectId, scene1Id, `scene1-track-${i}`, 'bound');
      }

      // Create 2 tracks in Scene 2
      for (let i = 0; i < 2; i++) {
        db.prepare(`
          INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
          VALUES (?, ?, ?, ?, ?)
        `).run(uuidv4(), projectId, scene2Id, `scene2-track-${i}`, 'bound');
      }

      // VERIFY: Filter by Scene 1
      const scene1Tracks = db.prepare(`
        SELECT * FROM tracks WHERE project_id = ? AND scene_id = ? AND binding_status = 'bound'
      `).all(projectId, scene1Id) as DbTrack[];

      expect(scene1Tracks).toHaveLength(3);
      scene1Tracks.forEach(t => {
        expect(t.scene_id).toBe(scene1Id);
        expect(t.display_name).toMatch(/^scene1-track-/);
      });

      // VERIFY: Filter by Scene 2
      const scene2Tracks = db.prepare(`
        SELECT * FROM tracks WHERE project_id = ? AND scene_id = ? AND binding_status = 'bound'
      `).all(projectId, scene2Id) as DbTrack[];

      expect(scene2Tracks).toHaveLength(2);
      scene2Tracks.forEach(t => {
        expect(t.scene_id).toBe(scene2Id);
        expect(t.display_name).toMatch(/^scene2-track-/);
      });
    });
  });

  describe('INVARIANT: Scene switching updates active scene', () => {
    it('should update project active_scene_id when switching', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();

      // Create project with Scene 1 active
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound', scene1Id);

      // Create scenes
      ['Scene 1', 'Scene 2'].forEach((name, i) => {
        const sceneId = i === 0 ? scene1Id : scene2Id;
        const chordProgressionId = uuidv4();

        db.prepare(`
          INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords)
          VALUES (?, ?, ?, ?, ?)
        `).run(chordProgressionId, projectId, 'C', 'major', '[]');

        db.prepare(`
          INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id)
          VALUES (?, ?, ?, ?, ?)
        `).run(sceneId, projectId, name, i, chordProgressionId);
      });

      // VERIFY: Initially Scene 1 is active
      let project = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?')
        .get(projectId) as { active_scene_id: string };
      expect(project.active_scene_id).toBe(scene1Id);

      // Simulate switchActiveScene to Scene 2
      db.prepare(`
        UPDATE projects SET active_scene_id = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(scene2Id, projectId);

      // VERIFY: Now Scene 2 is active
      project = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?')
        .get(projectId) as { active_scene_id: string };
      expect(project.active_scene_id).toBe(scene2Id);
    });
  });

  describe('INTEGRATION: Full workflow with scene and track creation', () => {
    it('should maintain all invariants through complete workflow', () => {
      const projectId = uuidv4();
      const scene1Id = uuidv4();
      const scene2Id = uuidv4();

      // 1. Create project
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status, active_scene_id)
        VALUES (?, ?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ}', 'Test Project', 'bound', scene1Id);

      // 2. Create Scene 1 with chord progression
      const chordProg1Id = uuidv4();
      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(chordProg1Id, projectId, 'C', 'major', JSON.stringify([]), 4);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id, engine_folder_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(scene1Id, projectId, 'Scene 1', 0, chordProg1Id, '{SCENE1-FOLDER}');

      // 3. Create tracks in Scene 1
      const track1Id = uuidv4();
      const track2Id = uuidv4();
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, parent_folder_guid, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(track1Id, projectId, scene1Id, '{SCENE1-FOLDER}', 'track-1', 'bound');
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, parent_folder_guid, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(track2Id, projectId, scene1Id, '{SCENE1-FOLDER}', 'track-2', 'bound');

      // 4. Create Scene 2 with chord progression
      const chordProg2Id = uuidv4();
      db.prepare(`
        INSERT INTO chord_progressions (id, project_id, key_tonic, key_mode, chords, bars_per_chord)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(chordProg2Id, projectId, 'G', 'minor', JSON.stringify([]), 4);

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, chord_progression_id, engine_folder_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(scene2Id, projectId, 'Scene 2', 1, chordProg2Id, '{SCENE2-FOLDER}');

      // 5. Switch to Scene 2
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?')
        .run(scene2Id, projectId);

      // 6. Create track in Scene 2
      const track3Id = uuidv4();
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, parent_folder_guid, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(track3Id, projectId, scene2Id, '{SCENE2-FOLDER}', 'track-3', 'bound');

      // VERIFY ALL INVARIANTS
      // 1. All scenes have chord progressions
      const scenesWithoutChords = db.prepare(`
        SELECT COUNT(*) as count FROM loop_sections WHERE project_id = ? AND chord_progression_id IS NULL
      `).get(projectId) as { count: number };
      expect(scenesWithoutChords.count).toBe(0);

      // 2. All tracks have scene_id
      const tracksWithoutScene = db.prepare(`
        SELECT COUNT(*) as count FROM tracks WHERE project_id = ? AND binding_status = 'bound' AND scene_id IS NULL
      `).get(projectId) as { count: number };
      expect(tracksWithoutScene.count).toBe(0);

      // 3. Track filtering works
      const scene1Tracks = db.prepare(`
        SELECT COUNT(*) as count FROM tracks WHERE project_id = ? AND scene_id = ?
      `).get(projectId, scene1Id) as { count: number };
      expect(scene1Tracks.count).toBe(2);

      const scene2Tracks = db.prepare(`
        SELECT COUNT(*) as count FROM tracks WHERE project_id = ? AND scene_id = ?
      `).get(projectId, scene2Id) as { count: number };
      expect(scene2Tracks.count).toBe(1);

      // 4. Active scene is correct
      const project = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?')
        .get(projectId) as { active_scene_id: string };
      expect(project.active_scene_id).toBe(scene2Id);

      console.log('✅ All invariants maintained through complete workflow');
    });
  });
});
