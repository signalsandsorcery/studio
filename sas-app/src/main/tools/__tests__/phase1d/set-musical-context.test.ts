/**
 * set_musical_context spec — TDD.
 *
 * Updates the active scene's BPM and/or chord progression. Emits
 * bpm:changed when BPM changes. Idempotent — same-key retry on failure
 * is safe (handled by ToolRegistry's IdempotencyCache).
 *
 * Either field is optional — the tool updates only what's provided.
 * An empty call is a no-op failure (no point in it).
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockBinding = {
  getCurrentProject: jest.fn<any>(),
  setSceneGenre: jest.fn<any>(),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockEngine = {
  transportGetBPM: jest.fn<any>(),
  transportSetBPM: jest.fn<any>(),
};

jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: mockBinding,
}));
jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));

import { set_musical_context } from '../../musical-context-tools';

describe('set_musical_context', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockBinding.getCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: 'scene-1',
    });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.transportSetBPM.mockResolvedValue({ ok: true });
    mockBinding.setSceneGenre.mockResolvedValue(undefined);
  });

  it('sets BPM only when only BPM is provided', async () => {
    const result = await set_musical_context.handler({ bpm: 90 });
    expect(result.success).toBe(true);
    expect(mockEngine.transportSetBPM).toHaveBeenCalledWith(90);
  });

  it('emits bpm:changed event when BPM is set', async () => {
    const result = await set_musical_context.handler({ bpm: 90 });
    const events = result.events ?? [];
    expect(events.some((e) => e.type === 'bpm:changed')).toBe(true);
  });

  it('rejects out-of-range BPM with a clear suggestion', async () => {
    const result = await set_musical_context.handler({ bpm: 9999 });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/range|out of range/i);
    expect(result.suggestion).toMatch(/20.*960|typical|BPM/i);
    expect(mockEngine.transportSetBPM).not.toHaveBeenCalled();
  });

  it('fails with a helpful message when called with no fields at all', async () => {
    const result = await set_musical_context.handler({});
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/bpm|key|chord|genre/);
  });

  it('fails with project-suggestion when no project is bound', async () => {
    mockBinding.getCurrentProject.mockReturnValue(null);
    const result = await set_musical_context.handler({ bpm: 90 });
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/create_project|switch_project/);
  });

  it('fails with scene-suggestion when no active scene exists', async () => {
    mockBinding.getCurrentProject.mockReturnValue({ id: 'p1', name: 'T', activeSceneId: null });
    const result = await set_musical_context.handler({ bpm: 90 });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_active_scene');
    expect(result.remediation?.mcp?.tool).toBe('scene_create');
  });

  it('rejects chord string with nothing parsable', async () => {
    const result = await set_musical_context.handler({
      key: 'A minor',
      chords: 'not a chord progression',
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/parse|chord/i);
  });
});
