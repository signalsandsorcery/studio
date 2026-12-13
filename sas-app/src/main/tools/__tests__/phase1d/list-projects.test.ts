/**
 * list_projects spec — TDD.
 *
 * A read-only tool that returns every known project: id, name, path,
 * and last-opened timestamp. Lets an agent answer "what projects do I
 * have?" and enables it to pick one to switch to via the existing
 * switch-project handler.
 *
 * S-591C: the legacy rows (projectBindingService.getAllProjects) are gone with the retired legacy DB (D-672).
 *
 * The tool is a thin wrapper that shapes the output for agent consumption
 * (semantic names over UUIDs, sorted by recency).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockBinding = {
  getCurrentProject: jest.fn<any>(),
};

jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockBinding,
}));

// P4a (S-871): the new-engine rows come from the library index through listCoreAwareProjects (the UI's merge); the
// real one opens <userData>/library.db, so it is replaced here (tests never touch real user data).
type Row = { id: string; name: string; boundProjectPath: string; updatedAt: string; fileExists: boolean };
const mockCoreRows: Row[] = [];
const mockListCoreAware = jest.fn((legacy: Row[]) =>
  [
    ...mockCoreRows.map((r) => ({ ...r, kind: 'core' as const, openable: true })),
    ...legacy.map((l) => ({ ...l, kind: 'legacy' as const, openable: false, refusal: 'legacy' })),
  ].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
);
jest.mock('../../../services/core-project-session', () => ({ listCoreAwareProjects: (l: Row[]) => mockListCoreAware(l) }));
let mockOpenCore: { id: string; path?: string } | null = null;
jest.mock('../../../services/core-project-state', () => ({ getCurrentCoreProject: () => mockOpenCore }));

import { list_projects } from '../../project-tools';

describe('list_projects', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCoreRows.length = 0;
    mockOpenCore = null;
  });

  // S-591C: the legacy rows came from the binding store's getAllProjects(), which is gone (the legacy music DB is
  // retired, D-672; index.ts retires it before any tool runs): the list is the new-engine packages only.
  const row = (id: string, name: string, updatedAt: string): Row => ({ id, name, boundProjectPath: `/m/${name}.sasproject`, updatedAt, fileExists: true });

  it('returns each project as { name, id, path, lastOpened }', async () => {
    mockCoreRows.push(row('core:/m/Lo-fi Night.sasproject', 'Lo-fi Night', '2026-04-10T12:00:00Z'), row('core:/m/Trap Banger.sasproject', 'Trap Banger', '2026-04-01T08:00:00Z'));

    const result = await list_projects.handler({});

    expect(result.success).toBe(true);
    const projects = result.changes?.projects as Array<Record<string, unknown>>;
    expect(projects).toHaveLength(2);
    expect(projects[0].name).toBe('Lo-fi Night');
    expect(projects[0].lastOpened).toBe('2026-04-10T12:00:00Z');
    expect(projects[0].id).toBe('core:/m/Lo-fi Night.sasproject');
    expect(projects[0].path).toBe('/m/Lo-fi Night.sasproject');
  });

  it('sorts by lastOpened descending (most recent first)', async () => {
    mockCoreRows.push(row('older', 'Older', '2026-01-01T00:00:00Z'), row('newest', 'Newest', '2026-04-14T00:00:00Z'), row('middle', 'Middle', '2026-03-01T00:00:00Z'));

    const result = await list_projects.handler({});
    const projects = result.changes?.projects as Array<{ name: string }>;
    expect(projects.map((p) => p.name)).toEqual(['Newest', 'Middle', 'Older']);
  });

  it('returns an empty list (not failure) when no projects exist', async () => {
    const result = await list_projects.handler({});
    expect(result.success).toBe(true);
    expect(result.changes?.projects).toEqual([]);
    expect(result.message).toMatch(/no project/i);
    expect(result.suggestion).toMatch(/create_project/);
  });

  it('returns a semantic count in the message', async () => {
    mockCoreRows.push(row('a', 'A', '2026-01-01'), row('b', 'B', '2026-01-02'));
    const result = await list_projects.handler({});
    expect(result.message).toContain('2');
  });

  it('S-591C: never asks the binding store for legacy rows, retired or not', async () => {
    mockCoreRows.push(row('core:/m/Song.sasproject', 'Song', '2026-11-20T10:00:00Z'));
    const result = await list_projects.handler({});
    expect(result.success).toBe(true);
    expect((result.changes?.projects as Array<Record<string, unknown>>).map((p) => p.name)).toEqual(['Song']);
    expect(mockListCoreAware).toHaveBeenCalledWith([]);
  });

  describe('P4a (S-871, D-499): new-engine projects', () => {
    const core: Row = { id: 'core:/m/Song.sasproject', name: 'Song', boundProjectPath: '/m/Song.sasproject', updatedAt: '2026-11-20T10:00:00Z', fileExists: true };

    it('lists the new-engine packages from the library index with kind and openable', async () => {
      mockCoreRows.push(core);
      const result = await list_projects.handler({});
      expect(result.success).toBe(true);
      const projects = result.changes?.projects as Array<Record<string, unknown>>;
      expect(projects.map((p) => p.name)).toEqual(['Song']);
      expect(projects[0]).toMatchObject({ id: 'core:/m/Song.sasproject', path: '/m/Song.sasproject', kind: 'core', openable: true, fileExists: true, active: false });
      expect(result.changes?.count).toBe(1);
    });

    it('flags the open new-engine project active', async () => {
      mockCoreRows.push(core);
      mockOpenCore = { id: core.id };
      const result = await list_projects.handler({});
      expect((result.changes?.projects as Array<Record<string, unknown>>)[0]).toMatchObject({ id: core.id, active: true });
    });

    it('with the legacy DB retired (the Rust-only app) the DB is never read and the packages are still listed', async () => {
      mockCoreRows.push(core);
      const result = await list_projects.handler({});
      expect(result.success).toBe(true);
      expect(mockBinding.getCurrentProject).not.toHaveBeenCalled();
      expect((result.changes?.projects as Array<Record<string, unknown>>).map((p) => p.id)).toEqual([core.id]);
    });
  });
});
