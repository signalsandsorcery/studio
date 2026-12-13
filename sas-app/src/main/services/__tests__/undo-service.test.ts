/**
 * Unit tests for undo-service (DB/stack/cursor layer).
 *
 * Real in-memory SQLite + migration runner (per CLAUDE.md: never mock the
 * DB layer). project-binding is mocked; the engine applier is injected via
 * setUndoEngineApplier so no live engine is needed.
 *
 * Track-only tests seed tracks with scene_id = null (the column is nullable
 * and the FK allows NULL); scene tests seed their loop_section first.
 */

const mockGetCurrentProject = jest.fn<any>();
let testDb: any;

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { captureBefore, canUndo, canRedo, setUndoEngineApplier, type UndoEngineApplier } from '../undo-service';
import { applyV1Schema } from '../convert/__tests__/helpers/v1-schema/apply-v1-schema';

const resyncMock = jest.fn<any>();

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

describe('undo-service', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    testDb = await setupTestDb();
    seedProject(testDb, 'p1');
    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'Test Project' });
    resyncMock.mockResolvedValue(undefined);
    const applier: UndoEngineApplier = { resync: (...a: unknown[]) => resyncMock(...a) };
    setUndoEngineApplier(applier);
  });

  // -- MODIFY ops (midi.generate / track.clear) ------------------------------

  // -- DELETE ops (track.remove / scene.delete) ------------------------------

  // -- Cursor / canUndo / canRedo --------------------------------------------

  // -- Redo-tail truncation ---------------------------------------------------

  // -- Eviction ---------------------------------------------------------------

  // -- withUndo wrapper -------------------------------------------------------

  // -- abort ------------------------------------------------------------------

  // -- Project scoping --------------------------------------------------------

  // -- TTL prune --------------------------------------------------------------

  it('no project bound → capture returns null, queries empty', () => {
    mockGetCurrentProject.mockReturnValue(null);
    expect(captureBefore('midi.generate', { trackId: 't1' })).toBeNull();
    expect(canUndo()).toBe(false);
    expect(canRedo()).toBe(false);
  });
});
