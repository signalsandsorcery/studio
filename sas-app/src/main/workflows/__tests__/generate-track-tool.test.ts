/**
 * generate_track workflow spec.
 *
 * Atomic chain: project → scene → track → MIDI. Test cases:
 *   1. happy path with a bound project + active scene → just creates track
 *   2. happy path with bound project but no active scene → auto-creates scene
 *   3. unbound project → returns the prereq chain (no partial work)
 *   4. MIDI failure → rolls back track (and auto-created scene if any)
 */

const mockGetCurrentProject = jest.fn<any>();
const mockCreateScene = jest.fn<any>();
const mockDeleteScene = jest.fn<any>();
const mockCreateTrack = jest.fn<any>();
const mockEngineDeleteTrack = jest.fn<any>();
const mockEngineDeleteScene = jest.fn<any>();
const mockGenerateMidi = jest.fn<any>();
const mockGetSceneList = jest.fn<any>();
const mockGetTrackList = jest.fn<any>();

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../services/scene-service', () => ({
  createSceneWithEngine: (...args: unknown[]) => mockCreateScene(...args),
  deleteSceneWithEngine: (...args: unknown[]) => mockDeleteScene(...args),
}));

jest.mock('../../services/track-service', () => ({
  createTrackWithEngine: (...args: unknown[]) => mockCreateTrack(...args),
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      deleteTrack: (...args: unknown[]) => mockEngineDeleteTrack(...args),
      deleteScene: (...args: unknown[]) => mockEngineDeleteScene(...args),
      transportSetBPM: () => Promise.resolve({ ok: true }),
      getSceneList: (...args: unknown[]) => mockGetSceneList(...args),
      getTrackList: (...args: unknown[]) => mockGetTrackList(...args),
    }),
}));

jest.mock('../../tools/generation-midi-tools', () => ({
  generateMidi: (...args: unknown[]) => mockGenerateMidi(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { runGenerateTrack, generateTrackTool } from '../generate-track-tool';

describe('runGenerateTrack', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetSceneList.mockResolvedValue({ ok: true, data: [] });
    mockGetTrackList.mockResolvedValue({ ok: true, data: [] });
    mockCreateScene.mockResolvedValue({
      dbScene: { id: 'db-s1', displayName: 'Scene 1' },
      engineSceneId: 'scene-1',
    });
    mockCreateTrack.mockImplementation(async (args: { name: string }) => ({
      trackId: `track-${args.name}`,
      engineTrackId: `track-${args.name}`,
      trackName: args.name,
      fromPool: false,
    }));
    mockGenerateMidi.mockResolvedValue({
      success: true,
      action: 'generate_midi',
      message: 'ok',
      changes: { notes_generated: 16 },
    });
  });

  it('creates a track when a project + active scene already exist', async () => {
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: 'scene-active',
    });
    const result = await runGenerateTrack({ role: 'bass', prompt: 'walking bass' });
    expect(result.success).toBe(true);
    expect(mockCreateScene).not.toHaveBeenCalled();
    expect(mockCreateTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Bass',
        role: 'bass',
        engineSceneId: 'scene-active',
        // Forwarded so tracks.prompt persists for chat/CLI compose flows
        prompt: 'walking bass',
      }),
    );
    expect((result.changes as Record<string, unknown>)?.sceneCreated).toBe(false);
  });

  it('auto-creates a scene when none is active', async () => {
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: null,
    });
    const result = await runGenerateTrack({
      role: 'keys',
      prompt: 'warm pads',
      sceneName: 'Verse',
    });
    expect(result.success).toBe(true);
    expect(mockCreateScene).toHaveBeenCalledWith('Verse');
    expect((result.changes as Record<string, unknown>)?.sceneCreated).toBe(true);
  });

  it('returns the prereq chain when no project is bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const result = await runGenerateTrack({ role: 'bass', prompt: 'walking bass' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('No project bound');
    expect(result.remediation?.prerequisiteChain).toBeDefined();
    expect(result.remediation?.prerequisiteChain?.[0].id).toBe('project_bound');
    expect(result.remediation?.prerequisiteChain?.[0].status).toBe('missing');
    // No partial work should have happened
    expect(mockCreateScene).not.toHaveBeenCalled();
    expect(mockCreateTrack).not.toHaveBeenCalled();
  });

  it('rolls back the track + auto-created scene when MIDI generation fails', async () => {
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: null,
    });
    mockGenerateMidi.mockResolvedValueOnce({
      success: false,
      action: 'generate_midi',
      error: 'LLM unavailable',
    });
    const result = await runGenerateTrack({ role: 'lead', prompt: 'soaring' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('LLM unavailable');
    expect(mockEngineDeleteTrack).toHaveBeenCalled();
    expect(mockDeleteScene).toHaveBeenCalled();
  });

  it('rolls back only the track when the active scene was already there', async () => {
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: 'scene-keep',
    });
    mockGenerateMidi.mockResolvedValueOnce({
      success: false,
      action: 'generate_midi',
      error: 'failed',
    });
    await runGenerateTrack({ role: 'bass', prompt: 'walking bass' });
    expect(mockEngineDeleteTrack).toHaveBeenCalledTimes(1);
    expect(mockDeleteScene).not.toHaveBeenCalled();
  });
});

describe('generateTrackTool registration', () => {
  it('declares the expected name + scope-friendly schema', () => {
    expect(generateTrackTool.name).toBe('generate_track');
    expect(generateTrackTool.inputSchema.required).toEqual(['role', 'prompt']);
    expect(generateTrackTool.cli?.command).toBe('generate track');
  });

  it('rejects calls missing role or prompt with a friendly hint', async () => {
    const result = await generateTrackTool.handler({});
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/role|prompt/i);
  });
});
