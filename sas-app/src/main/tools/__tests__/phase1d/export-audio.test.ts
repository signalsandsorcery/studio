/**
 * export_audio spec — TDD.
 *
 * Render the active (or named) scene to a user-specified WAV path.
 *
 * Pipeline:
 *   1. Gate: project bound + scene exists + scene has tracks
 *   2. Render scene offline (engine.sceneRenderOnly writes a WAV in the
 *      cache dir — at the DEVICE sample rate, for the scene's own bars,
 *      never through the performance deck; excludeTrackIds via the
 *      include-list)
 *   3. Resolve output path (expand ~, ensure .wav extension)
 *   4. Check parent dir exists (else suggestion to the user)
 *   5. Overwrite guard (default off; explicit overwrite=true allowed)
 *   6. Copy cache WAV → user path
 *   7. Return semantic summary
 */

const mockGetCurrentProject = jest.fn<any>();
const mockGetSceneList = jest.fn<any>();
const mockGetSceneInfo = jest.fn<any>();
const mockGetBPM = jest.fn<any>();
const mockSceneRenderOnly = jest.fn<any>();
const mockTrackFilter = jest.fn<any>();
const mockSceneRow = jest.fn<any>();
const mockFsCopyFile = jest.fn<any>();
const mockFsAccess = jest.fn<any>();
// The project's scene rows as the selector reads them (S-346). Empty = the
// legacy fallback where the engine list stands (minus clones and the pool).

jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve({
    getSceneInfo: (...a: unknown[]) => mockGetSceneInfo(...a),
    getSceneList: (...a: unknown[]) => mockGetSceneList(...a),
    transportGetBPM: () => mockGetBPM(),
    sceneRenderOnly: (...a: unknown[]) => mockSceneRenderOnly(...a),
    listPanelBuses: () => Promise.resolve({ ok: true, data: [] }),
  }),
}));

jest.mock('fs/promises', () => ({
  copyFile: (...a: unknown[]) => mockFsCopyFile(...a),
  access: (...a: unknown[]) => mockFsAccess(...a),
}));

jest.mock('../../../services/engine-sample-rate', () => ({
  getEngineSampleRate: () => Promise.resolve(48000),
}));

jest.mock('../../../services/alt-track-render-filter', () => ({
  renderTrackFilterExcluding: (...a: unknown[]) => mockTrackFilter(...a),
}));

// Fake stable home dir for tilde-expansion test
jest.mock('os', () => ({
  homedir: () => '/Users/fakeuser',
  tmpdir: () => '/tmp',
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { export_audio } from '../../export-audio';
import { JobManager } from '../../../services/job-manager';

function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

describe('export_audio', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetJobMgr();
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: 'scene-1',
    });
    mockGetSceneList.mockResolvedValue({
      ok: true,
      data: [
        { id: 'scene-1', name: 'Verse' },
        { id: 'scene-2', name: 'Chorus' },
      ],
    });
    mockGetSceneInfo.mockResolvedValue({
      ok: true,
      data: { trackIds: ['t-1'] },
    });
    mockGetBPM.mockResolvedValue({ ok: true, data: 90 });
    mockSceneRenderOnly.mockResolvedValue({
      ok: true,
      data: {
        success: true,
        outputPath: '/cache/render-abc.wav',
        durationSeconds: 8,
        fileSizeBytes: 1024,
      },
    });
    mockTrackFilter.mockResolvedValue({});
    mockSceneRow.mockReturnValue({ length_bars: 4 });
    mockFsCopyFile.mockResolvedValue(undefined);
    // Default: access FAILS for the output file (it doesn't exist = fine),
    // SUCCEEDS for the parent dir (it does exist = fine).
    mockFsAccess.mockImplementation(async (path: string) => {
      if (path.endsWith('.wav')) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return undefined;
    });
  });

  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Path handling
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Overwrite guard
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Missing parent directory
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Prerequisites
  // ---------------------------------------------------------------------------

  describe('prerequisites', () => {
    it('fails when no project is bound', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const result = await export_audio.handler({ output: '/tmp/foo.wav' });
      expect(result.success).toBe(false);
      expect(result.suggestion).toMatch(/create_project|switch_project/);
      expect(mockSceneRenderOnly).not.toHaveBeenCalled();
    });

    it('requires output parameter', async () => {
      const result = await export_audio.handler({});
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/output/i);
      expect(mockSceneRenderOnly).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // Failure modes
  // ---------------------------------------------------------------------------

});

// -----------------------------------------------------------------------------
// S-346: the scene comes from this project's scenes, never the raw engine list
// -----------------------------------------------------------------------------
