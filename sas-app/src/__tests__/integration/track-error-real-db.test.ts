/**
 * Track Error - Real Database Integration Test
 *
 * Tests with actual database to verify error_message flows correctly
 */

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

describe('Real Database: Track error_message flow', () => {
  const testDbPath = path.join(os.tmpdir(), `sas-test-${Date.now()}.db`);
  let db: Database.Database;

  beforeAll(() => {
    // Create a real test database with the actual schema
    db = new Database(testDbPath);

    // Create minimal schema needed for tracks
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        binding_status TEXT DEFAULT 'bound'
      );

      CREATE TABLE IF NOT EXISTS tracks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        display_name TEXT,
        scene_id TEXT,
        prompt TEXT,
        role TEXT,
        binding_status TEXT DEFAULT 'bound',
        error_message TEXT DEFAULT NULL,
        error_at TEXT DEFAULT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (project_id) REFERENCES projects(id)
      );
    `);

    // Insert test project
    db.prepare(`
      INSERT INTO projects (id, name, binding_status)
      VALUES ('test-project-id', 'Test Project', 'bound')
    `).run();
  });

  afterAll(() => {
    db?.close();
    if (fs.existsSync(testDbPath)) {
      fs.unlinkSync(testDbPath);
    }
  });

  it('should include error_message in SELECT * query', () => {
    const trackId = 'track-with-error';
    const errorMessage = 'MIDI generation incomplete - click Create to generate';
    const errorAt = new Date().toISOString();

    // Insert track with error (simulating what updateTrackError does)
    db.prepare(`
      INSERT INTO tracks (id, project_id, display_name, scene_id, error_message, error_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(trackId, 'test-project-id', 'sas_fyzu9f-123', 'scene-2efb5471', errorMessage, errorAt);

    // Query exactly like getProjectTracks does
    const tracks = db.prepare(`
      SELECT * FROM tracks WHERE project_id = ?
    `).all('test-project-id') as any[];

    expect(tracks).toHaveLength(1);

    const track = tracks[0];
    console.log('Raw DB track columns:', Object.keys(track));
    console.log('Raw DB track error_message:', track.error_message);
    console.log('Full track object:', JSON.stringify(track, null, 2));

    // Verify error_message is in the result
    expect(track.error_message).toBe(errorMessage);
    expect(track.error_at).toBe(errorAt);
  });

  it('should map error_message to errorMessage in track object (simulating getProjectTracks)', () => {
    // Query tracks
    const dbTracks = db.prepare(`
      SELECT * FROM tracks WHERE project_id = ?
    `).all('test-project-id') as any[];

    // Apply the exact same mapping as getProjectTracks (project-binding-service.ts lines 2493-2527)
    const mappedTracks = dbTracks.map((track: any) => ({
      id: track.id,
      projectId: track.project_id,
      displayName: track.display_name,
      sceneId: track.scene_id,
      prompt: track.prompt,
      role: track.role,
      bindingStatus: track.binding_status,
      // Migration 021: Error tracking
      errorMessage: track.error_message,
      errorAt: track.error_at,
      createdAt: track.created_at,
      updatedAt: track.updated_at
    }));

    expect(mappedTracks).toHaveLength(1);

    const mappedTrack = mappedTracks[0];
    console.log('Mapped track keys:', Object.keys(mappedTrack));
    console.log('Mapped track errorMessage:', mappedTrack.errorMessage);

    expect(mappedTrack.errorMessage).toBe('MIDI generation incomplete - click Create to generate');
    expect('errorMessage' in mappedTrack).toBe(true);
  });

  it('should flow errorMessage to ui.error in LoopTrack (simulating merge logic)', () => {
    // Get mapped track (simulating IPC response)
    const dbTracks = db.prepare(`SELECT * FROM tracks WHERE project_id = ?`).all('test-project-id') as any[];

    const ipcTrack = {
      id: dbTracks[0].id,
      displayName: dbTracks[0].display_name,
      sceneId: dbTracks[0].scene_id,
      errorMessage: dbTracks[0].error_message,
      muted: false,
      soloed: false,
      volume: 1.0,
      pan: 0,
    };

    // Simulate existing track in memory (no error)
    const existingTrack = {
      id: ipcTrack.id,
      name: ipcTrack.displayName,
      ui: {
        generating: false,
        error: null,  // No error in memory
        muted: false,
        soloed: false,
        volume: 1.0,
        pan: 0,
      },
    };

    // Apply the merge logic from loop-project-service.ts (lines 1312-1322)
    const mergedTrack = {
      ...existingTrack,
      ui: {
        ...existingTrack.ui,
        muted: ipcTrack.muted ?? existingTrack.ui?.muted ?? false,
        soloed: ipcTrack.soloed ?? existingTrack.ui?.soloed ?? false,
        volume: ipcTrack.volume ?? existingTrack.ui?.volume ?? 1.0,
        pan: ipcTrack.pan ?? existingTrack.ui?.pan ?? 0,
        // Migration 021: Sync error from DB
        error: existingTrack.ui?.error || ipcTrack.errorMessage || null,
      },
    };

    console.log('Merged track ui.error:', mergedTrack.ui.error);
    console.log('IPC track errorMessage:', ipcTrack.errorMessage);

    expect(mergedTrack.ui.error).toBe('MIDI generation incomplete - click Create to generate');
  });

  it('should verify TrackInput render condition', () => {
    const trackWithError = {
      ui: {
        error: 'MIDI generation incomplete - click Create to generate',
      },
    };

    // This is the exact condition from TrackInput.tsx line 343
    const shouldShowErrorIndicator = !!trackWithError.ui?.error;

    expect(shouldShowErrorIndicator).toBe(true);
  });
});

// S-246b (10-04): the "Production Database Check" that lived here opened the USER'S REAL database
// (~/Library/Application Support/signals-and-sorcery/sas-music-engine.db, read-only — which in WAL mode
// still creates -shm / -wal beside it) in every full jest run. Removed: no test reads the user's data.
// jest.real-data-guard.js now refuses any such open.
