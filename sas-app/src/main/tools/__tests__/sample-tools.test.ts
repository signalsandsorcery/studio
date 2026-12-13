/**
 * Tests for fit_sample_to_scene tool.
 *
 * Mocks the audio engine, sample library, sample-bars-fit service, and
 * scene-service helpers — focuses on the tool's own resolution + envelope
 * shaping logic, not the underlying fit math (covered separately by
 * sample-bars-fit-service tests).
 */

const mockEngine = {
  getSceneList: jest.fn<any>(),
  transportGetBPM: jest.fn<any>(),
};

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn<any>().mockResolvedValue(mockEngine),
}));

const mockFitSampleToBars = jest.fn<any>();

jest.mock('../../services/sample-bars-fit-service', () => ({
  fitSampleToBars: (...args: unknown[]) => mockFitSampleToBars(...args),
}));

const mockGetSceneBars = jest.fn<any>();
const mockDbSceneIdFromAnyId = jest.fn<any>();

jest.mock('../../services/scene-service', () => ({
  getSceneBars: (...args: unknown[]) => mockGetSceneBars(...args),
  dbSceneIdFromAnyId: (...args: unknown[]) => mockDbSceneIdFromAnyId(...args),
  ALLOWED_SCENE_BARS: [2, 4, 8],
}));

const mockGetSampleById = jest.fn<any>();
const mockGetFilteredSamples = jest.fn<any>();

jest.mock('../../services/sample-library-service', () => ({
  getSampleLibraryService: jest.fn<any>().mockReturnValue({
    getSampleById: (...args: unknown[]) => mockGetSampleById(...args),
    getFilteredSamples: (...args: unknown[]) => mockGetFilteredSamples(...args),
  }),
}));

const mockGetSampleIngestionService = jest.fn<any>();
jest.mock('../../services/sample-ingestion-service', () => ({
  getSampleIngestionService: (...args: unknown[]) => mockGetSampleIngestionService(...args),
  // Re-export needed by the unrelated tools imported alongside fit_sample_to_scene
  getSamplesCategoryDirectory: jest.fn<any>().mockReturnValue('/tmp/samples'),
  computeMD5: jest.fn<any>().mockResolvedValue('hash'),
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
import { fit_sample_to_scene, sampleTools } from '../sample-tools';

describe('fit_sample_to_scene', () => {
  const SAMPLE = {
    id: 'smp-1',
    filename: 'kick_loop.wav',
    bpm: 120,
    durationSeconds: 4.0,
    durationBars: 2,
    filePath: '/lib/kick_loop.wav',
  };

  const FITTED_SAMPLE = {
    id: 'smp-fitted-1',
    filename: 'kick_loop_fit_8b_140bpm.wav',
    bpm: 140,
    durationSeconds: 13.71,
    durationBars: 8,
    filePath: '/lib/kick_loop_fit_8b_140bpm.wav',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockProjectBindingService.getCurrentProject.mockReturnValue({
      id: 'project-1',
      name: 'Test Project',
      activeSceneId: 'scene-1',
    });
    mockEngine.getSceneList.mockResolvedValue({
      ok: true,
      data: [{ id: 'scene-1', name: 'Verse' }],
    });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 140 });
    mockDbSceneIdFromAnyId.mockReturnValue('db-uuid-1');
    mockGetSceneBars.mockReturnValue({ success: true, bars: 8 });
    mockGetSampleById.mockReturnValue(SAMPLE);
    mockFitSampleToBars.mockResolvedValue({
      success: true,
      sample: FITTED_SAMPLE,
      operation: 'stretch+loop-stitch',
    });
  });

  it('is registered in sampleTools', () => {
    expect(sampleTools).toContain(fit_sample_to_scene);
    // sampleTools now ships 6 tools: search_samples, import_samples,
    // add_sample_track, dsl_sample_add, fit_sample_to_scene, edit_sample.
    // 7th/8th: sample_preview / sample_preview_stop (Tier-B cue-output audition).
    expect(sampleTools).toHaveLength(8);
  });

  it('fits sample by id and returns fitted sample id + operation', async () => {
    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-1',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(true);
    expect(result.changes?.fittedSampleId).toBe('smp-fitted-1');
    expect(result.changes?.fittedSampleName).toBe('kick_loop_fit_8b_140bpm.wav');
    expect(result.changes?.originalSampleId).toBe('smp-1');
    expect(result.changes?.sceneBars).toBe(8);
    expect(result.changes?.projectBpm).toBe(140);
    expect(result.changes?.operation).toBe('stretch+loop-stitch');
    expect(mockFitSampleToBars).toHaveBeenCalledWith(SAMPLE, 140, 8);
  });

  it('resolves sample by name when sampleId not provided', async () => {
    mockGetFilteredSamples.mockReturnValue([SAMPLE]);

    const result = await fit_sample_to_scene.handler({
      sampleName: 'kick',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(true);
    expect(mockGetFilteredSamples).toHaveBeenCalledWith({ searchQuery: 'kick' });
    expect(mockGetSampleById).not.toHaveBeenCalled();
  });

  it('fails when neither sampleId nor sampleName provided', async () => {
    const result = await fit_sample_to_scene.handler({ sceneId: 'Verse' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('missing selector');
  });

  it('fails when sampleId does not resolve', async () => {
    mockGetSampleById.mockReturnValue(null);

    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-missing',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(false);
    expect(result.message).toContain('Sample not found');
    expect(result.suggestion).toContain('search_samples');
  });

  it('fails when sampleName has no matches', async () => {
    mockGetFilteredSamples.mockReturnValue([]);

    const result = await fit_sample_to_scene.handler({
      sampleName: 'nope',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(false);
    expect(result.message).toContain('No sample matches');
  });

  it('fails when sample has no BPM metadata', async () => {
    mockGetSampleById.mockReturnValue({ ...SAMPLE, bpm: null });

    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-1',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('sample.bpm is null');
    expect(mockFitSampleToBars).not.toHaveBeenCalled();
  });

  it('fails when scene cannot be resolved', async () => {
    mockEngine.getSceneList.mockResolvedValue({
      ok: true,
      data: [{ id: 'scene-1', name: 'Verse' }],
    });

    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-1',
      sceneId: 'Bridge',
    });

    expect(result.success).toBe(false);
    expect(mockFitSampleToBars).not.toHaveBeenCalled();
  });

  it('fails when scene has no DB row (engine_item_id missing)', async () => {
    mockDbSceneIdFromAnyId.mockReturnValue(null);

    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-1',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('engine_item_id');
  });

  it('fails when getSceneBars fails', async () => {
    mockGetSceneBars.mockReturnValue({ success: false, error: 'Scene not found' });

    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-1',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Scene not found');
  });

  it('fails when transportGetBPM fails', async () => {
    mockEngine.transportGetBPM.mockResolvedValue({ ok: false, error: 'engine offline' });

    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-1',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('engine offline');
    expect(mockFitSampleToBars).not.toHaveBeenCalled();
  });

  it('propagates fit failure', async () => {
    mockFitSampleToBars.mockResolvedValue({
      success: false,
      error: 'Time-stretch process crashed',
    });

    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-1',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Time-stretch process crashed');
  });

  it('fails when no project bound', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);

    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-1',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(false);
  });

  it('rejects unsupported scene barLength (defensive — trigger should prevent)', async () => {
    // 16 is now valid (migration 061); use a value still outside {2,4,8,16}.
    mockGetSceneBars.mockReturnValue({ success: true, bars: 12 });

    const result = await fit_sample_to_scene.handler({
      sampleId: 'smp-1',
      sceneId: 'Verse',
    });

    expect(result.success).toBe(false);
    expect(result.message).toContain('unsupported barLength=12');
    expect(result.suggestion).toContain('scene_set_bars');
    expect(mockFitSampleToBars).not.toHaveBeenCalled();
  });
});
