/**
 * play_scene workflow spec — TDD.
 *
 * One-call wrapper for starting scene playback. Gates on all the invisible
 * prerequisites (project, scene, scene-has-tracks) and then delegates to
 * the existing transport-play path.
 *
 * v1 scope: deck='preview' only (loop-a / headphones). D-674: deck='main'
 * (render + play on loop-b, Deck B) is retired and refused with DECK_B_RETIRED.
 *
 * Section 5 of docs-ai-planning/ai-orchestration-design.md.
 */

const mockGetCurrentProject = jest.fn<any>();
const mockTransportPlay = jest.fn<any>();
/** S-111: the workflow plays through runDeckPlay (the composer Play button's path); it stands in and starts the transport. */
const mockRunDeckPlay = jest.fn<any>();
jest.mock('../../ipc-handlers/deck', () => ({
  runDeckPlay: async (req: unknown) => {
    mockRunDeckPlay(req);
    const r = await mockTransportPlay();
    return r?.ok ? { success: true } : { success: false, error: r?.error };
  },
}));
const mockGetSceneInfo = jest.fn<any>();
const mockGetSceneList = jest.fn<any>();
const mockSetSceneMute = jest.fn<any>();
const mockSwitchActiveScene = jest.fn<any>();
const mockTransportPrepare = jest.fn<any>();
const mockTransportIsGraphReady = jest.fn<any>();
const mockFindSceneByAnySelector = jest.fn<any>();
const mockListScenesInCurrentProject = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve({
    transportPlay: (...a: unknown[]) => mockTransportPlay(...a),
    getSceneInfo: (...a: unknown[]) => mockGetSceneInfo(...a),
    getSceneList: (...a: unknown[]) => mockGetSceneList(...a),
    setSceneMute: (...a: unknown[]) => mockSetSceneMute(...a),
    transportPrepare: (...a: unknown[]) => mockTransportPrepare(...a),
    transportIsGraphReady: (...a: unknown[]) => mockTransportIsGraphReady(...a),
  }),
}));
// engine-load-guard: new engineReady gate reads from it. Default to "ready".
jest.mock('../../services/engine-load-guard', () => ({
  checkEngineReadyForLoad: () => ({ allowed: true }),
  waitForEngineReady: async () => true,
}));
// midi-readiness-check needs the DB; mock to always-ready in unit tests so
// the scene-tracks-have-MIDI step doesn't trip the "Database not initialized"
// error path. Integration tests cover the real DB-backed behavior.
jest.mock('../midi-readiness-check', () => ({
  checkSceneMidiReadiness: jest
    .fn<any>()
    .mockResolvedValue({ success: true, data: { trackCount: 2, missingMidi: [] } }),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { runPlayScene, playSceneWorkflow } from '../play-scene';

describe('play_scene workflow', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: 'scene-1',
    });
    mockGetSceneInfo.mockResolvedValue({
      ok: true,
      data: { trackIds: ['t-1', 't-2'] },
    });
    mockGetSceneList.mockResolvedValue({
      ok: true,
      data: [
        { id: 'scene-1', name: 'scene-1' },
        { id: 'scene-2', name: 'scene-2' },
      ],
    });
    mockSetSceneMute.mockResolvedValue({ ok: true });
    mockTransportPlay.mockResolvedValue({ ok: true });
    mockSwitchActiveScene.mockResolvedValue(undefined);
    mockTransportPrepare.mockResolvedValue({ ok: true, data: { graphReady: true } });
    mockTransportIsGraphReady.mockResolvedValue({ ok: true, data: { graphReady: true } });
    // DB-first resolver default: a row exists for whatever selector the test
    // passes, with engineSceneId === selector (matches the engine list where
    // id===name in these tests). Individual tests override per-call.
    mockFindSceneByAnySelector.mockImplementation((selector: string) => ({
      id: selector,
      displayName: selector,
      engineSceneId: selector,
    }));
    mockListScenesInCurrentProject.mockReturnValue([
      { id: 'scene-1', displayName: 'scene-1', engineSceneId: 'scene-1' },
      { id: 'scene-2', displayName: 'scene-2', engineSceneId: 'scene-2' },
    ]);
  });

  // ---------------------------------------------------------------------------
  // Default behavior (plays active scene)
  // ---------------------------------------------------------------------------

  describe('default (no args — plays active scene)', () => {
    it('calls transport.play when a scene is active with tracks', async () => {
      const result = await runPlayScene({});
      expect(result.success).toBe(true);
      expect(mockTransportPlay).toHaveBeenCalled();
      expect(mockRunDeckPlay).toHaveBeenCalledWith(expect.objectContaining({ deckId: 'loop-a', contentType: 'scene' })); // S-111
    });

    it('returns a semantic summary', async () => {
      const result = await runPlayScene({});
      expect(result.changes?.playing).toBe(true);
      expect(result.changes?.sceneId).toBe('scene-1');
    });
  });

  // ---------------------------------------------------------------------------
  // Named-scene form (switches + plays)
  // ---------------------------------------------------------------------------

  describe('explicit sceneName', () => {
    it('switches to the named scene before playing', async () => {
      const result = await runPlayScene({ sceneName: 'scene-2' });

      expect(result.success).toBe(true);
      // Should have muted non-target scenes and unmuted the target
      expect(mockSetSceneMute).toHaveBeenCalledWith('scene-1', true);
      expect(mockSetSceneMute).toHaveBeenCalledWith('scene-2', false);
      expect(mockTransportPlay).toHaveBeenCalled();
      expect(result.changes?.sceneId).toBe('scene-2');
    });

    it('fails with changes.availableScenes when the name does not match', async () => {
      // DB miss: no row with id/display_name/name === 'Missing'.
      mockFindSceneByAnySelector.mockReturnValue(null);
      const result = await runPlayScene({ sceneName: 'Missing' });
      expect(result.success).toBe(false);
      expect(result.suggestion).toContain('scene-1');
      expect(result.suggestion).toContain('scene-2');
      expect(mockTransportPlay).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Prerequisites
  // ---------------------------------------------------------------------------

  describe('prerequisites', () => {
    it('fails when no project is bound', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await runPlayScene({});
      expect(result.success).toBe(false);
      expect(result.suggestion).toMatch(/create_project|switch_project/);
      expect(mockTransportPlay).not.toHaveBeenCalled();
    });

    it('fails when no active scene exists', async () => {
      mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'T', activeSceneId: null });
      const result = await runPlayScene({});
      expect(result.success).toBe(false);
      expect(result.suggestion).toMatch(/scene_create|scene_activate/);
    });

    it('fails with helpful suggestion when the scene has no tracks', async () => {
      mockGetSceneInfo.mockResolvedValue({ ok: true, data: { trackIds: [] } });
      const result = await runPlayScene({});
      expect(result.success).toBe(false);
      expect(result.suggestion).toMatch(/dsl_track_create|compose_scene/);
      expect(mockTransportPlay).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Engine failures
  // ---------------------------------------------------------------------------

  describe('engine failures', () => {
    it('surfaces transport.play failures with error + suggestion', async () => {
      mockTransportPlay.mockResolvedValue({ ok: false, error: 'engine busy' });
      const result = await runPlayScene({});
      expect(result.success).toBe(false);
      expect(result.error).toContain('engine busy');
    });
  });

  // ---------------------------------------------------------------------------
  // Rejects main-deck routing in v1 (explicit scope boundary)
  // ---------------------------------------------------------------------------

  describe('deck parameter', () => {
    it('accepts deck="preview" (default, uses cue/loop-a path)', async () => {
      const result = await runPlayScene({ deck: 'preview' });
      expect(result.success).toBe(true);
      expect(mockTransportPlay).toHaveBeenCalled();
    });

    it('D-674: refuses deck="main" (Deck B) with DECK_B_RETIRED before anything runs', async () => {
      const result = await runPlayScene({ deck: 'main', sceneName: 'scene-2' });
      expect(result).toMatchObject({ success: false, action: 'play_scene', error: 'DECK_B_RETIRED' });
      expect(result.message).toBe('Deck B (the performance deck) is retired (D-674); use loop-a / the scene transport.');
      expect(mockTransportPlay).not.toHaveBeenCalled();
      expect(mockSetSceneMute).not.toHaveBeenCalled();
      expect(mockGetSceneList).not.toHaveBeenCalled();
    });
  });

  describe('workflow definition', () => {
    it('has stable id and abort strategy', () => {
      expect(playSceneWorkflow.id).toBe('play_scene');
      // play_scene has no destructive mutations to undo, so abort is
      // the right strategy — errors stop the chain but nothing is rolled back.
      expect(playSceneWorkflow.onError).toBe('abort');
    });
  });
});
