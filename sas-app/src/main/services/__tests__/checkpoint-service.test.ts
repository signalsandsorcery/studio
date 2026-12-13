/**
 * Unit tests for checkpoint-service.
 *
 * Uses real in-memory SQLite + the migration runner (per CLAUDE.md
 * "prefer seed data over mocks; only mock external services or the
 * audio engine — never the DB layer").
 *
 * Engine + project binding are mocked.
 */

const mockGetCurrentProject = jest.fn<any>();
const mockGetTrackList = jest.fn<any>();
const mockSetTrackMute = jest.fn<any>();
const mockSetTrackSolo = jest.fn<any>();
const mockSetTrackPan = jest.fn<any>();

let testDb: any;

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      getTrackList: () => mockGetTrackList(),
      setTrackMute: (...args: unknown[]) => mockSetTrackMute(...args),
      setTrackSolo: (...args: unknown[]) => mockSetTrackSolo(...args),
      setTrackPan: (...args: unknown[]) => mockSetTrackPan(...args),
    }),
}));

import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { createCheckpoint, listCheckpoints } from '../checkpoint-service';
import { applyV1Schema } from '../convert/__tests__/helpers/v1-schema/apply-v1-schema';

async function setupTestDb(): Promise<Database.Database> {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  testDb = db;
  applyV1Schema(db);
  return db;
}

function seedProject(db: Database.Database, projectId: string): void {
  db.prepare(
    `INSERT INTO projects (id, name, tempo, time_signature_num, time_signature_den)
     VALUES (?, ?, ?, ?, ?)`
  ).run(projectId, 'Test Project', 120, 4, 4);
}

describe('checkpoint-service', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    testDb = await setupTestDb();
    seedProject(testDb, 'p1');
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'Test Project',
      activeSceneId: null,
      tempo: 120,
    });
    mockGetTrackList.mockResolvedValue({ ok: true, data: [] });
    mockSetTrackMute.mockResolvedValue({ ok: true });
    mockSetTrackSolo.mockResolvedValue({ ok: true });
    mockSetTrackPan.mockResolvedValue({ ok: true });
  });

  describe('createCheckpoint', () => {
    it('returns no_project error when nothing is bound', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const r = await createCheckpoint({ name: 'orphan', createdBy: 'cli' });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.code).toBe('no_project');
    });
  });

  describe('listCheckpoints', () => {
    it('returns empty when no project bound', () => {
      mockGetCurrentProject.mockReturnValue(null);
      expect(listCheckpoints()).toEqual([]);
    });
  });
});
