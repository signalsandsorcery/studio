/**
 * Integration test for Loop Workstation persistence
 * Tests saving and retrieving key & chord progression from the database
 * No mocks - uses real database operations
 */

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';
import { v4 as uuidv4 } from 'uuid';
import { applyV1Schema } from '../../main/services/convert/__tests__/helpers/v1-schema/apply-v1-schema';

describe('Loop Workstation Persistence Integration', () => {
  let db: Database.Database;
  let dbPath: string;
  let testProjectId: string;

  beforeEach(async () => {
    // Create a temporary test database
    testProjectId = uuidv4();
    dbPath = path.join(__dirname, `test-${testProjectId}.db`);

    // Initialize database with schema
    db = new Database(dbPath);
    applyV1Schema(db);

    // Create a test project named 'zzz'
    const projectGuid = uuidv4();
    db.prepare(`
      INSERT INTO projects (
        id, engine_project_id, project_path, name, tempo,
        time_signature_num, time_signature_den,
        created_at, updated_at, binding_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), 'bound')
    `).run(
      testProjectId,
      projectGuid,
      '/test/path/zzz.rpp',
      'zzz',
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

  it('should save and retrieve chord progression with key', () => {
    // Test data
    const testChordProgression = {
      key: {
        tonic: 'G',
        mode: 'minor'
      },
      chords: ['Gm', 'Cm', 'Dm', 'Gm'],
      barsPerChord: 2,
      locked: false,
      seed: 12345
    };

    // Save chord progression
    const stmt = db.prepare(`
      INSERT INTO chord_progressions (
        id, project_id, key_tonic, key_mode, chords,
        bars_per_chord, locked, seed, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `);

    stmt.run(
      uuidv4(),
      testProjectId,
      testChordProgression.key.tonic,
      testChordProgression.key.mode,
      JSON.stringify(testChordProgression.chords),
      testChordProgression.barsPerChord,
      testChordProgression.locked ? 1 : 0,
      testChordProgression.seed
    );

    // Retrieve chord progression
    const row = db.prepare(`
      SELECT * FROM chord_progressions
      WHERE project_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(testProjectId) as any;

    // Verify the state was saved and retrieved correctly
    expect(row).not.toBeNull();
    expect(row.key_tonic).toBe('G');
    expect(row.key_mode).toBe('minor');
    expect(JSON.parse(row.chords)).toEqual(['Gm', 'Cm', 'Dm', 'Gm']);
    expect(row.bars_per_chord).toBe(2);
    expect(row.locked).toBe(0);
    expect(row.seed).toBe(12345);
  });

  it('should handle updates to existing chord progressions', (done) => {
    // Initial chord progression
    const initialProgression = {
      key: {
        tonic: 'C',
        mode: 'major'
      },
      chords: ['C', 'F', 'G', 'C'],
      barsPerChord: 1,
      locked: false,
      seed: 11111
    };

    // Save initial
    const insertStmt = db.prepare(`
      INSERT INTO chord_progressions (
        id, project_id, key_tonic, key_mode, chords,
        bars_per_chord, locked, seed, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const progressionId = uuidv4();
    insertStmt.run(
      progressionId,
      testProjectId,
      initialProgression.key.tonic,
      initialProgression.key.mode,
      JSON.stringify(initialProgression.chords),
      initialProgression.barsPerChord,
      initialProgression.locked ? 1 : 0,
      initialProgression.seed,
      '2024-01-01 10:00:00'
    );

    // Update chord progression
    const updatedProgression = {
      key: {
        tonic: 'A',
        mode: 'minor'
      },
      chords: ['Am', 'F', 'C', 'G'],
      barsPerChord: 2,
      locked: true,
      seed: 22222
    };

    // Save updated progression with a later timestamp
    insertStmt.run(
      uuidv4(),
      testProjectId,
      updatedProgression.key.tonic,
      updatedProgression.key.mode,
      JSON.stringify(updatedProgression.chords),
      updatedProgression.barsPerChord,
      updatedProgression.locked ? 1 : 0,
      updatedProgression.seed,
      '2024-01-01 11:00:00'
    );

    // Load and verify updated state (should get the most recent)
    const finalRow = db.prepare(`
      SELECT * FROM chord_progressions
      WHERE project_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(testProjectId) as any;

    expect(finalRow.key_tonic).toBe('A');
    expect(finalRow.key_mode).toBe('minor');
    expect(JSON.parse(finalRow.chords)).toEqual(['Am', 'F', 'C', 'G']);
    expect(finalRow.bars_per_chord).toBe(2);
    expect(finalRow.locked).toBe(1);
    expect(finalRow.seed).toBe(22222);
    done();
  });

  it('should save tracks along with chord progression', () => {
    // Save chord progression
    const chordProgression = {
      key: { tonic: 'E', mode: 'minor' },
      chords: ['Em', 'Am', 'B7', 'Em'],
      barsPerChord: 2,
      locked: false,
      seed: 33333
    };

    db.prepare(`
      INSERT INTO chord_progressions (
        id, project_id, key_tonic, key_mode, chords,
        bars_per_chord, locked, seed, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `).run(
      uuidv4(),
      testProjectId,
      chordProgression.key.tonic,
      chordProgression.key.mode,
      JSON.stringify(chordProgression.chords),
      chordProgression.barsPerChord,
      chordProgression.locked ? 1 : 0,
      chordProgression.seed
    );

    // Add some tracks
    const track1Id = uuidv4();
    const track2Id = uuidv4();

    db.prepare(`
      INSERT INTO tracks (
        id, project_id, engine_track_id, track_index, display_name,
        role, volume, pan,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(
      track1Id, testProjectId, 'track-guid-1', 0, 'Bass',
      'bass', 0.8, 0
    );

    db.prepare(`
      INSERT INTO tracks (
        id, project_id, engine_track_id, track_index, display_name,
        role, volume, pan,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(
      track2Id, testProjectId, 'track-guid-2', 1, 'Drums',
      'drums', 0.9, -0.2
    );

    // Load chord progression
    const chordRow = db.prepare(`
      SELECT * FROM chord_progressions
      WHERE project_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(testProjectId) as any;

    // Load tracks
    const trackRows = db.prepare(`
      SELECT * FROM tracks
      WHERE project_id = ?
      ORDER BY track_index ASC
    `).all(testProjectId) as any[];

    // Verify chord progression
    expect(chordRow.key_tonic).toBe('E');
    expect(chordRow.key_mode).toBe('minor');
    expect(JSON.parse(chordRow.chords)).toEqual(['Em', 'Am', 'B7', 'Em']);

    // Verify tracks
    expect(trackRows).toHaveLength(2);

    const bassTrack = trackRows.find((t: any) => t.display_name === 'Bass');
    expect(bassTrack).toBeDefined();
    expect(bassTrack.track_index).toBe(0);
    expect(bassTrack.role).toBe('bass');
    expect(bassTrack.volume).toBe(0.8);
    expect(bassTrack.pan).toBe(0);

    const drumsTrack = trackRows.find((t: any) => t.display_name === 'Drums');
    expect(drumsTrack).toBeDefined();
    expect(drumsTrack.track_index).toBe(1);
    expect(drumsTrack.role).toBe('drums');
    expect(drumsTrack.volume).toBe(0.9);
    expect(drumsTrack.pan).toBe(-0.2);
  });

  it('should handle loading state when no chord progression exists', () => {
    // Try to load chord progression when none exists
    const row = db.prepare(`
      SELECT * FROM chord_progressions
      WHERE project_id = ?
      ORDER BY created_at DESC
      LIMIT 1
    `).get(testProjectId);

    // Should return undefined when no progression exists
    expect(row).toBeUndefined();
  });

  it('should find the zzz project by name when no specific project is bound', () => {
    // Query for zzz project
    const project = db.prepare(`
      SELECT * FROM projects
      WHERE name = ?
      LIMIT 1
    `).get('zzz') as any;

    // Should find the zzz project
    expect(project).toBeDefined();
    expect(project.name).toBe('zzz');
    expect(project.id).toBe(testProjectId);
  });

  it('should persist tempo and time signature with project', () => {
    // Query project details
    const project = db.prepare(`
      SELECT * FROM projects
      WHERE id = ?
    `).get(testProjectId) as any;

    // Verify tempo and time signature are persisted
    expect(project.tempo).toBe(120);
    expect(project.time_signature_num).toBe(4);
    expect(project.time_signature_den).toBe(4);
  });
});

/**
 * Audio Track Persistence Integration Tests (Migration 009)
 *
 * Tests for:
 * - Audio tracks saving to database
 * - Audio tracks loading from database
 * - Audio track deletion from database
 * - Audio track scene association (using NULL scene_id for simplicity)
 */
describe('Audio Track Persistence Integration (Migration 009)', () => {
  let db: Database.Database;
  let dbPath: string;
  let testProjectId: string;
  let testSceneId: string;

  beforeEach(async () => {
    // Create a temporary test database
    testProjectId = uuidv4();
    testSceneId = uuidv4();  // Used as a placeholder ID, not inserted as a row
    dbPath = path.join(__dirname, `test-audio-${testProjectId}.db`);

    // Initialize database with schema
    db = new Database(dbPath);
    applyV1Schema(db);

    // Create a test project
    const projectGuid = uuidv4();
    db.prepare(`
      INSERT INTO projects (
        id, engine_project_id, project_path, name, tempo,
        time_signature_num, time_signature_den,
        created_at, updated_at, binding_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), 'bound')
    `).run(
      testProjectId,
      projectGuid,
      '/test/path/audio-test.rpp',
      'audio-test',
      120,
      4,
      4
    );

    // Create a test scene in loop_sections (required for foreign key constraint)
    db.prepare(`
      INSERT INTO loop_sections (
        id, project_id, name, position, color, created_at
      ) VALUES (?, ?, ?, ?, ?, datetime('now'))
    `).run(
      testSceneId,
      testProjectId,
      'Test Scene',
      0,
      '#6AF2C5'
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

  it('should save and retrieve audio tracks from database', () => {
    // Test audio track data
    const audioTrackId = uuidv4();
    const audioTrack = {
      id: audioTrackId,
      sceneId: testSceneId,
      description: 'Ambient pad texture',
      engineTrackId: uuidv4(),
      trackIndex: 5,
      displayName: 'Audio 1',
      parentFolderGuid: uuidv4(),
      rawFilePath: '/path/to/raw.wav',
      processedFilePath: '/path/to/processed.wav',
      fileName: 'audio_texture_001.wav',
      color: '#6AF2C5',
      volume: 0.75
    };

    // Save audio track
    db.prepare(`
      INSERT INTO audio_tracks (
        id, project_id, scene_id, description,
        engine_track_id, track_index, display_name, parent_folder_guid,
        raw_file_path, processed_file_path, file_name,
        color, volume,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(
      audioTrack.id,
      testProjectId,
      audioTrack.sceneId,
      audioTrack.description,
      audioTrack.engineTrackId,
      audioTrack.trackIndex,
      audioTrack.displayName,
      audioTrack.parentFolderGuid,
      audioTrack.rawFilePath,
      audioTrack.processedFilePath,
      audioTrack.fileName,
      audioTrack.color,
      audioTrack.volume
    );

    // Retrieve audio track
    const row = db.prepare(`
      SELECT * FROM audio_tracks
      WHERE id = ?
    `).get(audioTrackId) as any;

    // Verify the audio track was saved and retrieved correctly
    expect(row).not.toBeNull();
    expect(row.project_id).toBe(testProjectId);
    expect(row.scene_id).toBe(testSceneId);
    expect(row.description).toBe('Ambient pad texture');
    expect(row.display_name).toBe('Audio 1');
    expect(row.raw_file_path).toBe('/path/to/raw.wav');
    expect(row.processed_file_path).toBe('/path/to/processed.wav');
    expect(row.color).toBe('#6AF2C5');
    expect(row.volume).toBe(0.75);
  });

  it('should filter audio tracks by scene ID', () => {
    // Create scene rows for foreign key constraint
    const scene1Id = uuidv4();
    const scene2Id = uuidv4();

    db.prepare(`
      INSERT INTO loop_sections (id, project_id, name, position, color, created_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
    `).run(scene1Id, testProjectId, 'Scene 1', 1, '#6AF2C5');

    db.prepare(`
      INSERT INTO loop_sections (id, project_id, name, position, color, created_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
    `).run(scene2Id, testProjectId, 'Scene 2', 2, '#F26A9D');

    // Add audio track to scene 1
    const audioTrack1Id = uuidv4();
    db.prepare(`
      INSERT INTO audio_tracks (
        id, project_id, scene_id, display_name, description, color, volume,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(audioTrack1Id, testProjectId, scene1Id, 'Audio 1', 'Scene 1 audio', '#6AF2C5', 0.8);

    // Add audio track to scene 2
    const audioTrack2Id = uuidv4();
    db.prepare(`
      INSERT INTO audio_tracks (
        id, project_id, scene_id, display_name, description, color, volume,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(audioTrack2Id, testProjectId, scene2Id, 'Audio 2', 'Scene 2 audio', '#F26A9D', 0.8);

    // Query audio tracks for scene 1
    const scene1Tracks = db.prepare(`
      SELECT * FROM audio_tracks
      WHERE project_id = ? AND scene_id = ?
    `).all(testProjectId, scene1Id) as any[];

    // Query audio tracks for scene 2
    const scene2Tracks = db.prepare(`
      SELECT * FROM audio_tracks
      WHERE project_id = ? AND scene_id = ?
    `).all(testProjectId, scene2Id) as any[];

    // Verify scene filtering works
    expect(scene1Tracks).toHaveLength(1);
    expect(scene1Tracks[0].description).toBe('Scene 1 audio');

    expect(scene2Tracks).toHaveLength(1);
    expect(scene2Tracks[0].description).toBe('Scene 2 audio');
  });

  it('should delete audio track from database', () => {
    // Add audio track (using NULL scene_id to avoid FK constraint)
    const audioTrackId = uuidv4();
    db.prepare(`
      INSERT INTO audio_tracks (
        id, project_id, scene_id, display_name, description, color, volume,
        created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(audioTrackId, testProjectId, 'Audio Delete', 'To be deleted', '#6AF2C5', 0.8);

    // Verify it exists
    const beforeDelete = db.prepare(`
      SELECT * FROM audio_tracks WHERE id = ?
    `).get(audioTrackId) as any;
    expect(beforeDelete).not.toBeNull();

    // Delete audio track
    db.prepare(`
      DELETE FROM audio_tracks WHERE id = ?
    `).run(audioTrackId);

    // Verify it's deleted
    const afterDelete = db.prepare(`
      SELECT * FROM audio_tracks WHERE id = ?
    `).get(audioTrackId);
    expect(afterDelete).toBeUndefined();
  });

  it('should load all audio tracks for a project', () => {
    // Add multiple audio tracks (using NULL scene_id to avoid FK constraint)
    const audioTrack1Id = uuidv4();
    const audioTrack2Id = uuidv4();
    const audioTrack3Id = uuidv4();

    db.prepare(`
      INSERT INTO audio_tracks (
        id, project_id, scene_id, display_name, description, color, volume,
        created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(audioTrack1Id, testProjectId, 'Audio 1', 'Ambient pad', '#6AF2C5', 0.8);

    db.prepare(`
      INSERT INTO audio_tracks (
        id, project_id, scene_id, display_name, description, color, volume,
        created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(audioTrack2Id, testProjectId, 'Audio 2', 'Drum loop', '#F26A9D', 0.6);

    db.prepare(`
      INSERT INTO audio_tracks (
        id, project_id, scene_id, display_name, description, color, volume,
        created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(audioTrack3Id, testProjectId, 'Audio 3', 'Bass texture', '#6A9DF2', 1.0);

    // Load all audio tracks for project
    const tracks = db.prepare(`
      SELECT * FROM audio_tracks
      WHERE project_id = ?
      ORDER BY created_at ASC
    `).all(testProjectId) as any[];

    // Verify all tracks were loaded
    expect(tracks).toHaveLength(3);
    expect(tracks.map((t: any) => t.description)).toEqual([
      'Ambient pad',
      'Drum loop',
      'Bass texture'
    ]);
  });

  it('should update audio track description', () => {
    // Add audio track (using NULL scene_id to avoid FK constraint)
    const audioTrackId = uuidv4();
    db.prepare(`
      INSERT INTO audio_tracks (
        id, project_id, scene_id, display_name, description, color, volume,
        created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(audioTrackId, testProjectId, 'Audio Update', 'Original description', '#6AF2C5', 0.8);

    // Update description
    db.prepare(`
      UPDATE audio_tracks
      SET description = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run('Updated description', audioTrackId);

    // Verify update
    const row = db.prepare(`
      SELECT * FROM audio_tracks WHERE id = ?
    `).get(audioTrackId) as any;

    expect(row.description).toBe('Updated description');
  });

  it('should handle audio tracks with no scene (legacy)', () => {
    // Add audio track without scene association
    const audioTrackId = uuidv4();
    db.prepare(`
      INSERT INTO audio_tracks (
        id, project_id, scene_id, display_name, description, color, volume,
        created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, datetime('now'), datetime('now'))
    `).run(audioTrackId, testProjectId, 'Audio Legacy', 'No scene audio', '#6AF2C5', 0.8);

    // Query should still work
    const row = db.prepare(`
      SELECT * FROM audio_tracks WHERE id = ?
    `).get(audioTrackId) as any;

    expect(row).not.toBeNull();
    expect(row.scene_id).toBeNull();
    expect(row.description).toBe('No scene audio');
  });
});