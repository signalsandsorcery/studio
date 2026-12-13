/**
 * Sample tools spec — TDD.
 *
 * Three new granular tools covering the "use these samples" class of
 * user prompts:
 *   - search_samples — filter/list the sample library
 *   - import_samples — add audio files from disk to the library
 *   - add_sample_track — drop a library sample into the active scene
 *
 * Each wraps an existing service method; tests assert the envelope
 * shape (agent-first names, suggestions, events) without exercising
 * the service internals.
 */

// ---- Mock surface ----
const mockGetFilteredSamples = jest.fn<any>();
const mockGetSampleById = jest.fn<any>();
const mockCreateSampleTrack = jest.fn<any>();
const mockImportFromDirectory = jest.fn<any>();
const mockImportSingleFile = jest.fn<any>();
const mockGetCurrentProject = jest.fn<any>();
const mockFsStat = jest.fn<any>();
const mockAddSampleTrackWithAutoFit = jest.fn<any>();
const mockDbSceneIdFromAnyId = jest.fn<any>();

jest.mock('../../../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({
    getFilteredSamples: (...a: unknown[]) => mockGetFilteredSamples(...a),
    getSampleById: (...a: unknown[]) => mockGetSampleById(...a),
    createSampleTrack: (...a: unknown[]) => mockCreateSampleTrack(...a),
  }),
}));

jest.mock('../../../services/sample-ingestion-service', () => ({
  getSampleIngestionService: () => ({
    importFromDirectory: (...a: unknown[]) => mockImportFromDirectory(...a),
    importSingleFile: (...a: unknown[]) => mockImportSingleFile(...a),
  }),
}));

jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../../services/sample-track-add-service', () => ({
  addSampleTrackWithAutoFit: (...a: unknown[]) => mockAddSampleTrackWithAutoFit(...a),
}));

jest.mock('../../../services/scene-service', () => ({
  dbSceneIdFromAnyId: (...a: unknown[]) => mockDbSceneIdFromAnyId(...a),
  getSceneBars: jest.fn<any>().mockReturnValue({ success: true, bars: 4 }),
  ALLOWED_SCENE_BARS: [2, 4, 8, 16],
}));

jest.mock('fs/promises', () => ({
  stat: (...a: unknown[]) => mockFsStat(...a),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { search_samples, import_samples, add_sample_track } from '../../sample-tools';

// ---- Fixtures ----
const fakeSample = {
  id: 'smp-1',
  filename: 'amen.wav',
  filePath: '/library/drums/amen.wav',
  originalPath: '/downloads/amen.wav',
  durationSeconds: 4.2,
  durationBars: 4,
  bpm: 136,
  keyTonic: 'A',
  keyMode: 'minor',
  category: 'drums',
  fileSizeBytes: 1024,
  md5Hash: 'abcd',
  createdAt: '2026-04-14T00:00:00Z',
  updatedAt: '2026-04-14T00:00:00Z',
};

// =============================================================================
// search_samples
// =============================================================================

describe('search_samples', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetFilteredSamples.mockReturnValue([fakeSample]);
  });

  it('returns a semantic match list (name, bpm, key, category, path)', async () => {
    const result = await search_samples.handler({ query: 'amen' });

    expect(result.success).toBe(true);
    const samples = result.changes?.samples as Array<Record<string, unknown>>;
    expect(samples).toHaveLength(1);
    expect(samples[0].name).toBe('amen.wav');
    expect(samples[0].bpm).toBe(136);
    expect(samples[0].key).toBe('A minor');
    expect(samples[0].category).toBe('drums');
    expect(samples[0].path).toBe('/library/drums/amen.wav');
    expect(samples[0].id).toBe('smp-1');
  });

  it('forwards each filter field to getFilteredSamples', async () => {
    await search_samples.handler({
      query: 'breakbeat',
      bpm: 136,
      key: 'A minor',
      category: 'drums',
    });
    const filter = mockGetFilteredSamples.mock.calls[0][0] as any;
    expect(filter).toMatchObject({
      searchQuery: 'breakbeat',
      bpm: 136,
      category: 'drums',
    });
    expect(filter.key).toEqual({ tonic: 'A', mode: 'minor' });
  });

  it('parses key="F#m" style into tonic+mode', async () => {
    await search_samples.handler({ key: 'F# minor' });
    const filter = mockGetFilteredSamples.mock.calls[0][0] as any;
    expect(filter.key).toEqual({ tonic: 'F#', mode: 'minor' });
  });

  it('empty query (no filters at all) is valid — returns full library', async () => {
    mockGetFilteredSamples.mockReturnValue([fakeSample, { ...fakeSample, id: 'smp-2', filename: 'b.wav' }]);
    const result = await search_samples.handler({});
    expect(result.success).toBe(true);
    expect((result.changes?.samples as unknown[]).length).toBe(2);
  });

  it('empty results return success=true with a suggestion', async () => {
    mockGetFilteredSamples.mockReturnValue([]);
    const result = await search_samples.handler({ query: 'xyz' });
    expect(result.success).toBe(true);
    expect(result.changes?.samples).toEqual([]);
    expect(result.message).toMatch(/no matches|0 samples/i);
    expect(result.suggestion).toMatch(/import_samples|broaden/i);
  });

  it('caps result count via limit param', async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ ...fakeSample, id: `smp-${i}`, filename: `${i}.wav` }));
    mockGetFilteredSamples.mockReturnValue(many);
    const result = await search_samples.handler({ limit: 5 });
    expect((result.changes?.samples as unknown[]).length).toBe(5);
    expect(result.changes?.count).toBe(50);
  });

  it('handles service error gracefully', async () => {
    mockGetFilteredSamples.mockImplementation(() => { throw new Error('db locked'); });
    const result = await search_samples.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toContain('db locked');
  });
});

// =============================================================================
// import_samples
// =============================================================================

describe('import_samples', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFsStat.mockResolvedValue({ isDirectory: () => true, isFile: () => false });
    mockImportFromDirectory.mockResolvedValue({
      success: true,
      imported: 3,
      skipped: 1,
      errors: [],
      samples: [fakeSample],
    });
    // importSingleFile returns a DbSample on success, null on failure
    mockImportSingleFile.mockResolvedValue(fakeSample);
  });

  it('imports from a directory path via importFromDirectory', async () => {
    const result = await import_samples.handler({ paths: ['/tmp/samples/'] });
    expect(result.success).toBe(true);
    expect(mockImportFromDirectory).toHaveBeenCalledWith('/tmp/samples/');
    expect(result.changes?.imported).toBe(3);
    expect(result.changes?.skipped).toBe(1);
  });

  it('imports a single file path via importSingleFile', async () => {
    mockFsStat.mockResolvedValue({ isDirectory: () => false, isFile: () => true });
    const result = await import_samples.handler({ paths: ['/tmp/amen.wav'] });
    expect(result.success).toBe(true);
    expect(mockImportSingleFile).toHaveBeenCalledWith('/tmp/amen.wav');
    expect(result.changes?.imported).toBe(1);
  });

  it('aggregates multi-path imports (mix of files + dirs)', async () => {
    mockFsStat.mockImplementation(async (p: string) => ({
      isDirectory: () => p.endsWith('/'),
      isFile: () => !p.endsWith('/'),
    }));
    const result = await import_samples.handler({
      paths: ['/tmp/dir1/', '/tmp/single.wav'],
    });
    expect(result.success).toBe(true);
    expect(mockImportFromDirectory).toHaveBeenCalledTimes(1);
    expect(mockImportSingleFile).toHaveBeenCalledTimes(1);
    // Aggregated counts: 3 from dir + 1 from file
    expect(result.changes?.imported).toBe(4);
  });

  it('captures per-file import failure without aborting other paths', async () => {
    mockFsStat.mockImplementation(async (p: string) => ({
      isDirectory: () => p.endsWith('/'),
      isFile: () => !p.endsWith('/'),
    }));
    mockImportSingleFile.mockResolvedValue(null); // returns null on failure
    const result = await import_samples.handler({
      paths: ['/tmp/dir1/', '/tmp/bad.wav'],
    });
    // Directory still imported 3; file failed
    expect(result.success).toBe(true);
    expect(result.changes?.imported).toBe(3);
    const failed = result.changes?.failed as Array<{ file: string; error: string }>;
    expect(failed.some((f) => f.file === '/tmp/bad.wav')).toBe(true);
  });

  it('emits sample:imported event with the new sample ids', async () => {
    const result = await import_samples.handler({ paths: ['/tmp/samples/'] });
    const events = result.events ?? [];
    const evt = events.find((e) => e.type === 'sample:imported');
    expect(evt).toBeDefined();
    const payload = evt?.payload as { sampleIds: string[] };
    expect(payload.sampleIds).toContain('smp-1');
  });

  it('returns partial-success envelope when some files fail', async () => {
    mockImportFromDirectory.mockResolvedValue({
      success: true,
      imported: 2,
      skipped: 0,
      errors: [{ file: '/tmp/bad.wav', error: 'unsupported format' }],
      samples: [fakeSample],
    });
    const result = await import_samples.handler({ paths: ['/tmp/samples/'] });
    expect(result.success).toBe(true);
    const failed = result.changes?.failed as Array<{ file: string; error: string }>;
    expect(failed).toHaveLength(1);
    expect(failed[0].error).toContain('unsupported format');
  });

  it('requires at least one path', async () => {
    const result = await import_samples.handler({ paths: [] });
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/path/i);
  });

  it('fails when a path does not exist', async () => {
    mockFsStat.mockRejectedValue(
      Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    );
    const result = await import_samples.handler({ paths: ['/does/not/exist'] });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/not found|does not exist|ENOENT/i);
  });
});

// =============================================================================
// add_sample_track
// =============================================================================

describe('add_sample_track', () => {
  const fittedSample = {
    ...fakeSample,
    id: 'smp-fitted-1',
    filename: 'amen_fit_8b_120bpm.wav',
    durationBars: 8,
    bpm: 120,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetCurrentProject.mockReturnValue({
      id: 'p1',
      name: 'T',
      activeSceneId: 'scene-1',
    });
    mockGetSampleById.mockReturnValue(fakeSample);
    mockGetFilteredSamples.mockReturnValue([fakeSample]);
    mockDbSceneIdFromAnyId.mockReturnValue('db-scene-1');
    mockAddSampleTrackWithAutoFit.mockResolvedValue({
      track: {
        id: 'st-1',
        projectId: 'p1',
        sceneId: 'db-scene-1',
        sampleId: 'smp-fitted-1',
        displayName: 'amen.wav',
        engineTrackId: null,
      },
      attachedSample: fittedSample,
      operation: 'loop-stitch',
    });
  });

  it('adds a sample to the active scene by sampleId via the auto-fit helper', async () => {
    const result = await add_sample_track.handler({ sampleId: 'smp-1' });
    expect(result.success).toBe(true);
    expect(mockAddSampleTrackWithAutoFit).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p1',
        sceneId: 'db-scene-1',
        sampleId: 'smp-1',
      })
    );
  });

  it('returns the fitted sample id and original sample id in changes', async () => {
    const result = await add_sample_track.handler({ sampleId: 'smp-1' });
    expect(result.changes?.sampleId).toBe('smp-fitted-1');
    expect(result.changes?.originalSampleId).toBe('smp-1');
    expect(result.changes?.operation).toBe('loop-stitch');
  });

  it('resolves sample by name when sampleName is passed instead', async () => {
    await add_sample_track.handler({ sampleName: 'amen' });
    const filter = mockGetFilteredSamples.mock.calls[0][0] as any;
    expect(filter).toEqual({ searchQuery: 'amen' });
    expect(mockAddSampleTrackWithAutoFit).toHaveBeenCalledWith(
      expect.objectContaining({ sampleId: 'smp-1' })
    );
  });

  it('emits sample-track:created event with fitted sample id', async () => {
    const result = await add_sample_track.handler({ sampleId: 'smp-1' });
    const events = result.events ?? [];
    const evt = events.find((e) => e.type === 'sample-track:created');
    expect(evt).toBeDefined();
    expect(evt?.payload).toMatchObject({ sampleId: 'smp-fitted-1' });
  });

  it('fails when scene cannot be resolved to a DB row', async () => {
    mockDbSceneIdFromAnyId.mockReturnValue(null);
    const result = await add_sample_track.handler({ sampleId: 'smp-1' });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/engine_item_id/);
    expect(mockAddSampleTrackWithAutoFit).not.toHaveBeenCalled();
  });

  it('fails with suggestion when no project is bound', async () => {
    mockGetCurrentProject.mockReturnValue(null);
    const result = await add_sample_track.handler({ sampleId: 'smp-1' });
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/create_project|switch_project/);
    expect(mockAddSampleTrackWithAutoFit).not.toHaveBeenCalled();
  });

  it('fails with suggestion when no active scene', async () => {
    mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'T', activeSceneId: null });
    const result = await add_sample_track.handler({ sampleId: 'smp-1' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_active_scene');
    expect(result.remediation?.mcp?.tool).toBe('scene_create');
  });

  it('fails with suggestion when sample not found by id', async () => {
    mockGetSampleById.mockReturnValue(null);
    const result = await add_sample_track.handler({ sampleId: 'smp-missing' });
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/search_samples|import_samples/);
    expect(mockAddSampleTrackWithAutoFit).not.toHaveBeenCalled();
  });

  it('fails with suggestion when sample name has no match', async () => {
    mockGetFilteredSamples.mockReturnValue([]);
    const result = await add_sample_track.handler({ sampleName: 'missing' });
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/search_samples|import_samples/);
  });

  it('requires at least sampleId or sampleName', async () => {
    const result = await add_sample_track.handler({});
    expect(result.success).toBe(false);
    expect(result.suggestion).toMatch(/sampleId|sampleName/);
  });
});
