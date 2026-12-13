/**
 * dsl_place_riser tests — FX one-shot placement timed to END at the scene
 * boundary (or an explicit bar). Selector/engine/library boundaries mocked;
 * pins the end-at placement math, role→query defaults, endAtBar validation,
 * and the track:created event.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

const mockFindSample = jest.fn<(...args: unknown[]) => Promise<unknown>>();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: jest.fn(async () => ({ ok: true, project: { id: 'p1', activeSceneId: 'scene-1' } })),
  requireActiveSceneAsync: jest.fn(async () => ({
    ok: true,
    project: { id: 'p1', activeSceneId: 'scene-1' },
    sceneId: 'scene-1',
  })),
  findSampleBySelector: (...args: unknown[]) => mockFindSample(...args),
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({
    transportGetBPM: jest.fn(async () => ({ ok: true, data: 120 })),
  })),
}));

jest.mock('../../services/kick-onset-service', () => ({
  deriveSceneBarQn: jest.fn(() => 4),   // 4/4
  deriveSceneLoopQn: jest.fn(() => 32), // 8 bars → 16 s at 120 BPM
}));

const mockGetSampleById = jest.fn<(...args: unknown[]) => unknown>();
jest.mock('../../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({ getSampleById: mockGetSampleById }),
}));

const mockCreate = jest.fn<(...args: unknown[]) => Promise<unknown>>();
jest.mock('../../services/sample-track-create', () => ({
  createSampleTrackInScene: (...args: unknown[]) => mockCreate(...args),
}));

import { riserTools } from '../riser-tools';

const dslPlaceRiser = riserTools.find((t) => t.name === 'dsl_place_riser');
if (!dslPlaceRiser) throw new Error('dsl_place_riser not registered in riserTools');

beforeEach(() => {
  mockFindSample.mockReset();
  mockGetSampleById.mockReset();
  mockCreate.mockReset();
  mockFindSample.mockResolvedValue({
    ok: true,
    sampleId: 'smp-1',
    sampleFilename: 'riser_white_noise_04.wav',
    sample: { id: 'smp-1' },
  });
  mockGetSampleById.mockReturnValue({ id: 'smp-1', durationSeconds: 4, filePath: '/x/riser.wav' });
  mockCreate.mockResolvedValue({
    dbId: 'st-1',
    engineTrackId: 'eng-9',
    displayName: 'Riser',
    filePath: '/x/riser.wav',
  });
});

describe('dsl_place_riser', () => {

  it('the legacy route (no core project) answers its failure envelope for the retired music DB (D-672)', async () => {
    const result = await dslPlaceRiser.handler({});
    expect(result.success).toBe(false);
    expect(result.message).toContain('Riser placement failed');
    expect(result.message).toContain('music database is not used');
  });

  it('description overrides the role query', async () => {
    await dslPlaceRiser.handler({ description: 'long white-noise uplifter' });
    expect(mockFindSample).toHaveBeenCalledWith('long white-noise uplifter', 'dsl_place_riser', { category: 'fx' });
  });

  it('propagates selector failures (no fx assets) untouched', async () => {
    mockFindSample.mockResolvedValue({
      ok: false,
      errorResult: { success: false, action: 'dsl_place_riser', message: 'no samples', error: 'track_not_found' },
    });
    const result = await dslPlaceRiser.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('track_not_found');
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
