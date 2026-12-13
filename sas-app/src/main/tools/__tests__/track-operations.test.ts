/**
 * Tests for Track Operations
 *
 * Verifies dsl_track_create, dsl_list_tracks, dsl_track_delete,
 * dsl_track_mute, dsl_track_solo.
 * Mocks getSharedEngine.
 */

const mockEngine = {
  createTrack: jest.fn<any>(),
  setTrackName: jest.fn<any>(),
  getTrackList: jest.fn<any>(),
  getSceneList: jest.fn<any>(),
  deleteTrack: jest.fn<any>(),
  setTrackMute: jest.fn<any>(),
  setTrackSolo: jest.fn<any>(),
  setTrackVolume: jest.fn<any>(),
  setTrackPan: jest.fn<any>(),
  setTrackOutputDevice: jest.fn<any>(),
  projectSave: jest.fn<any>(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
}));

const mockCreateTrackWithEngine = jest.fn<any>();

jest.mock('../../services/track-service', () => ({
  createTrackWithEngine: (...args: unknown[]) => mockCreateTrackWithEngine(...args),
}));

// Phase 1b: prerequisite checks in track handlers query projectBindingService
// and the engine's scene/track lists. Mock them so tests don't hit real
// services; individual tests can override via mockReturnValueOnce.
const mockProjectBindingService = {
  getCurrentProject: jest.fn<any>(),
  /** The project's scenes (DB rows) the scene resolver joins on engine name = DB UUID; empty by default. */
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (...args: unknown[]) => mockProjectBindingService.getCurrentProject(...args),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  dsl_track_create,
  dsl_list_tracks,
  dsl_track_delete,
  dsl_track_mute,
  dsl_track_solo,
  dsl_track_volume,
  dsl_track_pan,
  dsl_track_rename,
  track_set_output,
  trackTools,
} from '../track-operations';

describe('Track Operations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEngine.projectSave.mockResolvedValue({ ok: true });

    // Default: a project IS bound with an active scene so prerequisite checks pass
    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-1',
      name: 'Test Project',
      activeSceneId: 'scene-1',
    });
    // Default engine fixtures for the prerequisite helpers. These cover every
    // scene/track id the existing tests pass in; tests for specific failure
    // paths can override with mockResolvedValueOnce.
    mockEngine.getSceneList.mockResolvedValue({
      ok: true,
      data: [
        { id: 'scene-1', name: 'scene-1' },
        { id: '{scene-1}', name: '{scene-1}' },
        { id: '{scene-folder-1}', name: '{scene-folder-1}' },
      ],
    });
    mockEngine.getTrackList.mockResolvedValue({
      ok: true,
      data: [
        { id: 'track-1', name: 'track-1' },
        { id: '{abcd-1234}', name: 'My Bass' },
        { id: '{guid-1}', name: 'Some Track' },
      ],
    });
  });

  it('trackTools has 15 entries', () => {
    // 10th: dsl_track_set_role (2026-07 host-ledger parity flip).
    // 11th: track_reorder (Tier-B flip — panelTrackOrder agent twin).
    // 12th-14th: track_audio_cues / track_audio_offset / track_audio_trim
    // (Tier-B 3 — audio-clip-edit-service extraction).
    // 15th: track_list_unowned (#585, the "Other tracks" section's read).
    expect(trackTools).toHaveLength(15);
  });

  // --- dsl_track_create ---

  describe('dsl_track_create', () => {
    it('creates track via shared service, returns guid and name', async () => {
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{abcd-1234}',
        engineTrackId: '{abcd-1234}',
        trackName: 'My Bass',
        fromPool: false,
      });

      const result = await dsl_track_create.handler({ name: 'My Bass' });

      // Phase 1b: when no sceneId is passed, handler falls back to the active
      // scene from the bound project (prevents ROOT-level orphans per the
      // schema comment). Default test fixture has activeSceneId='scene-1'.
      expect(mockCreateTrackWithEngine).toHaveBeenCalledWith({
        name: 'My Bass',
        role: undefined,
        engineSceneId: 'scene-1',
      });
      expect(result.success).toBe(true);
      expect(result.action).toBe('track_create');
      expect(result.guid).toBe('{abcd-1234}');
    });

    it('serialises concurrent creates via the engine lock (both execute, no race)', async () => {
      // Phase 1c behavior change:
      //  - The old 5-second time-windowed dedup is gone (it was unreliable
      //    and produced silent duplicates after the window elapsed).
      //  - Concurrent creates are still SERIALISED via withTrackCreationLock
      //    to prevent engine races, but both DO execute.
      //  - True dedup now lives in ToolRegistry.execute() keyed on the
      //    agent-supplied idempotencyKey (see tool-registry.test.ts) —
      //    tests that exercise the handler directly see the raw behavior.
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{guid-1}',
        engineTrackId: '{guid-1}',
        trackName: 'Duplicate',
        fromPool: false,
      });

      // Fire two requests at once with the same name
      const promise1 = dsl_track_create.handler({ name: 'Duplicate' });
      const promise2 = dsl_track_create.handler({ name: 'Duplicate' });

      await Promise.all([promise1, promise2]);

      // No dedup at the handler level — both calls reach the service
      expect(mockCreateTrackWithEngine).toHaveBeenCalledTimes(2);
    });

    it('engine failure returns { success: false }', async () => {
      mockCreateTrackWithEngine.mockRejectedValue(new Error('engine error'));

      const result = await dsl_track_create.handler({ name: 'Fail Track' });

      expect(result.success).toBe(false);
      expect(result.error).toContain('engine error');
    });

    it('does NOT call projectSave (removed to avoid blocking audio)', async () => {
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{guid-2}',
        engineTrackId: '{guid-2}',
        trackName: 'Save Test',
        fromPool: false,
      });

      await dsl_track_create.handler({ name: 'Save Test' });

      expect(mockEngine.projectSave).not.toHaveBeenCalled();
    });

    // --- sceneId enforcement ---

    it('passes sceneId to shared service as engineSceneId', async () => {
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{track-in-scene}',
        engineTrackId: '{track-in-scene}',
        trackName: 'Scene Track',
        fromPool: false,
      });

      const result = await dsl_track_create.handler({ name: 'Scene Track', sceneId: '{scene-folder-1}' });

      expect(mockCreateTrackWithEngine).toHaveBeenCalledWith({
        name: 'Scene Track',
        role: undefined,
        engineSceneId: '{scene-folder-1}',
      });
      expect(result.success).toBe(true);
      expect(result.guid).toBe('{track-in-scene}');
    });

    it('falls back to active scene when no sceneId provided (prevents ROOT-level orphans)', async () => {
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{root-track}',
        engineTrackId: '{root-track}',
        trackName: 'No Scene Track',
        fromPool: false,
      });

      await dsl_track_create.handler({ name: 'No Scene Track' });

      // Phase 1b behavior change: the handler now uses the active scene from
      // projectBindingService rather than passing undefined, matching the
      // schema comment "prevents ROOT-level orphans".
      expect(mockCreateTrackWithEngine).toHaveBeenCalledWith({
        name: 'No Scene Track',
        role: undefined,
        engineSceneId: 'scene-1',
      });
    });

    it('returns a suggestion-populated error when no project is bound', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValueOnce(null);

      const result = await dsl_track_create.handler({ name: 'Orphan' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('No project bound');
      expect(result.suggestion).toMatch(/create_project|switch_project/);
      expect(mockCreateTrackWithEngine).not.toHaveBeenCalled();
    });

    it('returns a suggestion-populated error when no active scene exists', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValueOnce({
        id: 'project-1',
        name: 'Test',
        activeSceneId: null,
      });

      const result = await dsl_track_create.handler({ name: 'NoScene' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('No active scene');
      expect(result.remediation?.category).toBe('no_active_scene');
      expect(result.remediation?.mcp?.tool).toBe('scene_create');
    });

    it('translates SQLite UNIQUE constraint violation into a duplicate-name suggestion', async () => {
      // Migration 051 enforces UNIQUE(project_id, scene_id, display_name).
      // The handler must catch the DB error and return an agent-friendly
      // message rather than leaking "SQLITE_CONSTRAINT" raw.
      mockCreateTrackWithEngine.mockRejectedValueOnce(
        new Error(
          'SQLITE_CONSTRAINT: UNIQUE constraint failed: tracks.project_id, tracks.scene_id, tracks.display_name'
        )
      );

      const result = await dsl_track_create.handler({ name: 'Bass', role: 'bass' });

      expect(result.success).toBe(false);
      expect(result.error).toBe('Duplicate track name');
      expect(result.message).toContain('Bass');
      expect(result.suggestion).toMatch(/different name|dsl_track_delete|dsl_list_tracks/);
      expect(result.changes?.duplicateName).toBe('Bass');
    });

    it('passes role and sceneId to shared service', async () => {
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{abcd-9999}',
        engineTrackId: '{abcd-9999}',
        trackName: 'SceneTrackUnique',
        fromPool: false,
      });

      const result = await dsl_track_create.handler({ name: 'SceneTrackUnique', sceneId: '{scene-1}', role: 'bass' });

      expect(mockCreateTrackWithEngine).toHaveBeenCalledWith({
        name: 'SceneTrackUnique',
        role: 'bass',
        engineSceneId: '{scene-1}',
      });
      expect(result.success).toBe(true);
      expect(result.guid).toBe('{abcd-9999}');
    });

    it('includes "(from pool)" in message when pool track is used', async () => {
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{pool-track}',
        engineTrackId: '{pool-track}',
        trackName: 'sas-pool',
        fromPool: true,
      });

      const result = await dsl_track_create.handler({ name: '', role: 'bass' });

      expect(result.success).toBe(true);
      expect(result.message).toContain('(from pool)');
    });

    it('does not include "(from pool)" for non-pool tracks', async () => {
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{normal-track}',
        engineTrackId: '{normal-track}',
        trackName: 'Lead',
        fromPool: false,
      });

      const result = await dsl_track_create.handler({ name: 'Lead' });

      expect(result.success).toBe(true);
      expect(result.message).not.toContain('(from pool)');
    });

    it('includes role in message when provided', async () => {
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{trk}',
        engineTrackId: '{trk}',
        trackName: 'Bass',
        fromPool: false,
      });

      const result = await dsl_track_create.handler({ name: 'Bass', role: 'bass' });

      expect(result.message).toContain("role 'bass'");
    });

    it('returns trackName from shared service in result', async () => {
      mockCreateTrackWithEngine.mockResolvedValue({
        trackId: '{trk-named}',
        engineTrackId: '{trk-named}',
        trackName: 'sas-abcd',
        fromPool: false,
      });

      const result = await dsl_track_create.handler({ name: 'UniqueTrackNameTest' });

      expect(result.trackName).toBe('sas-abcd');
      expect(result.targets?.[0]?.name).toBe('sas-abcd');
    });

    it('reports sceneId in inputSchema properties', () => {
      expect(dsl_track_create.inputSchema.properties).toHaveProperty('sceneId');
    });
  });

  // --- dsl_list_tracks ---

  describe('dsl_list_tracks', () => {
    it('returns track list from engine', async () => {
      mockEngine.getTrackList.mockResolvedValue({
        ok: true,
        data: [
          { id: 'guid-1', name: 'Track 1', index: 0 },
          { id: 'guid-2', name: 'Track 2', index: 1 },
        ],
      });

      const result = await dsl_list_tracks.handler({});

      expect(result.success).toBe(true);
      expect(result.changes?.trackCount).toBe(2);
    });

    it('engine failure returns { success: false }', async () => {
      mockEngine.getTrackList.mockResolvedValue({ ok: false, error: 'failed' });

      const result = await dsl_list_tracks.handler({});

      expect(result.success).toBe(false);
    });
  });

  // --- dsl_track_delete ---

  describe('dsl_track_delete', () => {
    it('deletes track from engine (no projectSave to avoid blocking audio)', async () => {
      mockEngine.deleteTrack.mockResolvedValue({ ok: true });

      const result = await dsl_track_delete.handler({ trackId: '{guid-1}' });

      expect(mockEngine.deleteTrack).toHaveBeenCalledWith('{guid-1}');
      expect(mockEngine.projectSave).not.toHaveBeenCalled();
      expect(result.success).toBe(true);
    });

    it('engine failure returns { success: false }', async () => {
      mockEngine.deleteTrack.mockResolvedValue({ ok: false, error: 'not found' });

      const result = await dsl_track_delete.handler({ trackId: '{bad-guid}' });

      expect(result.success).toBe(false);
    });
  });

  // --- dsl_track_mute ---

  describe('dsl_track_mute', () => {
    it('mutes track', async () => {
      mockEngine.setTrackMute.mockResolvedValue({ ok: true });

      const result = await dsl_track_mute.handler({ trackId: '{guid-1}', mute: true });

      expect(mockEngine.setTrackMute).toHaveBeenCalledWith('{guid-1}', true);
      expect(result.success).toBe(true);
      expect(result.message).toContain('muted');
    });

    it('unmutes track', async () => {
      mockEngine.setTrackMute.mockResolvedValue({ ok: true });

      const result = await dsl_track_mute.handler({ trackId: '{guid-1}', mute: false });

      expect(result.success).toBe(true);
      expect(result.message).toContain('unmuted');
    });

    it('engine failure returns { success: false }', async () => {
      mockEngine.setTrackMute.mockResolvedValue({ ok: false, error: 'error' });

      const result = await dsl_track_mute.handler({ trackId: '{guid-1}', mute: true });

      expect(result.success).toBe(false);
    });
  });

  // --- dsl_track_solo ---

  describe('dsl_track_solo', () => {
    it('solos track', async () => {
      mockEngine.setTrackSolo.mockResolvedValue({ ok: true });

      const result = await dsl_track_solo.handler({ trackId: '{guid-1}', solo: true });

      expect(mockEngine.setTrackSolo).toHaveBeenCalledWith('{guid-1}', true);
      expect(result.success).toBe(true);
      expect(result.message).toContain('soloed');
    });

    it('unsolos track', async () => {
      mockEngine.setTrackSolo.mockResolvedValue({ ok: true });

      const result = await dsl_track_solo.handler({ trackId: '{guid-1}', solo: false });

      expect(result.success).toBe(true);
      expect(result.message).toContain('unsoloed');
    });
  });

  // --- dsl_track_volume ---

  describe('dsl_track_volume', () => {
    it('sets volume via slider→dB conversion', async () => {
      mockEngine.setTrackVolume.mockResolvedValue({ ok: true });

      const result = await dsl_track_volume.handler({ trackId: '{guid-1}', volume: 0.5 });

      expect(mockEngine.setTrackVolume).toHaveBeenCalled();
      const [calledTrackId, calledDb] = mockEngine.setTrackVolume.mock.calls[0] as [string, number];
      expect(calledTrackId).toBe('{guid-1}');
      // sliderToDb(0.5) is well below 0 dB but above -inf
      expect(typeof calledDb).toBe('number');
      expect(Number.isFinite(calledDb)).toBe(true);

      expect(result.success).toBe(true);
      expect(result.changes?.volume).toBe(0.5);
      expect(result.changes?.trackName).toBe('Some Track');
    });

    it('rejects volume out of range (1.5)', async () => {
      const result = await dsl_track_volume.handler({ trackId: '{guid-1}', volume: 1.5 });

      expect(result.success).toBe(false);
      expect(result.error).toContain('volume must be a number in [0, 1]');
      expect(mockEngine.setTrackVolume).not.toHaveBeenCalled();
    });

    it('rejects negative volume', async () => {
      const result = await dsl_track_volume.handler({ trackId: '{guid-1}', volume: -0.1 });

      expect(result.success).toBe(false);
      expect(mockEngine.setTrackVolume).not.toHaveBeenCalled();
    });

    it('rejects non-numeric volume', async () => {
      const result = await dsl_track_volume.handler({ trackId: '{guid-1}', volume: 'loud' });

      expect(result.success).toBe(false);
      expect(mockEngine.setTrackVolume).not.toHaveBeenCalled();
    });

    it('engine failure returns { success: false }', async () => {
      mockEngine.setTrackVolume.mockResolvedValue({ ok: false, error: 'engine boom' });

      const result = await dsl_track_volume.handler({ trackId: '{guid-1}', volume: 0.75 });

      expect(result.success).toBe(false);
      expect(result.error).toContain('engine boom');
    });
  });

  // --- dsl_track_pan ---

  describe('dsl_track_pan', () => {
    it('sets pan via engine and emits track:pan-changed', async () => {
      mockEngine.setTrackPan.mockResolvedValue({ ok: true });

      const result = await dsl_track_pan.handler({ trackId: '{guid-1}', pan: -0.5 });

      expect(result.success).toBe(true);
      expect(mockEngine.setTrackPan).toHaveBeenCalledWith('{guid-1}', -0.5);
      expect(result.changes).toEqual(
        expect.objectContaining({ pan: -0.5, trackId: '{guid-1}' })
      );
      expect(result.events).toEqual([
        expect.objectContaining({ type: 'track:pan-changed' }),
      ]);
    });

    it('accepts boundary values -1 and +1', async () => {
      mockEngine.setTrackPan.mockResolvedValue({ ok: true });
      const left = await dsl_track_pan.handler({ trackId: '{guid-1}', pan: -1 });
      const right = await dsl_track_pan.handler({ trackId: '{guid-1}', pan: 1 });
      expect(left.success).toBe(true);
      expect(right.success).toBe(true);
    });

    it('rejects pan > 1', async () => {
      const result = await dsl_track_pan.handler({ trackId: '{guid-1}', pan: 1.5 });
      expect(result.success).toBe(false);
      expect(mockEngine.setTrackPan).not.toHaveBeenCalled();
    });

    it('rejects pan < -1', async () => {
      const result = await dsl_track_pan.handler({ trackId: '{guid-1}', pan: -1.5 });
      expect(result.success).toBe(false);
      expect(mockEngine.setTrackPan).not.toHaveBeenCalled();
    });

    it('rejects non-numeric pan', async () => {
      const result = await dsl_track_pan.handler({ trackId: '{guid-1}', pan: 'left' });
      expect(result.success).toBe(false);
      expect(mockEngine.setTrackPan).not.toHaveBeenCalled();
    });

    it('engine failure returns { success: false }', async () => {
      mockEngine.setTrackPan.mockResolvedValue({ ok: false, error: 'engine bad' });
      const result = await dsl_track_pan.handler({ trackId: '{guid-1}', pan: 0 });
      expect(result.success).toBe(false);
      expect(result.error).toContain('engine bad');
    });
  });

  // --- dsl_track_rename ---

  describe('dsl_track_rename', () => {
    it('renames track via engine and emits track:renamed', async () => {
      mockEngine.setTrackName.mockResolvedValue({ ok: true });

      const result = await dsl_track_rename.handler({
        trackId: '{guid-1}',
        name: 'New Bass',
      });

      expect(result.success).toBe(true);
      expect(mockEngine.setTrackName).toHaveBeenCalledWith('{guid-1}', 'New Bass');
      expect(result.changes).toEqual(
        expect.objectContaining({ displayName: 'New Bass' })
      );
      expect(result.events).toEqual([
        expect.objectContaining({ type: 'track:renamed' }),
      ]);
    });

    it('rejects empty name', async () => {
      const result = await dsl_track_rename.handler({
        trackId: '{guid-1}',
        name: '   ',
      });
      expect(result.success).toBe(false);
      expect(mockEngine.setTrackName).not.toHaveBeenCalled();
    });

    it('engine failure returns { success: false }', async () => {
      mockEngine.setTrackName.mockResolvedValue({ ok: false, error: 'rename failed' });
      const result = await dsl_track_rename.handler({
        trackId: '{guid-1}',
        name: 'X',
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('rename failed');
    });
  });

  // --- track_set_output (Phase 4 — mirrors track:setOutputDevice) ---

  describe('track_set_output', () => {
    beforeEach(() => {
      mockEngine.setTrackOutputDevice.mockResolvedValue({ ok: true });
    });

    it('is scene-scoped, deferred, and declares the track:output-changed event', () => {
      expect(track_set_output.scope).toBe('scene');
      expect(track_set_output.deferLoading).toBe(true);
      expect(track_set_output.emits).toContain('track:output-changed');
    });

    it('resolves the selector and routes the engine track id (never the name)', async () => {
      const result = await track_set_output.handler({
        track: 'My Bass',
        deviceId: 'External Interface',
      });

      expect(result.success).toBe(true);
      expect(mockEngine.setTrackOutputDevice).toHaveBeenCalledWith(
        '{abcd-1234}',
        'External Interface'
      );
      expect(result.changes).toEqual({
        track: 'My Bass',
        trackId: '{abcd-1234}',
        deviceId: 'External Interface',
      });
      expect(result.events).toEqual([
        expect.objectContaining({
          type: 'track:output-changed',
          payload: { trackId: '{abcd-1234}', deviceId: 'External Interface' },
        }),
      ]);
    });

    it('rejects a missing deviceId with a discovery pointer (engine untouched)', async () => {
      const result = await track_set_output.handler({ track: 'My Bass' });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('validation_failed');
      expect(result.remediation?.mcp).toEqual({ tool: 'audio_list_devices', args: {} });
      expect(mockEngine.setTrackOutputDevice).not.toHaveBeenCalled();
    });

    it('unresolvable selector fails via findTrackBySelector (engine untouched)', async () => {
      const result = await track_set_output.handler({
        track: 'zzz-no-such-track',
        deviceId: 'dev-1',
      });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('track_not_found');
      expect(mockEngine.setTrackOutputDevice).not.toHaveBeenCalled();
    });

    it('no project bound → no_project_bound remediation', async () => {
      mockProjectBindingService.getCurrentProject.mockReturnValue(null);
      const result = await track_set_output.handler({
        track: 'My Bass',
        deviceId: 'dev-1',
      });
      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('no_project_bound');
    });

    it('engine refusal maps to validation_failed with a device-discovery pointer', async () => {
      mockEngine.setTrackOutputDevice.mockResolvedValue({ ok: false, error: 'unknown device' });
      const result = await track_set_output.handler({
        track: 'My Bass',
        deviceId: 'bogus',
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('unknown device');
      expect(result.remediation?.category).toBe('validation_failed');
    });
  });
});
