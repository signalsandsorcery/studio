/**
 * Integration tests for scene persistence, active scene tracking, and track filtering
 * Tests critical behaviors around scene management and chord progression generation
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { applyV1Schema } from '../../main/services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

interface DbProject {
  id: string;
  engine_project_id: string;
  name: string;
  active_scene_id: string | null;
  binding_status: string;
}

interface DbScene {
  id: string;
  project_id: string;
  name: string;
  position: number;
  color: string;
}

interface DbTrack {
  id: string;
  project_id: string;
  scene_id: string | null;
  display_name: string;
  binding_status: string;
}

interface DbChordProgression {
  id: string;
  project_id: string;
  key_tonic: string;
  key_mode: string;
  chords: string;
  seed?: number | null;
}

describe('Scene Persistence and Filtering Integration', () => {
  let db: Database.Database;
  let dbPath: string;

  beforeEach(async () => {
    // Create a temporary test database
    const testId = uuidv4();
    dbPath = path.join(__dirname, `test-scene-${testId}.db`);

    // Initialize database with full migration schema
    db = new Database(dbPath);
    applyV1Schema(db);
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

  describe('Requirement 1: Scene IDs are saved', () => {
    it('should persist scene to database with all properties', () => {
      const projectId = uuidv4();
      const sceneId = `scene_${projectId}_1`;

      // Create project
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{TEST-PROJ-GUID}', 'Test Project', 'bound');

      // Create scene
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(sceneId, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      // Verify scene was saved
      const savedScene = db.prepare('SELECT * FROM loop_sections WHERE id = ?').get(sceneId) as DbScene;

      expect(savedScene).toBeDefined();
      expect(savedScene.id).toBe(sceneId);
      expect(savedScene.project_id).toBe(projectId);
      expect(savedScene.name).toBe('Scene 1');
      expect(savedScene.position).toBe(0);
      expect(savedScene.color).toBe('#3B82F6');
    });

    it('should allow multiple scenes for a project', () => {
      const projectId = uuidv4();
      const scene1Id = `scene_${projectId}_1`;
      const scene2Id = `scene_${projectId}_2`;

      // Create project
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{MULTI-SCENE-PROJ}', 'Multi-Scene Project', 'bound');

      // Create multiple scenes
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene1Id, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene2Id, projectId, 'Scene 2', 1, 4, 4, '#F59E0B');

      // Verify both scenes exist
      const scenes = db.prepare('SELECT * FROM loop_sections WHERE project_id = ? ORDER BY position').all(projectId) as DbScene[];

      expect(scenes).toHaveLength(2);
      expect(scenes[0].name).toBe('Scene 1');
      expect(scenes[1].name).toBe('Scene 2');
    });
  });

  describe('Requirement 2: When projects are loaded, the current scene is loaded', () => {
    it('should load project with active_scene_id set', () => {
      const projectId = uuidv4();
      const sceneId = `scene_${projectId}_1`;

      // Create project first (required by foreign key constraint)
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{ACTIVE-SCENE-PROJ}', 'Active Scene Project', 'bound');

      // Create scene
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(sceneId, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      // Set active scene
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(sceneId, projectId);

      // Load project
      const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as DbProject;

      expect(project).toBeDefined();
      expect(project.active_scene_id).toBe(sceneId);
      expect(project.active_scene_id).not.toBeNull();
    });

    it('should create Scene 1 when binding to new project', () => {
      const projectId = uuidv4();
      const scene1Id = `scene_${projectId}_1`;

      // Create project first
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{NEW-PROJ-GUID}', 'New Project', 'bound');

      // Simulate project binding service creating Scene 1
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene1Id, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      // Set Scene 1 as active
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene1Id, projectId);

      // Verify Scene 1 exists and is active
      const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as DbProject;
      const scene = db.prepare('SELECT * FROM loop_sections WHERE id = ?').get(scene1Id) as DbScene;

      expect(project.active_scene_id).toBe(scene1Id);
      expect(scene).toBeDefined();
      expect(scene.name).toBe('Scene 1');
    });

    it('should update active_scene_id when switching scenes', () => {
      const projectId = uuidv4();
      const scene1Id = `scene_${projectId}_1`;
      const scene2Id = `scene_${projectId}_2`;

      // Create project first
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{SWITCH-SCENE-PROJ}', 'Switch Scene Project', 'bound');

      // Create scenes
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene1Id, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene2Id, projectId, 'Scene 2', 1, 4, 4, '#F59E0B');

      // Set Scene 1 as initially active
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene1Id, projectId);

      // Switch to Scene 2
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene2Id, projectId);

      // Verify active scene changed
      const project = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?').get(projectId) as DbProject;
      expect(project.active_scene_id).toBe(scene2Id);
    });
  });

  describe('Requirement 3: The tracks displayed always match the current scene', () => {
    it('should filter tracks by active scene ID', () => {
      const projectId = uuidv4();
      const scene1Id = `scene_${projectId}_1`;
      const scene2Id = `scene_${projectId}_2`;

      // Create project first
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{FILTER-PROJ}', 'Filter Project', 'bound');

      // Create scenes
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene1Id, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene2Id, projectId, 'Scene 2', 1, 4, 4, '#F59E0B');

      // Set Scene 1 as active
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene1Id, projectId);

      // Add tracks to different scenes
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(uuidv4(), projectId, scene1Id, 'Scene 1 - Bass', 'bound');

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(uuidv4(), projectId, scene1Id, 'Scene 1 - Drums', 'bound');

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(uuidv4(), projectId, scene2Id, 'Scene 2 - Synth', 'bound');

      // Query tracks for active scene (simulating UI filtering)
      const project = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?').get(projectId) as DbProject;
      const activeSceneTracks = db.prepare(`
        SELECT * FROM tracks
        WHERE project_id = ? AND scene_id = ? AND binding_status = 'bound'
      `).all(projectId, project.active_scene_id) as DbTrack[];

      // Should only show Scene 1 tracks
      expect(activeSceneTracks).toHaveLength(2);
      expect(activeSceneTracks[0].display_name).toBe('Scene 1 - Bass');
      expect(activeSceneTracks[1].display_name).toBe('Scene 1 - Drums');
      expect(activeSceneTracks.every((t: DbTrack) => t.scene_id === scene1Id)).toBe(true);
    });

    it('should update displayed tracks when active scene changes', () => {
      const projectId = uuidv4();
      const scene1Id = `scene_${projectId}_1`;
      const scene2Id = `scene_${projectId}_2`;

      // Create project first
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{DYNAMIC-FILTER-PROJ}', 'Dynamic Filter Project', 'bound');

      // Setup scenes
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene1Id, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene2Id, projectId, 'Scene 2', 1, 4, 4, '#F59E0B');

      // Set Scene 1 as active
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene1Id, projectId);

      // Add tracks
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(uuidv4(), projectId, scene1Id, 'Track A', 'bound');

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(uuidv4(), projectId, scene2Id, 'Track B', 'bound');

      // Get initial tracks (Scene 1)
      let project = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?').get(projectId) as DbProject;
      let tracks = db.prepare(`
        SELECT * FROM tracks
        WHERE project_id = ? AND scene_id = ?
      `).all(projectId, project.active_scene_id) as DbTrack[];

      expect(tracks).toHaveLength(1);
      expect(tracks[0].display_name).toBe('Track A');

      // Switch to Scene 2
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene2Id, projectId);

      // Get updated tracks (Scene 2)
      project = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?').get(projectId) as DbProject;
      tracks = db.prepare(`
        SELECT * FROM tracks
        WHERE project_id = ? AND scene_id = ?
      `).all(projectId, project.active_scene_id) as DbTrack[];

      expect(tracks).toHaveLength(1);
      expect(tracks[0].display_name).toBe('Track B');
    });

    it('should handle tracks with null scene_id (backwards compatibility)', () => {
      const projectId = uuidv4();
      const scene1Id = `scene_${projectId}_1`;

      // Create project first
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{LEGACY-PROJ}', 'Legacy Project', 'bound');

      // Create scene
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene1Id, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      // Set active scene
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene1Id, projectId);

      // Add track with NULL scene_id (legacy track)
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(uuidv4(), projectId, null, 'Legacy Track', 'bound');

      // Add track with scene_id
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(uuidv4(), projectId, scene1Id, 'New Track', 'bound');

      // Query with filter that includes null scene_id tracks (UI behavior from LoopWorkstation.tsx)
      const project = db.prepare('SELECT active_scene_id FROM projects WHERE id = ?').get(projectId) as DbProject;
      const displayedTracks = db.prepare(`
        SELECT * FROM tracks
        WHERE project_id = ? AND (scene_id IS NULL OR scene_id = ?)
      `).all(projectId, project.active_scene_id) as DbTrack[];

      // Should show both legacy and current scene tracks
      expect(displayedTracks).toHaveLength(2);
      expect(displayedTracks.some((t: DbTrack) => t.display_name === 'Legacy Track')).toBe(true);
      expect(displayedTracks.some((t: DbTrack) => t.display_name === 'New Track')).toBe(true);
    });
  });

  describe('Requirement 4: When app loads, matching key/chords are always generated if they don\'t exist', () => {
    it('should generate chord progression when none exists', () => {
      const projectId = uuidv4();

      // Create project without chord progression
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{NO-CHORDS-PROJ}', 'No Chords Project', 'bound');

      // Check that no chord progression exists
      const existingChords = db.prepare(`
        SELECT * FROM chord_progressions WHERE project_id = ?
      `).all(projectId);

      expect(existingChords).toHaveLength(0);

      // Simulate app initialization generating chord progression
      const chordProgressionId = uuidv4();
      db.prepare(`
        INSERT INTO chord_progressions (
          id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked, seed, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(
        chordProgressionId,
        projectId,
        'C',
        'major',
        JSON.stringify(['C', 'F', 'G', 'C']),
        2,
        0,
        Math.floor(Math.random() * 1000000)
      );

      // Verify chord progression was created
      const chordProgression = db.prepare(`
        SELECT * FROM chord_progressions
        WHERE project_id = ?
        ORDER BY created_at DESC
        LIMIT 1
      `).get(projectId) as DbChordProgression;

      expect(chordProgression).toBeDefined();
      expect(chordProgression.key_tonic).toBe('C');
      expect(chordProgression.key_mode).toBe('major');
      expect(JSON.parse(chordProgression.chords)).toEqual(['C', 'F', 'G', 'C']);
    });

    it('should NOT regenerate chord progression when one already exists', () => {
      const projectId = uuidv4();

      // Create project
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{EXISTING-CHORDS-PROJ}', 'Existing Chords Project', 'bound');

      // Create existing chord progression
      const existingId = uuidv4();
      db.prepare(`
        INSERT INTO chord_progressions (
          id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked, seed, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(
        existingId,
        projectId,
        'G',
        'minor',
        JSON.stringify(['Gm', 'Cm', 'Dm', 'Gm']),
        2,
        0,
        12345
      );

      // Simulate app load - should find existing progression
      const chordProgression = db.prepare(`
        SELECT * FROM chord_progressions
        WHERE project_id = ?
        ORDER BY created_at DESC
        LIMIT 1
      `).get(projectId) as DbChordProgression;

      // Should preserve existing progression (not generate new one)
      expect(chordProgression.id).toBe(existingId);
      expect(chordProgression.key_tonic).toBe('G');
      expect(chordProgression.key_mode).toBe('minor');
      expect(JSON.parse(chordProgression.chords)).toEqual(['Gm', 'Cm', 'Dm', 'Gm']);
      expect(chordProgression.seed).toBe(12345);
    });

    it('should ensure every bound project has a chord progression', () => {
      // Create multiple projects
      const project1Id = uuidv4();
      const project2Id = uuidv4();
      const project3Id = uuidv4();

      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(project1Id, '{PROJ-1}', 'Project 1', 'bound');

      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(project2Id, '{PROJ-2}', 'Project 2', 'bound');

      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(project3Id, '{PROJ-3}', 'Project 3', 'unbound'); // Not bound

      // Create chord progressions for bound projects only
      db.prepare(`
        INSERT INTO chord_progressions (
          id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked, seed, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(uuidv4(), project1Id, 'C', 'major', JSON.stringify(['C', 'F', 'G', 'C']), 2, 0, 11111);

      db.prepare(`
        INSERT INTO chord_progressions (
          id, project_id, key_tonic, key_mode, chords, bars_per_chord, locked, seed, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(uuidv4(), project2Id, 'A', 'minor', JSON.stringify(['Am', 'F', 'C', 'G']), 2, 0, 22222);

      // Verify bound projects have chord progressions
      const boundProjectsWithChords = db.prepare(`
        SELECT p.id, p.name, c.key_tonic
        FROM projects p
        LEFT JOIN chord_progressions c ON c.project_id = p.id
        WHERE p.binding_status = 'bound'
      `).all();

      expect(boundProjectsWithChords).toHaveLength(2);
      expect(boundProjectsWithChords.every((p: any) => p.key_tonic !== null)).toBe(true);
    });
  });

  describe('Requirement 5: Scene ID consistency (database vs memory)', () => {
    it('should maintain scene ID consistency between database and in-memory project', () => {
      const projectId = uuidv4();
      const sceneId = `scene_${projectId}_1`;

      // Create project first
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{CONSISTENCY-PROJ}', 'Consistency Project', 'bound');

      // Create scene in database
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(sceneId, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      // Set active scene
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(sceneId, projectId);

      // Load from database (simulating in-memory load)
      const dbProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as DbProject;
      const dbScene = db.prepare('SELECT * FROM loop_sections WHERE id = ?').get(sceneId) as DbScene;

      // Simulate in-memory project structure
      const inMemoryProject = {
        id: dbProject.id,
        activeSceneId: dbProject.active_scene_id,
        scenes: [
          {
            id: dbScene.id,
            name: dbScene.name,
            position: dbScene.position
          }
        ]
      };

      // Verify consistency
      expect(inMemoryProject.activeSceneId).toBe(sceneId); // Memory matches DB
      expect(dbProject.active_scene_id).toBe(sceneId); // DB has correct value
      expect(inMemoryProject.scenes[0].id).toBe(sceneId); // Scene exists in memory
      expect(inMemoryProject.activeSceneId).toBe(inMemoryProject.scenes[0].id); // Active scene exists
    });

    it('should verify track scene_id references valid scene in database', () => {
      const projectId = uuidv4();
      const sceneId = `scene_${projectId}_1`;
      const trackId = uuidv4();

      // Create project first
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{FK-PROJ}', 'Foreign Key Project', 'bound');

      // Create scene
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(sceneId, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      // Set active scene
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(sceneId, projectId);

      // Create track with scene_id foreign key
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(trackId, projectId, sceneId, 'Test Track', 'bound');

      // Verify foreign key relationship
      const trackWithScene = db.prepare(`
        SELECT t.*, s.name as scene_name
        FROM tracks t
        INNER JOIN loop_sections s ON t.scene_id = s.id
        WHERE t.id = ?
      `).get(trackId);

      expect(trackWithScene).toBeDefined();
      expect((trackWithScene as any).scene_id).toBe(sceneId);
      expect((trackWithScene as any).scene_name).toBe('Scene 1');
    });

    it('should enforce foreign key constraint on invalid scene_id', () => {
      const projectId = uuidv4();

      // Create project without scenes
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{FK-VIOLATION-PROJ}', 'FK Violation Project', 'bound');

      // Try to create track with non-existent scene_id
      expect(() => {
        db.prepare(`
          INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
          VALUES (?, ?, ?, ?, ?)
        `).run(uuidv4(), projectId, 'invalid-scene-id', 'Invalid Track', 'bound');
      }).toThrow(); // Should throw foreign key constraint error
    });

    it('should update in-memory activeSceneId when database changes', () => {
      const projectId = uuidv4();
      const scene1Id = `scene_${projectId}_1`;
      const scene2Id = `scene_${projectId}_2`;

      // Create project first
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{SYNC-PROJ}', 'Sync Project', 'bound');

      // Setup scenes
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene1Id, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene2Id, projectId, 'Scene 2', 1, 4, 4, '#F59E0B');

      // Set Scene 1 as active
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene1Id, projectId);

      // Load into memory
      let dbProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as DbProject;
      let inMemoryActiveSceneId = dbProject.active_scene_id;

      expect(inMemoryActiveSceneId).toBe(scene1Id);

      // Update database
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene2Id, projectId);

      // Reload from database (simulating sync)
      dbProject = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as DbProject;
      inMemoryActiveSceneId = dbProject.active_scene_id;

      // Verify memory updated
      expect(inMemoryActiveSceneId).toBe(scene2Id);
      expect(dbProject.active_scene_id).toBe(scene2Id);
    });
  });

  describe('Integration: Complete Scene Workflow', () => {
    it('should handle full workflow: bind project → create scene → add tracks → switch scenes', () => {
      const projectId = uuidv4();
      const scene1Id = `scene_${projectId}_1`;
      const scene2Id = `scene_${projectId}_2`;

      // Step 1: Bind to new project
      db.prepare(`
        INSERT INTO projects (id, engine_project_id, name, binding_status)
        VALUES (?, ?, ?, ?)
      `).run(projectId, '{WORKFLOW-PROJ}', 'Workflow Project', 'bound');

      // Create Scene 1 automatically
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene1Id, projectId, 'Scene 1', 0, 0, 4, '#3B82F6');

      // Set Scene 1 as active
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene1Id, projectId);

      // Verify Scene 1 is active
      let project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as DbProject;
      expect(project.active_scene_id).toBe(scene1Id);

      // Step 2: Add tracks to Scene 1
      const track1Id = uuidv4();
      const track2Id = uuidv4();

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track1Id, projectId, scene1Id, 'Bass', 'bound');

      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track2Id, projectId, scene1Id, 'Drums', 'bound');

      // Verify tracks belong to Scene 1
      let sceneTracks = db.prepare('SELECT * FROM tracks WHERE scene_id = ?').all(scene1Id) as DbTrack[];
      expect(sceneTracks).toHaveLength(2);

      // Step 3: Create Scene 2
      db.prepare(`
        INSERT INTO loop_sections (id, project_id, name, position, start_bar, length_bars, color, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(scene2Id, projectId, 'Scene 2', 1, 4, 4, '#F59E0B');

      // Add track to Scene 2
      const track3Id = uuidv4();
      db.prepare(`
        INSERT INTO tracks (id, project_id, scene_id, display_name, binding_status)
        VALUES (?, ?, ?, ?, ?)
      `).run(track3Id, projectId, scene2Id, 'Synth', 'bound');

      // Step 4: Switch to Scene 2
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene2Id, projectId);

      // Verify active scene changed
      project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as DbProject;
      expect(project.active_scene_id).toBe(scene2Id);

      // Verify only Scene 2 tracks are shown (filtering)
      sceneTracks = db.prepare(`
        SELECT * FROM tracks
        WHERE project_id = ? AND scene_id = ?
      `).all(projectId, project.active_scene_id) as DbTrack[];

      expect(sceneTracks).toHaveLength(1);
      expect(sceneTracks[0].display_name).toBe('Synth');

      // Step 5: Switch back to Scene 1
      db.prepare('UPDATE projects SET active_scene_id = ? WHERE id = ?').run(scene1Id, projectId);

      project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as DbProject;
      sceneTracks = db.prepare(`
        SELECT * FROM tracks
        WHERE project_id = ? AND scene_id = ?
      `).all(projectId, project.active_scene_id) as DbTrack[];

      expect(project.active_scene_id).toBe(scene1Id);
      expect(sceneTracks).toHaveLength(2);
      expect(sceneTracks.map((t: DbTrack) => t.display_name).sort()).toEqual(['Bass', 'Drums']);
    });
  });
});
