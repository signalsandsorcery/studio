/**
 * Track Preset Repository Tests
 * Tests for CRUD operations on track preset state in the database
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import Database from 'better-sqlite3';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { TrackPresetRepository } from '../track-preset-repository';
import type { TrackPresetState } from '../../../types/preset-selection';

// Host temp dir, not literal '/tmp' (C:\tmp may not exist on Windows).
// 'mock' prefix so the hoisted jest.mock factory may reference it.
const mockTestDbDir = path.join(os.tmpdir(), 'sas-test-db');

// Mock electron app
jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockTestDbDir),
    on: jest.fn()
  }
}));

describe('TrackPresetRepository', () => {
  let db: any;
  let repo: TrackPresetRepository;
  const testDbPath = path.join(mockTestDbDir, 'test-preset-repository.db');

  beforeEach(() => {
    // Ensure test directory exists
    const dir = path.dirname(testDbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    // Create fresh database for each test
    if (fs.existsSync(testDbPath)) {
      fs.unlinkSync(testDbPath);
    }

    db = new Database(testDbPath);

    // Initialize minimal schema for testing
    db.exec(`
      CREATE TABLE IF NOT EXISTS tracks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project_id TEXT,
        preset_state TEXT,
        updated_at INTEGER,
        created_at INTEGER
      );
    `);

    repo = new TrackPresetRepository(db);
  });

  afterEach(() => {
    if (db) {
      db.close();
    }
    // Clean up test database
    if (fs.existsSync(testDbPath)) {
      fs.unlinkSync(testDbPath);
    }
  });

  describe('getPresetState', () => {
    it('should return null for non-existent track', async () => {
      const result = await repo.getPresetState('non-existent-track-id');
      expect(result).toBeNull();
    });

    it('should return null for track with no preset state', async () => {
      // Insert track without preset_state
      db.prepare('INSERT INTO tracks (id, name, created_at) VALUES (?, ?, ?)').run(
        'test-track-1',
        'Test Track',
        Date.now()
      );

      const result = await repo.getPresetState('test-track-1');
      expect(result).toBeNull();
    });

    it('should return preset state for track with valid state', async () => {
      const trackId = 'test-track-2';
      const state: TrackPresetState = {
        synth: {
          category: 'Basses',
          preset_name: 'Behemoth',
          rfxchain_path: 'Synths/SurgeXT-v1_3_4/Basses/Behemoth.RfxChain',
          tags: ['heavy', 'dark', 'aggressive'],
          selected_by: 'llm',
          timestamp: Date.now()
        },
        eq: null,
        distortion: null,
        delay: null,
        reverb: null,
        compression: null,
        last_prompt: 'dark bass',
        prompt_history: ['dark bass'],
        version: 1,
        updated_at: Date.now()
      };

      // Insert track with preset_state
      db.prepare('INSERT INTO tracks (id, name, preset_state, created_at) VALUES (?, ?, ?, ?)').run(
        trackId,
        'Test Track',
        JSON.stringify(state),
        Date.now()
      );

      const result = await repo.getPresetState(trackId);
      expect(result).not.toBeNull();
      expect(result?.synth.preset_name).toBe('Behemoth');
      expect(result?.synth.category).toBe('Basses');
      expect(result?.synth.tags).toContain('heavy');
      expect(result?.version).toBe(1);
    });

    it('should return null for track with invalid JSON', async () => {
      const trackId = 'test-track-3';

      // Insert track with invalid JSON
      db.prepare('INSERT INTO tracks (id, name, preset_state, created_at) VALUES (?, ?, ?, ?)').run(
        trackId,
        'Test Track',
        'invalid-json-{',
        Date.now()
      );

      const result = await repo.getPresetState(trackId);
      expect(result).toBeNull();
    });
  });

  describe('savePresetState', () => {
    it('should save preset state to existing track', async () => {
      const trackId = 'test-track-4';

      // Insert track first
      db.prepare('INSERT INTO tracks (id, name, created_at) VALUES (?, ?, ?)').run(
        trackId,
        'Test Track',
        Date.now()
      );

      const state: TrackPresetState = {
        synth: {
          category: 'Basses',
          preset_name: 'Behemoth',
          rfxchain_path: 'Synths/SurgeXT-v1_3_4/Basses/Behemoth.RfxChain',
          tags: ['heavy', 'dark'],
          selected_by: 'llm',
          timestamp: Date.now()
        },
        eq: null,
        distortion: null,
        delay: null,
        reverb: null,
        compression: null,
        last_prompt: 'dark bass',
        prompt_history: ['dark bass'],
        version: 1,
        updated_at: Date.now()
      };

      await repo.savePresetState(trackId, state);

      // Verify saved
      const retrieved = await repo.getPresetState(trackId);
      expect(retrieved).not.toBeNull();
      expect(retrieved?.synth.preset_name).toBe('Behemoth');
      expect(retrieved?.version).toBe(1);
    });

    it('should update existing preset state', async () => {
      const trackId = 'test-track-5';

      // Insert track with initial state
      const initialState: TrackPresetState = {
        synth: {
          category: 'Basses',
          preset_name: 'Behemoth',
          rfxchain_path: 'Synths/SurgeXT-v1_3_4/Basses/Behemoth.RfxChain',
          tags: ['heavy', 'dark'],
          selected_by: 'llm',
          timestamp: Date.now()
        },
        eq: null,
        distortion: null,
        delay: null,
        reverb: null,
        compression: null,
        last_prompt: 'dark bass',
        prompt_history: ['dark bass'],
        version: 1,
        updated_at: Date.now()
      };

      db.prepare('INSERT INTO tracks (id, name, preset_state, created_at) VALUES (?, ?, ?, ?)').run(
        trackId,
        'Test Track',
        JSON.stringify(initialState),
        Date.now()
      );

      // Update with new state
      const updatedState: TrackPresetState = {
        ...initialState,
        reverb: {
          category: 'Reverb',
          preset_name: 'large_hall',
          rfxchain_path: 'FX/Cockos/Reverb/large_hall.RfxChain',
          tags: ['spacious', 'wet'],
          selected_by: 'llm',
          timestamp: Date.now()
        },
        last_prompt: 'add reverb',
        prompt_history: ['dark bass', 'add reverb'],
        version: 2,
        updated_at: Date.now()
      };

      await repo.savePresetState(trackId, updatedState);

      // Verify updated
      const retrieved = await repo.getPresetState(trackId);
      expect(retrieved).not.toBeNull();
      expect(retrieved?.reverb).not.toBeNull();
      expect(retrieved?.reverb?.preset_name).toBe('large_hall');
      expect(retrieved?.version).toBe(2);
      expect(retrieved?.prompt_history).toHaveLength(2);
    });
  });

  describe('clearPresetState', () => {
    it('should clear preset state for a track', async () => {
      const trackId = 'test-track-6';

      // Insert track with preset state
      const state: TrackPresetState = {
        synth: {
          category: 'Basses',
          preset_name: 'Behemoth',
          rfxchain_path: 'Synths/SurgeXT-v1_3_4/Basses/Behemoth.RfxChain',
          tags: ['heavy'],
          selected_by: 'llm',
          timestamp: Date.now()
        },
        eq: null,
        distortion: null,
        delay: null,
        reverb: null,
        compression: null,
        last_prompt: 'dark bass',
        prompt_history: ['dark bass'],
        version: 1,
        updated_at: Date.now()
      };

      db.prepare('INSERT INTO tracks (id, name, preset_state, created_at) VALUES (?, ?, ?, ?)').run(
        trackId,
        'Test Track',
        JSON.stringify(state),
        Date.now()
      );

      // Verify exists
      let retrieved = await repo.getPresetState(trackId);
      expect(retrieved).not.toBeNull();

      // Clear
      await repo.clearPresetState(trackId);

      // Verify cleared
      retrieved = await repo.getPresetState(trackId);
      expect(retrieved).toBeNull();
    });
  });

  describe('getAllTracksWithPresetState', () => {
    it('should return empty array when no tracks have preset state', async () => {
      // Insert tracks without preset_state
      db.prepare('INSERT INTO tracks (id, name, created_at) VALUES (?, ?, ?)').run(
        'track-1',
        'Track 1',
        Date.now()
      );
      db.prepare('INSERT INTO tracks (id, name, created_at) VALUES (?, ?, ?)').run(
        'track-2',
        'Track 2',
        Date.now()
      );

      const result = await repo.getAllTracksWithPresetState('proj-1');
      expect(result).toHaveLength(0);
    });

    it('should return all tracks with preset state', async () => {
      const state1: TrackPresetState = {
        synth: {
          category: 'Basses',
          preset_name: 'Behemoth',
          rfxchain_path: 'Synths/SurgeXT-v1_3_4/Basses/Behemoth.RfxChain',
          tags: ['heavy'],
          selected_by: 'llm',
          timestamp: Date.now()
        },
        eq: null,
        distortion: null,
        delay: null,
        reverb: null,
        compression: null,
        last_prompt: 'dark bass',
        prompt_history: ['dark bass'],
        version: 1,
        updated_at: Date.now()
      };

      const state2: TrackPresetState = {
        synth: {
          category: 'Synths',
          preset_name: 'Pluck Lead',
          rfxchain_path: 'Synths/SurgeXT-v1_3_4/Synths/PluckLead.RfxChain',
          tags: ['bright'],
          selected_by: 'llm',
          timestamp: Date.now()
        },
        eq: null,
        distortion: null,
        delay: null,
        reverb: null,
        compression: null,
        last_prompt: 'pluck lead',
        prompt_history: ['pluck lead'],
        version: 1,
        updated_at: Date.now()
      };

      // Insert tracks with preset state
      db.prepare('INSERT INTO tracks (id, name, project_id, preset_state, created_at) VALUES (?, ?, ?, ?, ?)').run(
        'track-1',
        'Track 1',
        'proj-1',
        JSON.stringify(state1),
        Date.now()
      );
      db.prepare('INSERT INTO tracks (id, name, project_id, preset_state, created_at) VALUES (?, ?, ?, ?, ?)').run(
        'track-2',
        'Track 2',
        'proj-1',
        JSON.stringify(state2),
        Date.now()
      );
      // Insert track without preset state
      db.prepare('INSERT INTO tracks (id, name, project_id, created_at) VALUES (?, ?, ?, ?)').run(
        'track-3',
        'Track 3',
        'proj-1',
        Date.now()
      );

      const result = await repo.getAllTracksWithPresetState('proj-1');
      expect(result).toHaveLength(2);
      expect(result[0].preset_state.synth.category).toBe('Basses');
      expect(result[1].preset_state.synth.category).toBe('Synths');
    });

    it('should skip tracks with invalid JSON', async () => {
      const state1: TrackPresetState = {
        synth: {
          category: 'Basses',
          preset_name: 'Behemoth',
          rfxchain_path: 'Synths/SurgeXT-v1_3_4/Basses/Behemoth.RfxChain',
          tags: ['heavy'],
          selected_by: 'llm',
          timestamp: Date.now()
        },
        eq: null,
        distortion: null,
        delay: null,
        reverb: null,
        compression: null,
        last_prompt: 'dark bass',
        prompt_history: ['dark bass'],
        version: 1,
        updated_at: Date.now()
      };

      // Insert one valid and one invalid
      db.prepare('INSERT INTO tracks (id, name, project_id, preset_state, created_at) VALUES (?, ?, ?, ?, ?)').run(
        'track-1',
        'Track 1',
        'proj-1',
        JSON.stringify(state1),
        Date.now()
      );
      db.prepare('INSERT INTO tracks (id, name, project_id, preset_state, created_at) VALUES (?, ?, ?, ?, ?)').run(
        'track-2',
        'Track 2',
        'proj-1',
        'invalid-json',
        Date.now()
      );

      const result = await repo.getAllTracksWithPresetState('proj-1');
      expect(result).toHaveLength(1);
      expect(result[0].track_id).toBe('track-1');
    });

    it('scopes results to the given project (no cross-project leakage)', async () => {
      const mkState = (category: string): TrackPresetState => ({
        synth: {
          category,
          preset_name: 'X',
          rfxchain_path: `Synths/${category}/X.RfxChain`,
          tags: [],
          selected_by: 'llm',
          timestamp: Date.now(),
        },
        eq: null,
        distortion: null,
        delay: null,
        reverb: null,
        compression: null,
        last_prompt: 'x',
        prompt_history: ['x'],
        version: 1,
        updated_at: Date.now(),
      });

      db.prepare('INSERT INTO tracks (id, name, project_id, preset_state, created_at) VALUES (?, ?, ?, ?, ?)').run(
        'track-a', 'A', 'proj-1', JSON.stringify(mkState('Basses')), Date.now()
      );
      db.prepare('INSERT INTO tracks (id, name, project_id, preset_state, created_at) VALUES (?, ?, ?, ?, ?)').run(
        'track-b', 'B', 'proj-2', JSON.stringify(mkState('Synths')), Date.now()
      );

      const result = await repo.getAllTracksWithPresetState('proj-1');
      expect(result).toHaveLength(1);
      expect(result[0].track_id).toBe('track-a');
    });
  });

  describe('hasPresetState', () => {
    it('should return false for track without preset state', async () => {
      db.prepare('INSERT INTO tracks (id, name, created_at) VALUES (?, ?, ?)').run(
        'track-1',
        'Track 1',
        Date.now()
      );

      const result = await repo.hasPresetState('track-1');
      expect(result).toBe(false);
    });

    it('should return true for track with preset state', async () => {
      const state: TrackPresetState = {
        synth: {
          category: 'Basses',
          preset_name: 'Behemoth',
          rfxchain_path: 'Synths/SurgeXT-v1_3_4/Basses/Behemoth.RfxChain',
          tags: ['heavy'],
          selected_by: 'llm',
          timestamp: Date.now()
        },
        eq: null,
        distortion: null,
        delay: null,
        reverb: null,
        compression: null,
        last_prompt: 'dark bass',
        prompt_history: ['dark bass'],
        version: 1,
        updated_at: Date.now()
      };

      db.prepare('INSERT INTO tracks (id, name, preset_state, created_at) VALUES (?, ?, ?, ?)').run(
        'track-1',
        'Track 1',
        JSON.stringify(state),
        Date.now()
      );

      const result = await repo.hasPresetState('track-1');
      expect(result).toBe(true);
    });

    it('should return false for non-existent track', async () => {
      const result = await repo.hasPresetState('non-existent');
      expect(result).toBe(false);
    });
  });
});
