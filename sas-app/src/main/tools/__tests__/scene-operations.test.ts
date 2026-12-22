/**
 * Tests for Scene Operations
 *
 * Verifies scene_create, scene_add_track, scene_set_mute, scene_get_tracks,
 * scene_move_track, scene_get_all, scene_activate, scene_delete, scene_find_by_name.
 * Mocks getSharedEngine.
 */

const mockEngine = {
  getOrCreateScene: jest.fn<any>(),
  addTrackToScene: jest.fn<any>(),
  removeTrackFromScene: jest.fn<any>(),
  setSceneMute: jest.fn<any>(),
  getSceneInfo: jest.fn<any>(),
  getSceneList: jest.fn<any>(),
  getTrackList: jest.fn<any>(),
  deleteScene: jest.fn<any>(),
  deleteTrack: jest.fn<any>(),
  renameScene: jest.fn<any>(),
};

// Mock the database getter so scene_rename's persistence write doesn't blow
// up at module-load. The handler swallows DB errors, so .run() can be a noop.
const mockDbPrepare = jest.fn<any>();
const mockDbRun = jest.fn<any>();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
}));

const mockCreateSceneWithEngine = jest.fn<any>();
const mockDeleteSceneWithEngine = jest.fn<any>();
const mockGetSceneBars = jest.fn<any>();
const mockSetSceneBars = jest.fn<any>();
const mockGetSceneTimeSignature = jest.fn<any>();
const mockSetSceneTimeSignature = jest.fn<any>();
const mockDbSceneIdFromAnyId = jest.fn<any>();
const mockDuplicateSceneWithEngine = jest.fn<any>();

jest.mock('../../services/scene-service', () => ({
  createSceneWithEngine: (...args: unknown[]) => mockCreateSceneWithEngine(...args),
  deleteSceneWithEngine: (...args: unknown[]) => mockDeleteSceneWithEngine(...args),
  duplicateSceneWithEngine: (...args: unknown[]) => mockDuplicateSceneWithEngine(...args),
  getSceneBars: (...args: unknown[]) => mockGetSceneBars(...args),
  setSceneBars: (...args: unknown[]) => mockSetSceneBars(...args),
  getSceneTimeSignature: (...args: unknown[]) => mockGetSceneTimeSignature(...args),
  setSceneTimeSignature: (...args: unknown[]) => mockSetSceneTimeSignature(...args),
  dbSceneIdFromAnyId: (...args: unknown[]) => mockDbSceneIdFromAnyId(...args),
  ALLOWED_SCENE_BARS: [2, 4, 8],
}));

// The tool's post-success engine resync (transport/deck meter push) is
// best-effort and irrelevant to these envelope tests — stub it out so the
// real helper's dynamic imports never run inside jest.
const mockResyncSceneTimeSignatureToEngine = jest.fn<any>();
jest.mock('../../ipc-handlers/loop-bars-sync', () => ({
  resyncSceneTimeSignatureToEngine: (...args: unknown[]) =>
    mockResyncSceneTimeSignatureToEngine(...args),
}));

const mockProjectBindingService = {
  getCurrentProject: jest.fn<any>(),
};

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (...args: unknown[]) => mockProjectBindingService.getCurrentProject(...args),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  scene_create,
  scene_add_track,
  scene_set_mute,
  scene_get_tracks,
  scene_move_track,
  scene_set_collapsed,
  scene_get_all,
  scene_activate,
  scene_delete,
  scene_rename,
  scene_duplicate,
  scene_find_by_name,
  scene_get_bars,
  scene_set_bars,
  scene_set_time_signature,
  project_get_status,
  sceneTools,
} from '../scene-operations';
import { JobManager } from '../../services/job-manager';
import { expectAsyncJob } from '../../services/__tests__/helpers/expect-async-job';

/** Reset the JobManager singleton between scene_create tests so jobIds don't bleed. */
function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

describe('Scene Operations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: deleteSceneWithEngine succeeds
    mockDeleteSceneWithEngine.mockResolvedValue({ success: true, newActiveSceneId: null });

    // Default: a project IS bound. Prerequisite checks (requireProject,
    // requireActiveScene) added in Phase 1b now gate every mutating tool.
    // Individual tests can override with .mockReturnValueOnce(null) to assert
    // the "no project bound" failure path.
    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-1',
      name: 'Test Project',
      activeSceneId: 'scene-1',
    });
    // Default: active-scene resolution returns null (no active scene rendered
    // in the engine list). Tests that care about the active flag override.
    // Default: no DB-enriched candidates. Tests that exercise display_name
    // matching override this with rows from loop_sections.

    // Default: engine-level list/info calls succeed with sensible fixtures so
    // findSceneBySelector / findTrackBySelector prerequisite helpers resolve
    // without each test having to wire them up.
    mockEngine.getSceneList.mockResolvedValue({
      ok: true,
      data: [
        { id: 'scene-1', name: 'scene-1' },
        { id: 'scene-2', name: 'scene-2' },
      ],
    });
    mockEngine.getSceneInfo.mockResolvedValue({ ok: true, data: { trackIds: [] } });
    // Default: a track list the prerequisite helper can query
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [{ id: 'track-1', name: 'track-1' }],
    });
    // Default: every scene reads as 4/4 (Migration 078) so scene_get_bars'
    // meter enrichment resolves without per-test wiring.
    mockGetSceneTimeSignature.mockReturnValue({ success: true, timeSignature: '4/4' });
  });

  it('sceneTools has 21 entries', () => {
    // 18 → 20: scene_get_loop_range + scene_set_loop_range (loop markers); 21: scene_set_level (S-374)
    expect(sceneTools).toHaveLength(21);
  });

  it('sceneTools includes the loop-marker pair', () => {
    const names = sceneTools.map(t => t.name);
    expect(names).toContain('scene_get_loop_range');
    expect(names).toContain('scene_set_loop_range');
  });

  it('sceneTools includes create_transition_scene', () => {
    expect(sceneTools.map(t => t.name)).toContain('create_transition_scene');
  });

  it('sceneTools includes scene_duplicate', () => {
    expect(sceneTools.map(t => t.name)).toContain('scene_duplicate');
  });

  it('sceneTools includes scene_rename', () => {
    expect(sceneTools.map(t => t.name)).toContain('scene_rename');
  });

  // --- scene_create (async-job-wrapped) ---

  describe('scene_create', () => {
    beforeEach(() => {
      resetJobMgr();
    });

    it('returns immediate jobId envelope, then completes via wait_for_job', async () => {
      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-1', name: 'Intro' },
        engineSceneId: 'scene-1',
      });

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Intro' },
        expectTerminalTools: ['scene_activate', 'add_instrument'],
        expectChanges: (changes) => {
          expect(changes.sceneId).toBe('scene-1');
          expect(changes.dbSceneId).toBe('db-uuid-1');
          expect(changes.created).toBe(true);
        },
      });

      expect(mockCreateSceneWithEngine).toHaveBeenCalledWith('Intro');
    });

    it('immediate envelope has jobId + status=running + wait_for_job nextStep', async () => {
      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-1', name: 'Intro' },
        engineSceneId: 'scene-1',
      });

      const result = await scene_create.handler({ name: 'Intro' });

      expect(result.success).toBe(true);
      expect(typeof result.changes?.jobId).toBe('string');
      expect(result.changes?.status).toBe('running');
      expect(result.changes?.operation).toBe('scene_create');
      const stepTools = (result.nextSteps ?? []).map((s) => s.mcp?.tool);
      expect(stepTools).toEqual(expect.arrayContaining(['wait_for_job', 'get_job_status']));
    });

    it('service failure surfaces as terminal failed job', async () => {
      mockCreateSceneWithEngine.mockRejectedValue(new Error('DB not bound'));

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Bad Scene' },
        expectStatus: 'failed',
        expectError: (err) => {
          expect(err).toContain('DB not bound');
        },
      });
    });

    it('engine throw surfaces as terminal failed job with message', async () => {
      mockCreateSceneWithEngine.mockRejectedValue(new Error('boom'));

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Crash' },
        expectStatus: 'failed',
        expectError: (err) => {
          expect(err).toContain('boom');
        },
      });
    });

    it('queues behind dependsOn jobs (status=queued)', async () => {
      const mgr = JobManager.getInstance();
      const parentId = mgr.createJob('parent');

      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-2', name: 'Verse' },
        engineSceneId: 'scene-2',
      });

      const result = await scene_create.handler({ name: 'Verse', dependsOn: [parentId] });

      expect(result.success).toBe(true);
      expect(result.changes?.status).toBe('queued');
      expect(result.changes?.dependsOn).toEqual([parentId]);
      // Workflow should not have run yet — parent still queued.
      expect(mockCreateSceneWithEngine).not.toHaveBeenCalled();
    });
  });

  // --- scene_add_track ---

  describe('scene_add_track', () => {
    it('adds track to scene', async () => {
      mockEngine.addTrackToScene.mockResolvedValue({ ok: true });

      const result = await scene_add_track.handler({ sceneId: 'scene-1', trackId: 'track-1' });

      expect(mockEngine.addTrackToScene).toHaveBeenCalledWith('track-1', 'scene-1');
      expect(result.success).toBe(true);
    });

    it('engine failure returns { success: false }', async () => {
      mockEngine.addTrackToScene.mockResolvedValue({ ok: false, error: 'no scene' });

      const result = await scene_add_track.handler({ sceneId: 'bad', trackId: 'track-1' });

      expect(result.success).toBe(false);
    });
  });

  // --- scene_set_mute ---

  describe('scene_set_mute', () => {
    it('mutes scene', async () => {
      mockEngine.setSceneMute.mockResolvedValue({ ok: true });

      const result = await scene_set_mute.handler({ sceneId: 'scene-1', mute: true });

      expect(mockEngine.setSceneMute).toHaveBeenCalledWith('scene-1', true);
      expect(result.success).toBe(true);
      expect(result.message).toContain('muted');
    });

    it('unmutes scene', async () => {
      mockEngine.setSceneMute.mockResolvedValue({ ok: true });

      const result = await scene_set_mute.handler({ sceneId: 'scene-1', mute: false });

      expect(result.success).toBe(true);
      expect(result.message).toContain('unmuted');
    });
  });

  // --- scene_get_tracks ---

  describe('scene_get_tracks', () => {
    it('returns tracks in a scene with semantic names + id fallback', async () => {
      mockEngine.getSceneInfo.mockResolvedValue({
        ok: true,
        data: { trackIds: ['t1', 't2', 't3'] },
      });
      // Give the track list entries whose names the handler can resolve to
      mockEngine.getTrackList.mockResolvedValue({
        ok: true,
        data: [
          { id: 't1', name: 'Bass' },
          { id: 't2', name: 'Drums' },
          { id: 't3', name: 'Keys' },
        ],
      });

      const result = await scene_get_tracks.handler({ sceneId: 'scene-1' });

      expect(result.success).toBe(true);
      // Semantic-first: names are the primary agent-facing field
      expect(result.changes?.tracks).toEqual(['Bass', 'Drums', 'Keys']);
      // Legacy id fallback still present for back-compat
      expect(result.changes?.trackIds).toEqual(['t1', 't2', 't3']);
    });

    it('defaults to the active scene when sceneId is omitted (no more TypeError)', async () => {
      // Reproduces the bug from PI inspect-open: agent called scene_get_tracks
      // with no sceneId and got "Cannot read properties of undefined (reading 'trim')".
      // Now the tool falls back to the active scene gracefully.
      mockProjectBindingService.getCurrentProject.mockReturnValue({
        id: 'p1',
        name: 'Test',
        activeSceneId: 'scene-active',
      });
      mockEngine.getSceneInfo.mockResolvedValue({
        ok: true,
        data: { trackIds: ['t1', 't2'] },
      });
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [{ id: 'scene-active', name: 'Verse' }],
      });
      mockEngine.getTrackList.mockResolvedValue({
        ok: true,
        data: [
          { id: 't1', name: 'Bass' },
          { id: 't2', name: 'Drums' },
        ],
      });

      const result = await scene_get_tracks.handler({});
      expect(result.success).toBe(true);
      expect(result.changes?.sceneName).toBe('Verse');
      expect(result.changes?.tracks).toEqual(['Bass', 'Drums']);
    });
  });

  // --- scene_move_track ---

  describe('scene_move_track', () => {
    it('removes from current scene and adds to target', async () => {
      mockEngine.removeTrackFromScene.mockResolvedValue({ ok: true });
      mockEngine.addTrackToScene.mockResolvedValue({ ok: true });

      const result = await scene_move_track.handler({
        trackId: 'track-1',
        targetSceneId: 'scene-2',
      });

      expect(mockEngine.removeTrackFromScene).toHaveBeenCalledWith('track-1');
      expect(mockEngine.addTrackToScene).toHaveBeenCalledWith('track-1', 'scene-2');
      expect(result.success).toBe(true);
    });
  });

  // --- scene_set_collapsed ---

  describe('scene_set_collapsed', () => {
    it('returns success (no-op for the legacy engine)', async () => {
      const result = await scene_set_collapsed.handler({ sceneId: 'scene-1', collapsed: 2 });

      expect(result.success).toBe(true);
      expect(result.message).toContain('no-op');
    });
  });

  // --- scene_get_all ---

  describe('scene_get_all', () => {
    it('returns all scenes', async () => {
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: 's1', name: 'Intro' },
          { id: 's2', name: 'Verse' },
        ],
      });

      const result = await scene_get_all.handler({});

      expect(result.success).toBe(true);
      expect(result.changes?.scenes).toHaveLength(2);
    });

    it('filters out __pool scene from results', async () => {
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: 's1', name: 'Intro' },
          { id: 's-pool', name: '__pool' },
          { id: 's2', name: 'Verse' },
        ],
      });

      const result = await scene_get_all.handler({});

      expect(result.success).toBe(true);
      expect(result.changes?.scenes).toHaveLength(2);
      const names = (result.changes?.scenes as Array<{ name: string }>).map(s => s.name);
      expect(names).not.toContain('__pool');
    });
  });

  // --- scene_activate ---

  describe('scene_activate', () => {
    it('unmutes target scene and mutes all others', async () => {
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: 's1', name: 'Intro' },
          { id: 's2', name: 'Verse' },
          { id: 's3', name: 'Chorus' },
        ],
      });
      mockEngine.setSceneMute.mockResolvedValue({ ok: true });

      const result = await scene_activate.handler({ sceneId: 's2' });

      expect(result.success).toBe(true);
      // s1 and s3 should be muted, s2 should NOT be muted
      expect(mockEngine.setSceneMute).toHaveBeenCalledWith('s1', true);
      expect(mockEngine.setSceneMute).toHaveBeenCalledWith('s2', false);
      expect(mockEngine.setSceneMute).toHaveBeenCalledWith('s3', true);
      expect(result.changes?.mutedIds).toEqual(['s1', 's3']);
    });

  });

  // --- project_get_status ---

  describe('project_get_status', () => {
    it('reports the same unbound close evidence without reading the engine', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);
      const { beginCloseAttempt, resetCloseStatus } = await import('../../services/core-close-status');
      try {
        const finish = beginCloseAttempt('example');
        const pending = await project_get_status.handler({});
        expect(pending.changes).toMatchObject({ bound: false, latestCloseAttempt: { state: 'pending' } });
        const current = beginCloseAttempt('second');
        finish('saved');
        current('unknown');
        current('saved');
        const next = await project_get_status.handler({});
        expect(next.changes).toMatchObject({ bound: false, latestCloseAttempt: { state: 'unknown', attempt: 2 } });
        expect(pending.changes?.latestCloseAttempt).toMatchObject({ state: 'pending' });
      } finally {
        resetCloseStatus();
      }
    });

    it('returns bound: false when no project', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);

      const result = await project_get_status.handler({});

      expect(result.success).toBe(true);
      expect(result.changes).toEqual({ bound: false });
    });

  });

  // --- scene_delete ---

  describe('scene_delete', () => {
    // S-468 R5: an empty engine child list is checked against the project's DB tracks in that scene.
    beforeEach(() => {
      mockDbPrepare.mockReturnValue({ get: () => ({ n: 0 }), run: mockDbRun, all: () => [] });
    });

    it('deletes child tracks before deleting scene folder', async () => {
      mockEngine.getSceneInfo.mockResolvedValue({
        ok: true,
        data: { id: 'scene-1', name: 'Intro', trackIds: ['t1', 't2', 't3'], muted: false, solo: false },
      });
      mockEngine.deleteTrack.mockResolvedValue({ ok: true, data: true });
      mockEngine.deleteScene.mockResolvedValue({ ok: true });

      const result = await scene_delete.handler({ sceneId: 'scene-1' });

      // Must delete each child track first
      expect(mockEngine.deleteTrack).toHaveBeenCalledTimes(3);
      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('t1');
      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('t2');
      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('t3');

      // Then delete the scene folder
      expect(mockEngine.deleteScene).toHaveBeenCalledWith('scene-1');
      expect(result.success).toBe(true);
      expect(result.changes?.deletedCount).toBe(3);
      expect(result.changes?.deletedTrackIds).toEqual(['t1', 't2', 't3']);
    });

    // Off a core project the scene's bound tracks were counted in the retired music DB (D-672), whose read threw into
    // "could not check": an engine-empty scene is refused, nothing deleted. On a core project scene_delete is core-routed.
    it('off a core project refuses an engine-empty scene (its tracks could not be checked), deleting nothing', async () => {
      mockEngine.getSceneInfo.mockResolvedValue({
        ok: true,
        data: { id: 'scene-1', name: 'Empty', trackIds: [], muted: false, solo: false },
      });
      mockEngine.deleteScene.mockResolvedValue({ ok: true });

      const result = await scene_delete.handler({ sceneId: 'scene-1' });

      expect(result).toMatchObject({ success: false, error: 'scene_tracks_disagree' });
      expect(mockEngine.deleteTrack).not.toHaveBeenCalled();
      expect(mockEngine.deleteScene).not.toHaveBeenCalled();
      expect(mockDeleteSceneWithEngine).not.toHaveBeenCalled();
    });

    it('continues deleting remaining tracks if one fails', async () => {
      mockEngine.getSceneInfo.mockResolvedValue({
        ok: true,
        data: { id: 'scene-1', name: 'Intro', trackIds: ['t1', 't2', 't3'], muted: false, solo: false },
      });
      mockEngine.deleteTrack
        .mockResolvedValueOnce({ ok: true, data: true })    // t1 succeeds
        .mockResolvedValueOnce({ ok: false, error: 'not found' })  // t2 fails
        .mockResolvedValueOnce({ ok: true, data: true });   // t3 succeeds
      mockEngine.deleteScene.mockResolvedValue({ ok: true });

      const result = await scene_delete.handler({ sceneId: 'scene-1' });

      // All three tracks attempted
      expect(mockEngine.deleteTrack).toHaveBeenCalledTimes(3);
      // Scene still deleted
      expect(mockEngine.deleteScene).toHaveBeenCalledWith('scene-1');
      expect(result.success).toBe(true);
      expect(result.changes?.deletedTrackIds).toEqual(['t1', 't3']);
      expect(result.changes?.failedTrackIds).toEqual(['t2']);
    });

    // S-468 R5: this used to delete the DB rows and the folder anyway, leaving the child tracks playing.
    it('refuses (deletes nothing) when getSceneInfo fails', async () => {
      mockEngine.getSceneInfo.mockResolvedValue({ ok: false, error: 'scene not found' });
      mockEngine.deleteScene.mockResolvedValue({ ok: true });

      const result = await scene_delete.handler({ sceneId: 'scene-1' });

      expect(mockEngine.deleteTrack).not.toHaveBeenCalled();
      expect(mockEngine.deleteScene).not.toHaveBeenCalled();
      expect(mockDeleteSceneWithEngine).not.toHaveBeenCalled();
      expect(result.success).toBe(false);
    });

    it('engine failure on scene folder returns { success: false }', async () => {
      mockEngine.getSceneInfo.mockResolvedValue({
        ok: true,
        data: { id: 'scene-1', name: 'Bad', trackIds: [], muted: false, solo: false },
      });
      mockEngine.deleteScene.mockResolvedValue({ ok: false, error: 'not found' });

      const result = await scene_delete.handler({ sceneId: 'bad' });

      expect(result.success).toBe(false);
    });

  });

  // --- scene_rename ---

  describe('scene_rename', () => {
    beforeEach(() => {
      // Wire DB prepare → run chain so the persistence write succeeds.
      mockDbPrepare.mockReturnValue({ run: mockDbRun });
      mockDbRun.mockReturnValue({ changes: 1 });
      mockDbSceneIdFromAnyId.mockReturnValue('db-uuid-scene-1');
    });

    // Off a core project the label's row was the retired music DB's (D-672): the rename refuses in its caught envelope and
    // the engine scene is never renamed (S-396). On a core project scene_rename is core-routed.
    it('off a core project refuses in its caught envelope; the engine scene is never renamed', async () => {
      const result = await scene_rename.handler({ sceneId: 'scene-1', newName: 'Verse A' });

      expect(result).toMatchObject({ success: false, message: "Failed to rename scene 'scene-1'" });
      expect(result.error).toContain('scene_rename: db-uuid-scene-1 -> Verse A');
      expect(mockEngine.renameScene).not.toHaveBeenCalled();
      expect(mockDbRun).not.toHaveBeenCalled();
      expect(result.events).toBeUndefined();
    });

    it('rejects empty newName with remediation suggestion', async () => {
      const result = await scene_rename.handler({ sceneId: 'scene-1', newName: '   ' });

      expect(result.success).toBe(false);
      expect(result.suggestion).toBeDefined();
      expect(mockEngine.renameScene).not.toHaveBeenCalled();
    });

    it('fails when the scene has no DB id at all (S-396)', async () => {
      mockDbSceneIdFromAnyId.mockReturnValue(null);

      const result = await scene_rename.handler({ sceneId: 'scene-1', newName: 'Verse A' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('scene_not_in_project');
      expect(mockDbRun).not.toHaveBeenCalled();
    });

    it('returns clarification envelope when scene cannot be resolved', async () => {
      mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });

      const result = await scene_rename.handler({ sceneId: 'nonexistent', newName: 'Verse A' });

      expect(result.success).toBe(false);
      expect(mockEngine.renameScene).not.toHaveBeenCalled();
    });

  });

  // --- scene_duplicate ---

  describe('scene_duplicate', () => {
    const fakeDuplicateResult = {
      dbScene: {
        id: 'new-db-uuid',
        name: 'new-db-uuid',
        displayName: 'Verse (copy)',
        position: 5,
      },
      engineSceneId: '3001',
      tracksCopied: 2,
      sampleTracksCopied: 1,
      audioTracksCopied: 1,
    };

    it('resolves the sceneId param via findSceneBySelector → DB UUID', async () => {
      // findSceneBySelector reads engine.getSceneList; default mock returns
      // [{id:'scene-1'}, {id:'scene-2'}]. The tool then calls
      // dbSceneIdFromAnyId(engineId, projectId).
      mockDbSceneIdFromAnyId.mockReturnValue('resolved-db-uuid');
      mockDuplicateSceneWithEngine.mockResolvedValue(fakeDuplicateResult);

      const result = await scene_duplicate.handler({ sceneId: 'scene-1' });

      expect(mockDbSceneIdFromAnyId).toHaveBeenCalledWith('scene-1', 'project-1');
      expect(mockDuplicateSceneWithEngine).toHaveBeenCalledWith('resolved-db-uuid');
      expect(result.success).toBe(true);
    });

    it('returns failure when sceneId param does not resolve via the engine list', async () => {
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [{ id: 'other-id', name: 'OtherScene' }],
      });

      const result = await scene_duplicate.handler({ sceneId: 'nonexistent' });

      expect(result.success).toBe(false);
      expect(mockDuplicateSceneWithEngine).not.toHaveBeenCalled();
    });

    it('returns failure when sceneId omitted and no active scene is set', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({
        id: 'project-1',
        name: 'Test Project',
        activeSceneId: null,
      });

      const result = await scene_duplicate.handler({});

      expect(result.success).toBe(false);
      expect(result.error).toContain('activeSceneId');
      expect(mockDuplicateSceneWithEngine).not.toHaveBeenCalled();
    });

    it("returns failure when the engine sceneId can't be mapped to a DB UUID", async () => {
      mockDbSceneIdFromAnyId.mockReturnValue(null);

      const result = await scene_duplicate.handler({ sceneId: 'scene-1' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('engine_item_id');
      expect(mockDuplicateSceneWithEngine).not.toHaveBeenCalled();
    });

    it('returns failure when no project is bound (requireProject gate)', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);

      const result = await scene_duplicate.handler({ sceneId: 'scene-1' });

      expect(result.success).toBe(false);
      expect(mockDuplicateSceneWithEngine).not.toHaveBeenCalled();
    });

    it('surfaces service-level errors as { success: false }', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue({
        id: 'project-1',
        name: 'Test Project',
        activeSceneId: 'active-db-uuid',
      });
      mockDuplicateSceneWithEngine.mockRejectedValue(new Error('engine offline'));

      const result = await scene_duplicate.handler({});

      expect(result.success).toBe(false);
      expect(result.error).toContain('engine offline');
    });
  });

  // --- scene_find_by_name ---

  describe('scene_find_by_name', () => {
    it('finds scene by name', async () => {
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: 's1', name: 'Intro' },
          { id: 's2', name: 'Verse' },
        ],
      });

      const result = await scene_find_by_name.handler({ name: 'Verse' });

      expect(result.success).toBe(true);
      expect(result.changes?.sceneId).toBe('s2');
    });

    it('returns failure for nonexistent scene', async () => {
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [{ id: 's1', name: 'Intro' }],
      });

      const result = await scene_find_by_name.handler({ name: 'Bridge' });

      // Now routes through findSceneBySelector → returns the canonical
      // scene_not_found remediation. The selector name is in the
      // remediation reason and message; `error` carries the category-
      // level token, not the selector itself.
      expect(result.success).toBe(false);
      expect(result.message).toContain('Bridge');
      expect(result.remediation?.category).toBe('scene_not_found');
    });
  });

  // --- scene_create barLength extension (async-job-wrapped) ---

  describe('scene_create with barLength', () => {
    beforeEach(() => {
      resetJobMgr();
    });

    it('uses default 4 bars when barLength omitted (no setSceneBars call)', async () => {
      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-1', name: 'Intro' },
        engineSceneId: 'scene-1',
      });

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Intro' },
        expectChanges: (changes) => {
          expect(changes.barLength).toBe(4);
        },
      });
      expect(mockSetSceneBars).not.toHaveBeenCalled();
    });

    it('skips setSceneBars when barLength is explicitly 4 (no-op)', async () => {
      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-1', name: 'Verse' },
        engineSceneId: 'scene-1',
      });

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Verse', barLength: 4 },
        expectChanges: (changes) => {
          expect(changes.barLength).toBe(4);
        },
      });
      expect(mockSetSceneBars).not.toHaveBeenCalled();
    });

    it('calls setSceneBars when barLength is 8', async () => {
      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-1', name: 'Chorus' },
        engineSceneId: 'scene-1',
      });
      mockSetSceneBars.mockReturnValue({ success: true, bars: 8 });

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Chorus', barLength: 8 },
        expectChanges: (changes) => {
          expect(changes.barLength).toBe(8);
        },
      });
      expect(mockSetSceneBars).toHaveBeenCalledWith('db-uuid-1', 8);
    });

    it('calls setSceneBars when barLength is 2', async () => {
      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-1', name: 'Stinger' },
        engineSceneId: 'scene-1',
      });
      mockSetSceneBars.mockReturnValue({ success: true, bars: 2 });

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Stinger', barLength: 2 },
        expectChanges: (changes) => {
          expect(changes.barLength).toBe(2);
        },
      });
      expect(mockSetSceneBars).toHaveBeenCalledWith('db-uuid-1', 2);
    });

    it('rejects invalid barLength (e.g. 6) synchronously without creating', async () => {
      const result = await scene_create.handler({ name: 'Bad', barLength: 6 });

      // Validation is a SYNC gate — fails before queueing.
      expect(result.success).toBe(false);
      expect(result.error).toContain('barLength must be one of');
      expect(result.changes?.jobId).toBeUndefined();
      expect(mockCreateSceneWithEngine).not.toHaveBeenCalled();
    });

    it('terminal failed job when scene created but setSceneBars fails', async () => {
      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-1', name: 'Half' },
        engineSceneId: 'scene-1',
      });
      mockSetSceneBars.mockReturnValue({ success: false, error: 'DB locked' });

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Half', barLength: 8 },
        expectStatus: 'failed',
        expectError: (err) => {
          expect(err).toContain('failed to set barLength');
          // Error carries the partial-state IDs so caller can retry scene_set_bars
          expect(err).toContain('db-uuid-1');
          expect(err).toContain('scene-1');
        },
      });
    });
  });

  // --- scene_get_bars ---

  describe('scene_get_bars', () => {
    beforeEach(() => {
      mockDbSceneIdFromAnyId.mockReturnValue('db-uuid-1');
    });

    it('returns the scene bars on success', async () => {
      mockGetSceneBars.mockReturnValue({ success: true, bars: 8 });

      const result = await scene_get_bars.handler({ sceneId: 'scene-1' });

      expect(result.success).toBe(true);
      expect(result.changes?.barLength).toBe(8);
      expect(result.changes?.sceneId).toBe('scene-1');
      expect(mockDbSceneIdFromAnyId).toHaveBeenCalledWith('scene-1', 'project-1');
      expect(mockGetSceneBars).toHaveBeenCalledWith('db-uuid-1');
    });

    it('returns failure when sceneId cannot be resolved', async () => {
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [{ id: 'scene-1', name: 'scene-1' }],
      });

      const result = await scene_get_bars.handler({ sceneId: 'nonexistent' });

      expect(result.success).toBe(false);
    });

    it('returns failure when DB UUID cannot be resolved (engine_item_id missing)', async () => {
      mockDbSceneIdFromAnyId.mockReturnValue(null);

      const result = await scene_get_bars.handler({ sceneId: 'scene-1' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('engine_item_id');
    });

    it('propagates getSceneBars failure', async () => {
      mockGetSceneBars.mockReturnValue({ success: false, error: 'No active project' });

      const result = await scene_get_bars.handler({ sceneId: 'scene-1' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('No active project');
    });

    it('returns failure when no project bound', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValueOnce(null);

      const result = await scene_get_bars.handler({ sceneId: 'scene-1' });

      expect(result.success).toBe(false);
    });
  });

  // --- scene_set_bars ---

  describe('scene_set_bars', () => {
    beforeEach(() => {
      mockDbSceneIdFromAnyId.mockReturnValue('db-uuid-1');
    });

    it('sets bars to 8 successfully', async () => {
      mockSetSceneBars.mockReturnValue({
        success: true,
        bars: 8,
        chordProgressionCleared: true,
      });

      const result = await scene_set_bars.handler({ sceneId: 'scene-1', barLength: 8 });

      expect(result.success).toBe(true);
      expect(result.changes?.barLength).toBe(8);
      expect(result.changes?.chordProgressionCleared).toBe(true);
      expect(mockSetSceneBars).toHaveBeenCalledWith('db-uuid-1', 8);
    });

    it('rejects invalid barLength (5)', async () => {
      const result = await scene_set_bars.handler({ sceneId: 'scene-1', barLength: 5 });

      expect(result.success).toBe(false);
      expect(result.error).toContain('barLength must be one of');
      expect(mockSetSceneBars).not.toHaveBeenCalled();
    });

    it('returns suggestion when scene already has tracks', async () => {
      mockSetSceneBars.mockReturnValue({
        success: false,
        error: 'Cannot change bars on a scene that already has tracks',
        reason: 'has_tracks',
      });

      const result = await scene_set_bars.handler({ sceneId: 'scene-1', barLength: 2 });

      expect(result.success).toBe(false);
      expect(result.message).toContain('already has tracks');
      expect(result.suggestion).toContain('Delete the existing tracks');
    });

    it('returns failure when sceneId cannot be resolved', async () => {
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [{ id: 'scene-1', name: 'scene-1' }],
      });

      const result = await scene_set_bars.handler({ sceneId: 'nonexistent', barLength: 4 });

      expect(result.success).toBe(false);
    });

    it('returns failure when no project bound', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValueOnce(null);

      const result = await scene_set_bars.handler({ sceneId: 'scene-1', barLength: 4 });

      expect(result.success).toBe(false);
    });
  });

  // --- scene_get_bars meter enrichment (Migration 078) ---

  describe('scene_get_bars timeSignature output', () => {
    beforeEach(() => {
      mockDbSceneIdFromAnyId.mockReturnValue('db-uuid-1');
    });

    it('returns the scene meter alongside barLength', async () => {
      mockGetSceneBars.mockReturnValue({ success: true, bars: 4 });
      mockGetSceneTimeSignature.mockReturnValue({ success: true, timeSignature: '3/4' });

      const result = await scene_get_bars.handler({ sceneId: 'scene-1' });

      expect(result.success).toBe(true);
      expect(result.changes?.barLength).toBe(4);
      expect(result.changes?.timeSignature).toBe('3/4');
      expect(mockGetSceneTimeSignature).toHaveBeenCalledWith('db-uuid-1');
    });

    it('falls back to 4/4 when the meter read fails', async () => {
      mockGetSceneBars.mockReturnValue({ success: true, bars: 8 });
      mockGetSceneTimeSignature.mockReturnValue({ success: false, error: 'boom' });

      const result = await scene_get_bars.handler({ sceneId: 'scene-1' });

      expect(result.success).toBe(true);
      expect(result.changes?.timeSignature).toBe('4/4');
    });
  });

  // --- scene_set_time_signature (Migration 078) ---

  describe('scene_set_time_signature', () => {
    beforeEach(() => {
      mockDbSceneIdFromAnyId.mockReturnValue('db-uuid-1');
    });

    it('sets the meter successfully and emits scene:time-signature-changed', async () => {
      mockSetSceneTimeSignature.mockReturnValue({
        success: true,
        timeSignature: '3/4',
        chordProgressionCleared: true,
      });

      const result = await scene_set_time_signature.handler({
        sceneId: 'scene-1',
        timeSignature: '3/4',
      });

      expect(result.success).toBe(true);
      expect(result.changes?.timeSignature).toBe('3/4');
      expect(result.changes?.chordProgressionCleared).toBe(true);
      expect(mockSetSceneTimeSignature).toHaveBeenCalledWith('db-uuid-1', '3/4');
      expect(result.events?.map((e) => e.type)).toContain('scene:time-signature-changed');
      // Engine resync fires on success (best-effort helper).
      expect(mockResyncSceneTimeSignatureToEngine).toHaveBeenCalledWith('db-uuid-1', '3/4');
    });

    it('rejects an unsupported meter without touching the service', async () => {
      const result = await scene_set_time_signature.handler({
        sceneId: 'scene-1',
        timeSignature: '13/16',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('timeSignature must be one of');
      expect(mockSetSceneTimeSignature).not.toHaveBeenCalled();
      expect(mockResyncSceneTimeSignatureToEngine).not.toHaveBeenCalled();
    });

    it('returns the lock suggestion when the scene already has tracks', async () => {
      mockSetSceneTimeSignature.mockReturnValue({
        success: false,
        error: 'Cannot change the time signature on a scene that already has tracks',
        reason: 'has_tracks',
      });

      const result = await scene_set_time_signature.handler({
        sceneId: 'scene-1',
        timeSignature: '6/8',
      });

      expect(result.success).toBe(false);
      expect(result.message).toContain('already has tracks');
      expect(result.suggestion).toContain('scene_create + timeSignature');
      expect(mockResyncSceneTimeSignatureToEngine).not.toHaveBeenCalled();
    });

    it('returns failure when sceneId cannot be resolved', async () => {
      mockEngine.getSceneList.mockResolvedValue({
        ok: true,
        data: [{ id: 'scene-1', name: 'scene-1' }],
      });

      const result = await scene_set_time_signature.handler({
        sceneId: 'nonexistent',
        timeSignature: '3/4',
      });

      expect(result.success).toBe(false);
      expect(mockSetSceneTimeSignature).not.toHaveBeenCalled();
    });

    it('returns failure when no project bound', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValueOnce(null);

      const result = await scene_set_time_signature.handler({
        sceneId: 'scene-1',
        timeSignature: '3/4',
      });

      expect(result.success).toBe(false);
    });
  });

  // --- scene_create timeSignature param (Migration 078) ---

  describe('scene_create timeSignature', () => {
    beforeEach(() => {
      resetJobMgr();
    });

    it('rejects an unsupported timeSignature synchronously', async () => {
      const result = await scene_create.handler({ name: 'Waltz', timeSignature: '4/3' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('timeSignature must be one of');
      expect(mockCreateSceneWithEngine).not.toHaveBeenCalled();
    });

    it('threads a valid timeSignature into createSceneWithEngine and the completion payload', async () => {
      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-1', name: 'Waltz', timeSignature: '3/4' },
        engineSceneId: 'scene-1',
      });

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Waltz', timeSignature: '3/4' },
        expectTerminalTools: ['scene_activate', 'add_instrument'],
        expectChanges: (changes) => {
          expect(changes.timeSignature).toBe('3/4');
        },
      });

      expect(mockCreateSceneWithEngine).toHaveBeenCalledWith('Waltz', undefined, {
        timeSignature: '3/4',
      });
    });

    it('keeps the legacy single-arg call shape when timeSignature is omitted', async () => {
      mockCreateSceneWithEngine.mockResolvedValue({
        dbScene: { id: 'db-uuid-1', name: 'Plain' },
        engineSceneId: 'scene-1',
      });

      await expectAsyncJob({
        handler: scene_create.handler,
        args: { name: 'Plain' },
        expectTerminalTools: ['scene_activate', 'add_instrument'],
        expectChanges: (changes) => {
          // Inherited meter defaults to 4/4 when the dbScene carries none.
          expect(changes.timeSignature).toBe('4/4');
        },
      });

      expect(mockCreateSceneWithEngine).toHaveBeenCalledWith('Plain');
    });
  });
});
