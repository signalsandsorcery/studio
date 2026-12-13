/**
 * Unit tests for preview-tools (sas_render_preview).
 *
 * Mocks audio-preview-service + project binding. Tests:
 *   - happy path: returns audio envelope on success
 *   - no_scene error → useful suggestion
 *   - engine_unreachable error → useful suggestion
 *   - prereq chain on no project bound
 *   - passes refresh + bpm + bars through to service
 */

const mockGetOrRender = jest.fn<any>();
const mockGetCurrentProject = jest.fn<any>();

jest.mock('../../services/audio-preview-service', () => ({
  getOrRender: (...args: unknown[]) => mockGetOrRender(...args),
}));

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

// Engine + DB mocks for prereq-chain attach. The scene folder is named by the
// scene's DB id ('s1'); '2001' is a deck clone of it (S-346).
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      getSceneList: () =>
        Promise.resolve({
          ok: true,
          data: [
            { id: '1001', name: 's1' },
            { id: '2001', name: 'perf_s1' },
          ],
        }),
      getTrackList: () => Promise.resolve({ ok: true, data: [] }),
    }),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { sas_render_preview } from '../preview-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockGetCurrentProject.mockReturnValue({
    id: 'p1',
    name: 'Test',
    activeSceneId: 's1',
    tempo: 120,
  });
});

describe('sas_render_preview', () => {
  it('returns audio envelope on success', async () => {
    mockGetOrRender.mockResolvedValue({
      ok: true,
      preview: {
        url: 'file:///r.wav',
        durationSeconds: 8.0,
        sampleRate: 44100,
        contentHash: 'h-1',
        summary: '4 bars, Verse, A minor, ~120 BPM',
        cacheHit: false,
        staleness: 'rendered_now',
      },
    });
    const r = await sas_render_preview.handler({ sceneId: 's1' });
    expect(r.success).toBe(true);
    const c = r.changes as any;
    expect(c.audio.url).toBe('file:///r.wav');
    expect(c.audio.summary).toContain('Verse');
    expect(c.sceneId).toBe('s1');
  });

  it('forwards sceneId/refresh/bpm/bars through to the service', async () => {
    mockGetOrRender.mockResolvedValue({
      ok: true,
      preview: {
        url: 'file:///r.wav',
        durationSeconds: 4,
        sampleRate: 44100,
        contentHash: 'h',
        summary: '4 bars',
        cacheHit: true,
        staleness: 'fresh',
      },
    });
    await sas_render_preview.handler({
      sceneId: 's1',
      refresh: true,
      bpm: 90,
      bars: 8,
    });
    expect(mockGetOrRender).toHaveBeenCalledWith({
      sceneId: 's1',
      trackId: undefined,
      refresh: true,
      bpm: 90,
      bars: 8,
    });
  });

  it('returns no_scene error with hint suggestion', async () => {
    mockGetOrRender.mockResolvedValue({
      ok: false,
      error: 'getOrRender requires sceneId or trackId',
      code: 'no_scene',
    });
    const r = await sas_render_preview.handler({});
    expect(r.success).toBe(false);
    expect(r.suggestion).toContain('sceneId or trackId');
  });

  it('returns engine_unreachable error with hint', async () => {
    mockGetOrRender.mockResolvedValue({
      ok: false,
      error: 'engine offline',
      code: 'engine_unreachable',
    });
    const r = await sas_render_preview.handler({ sceneId: 's1' });
    expect(r.success).toBe(false);
    expect(r.suggestion).toContain('engine');
  });

  it('returns prereq chain when no project bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const r = await sas_render_preview.handler({ sceneId: 's1' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('No project bound');
    expect(r.remediation?.prerequisiteChain).toBeDefined();
  });

  it('returns trackId in changes when called with trackId', async () => {
    mockGetOrRender.mockResolvedValue({
      ok: true,
      preview: {
        url: 'file:///t.wav',
        durationSeconds: 4,
        sampleRate: 44100,
        contentHash: 'h',
        summary: 'track preview',
        cacheHit: false,
        staleness: 'rendered_now',
      },
    });
    const r = await sas_render_preview.handler({ trackId: 't-abc' });
    expect(r.success).toBe(true);
    const c = r.changes as any;
    expect(c.trackId).toBe('t-abc');
    expect(c.sceneId).toBeUndefined();
  });

  describe('S-346: the scene selector resolves to one of this project\'s scenes', () => {
    it('a deck clone id or name is a plain not-found — nothing is rendered', async () => {
      for (const sceneId of ['2001', 'perf_s1']) {
        const r = await sas_render_preview.handler({ sceneId });
        expect(r.success).toBe(false);
        expect(r.error).toBe('Scene not found');
      }
      expect(mockGetOrRender).not.toHaveBeenCalled();
    });

    it('the scene\'s engine id resolves to its DB id for the preview', async () => {
      mockGetOrRender.mockResolvedValue({
        ok: true,
        preview: { url: 'file:///r.wav', durationSeconds: 4, sampleRate: 48000, contentHash: 'h', summary: '4 bars', cacheHit: false, staleness: 'rendered_now' },
      });
      await sas_render_preview.handler({ sceneId: '1001' });
      expect(mockGetOrRender).toHaveBeenCalledWith(expect.objectContaining({ sceneId: 's1' }));
    });
  });
});
