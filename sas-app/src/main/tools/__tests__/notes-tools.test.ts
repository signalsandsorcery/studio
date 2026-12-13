/**
 * Tests for notes-tools — sas_project_notes_read / sas_project_notes_write.
 *
 * Strategy: real in-memory better-sqlite3 with the project_notes table
 * (per CLAUDE.md "Prefer seed data over mocks" rule for the DB layer).
 * Mock projectBindingService so we don't pull in the full app boot.
 */

import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockGetCurrentProject = jest.fn<any>();
let testDb: Database.Database;

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

import { sas_project_notes_read, sas_project_notes_write, notesTools } from '../notes-tools';

const PROJECT = { id: 'p1', name: 'Test Project', activeSceneId: null, tempo: 120 };

beforeEach(() => {
  jest.clearAllMocks();
  mockGetCurrentProject.mockReturnValue(PROJECT);

  testDb = new Database(':memory:');
  // Minimal projects table (FK target). project_notes table per Migration 065.
  testDb.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    INSERT INTO projects (id, name) VALUES ('p1', 'Test Project');
    CREATE TABLE project_notes (
      project_id TEXT PRIMARY KEY,
      body TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );
  `);
});

describe('notesTools', () => {
  it('exports both read + write tools', () => {
    expect(notesTools).toHaveLength(2);
    expect(notesTools.map((t) => t.name).sort()).toEqual([
      'sas_project_notes_read',
      'sas_project_notes_write',
    ]);
  });
});

describe('sas_project_notes_read', () => {
  it('the legacy route (no core project) reads nothing: the retired music DB refuses (core: core-app-data-handlers)', async () => {
    await expect(sas_project_notes_read.handler({})).rejects.toThrow('sas_project_notes: read');
  });

  it('returns prereq chain when no project bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const r = await sas_project_notes_read.handler({});
    expect(r.success).toBe(false);
    expect(r.remediation?.prerequisiteChain).toBeDefined();
  });
});

describe('sas_project_notes_write', () => {

  it('the legacy route (no core project) writes nothing: the retired music DB refuses', async () => {
    await expect(sas_project_notes_write.handler({ body: 'first entry' })).rejects.toThrow('sas_project_notes: write');
  });

  it('rejects invalid mode', async () => {
    const r = await sas_project_notes_write.handler({ body: 'x', mode: 'overwrite' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('invalid_mode');
  });

  it('rejects non-string body', async () => {
    const r = await sas_project_notes_write.handler({ body: 42 });
    expect(r.success).toBe(false);
    expect(r.error).toBe('invalid_body');
  });

  it('returns prereq chain when no project bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const r = await sas_project_notes_write.handler({ body: 'x' });
    expect(r.success).toBe(false);
    expect(r.remediation?.prerequisiteChain).toBeDefined();
  });
});
