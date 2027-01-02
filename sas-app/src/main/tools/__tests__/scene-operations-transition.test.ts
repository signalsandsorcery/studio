/**
 * Tests for create_transition_scene (parity plan Phase 1).
 *
 * Mocks transition-scene-service + the engine/project-binding boundaries the
 * REAL findSceneBySelector prerequisite helper runs against (same style as
 * scene-operations.test.ts — the prerequisites module is NOT mocked; selector
 * failures are produced by shaping the engine scene list).
 */

const mockEngine = {
  getSceneList: jest.fn<any>(),
  getSceneInfo: jest.fn<any>(),
  getTrackList: jest.fn<any>(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
}));

const mockDbSceneIdFromAnyId = jest.fn<any>();
jest.mock('../../services/scene-service', () => ({
  createSceneWithEngine: jest.fn(),
  deleteSceneWithEngine: jest.fn(),
  duplicateSceneWithEngine: jest.fn(),
  getSceneBars: jest.fn(),
  setSceneBars: jest.fn(),
  dbSceneIdFromAnyId: (...args: unknown[]) => mockDbSceneIdFromAnyId(...args),
  ALLOWED_SCENE_BARS: [2, 4, 8, 16],
}));

const mockCreateTransitionScene = jest.fn<any>();
jest.mock('../../services/transition-scene-service', () => ({
  createTransitionScene: (...args: unknown[]) => mockCreateTransitionScene(...args),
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
import { create_transition_scene } from '../scene-operations';

/** The service's happy-path result shape. */
function okServiceResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    success: true,
    partial: false,
    scene: {
      id: 'db-transition-1',
      engineSceneId: 'eng-transition-1',
      name: 'Verse → Drop',
      displayName: 'Verse → Drop',
      sceneType: 'transition',
      transitionFromSceneId: 'db-a',
      transitionToSceneId: 'db-b',
      barLength: 4,
      key: 'C minor',
    },
    ...overrides,
  };
}

describe('create_transition_scene', () => {
  beforeEach(() => {
    jest.clearAllMocks();

    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-1',
      name: 'Test Project',
      activeSceneId: 'scene-1',
    });

    // Engine scene list the REAL findSceneBySelector resolves against.
    mockEngine.getSceneList.mockResolvedValue({
      ok: true,
      data: [
        { id: 'scene-1', name: 'scene-1' },
        { id: 'scene-2', name: 'scene-2' },
      ],
    });
    mockEngine.getTrackList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.getSceneInfo.mockResolvedValue({ ok: true, data: { trackIds: [] } });

    // Engine id → DB UUID mapping.
    mockDbSceneIdFromAnyId.mockImplementation((anyId: string) =>
      anyId === 'scene-1' ? 'db-a' : anyId === 'scene-2' ? 'db-b' : null,
    );

    mockCreateTransitionScene.mockResolvedValue(okServiceResult());
  });

  it('happy path: resolves both selectors, calls the service, returns the full changes shape', async () => {
    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'scene-2',
    });

    expect(result.success).toBe(true);
    expect(mockCreateTransitionScene).toHaveBeenCalledWith('db-a', 'db-b', 4);
    expect(result.message).toBe("Created transition 'Verse → Drop' (C minor, 4 bars)");
    expect(result.changes).toEqual({
      sceneId: 'db-transition-1',
      engineSceneId: 'eng-transition-1',
      name: 'Verse → Drop',
      sceneType: 'transition',
      transitionFromSceneId: 'db-a',
      transitionToSceneId: 'db-b',
      barLength: 4,
      key: 'C minor',
      partial: false,
    });
    expect(result.events).toEqual([
      expect.objectContaining({
        type: 'scene:created',
        payload: { sceneId: 'eng-transition-1', name: 'Verse → Drop' },
      }),
    ]);
  });

  it('passes a non-default barLength through to the service', async () => {
    mockCreateTransitionScene.mockResolvedValue(
      okServiceResult({
        scene: { ...(okServiceResult().scene as Record<string, unknown>), barLength: 8 },
      }),
    );

    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'scene-2',
      barLength: 8,
    });

    expect(result.success).toBe(true);
    expect(mockCreateTransitionScene).toHaveBeenCalledWith('db-a', 'db-b', 8);
    expect(result.changes?.barLength).toBe(8);
  });

  it('appends the partial suffix to the message when the contract LLM was unavailable', async () => {
    mockCreateTransitionScene.mockResolvedValue(okServiceResult({ partial: true }));

    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'scene-2',
    });

    expect(result.success).toBe(true);
    expect(result.changes?.partial).toBe(true);
    expect(result.message).toBe(
      "Created transition 'Verse → Drop' (C minor, 4 bars) — the AI did not answer, so a plain chord progression in the key was used",
    );
  });

  it('rejects an invalid barLength synchronously without resolving or creating', async () => {
    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'scene-2',
      barLength: 6,
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('barLength must be one of');
    expect(mockEngine.getSceneList).not.toHaveBeenCalled();
    expect(mockCreateTransitionScene).not.toHaveBeenCalled();
  });

  it('returns the prerequisite failure envelope when no project is bound', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);

    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'scene-2',
    });

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
    expect(mockCreateTransitionScene).not.toHaveBeenCalled();
  });

  it('surfaces the scene_not_found envelope when fromScene does not resolve', async () => {
    const result = await create_transition_scene.handler({
      fromScene: 'nonexistent',
      toScene: 'scene-2',
    });

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('scene_not_found');
    expect(mockCreateTransitionScene).not.toHaveBeenCalled();
  });

  it('surfaces the scene_not_found envelope when toScene does not resolve', async () => {
    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'nonexistent',
    });

    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('scene_not_found');
    expect(mockCreateTransitionScene).not.toHaveBeenCalled();
  });

  it('turnaround: identical selectors resolve once and reuse the same DB UUID', async () => {
    mockCreateTransitionScene.mockResolvedValue(
      okServiceResult({
        scene: {
          ...(okServiceResult().scene as Record<string, unknown>),
          transitionFromSceneId: 'db-a',
          transitionToSceneId: 'db-a',
        },
      }),
    );

    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'scene-1',
    });

    expect(result.success).toBe(true);
    // Single resolution: one engine scene-list read, one id mapping.
    expect(mockEngine.getSceneList).toHaveBeenCalledTimes(1);
    expect(mockDbSceneIdFromAnyId).toHaveBeenCalledTimes(1);
    expect(mockCreateTransitionScene).toHaveBeenCalledWith('db-a', 'db-a', 4);
  });

  it("fails when the resolved engine sceneId can't be mapped to a DB UUID", async () => {
    mockDbSceneIdFromAnyId.mockReturnValue(null);

    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'scene-2',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('engine_item_id');
    expect(mockCreateTransitionScene).not.toHaveBeenCalled();
  });

  it('maps a service failure to { success: false, error, suggestion }', async () => {
    mockCreateTransitionScene.mockResolvedValue({
      success: false,
      error: 'Failed to create transition scene: engine offline',
    });

    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'scene-2',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('engine offline');
    expect(result.suggestion).toBeDefined();
  });

  it('maps a thrown service error to { success: false }', async () => {
    mockCreateTransitionScene.mockRejectedValue(new Error('boom'));

    const result = await create_transition_scene.handler({
      fromScene: 'scene-1',
      toScene: 'scene-2',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('boom');
  });
});
