/**
 * Engine ID Migration Service Tests
 *
 * Tests for the migration service that populates engine_item_id columns
 * with the legacy engine's stable itemIDs.
 */

import { jest } from '@jest/globals';
import type { EngineClient } from '../../../audio-engine/engine-client';
import type Database from 'better-sqlite3';
import type { BridgeResult, SceneInfo, TrackInfo } from '../../../audio-engine/bridge-interface';

// Create typed mock functions
type GetSceneListFn = () => Promise<BridgeResult<SceneInfo[]>>;
type GetTrackListFn = () => Promise<BridgeResult<TrackInfo[]>>;

const mockGetSceneList = jest.fn<GetSceneListFn>();
const mockGetTrackList = jest.fn<GetTrackListFn>();

// Mock the EngineClient
const mockEngine = {
  getTrackList: mockGetTrackList,
  getSceneList: mockGetSceneList,
} as unknown as EngineClient;

// Mock the database
const mockDb = {
  prepare: jest.fn(),
} as unknown as Database.Database;

// Import after mocks
import {
  migrateEngineItemIds,
  updateTrackEngineItemId,
  updateSceneEngineItemId,
  getEngineItemId,
} from '../engine-id-migration-service';

describe('Engine ID Migration Service', () => {
  let mockGetFn: jest.Mock;
  let mockAllFn: jest.Mock;
  let mockRunFn: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    // Setup database mock functions
    mockGetFn = jest.fn();
    mockAllFn = jest.fn();
    mockRunFn = jest.fn();

    (mockDb.prepare as jest.Mock).mockReturnValue({
      get: mockGetFn,
      all: mockAllFn,
      run: mockRunFn,
    });
  });

  describe('migrateEngineItemIds', () => {
    it('should migrate scenes that match by name', async () => {
      // Engine returns scenes with stable itemIDs
      mockGetSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: '1025', name: 'Scene A', muted: false, solo: false, trackIds: [] },
          { id: '1026', name: 'Scene B', muted: false, solo: false, trackIds: [] },
        ],
      });

      // Engine returns empty track list
      mockGetTrackList.mockResolvedValue({
        ok: true,
        data: [],
      });

      // Database has scenes without engine_item_id
      mockAllFn
        .mockReturnValueOnce([
          // Scenes needing migration
          { id: 'uuid-1', name: 'Scene A', engine_folder_id: null, engine_item_id: null },
        ])
        .mockReturnValueOnce([]) // tracks
        .mockReturnValueOnce([]); // audio_tracks

      const result = await migrateEngineItemIds(mockEngine, mockDb, 'project-1');

      expect(result.scenesMatched).toBe(1);
      expect(result.scenesUnmatched).toBe(0);
      expect(mockRunFn).toHaveBeenCalledWith('1025', 'uuid-1');
    });

    it('should match scenes by database ID when used as name', async () => {
      // Engine returns scene with DB UUID as name
      mockGetSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: '1030', name: 'db-uuid-123', muted: false, solo: false, trackIds: [] },
        ],
      });

      mockGetTrackList.mockResolvedValue({
        ok: true,
        data: [],
      });

      // Database has scene where name doesn't match but ID matches engine name
      mockAllFn
        .mockReturnValueOnce([
          { id: 'db-uuid-123', name: 'Different Name', engine_folder_id: null, engine_item_id: null },
        ])
        .mockReturnValueOnce([])
        .mockReturnValueOnce([]);

      const result = await migrateEngineItemIds(mockEngine, mockDb, 'project-1');

      expect(result.scenesMatched).toBe(1);
      expect(mockRunFn).toHaveBeenCalledWith('1030', 'db-uuid-123');
    });

    it('should migrate tracks that match by display_name', async () => {
      mockGetSceneList.mockResolvedValue({
        ok: true,
        data: [],
      });

      // Engine returns tracks with stable itemIDs
      mockGetTrackList.mockResolvedValue({
        ok: true,
        data: [
          { id: '1045', name: 'sas_synth-track-1', index: 0, muted: false, solo: false, volume: 0, pan: 0 },
          { id: '1046', name: 'sas_synth-track-2', index: 1, muted: false, solo: false, volume: 0, pan: 0 },
        ],
      });

      // Database has tracks without engine_item_id
      mockAllFn
        .mockReturnValueOnce([]) // scenes
        .mockReturnValueOnce([
          { id: 'track-uuid-1', display_name: 'sas_synth-track-1', engine_track_id: null, engine_item_id: null },
        ])
        .mockReturnValueOnce([]); // audio_tracks

      const result = await migrateEngineItemIds(mockEngine, mockDb, 'project-1');

      expect(result.tracksMatched).toBe(1);
      expect(result.tracksUnmatched).toBe(0);
      expect(mockRunFn).toHaveBeenCalledWith('1045', 'track-uuid-1');
    });

    it('should match tracks by engine_track_id as track name', async () => {
      mockGetSceneList.mockResolvedValue({
        ok: true,
        data: [],
      });

      // Engine returns track
      mockGetTrackList.mockResolvedValue({
        ok: true,
        data: [
          { id: '1050', name: 'sas_special-track', index: 0, muted: false, solo: false, volume: 0, pan: 0 },
        ],
      });

      // Database has track where engine_track_id is the track name
      mockAllFn
        .mockReturnValueOnce([]) // scenes
        .mockReturnValueOnce([
          { id: 'track-uuid-2', display_name: 'Display Name', engine_track_id: 'sas_special-track', engine_item_id: null },
        ])
        .mockReturnValueOnce([]); // audio_tracks

      const result = await migrateEngineItemIds(mockEngine, mockDb, 'project-1');

      expect(result.tracksMatched).toBe(1);
      expect(mockRunFn).toHaveBeenCalledWith('1050', 'track-uuid-2');
    });

    it('should report unmatched items', async () => {
      mockGetSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: '1025', name: 'Different Scene', muted: false, solo: false, trackIds: [] },
        ],
      });

      mockGetTrackList.mockResolvedValue({
        ok: true,
        data: [],
      });

      // Database has scene that won't match any engine scene
      mockAllFn
        .mockReturnValueOnce([
          { id: 'uuid-orphan', name: 'Orphan Scene', engine_folder_id: null, engine_item_id: null },
        ])
        .mockReturnValueOnce([])
        .mockReturnValueOnce([]);

      const result = await migrateEngineItemIds(mockEngine, mockDb, 'project-1');

      expect(result.scenesUnmatched).toBe(1);
      expect(result.scenesMatched).toBe(0);
    });

    it('should handle engine errors gracefully', async () => {
      mockGetSceneList.mockResolvedValue({
        ok: false,
        error: 'Engine not connected',
      });

      mockGetTrackList.mockResolvedValue({
        ok: true,
        data: [],
      });

      mockAllFn.mockReturnValue([]);

      const result = await migrateEngineItemIds(mockEngine, mockDb, 'project-1');

      expect(result.errors).toContain('Failed to get scene list from engine');
    });

    it('should skip already migrated records', async () => {
      mockGetSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: '1025', name: 'Scene A', muted: false, solo: false, trackIds: [] },
        ],
      });

      mockGetTrackList.mockResolvedValue({
        ok: true,
        data: [],
      });

      // Database returns empty because we query WHERE engine_item_id IS NULL
      mockAllFn.mockReturnValue([]);

      const result = await migrateEngineItemIds(mockEngine, mockDb, 'project-1');

      expect(result.scenesMatched).toBe(0);
      expect(result.scenesUnmatched).toBe(0);
      // No updates should have been run
      expect(mockRunFn).not.toHaveBeenCalled();
    });
  });

  describe('updateTrackEngineItemId', () => {
    it('should update track engine_item_id', () => {
      updateTrackEngineItemId(mockDb, 'track-uuid', '1045', 'tracks');

      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('UPDATE tracks'));
      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('engine_item_id'));
      expect(mockRunFn).toHaveBeenCalledWith('1045', 'track-uuid');
    });

    it('should update sample_tracks using engine_track_id column', () => {
      updateTrackEngineItemId(mockDb, 'sample-uuid', '1050', 'sample_tracks');

      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('UPDATE sample_tracks'));
      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('engine_track_id'));
      expect(mockRunFn).toHaveBeenCalledWith('1050', 'sample-uuid');
    });
  });

  describe('updateSceneEngineItemId', () => {
    it('should update scene engine_item_id', () => {
      updateSceneEngineItemId(mockDb, 'scene-uuid', '1025');

      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('UPDATE loop_sections'));
      expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('engine_item_id'));
      expect(mockRunFn).toHaveBeenCalledWith('1025', 'scene-uuid');
    });
  });

  describe('getEngineItemId', () => {
    it('should return engine_item_id for tracks', () => {
      mockGetFn.mockReturnValue({ engine_item_id: '1045' });

      const result = getEngineItemId(mockDb, 'track-uuid', 'tracks');

      expect(result).toBe('1045');
    });

    it('should return engine_track_id for sample_tracks', () => {
      mockGetFn.mockReturnValue({ engine_track_id: '1050' });

      const result = getEngineItemId(mockDb, 'sample-uuid', 'sample_tracks');

      expect(result).toBe('1050');
    });

    it('should return null if not found', () => {
      mockGetFn.mockReturnValue(undefined);

      const result = getEngineItemId(mockDb, 'nonexistent', 'tracks');

      expect(result).toBeNull();
    });

    it('should return null if engine_item_id is null', () => {
      mockGetFn.mockReturnValue({ engine_item_id: null });

      const result = getEngineItemId(mockDb, 'track-uuid', 'tracks');

      expect(result).toBeNull();
    });
  });
});
