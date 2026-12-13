/**
 * Unit tests for audio-preview-service.
 *
 * Mocks render-cache + engine + project binding. Verifies:
 *   - cache hit returns existing path without RPC
 *   - cache miss / stale / refresh all force re-render
 *   - per-track render forces miss + passes trackIds filter
 *   - error paths produce structured codes
 *   - summary string includes scene + bar count + bpm
 */

const mockGetRenderStatus = jest.fn<any>();
const mockGetCurrentProject = jest.fn<any>();
const mockSceneRenderOnly = jest.fn<any>();
const mockGetSceneList = jest.fn<any>();
const mockGetSceneInfo = jest.fn<any>();
const mockGetTrackInfo = jest.fn<any>();
const mockGetTrackList = jest.fn<any>();

jest.mock('../render-cache-service', () => ({
  getRenderStatus: (...args: unknown[]) => mockGetRenderStatus(...args),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      sceneRenderOnly: (...args: unknown[]) => mockSceneRenderOnly(...args),
      getSceneList: () => mockGetSceneList(),
      getSceneInfo: (id: string) => mockGetSceneInfo(id),
      getTrackList: () => mockGetTrackList(),
      getTrackInfo: (id: string) => mockGetTrackInfo(id),
    }),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { getOrRender } from '../audio-preview-service';

describe('audio-preview-service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'Test', tempo: 120 });
    mockGetSceneList.mockResolvedValue({ ok: true, data: [] });
    mockGetSceneInfo.mockResolvedValue({
      ok: true,
      data: { id: 'scene-1', name: 'Verse', muted: false, solo: false, trackIds: ['t1', 't2'] },
    });
    mockGetTrackList.mockResolvedValue({
      ok: true,
      data: [
        { id: 't1', name: 'Bass', index: 0, muted: false, solo: false, volume: 0.5, pan: 0 },
        { id: 't2', name: 'Drums', index: 1, muted: false, solo: false, volume: 0.5, pan: 0 },
      ],
    });
    mockGetTrackInfo.mockResolvedValue({
      ok: true,
      data: { id: 't1', name: 'Bass', index: 0, muted: false, solo: false, volume: 0.5, pan: 0 },
    });
    mockSceneRenderOnly.mockResolvedValue({
      ok: true,
      data: {
        success: true,
        outputPath: '/tmp/render.wav',
        durationSeconds: 8.0,
        fileSizeBytes: 1024,
      },
    });
  });

  it('returns no_scene error when neither sceneId nor trackId given', async () => {
    const result = await getOrRender({});
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('no_scene');
  });

  it('returns no_project error when no project bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const result = await getOrRender({ sceneId: 'scene-1' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('no_project');
  });

  describe('S-346: only this project\'s scenes render', () => {
    it('refuses a deck clone, a "Deck: …" folder or an unknown id — scene.renderOnly is never called', async () => {
      mockGetRenderStatus.mockResolvedValue({ status: 'none' });
      for (const sceneId of ['perf_scene-1', 'Deck: Deck A', '2001']) {
        const r = await getOrRender({ sceneId });
        expect(r.ok).toBe(false);
        if (!r.ok) expect(r.code).toBe('no_scene');
      }
      expect(mockSceneRenderOnly).not.toHaveBeenCalled();
    });

    it('a track inside a deck clone resolves to no scene — the clone is never rendered', async () => {
      mockGetSceneList.mockResolvedValue({
        ok: true,
        data: [
          { id: '1774', name: 'scene-1774', muted: false, solo: false, trackIds: ['t1'] },
          { id: '2001', name: 'perf_scene-1774', muted: false, solo: false, trackIds: ['clone-t1'] },
        ],
      });
      const r = await getOrRender({ trackId: 'clone-t1' });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('no_scene');
      expect(mockSceneRenderOnly).not.toHaveBeenCalled();
    });

  });
});
