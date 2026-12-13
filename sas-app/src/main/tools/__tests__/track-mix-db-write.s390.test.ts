/**
 * @jest-environment node
 *
 * S-390 (design C "volume divergence"): dsl_track_volume / dsl_track_pan write the engine AND the DB row the next
 * open re-applies — before, an agent's level lived only in the engine and the panel's fader could snap back on
 * reload / reopen. Real in-memory SQLite; the row is found by engine id and ALWAYS scoped to the bound project
 * (engine ids repeat across projects).
 */
import Database from 'better-sqlite3';

const mockEngine = {
  getTrackList: jest.fn(),
  getSceneList: jest.fn(),
  setTrackVolume: jest.fn(),
  setTrackPan: jest.fn(),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));
let mockProjectId: string | null = 'p1';
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => (mockProjectId ? { id: mockProjectId, name: 'P', activeSceneId: 'scene-1' } : null),
  },
}));
let mockDb: Database.Database;

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { dsl_track_pan, dsl_track_volume } from '../track-operations';
import { persistTrackMix } from '../../services/track-mix-persistence';

function schema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE tracks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, engine_track_id TEXT, volume REAL DEFAULT 1.0, pan REAL DEFAULT 0.0, updated_at TEXT);
    CREATE TABLE sample_tracks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, engine_track_id TEXT, volume REAL DEFAULT 1.0, pan REAL DEFAULT 0.0, updated_at TEXT);
    INSERT INTO tracks (id, project_id, engine_track_id, volume, pan) VALUES ('db-bass', 'p1', 'eng-1', 0.75, 0), ('db-other', 'p2', 'eng-1', 0.75, 0);
    INSERT INTO sample_tracks (id, project_id, engine_track_id, volume, pan) VALUES ('st-1', 'p1', 'eng-s', 1.0, 0);
  `);
}

function row(table: 'tracks' | 'sample_tracks', id: string): { volume: number; pan: number } {
  return mockDb.prepare(`SELECT volume, pan FROM ${table} WHERE id = ?`).get(id) as { volume: number; pan: number };
}

beforeEach(() => {
  mockDb = new Database(':memory:');
  schema(mockDb);
  mockProjectId = 'p1';
  jest.clearAllMocks();
  mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [{ id: 'scene-1', name: 'scene-1' }] });
  mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: 'eng-1', name: 'Bass' }, { id: 'eng-s', name: 'Loop' }] });
  mockEngine.setTrackVolume.mockResolvedValue({ ok: true });
  mockEngine.setTrackPan.mockResolvedValue({ ok: true });
});
afterEach(() => {
  mockDb.close();
});

describe('dsl_track_volume / dsl_track_pan write the engine; the DB write is retired', () => {
  // Off a core project the row's write was the retired music DB's (D-672), whose write threw into "skipped": the engine
  // change stands and persisted is false. On a core project the tools are core-routed (the document keeps the mix).
  it('volume and pan: the engine takes it, persisted:false, no row changes', async () => {
    const r = await dsl_track_volume.handler({ trackId: 'eng-1', volume: 0.4 });
    expect(r.success).toBe(true);
    expect(mockEngine.setTrackVolume).toHaveBeenCalledWith('eng-1', expect.any(Number));
    expect(r.changes).toMatchObject({ volume: 0.4, persisted: false });
    expect(r.events).toEqual([expect.objectContaining({ type: 'track:volume-changed', payload: { trackId: 'eng-1', volume: 0.4 } })]);
    expect(row('tracks', 'db-bass').volume).toBe(0.75);
    expect((await dsl_track_pan.handler({ trackId: 'eng-1', pan: -0.5 })).changes).toMatchObject({ persisted: false });
  });

  it('the engine refusing writes nothing to the DB', async () => {
    mockEngine.setTrackVolume.mockResolvedValue({ ok: false, error: 'nope' });
    expect((await dsl_track_volume.handler({ trackId: 'eng-1', volume: 0.1 })).success).toBe(false);
    expect(row('tracks', 'db-bass').volume).toBe(0.75);
  });

  it('no row (or no DB) still succeeds on the engine and reports persisted:false', async () => {
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: 'eng-x', name: 'Bus' }] });
    expect((await dsl_track_volume.handler({ trackId: 'eng-x', volume: 0.2 })).changes).toMatchObject({ persisted: false });
    mockDb.close();
    mockDb = undefined as unknown as Database.Database;
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [{ id: 'eng-1', name: 'Bass' }] });
    const r = await dsl_track_volume.handler({ trackId: 'eng-1', volume: 0.2 });
    expect(r.success).toBe(true);
    expect(r.changes).toMatchObject({ persisted: false });
    mockDb = new Database(':memory:');
  });

  it('persistTrackMix: scoped UPDATE, tracks first then sample_tracks', () => {
    expect(persistTrackMix(mockDb, 'p1', 'eng-1', 'volume', 0.9)).toEqual({ changed: 1, table: 'tracks' });
    expect(persistTrackMix(mockDb, 'p1', 'eng-s', 'pan', 0.25)).toEqual({ changed: 1, table: 'sample_tracks' });
    expect(persistTrackMix(mockDb, 'p3', 'eng-1', 'volume', 0.1)).toEqual({ changed: 0, table: null });
    expect(row('tracks', 'db-other').volume).toBe(0.75);
  });
});
