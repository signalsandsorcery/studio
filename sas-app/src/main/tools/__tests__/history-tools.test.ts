/**
 * Unit tests for history-tools.
 *
 * Mocks checkpoint-service. Covers: checkpoint, undo, list, prune, delete.
 */

const mockCreateCheckpoint = jest.fn<any>();
const mockRestoreCheckpoint = jest.fn<any>();
const mockListCheckpoints = jest.fn<any>();
const mockPruneExpired = jest.fn<any>();
const mockDeleteCheckpoint = jest.fn<any>();
const mockGetCurrentProject = jest.fn<any>();

jest.mock('../../services/checkpoint-service', () => ({
  createCheckpoint: (...args: unknown[]) => mockCreateCheckpoint(...args),
  restoreCheckpoint: (...args: unknown[]) => mockRestoreCheckpoint(...args),
  listCheckpoints: (...args: unknown[]) => mockListCheckpoints(...args),
  pruneExpired: (...args: unknown[]) => mockPruneExpired(...args),
  deleteCheckpoint: (...args: unknown[]) => mockDeleteCheckpoint(...args),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      getSceneList: () => Promise.resolve({ ok: true, data: [] }),
      getTrackList: () => Promise.resolve({ ok: true, data: [] }),
    }),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  sas_history_checkpoint,
  sas_history_undo,
  sas_history_list,
  sas_history_prune,
  sas_history_delete,
} from '../history-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockGetCurrentProject.mockReturnValue({
    id: 'p1',
    name: 'T',
    activeSceneId: null,
    tempo: 120,
  });
  mockListCheckpoints.mockReturnValue([]);
});

describe('sas_history_checkpoint', () => {
  it('creates a named checkpoint', async () => {
    mockCreateCheckpoint.mockResolvedValue({
      ok: true,
      checkpoint: {
        id: 'c1',
        name: 'pre-mix',
        project_id: 'p1',
        created_at: '2026-05-04T00:00:00Z',
        created_by: 'cli',
        expires_at: '2026-05-05T00:00:00Z',
      },
    });
    const r = await sas_history_checkpoint.handler({ name: 'pre-mix' });
    expect(r.success).toBe(true);
    expect(mockCreateCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'pre-mix', createdBy: 'cli' })
    );
    expect((r.changes as any).checkpoint.name).toBe('pre-mix');
  });

  it('forwards notes', async () => {
    mockCreateCheckpoint.mockResolvedValue({
      ok: true,
      checkpoint: { name: 'x', id: 'c', project_id: 'p1', created_at: '', created_by: 'cli', expires_at: '' },
    });
    await sas_history_checkpoint.handler({ name: 'x', notes: 'before refactor' });
    expect(mockCreateCheckpoint).toHaveBeenCalledWith(
      expect.objectContaining({ notes: 'before refactor' })
    );
  });

  it('errors on missing name', async () => {
    const r = await sas_history_checkpoint.handler({});
    expect(r.success).toBe(false);
    expect(r.error).toBe('missing_required_fields');
  });

  it('reports name_collision with helpful suggestion', async () => {
    mockCreateCheckpoint.mockResolvedValue({
      ok: false,
      error: 'duplicate',
      code: 'name_collision',
    });
    mockListCheckpoints.mockReturnValue([
      { name: 'existing-1' },
      { name: 'existing-2' },
    ]);
    const r = await sas_history_checkpoint.handler({ name: 'existing-1' });
    expect(r.success).toBe(false);
    expect(r.suggestion).toContain('existing-1');
  });

  it('returns prereq chain when no project bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const r = await sas_history_checkpoint.handler({ name: 'x' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('No project bound');
  });
});

describe('sas_history_undo', () => {
  it('restores a checkpoint by name', async () => {
    mockRestoreCheckpoint.mockResolvedValue({
      ok: true,
      checkpoint: { id: 'c1', name: 'pre-mix', created_at: '2026-05-04T00:00:00Z' },
    });
    const r = await sas_history_undo.handler({ name: 'pre-mix' });
    expect(r.success).toBe(true);
    expect((r.changes as any).restored.name).toBe('pre-mix');
  });

  it('reports not_found with helpful list of available names', async () => {
    mockRestoreCheckpoint.mockResolvedValue({ ok: false, error: 'nope', code: 'not_found' });
    mockListCheckpoints.mockReturnValue([
      { name: 'real-1' },
      { name: 'real-2' },
    ]);
    const r = await sas_history_undo.handler({ name: 'ghost' });
    expect(r.success).toBe(false);
    expect(r.suggestion).toContain('real-1');
  });

  it('errors on missing name', async () => {
    const r = await sas_history_undo.handler({});
    expect(r.success).toBe(false);
  });
});

describe('sas_history_list', () => {
  it('returns the checkpoint list', async () => {
    mockListCheckpoints.mockReturnValue([
      { id: 'c1', name: 'one' },
      { id: 'c2', name: 'two' },
    ]);
    const r = await sas_history_list.handler({});
    expect(r.success).toBe(true);
    expect((r.changes as any).history).toHaveLength(2);
  });

  it('honors limit', async () => {
    await sas_history_list.handler({ limit: 5 });
    expect(mockListCheckpoints).toHaveBeenCalledWith({ limit: 5 });
  });
});

describe('sas_history_prune', () => {
  it('returns the count of removed checkpoints', async () => {
    mockPruneExpired.mockReturnValue({ removed: 3 });
    const r = await sas_history_prune.handler({});
    expect(r.success).toBe(true);
    expect((r.changes as any).removed).toBe(3);
  });
});

describe('sas_history_delete', () => {
  it('reports successful deletion', async () => {
    mockDeleteCheckpoint.mockReturnValue({ removed: true });
    const r = await sas_history_delete.handler({ name: 'pre-mix' });
    expect(r.success).toBe(true);
    expect((r.changes as any).removed).toBe(true);
  });

  it('reports gracefully when checkpoint not found', async () => {
    mockDeleteCheckpoint.mockReturnValue({ removed: false });
    const r = await sas_history_delete.handler({ name: 'ghost' });
    expect(r.success).toBe(true);
    expect((r.changes as any).removed).toBe(false);
    expect(r.message).toContain('No checkpoint');
  });

  it('errors on missing name', async () => {
    const r = await sas_history_delete.handler({});
    expect(r.success).toBe(false);
  });
});
