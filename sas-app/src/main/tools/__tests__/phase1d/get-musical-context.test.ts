/**
 * get_musical_context spec — TDD.
 *
 * Returns the active scene's {key, bpm, chordProgression, genre}. Read-only.
 * Key source of information for an agent asked "what's the BPM?" or "what
 * key is this in?"
 *
 * Wires:
 *   - projectBindingService.getCurrentProject() — for activeSceneId
 *   - projectBindingService.getSceneMusicalContext(sceneId) — new method
 *     that joins loop_sections + chord_progressions
 *   - engine.transportGetBPM() — real-time BPM (may drift from DB)
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockBinding = {
  getCurrentProject: jest.fn<any>(),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockEngine = {
  transportGetBPM: jest.fn<any>(),
};

jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockBinding,
}));
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

import { get_musical_context } from '../../musical-context-tools';

describe('get_musical_context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBinding.getCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: 'scene-1',
    });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 90 });
  });

  it('fails with suggestion when no project is bound', async () => {
    mockBinding.getCurrentProject.mockReturnValue(null);
    const result = await get_musical_context.handler({});
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/create_project|switch_project/);
  });

  it('fails with suggestion when no active scene exists', async () => {
    mockBinding.getCurrentProject.mockReturnValue({ id: 'p1', name: 'T', activeSceneId: null });
    const result = await get_musical_context.handler({});
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_active_scene');
    expect(result.remediation?.mcp?.tool).toBe('scene_create');
  });

});
