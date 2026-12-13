/**
 * Tests for edit_sample.
 *
 * Focuses on the agent-contract envelope (missing selector, missing
 * operations, sample-not-found) and the resolver path (sampleId vs
 * sampleName). The end-to-end edit chain (process_audio → importSingleFile
 * → re-detected BPM) is covered by the manual verification in the plan
 * file; mocking process_audio AND the ingestion service AND the DB would
 * test the mocks more than the code.
 */

const mockGetSampleById = jest.fn<any>();
const mockGetFilteredSamples = jest.fn<any>();
jest.mock('../../services/sample-library-service', () => ({
  getSampleLibraryService: jest.fn<any>().mockReturnValue({
    getSampleById: (...args: unknown[]) => mockGetSampleById(...args),
    getFilteredSamples: (...args: unknown[]) => mockGetFilteredSamples(...args),
  }),
}));

const mockImportSingleFile = jest.fn<any>();
jest.mock('../../services/sample-ingestion-service', () => ({
  getSampleIngestionService: jest.fn<any>().mockReturnValue({
    importSingleFile: (...args: unknown[]) => mockImportSingleFile(...args),
  }),
  getSamplesCategoryDirectory: jest.fn<any>().mockReturnValue('/tmp/samples'),
  computeMD5: jest.fn<any>().mockResolvedValue('hash'),
}));

const mockProjectBindingService = {
  getCurrentProject: jest.fn<any>(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (...args: unknown[]) =>
      mockProjectBindingService.getCurrentProject(...args),
  },
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { edit_sample } from '../sample-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockProjectBindingService.getCurrentProject.mockReturnValue({
    id: 'project-1',
    name: 'Test Project',
  });
});

describe('edit_sample — input validation', () => {
  it('refuses when no project is bound', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    const result = await edit_sample.handler({
      sampleId: 'smp-1',
      operations: [{ tool: 'normalize' }],
    });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
  });

  it('refuses when neither sampleId nor sampleName is given', async () => {
    const result = await edit_sample.handler({
      operations: [{ tool: 'normalize' }],
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('missing_selector');
    expect(result.suggestion).toMatch(/search_samples/);
  });

  it('refuses when operations is empty or missing', async () => {
    const r1 = await edit_sample.handler({ sampleId: 'smp-1' });
    expect(r1.success).toBe(false);
    expect(r1.error).toBe('missing_operations');

    const r2 = await edit_sample.handler({ sampleId: 'smp-1', operations: [] });
    expect(r2.success).toBe(false);
    expect(r2.error).toBe('missing_operations');
  });

  it('returns sample_not_found when sampleId does not resolve', async () => {
    mockGetSampleById.mockReturnValue(null);
    const result = await edit_sample.handler({
      sampleId: 'missing',
      operations: [{ tool: 'normalize' }],
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('sample_not_found');
    expect(mockGetSampleById).toHaveBeenCalledWith('missing');
  });

  it('falls back to sampleName lookup when sampleId is not given', async () => {
    mockGetFilteredSamples.mockReturnValue([]);
    const result = await edit_sample.handler({
      sampleName: 'kick_loop',
      operations: [{ tool: 'normalize' }],
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('sample_not_found');
    expect(mockGetFilteredSamples).toHaveBeenCalledWith(
      expect.objectContaining({ searchQuery: 'kick_loop' }),
    );
  });

  it('returns missing_file_path when the resolved sample has no filePath', async () => {
    mockGetSampleById.mockReturnValue({
      id: 'smp-1',
      filename: 'broken.wav',
      file_path: '',
    });
    const result = await edit_sample.handler({
      sampleId: 'smp-1',
      operations: [{ tool: 'normalize' }],
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('missing_file_path');
  });
});

describe('edit_sample — tool metadata', () => {
  it('is deferred and lists operations as required', () => {
    expect(edit_sample.deferLoading).toBe(true);
    expect(edit_sample.name).toBe('edit_sample');
    expect(edit_sample.inputSchema?.required).toEqual(['operations']);
  });
});
