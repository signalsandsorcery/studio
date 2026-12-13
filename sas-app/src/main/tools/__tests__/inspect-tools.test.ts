/**
 * Unit tests for inspect-tools (sas_inspect_*).
 *
 * Mocks engine + project binding + checkpoint-service. Tests:
 *   - sas_inspect_project respects the include filter
 *   - sas_inspect_scene resolves selector + returns track roster
 *   - sas_inspect_track returns surface state
 *   - sas_inspect_history returns checkpoint list
 *   - all tools return prereq chain when no project bound
 */

const mockGetCurrentProject = jest.fn<any>();
const mockListCheckpoints = jest.fn<any>();
const mockGetSceneInfo = jest.fn<any>();
const mockGetSceneList = jest.fn<any>();
const mockGetTrackList = jest.fn<any>();
const mockGetTrackInfo = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../services/checkpoint-service', () => ({
  listCheckpoints: (...args: unknown[]) => mockListCheckpoints(...args),
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      getSceneList: () => mockGetSceneList(),
      getSceneInfo: (id: string) => mockGetSceneInfo(id),
      getTrackList: () => mockGetTrackList(),
      getTrackInfo: (id: string) => mockGetTrackInfo(id),
    }),
}));

// SQL-dispatching DB mock. Each test sets `dbResponses` to a list of
// { sqlIncludes, rows, get? } so prepare(sql).all()/get() returns the
// matching fixture. Defaults to the legacy musical-context shape so the
// pre-existing inspect_scene tests keep working without per-test setup.
const dbResponses: Array<{ sqlIncludes: string; all?: unknown[]; get?: unknown }> = [];

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';
import {
  sas_inspect_project,
  sas_inspect_project_summary,
  sas_inspect_scene,
  sas_inspect_track,
  sas_inspect_history,
} from '../inspect-tools';

beforeEach(() => {
  jest.clearAllMocks();
  dbResponses.length = 0;
  mockGetCurrentProject.mockReturnValue({
    id: 'p1',
    name: 'Test Project',
    activeSceneId: 's1',
    tempo: 120,
  });
  mockListCheckpoints.mockReturnValue([]);
  mockGetSceneList.mockResolvedValue({
    ok: true,
    data: [{ id: 's1', name: 'Verse', muted: false, solo: false, trackIds: ['t1'] }],
  });
  mockGetSceneInfo.mockResolvedValue({
    ok: true,
    data: { id: 's1', name: 'Verse', muted: false, solo: false, trackIds: ['t1'] },
  });
  mockGetTrackList.mockResolvedValue({
    ok: true,
    data: [
      { id: 't1', name: 'Bass', index: 0, muted: false, solo: false, volume: 0.5, pan: 0 },
      { id: 't2', name: 'Drums', index: 1, muted: true, solo: false, volume: 0.5, pan: 0 },
    ],
  });
  mockGetTrackInfo.mockResolvedValue({
    ok: true,
    data: { id: 't1', name: 'Bass', index: 0, muted: false, solo: false, volume: 0.5, pan: 0 },
  });
});

describe('sas_inspect_project', () => {
  it('returns project + scenes + tracks by default', async () => {
    const r = await sas_inspect_project.handler({});
    expect(r.success).toBe(true);
    const c = r.changes as any;
    expect(c.project.id).toBe('p1');
    expect(c.scenes).toHaveLength(1);
    expect(c.tracks).toHaveLength(2);
    expect(c.musical_context).toBeDefined();
    expect(c.history).toEqual([]);
  });

  it('respects include filter', async () => {
    const r = await sas_inspect_project.handler({ include: ['scenes'] });
    const c = r.changes as any;
    expect(c.scenes).toBeDefined();
    expect(c.tracks).toBeUndefined();
    expect(c.musical_context).toBeUndefined();
    expect(c.history).toBeUndefined();
  });

  it('returns prereq chain when no project bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const r = await sas_inspect_project.handler({});
    expect(r.success).toBe(false);
    expect(r.error).toBe('No project bound');
    expect(r.remediation?.prerequisiteChain).toBeDefined();
  });
});

describe('sas_inspect_scene', () => {
  it('returns scene + tracks for active scene by default', async () => {
    const r = await sas_inspect_scene.handler({});
    expect(r.success).toBe(true);
    const c = r.changes as any;
    expect(c.scene.id).toBe('s1');
    expect(c.scene.name).toBe('Verse');
    expect(c.tracks).toHaveLength(1); // Only t1 is in s1's trackIds
    expect(c.tracks[0].name).toBe('Bass');
  });

  it('resolves explicit sceneId', async () => {
    const r = await sas_inspect_scene.handler({ sceneId: 'Verse' });
    expect(r.success).toBe(true);
  });

  it('returns prereq chain when no project bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const r = await sas_inspect_scene.handler({});
    expect(r.success).toBe(false);
    expect(r.error).toBe('No project bound');
  });
});

describe('sas_inspect_track', () => {
  it('returns track surface state', async () => {
    const r = await sas_inspect_track.handler({ trackId: 't1' });
    expect(r.success).toBe(true);
    const c = r.changes as any;
    expect(c.track.id).toBe('t1');
    expect(c.track.name).toBe('Bass');
    expect(c.track.muted).toBe(false);
    expect(c.plugins).toEqual([]);
    expect(c.clips).toEqual([]);
  });

  it('resolves track by name', async () => {
    const r = await sas_inspect_track.handler({ trackId: 'Bass' });
    expect(r.success).toBe(true);
  });

  it('returns track-not-found error for unknown name', async () => {
    const r = await sas_inspect_track.handler({ trackId: 'Ghost' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('Track not found');
  });
});

describe('sas_inspect_history', () => {
  it('returns checkpoint list', async () => {
    mockListCheckpoints.mockReturnValue([
      { id: 'c1', name: 'pre-apply-1', project_id: 'p1', created_at: '2026-05-04T00:00:00Z' },
    ]);
    const r = await sas_inspect_history.handler({});
    expect(r.success).toBe(true);
    const c = r.changes as any;
    expect(c.history).toHaveLength(1);
    expect(c.history[0].name).toBe('pre-apply-1');
  });

  it('honors limit', async () => {
    await sas_inspect_history.handler({ limit: 3 });
    expect(mockListCheckpoints).toHaveBeenCalledWith({ limit: 3 });
  });

  it('returns prereq chain when no project bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const r = await sas_inspect_history.handler({});
    expect(r.success).toBe(false);
  });
});

describe('sas_inspect_project_summary', () => {
  // Off a core project the summary's rows were the retired music DB's (D-672): it refuses there. On a core project it
  // answers coreUnsupportedResult (core-tool-handlers).
  it('off a core project refuses (the retired music DB)', async () => {
    await expect(sas_inspect_project_summary.handler({})).rejects.toBeInstanceOf(LegacyDatabaseRetiredError);
  });

  it('returns prereq chain when no project bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const r = await sas_inspect_project_summary.handler({});
    expect(r.success).toBe(false);
    expect(r.remediation?.prerequisiteChain).toBeDefined();
  });

});
