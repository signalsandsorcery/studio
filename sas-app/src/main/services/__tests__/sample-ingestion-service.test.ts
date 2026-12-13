/**
 * Unit tests for SampleIngestionService
 *
 * Tests cover:
 * - Directory scanning and import
 * - MD5 computation and deduplication
 * - BPM detection via audio processor (MIR extraction on every file)
 * - GUID-based storage filenames
 * - Category guessing from filename
 * - Self-healing sync logic
 * - Library statistics
 */

import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';
import * as path from 'path';
import {
  SampleIngestionService,
  getSampleIngestionService,
  resetSampleIngestionService,
  computeMD5,
  getSamplesDirectory,
  getSamplesCategoryDirectory,
} from '../sample-ingestion-service';

// Mock fs/promises
jest.mock('fs/promises', () => ({
  access: jest.fn(),
  readdir: jest.fn(),
  readFile: jest.fn(),
  stat: jest.fn(),
  mkdir: jest.fn(),
  copyFile: jest.fn(),
}));

// Mock fs (sync) - includes createReadStream for streaming MD5
const mockReadStreamEvents: Record<string, ((...args: unknown[]) => void)[]> = {};
const mockReadStream = {
  on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (!mockReadStreamEvents[event]) {
      mockReadStreamEvents[event] = [];
    }
    mockReadStreamEvents[event].push(handler);
    // Auto-fire 'data' then 'end' on next tick to simulate streaming
    if (event === 'end') {
      setTimeout(() => {
        for (const dataHandler of (mockReadStreamEvents['data'] ?? [])) {
          dataHandler(Buffer.from('mock-audio-data'));
        }
        for (const endHandler of (mockReadStreamEvents['end'] ?? [])) {
          endHandler();
        }
      }, 0);
    }
    return mockReadStream;
  }),
};
jest.mock('fs', () => ({
  existsSync: jest.fn(() => true),
  readdirSync: jest.fn(() => []),
  createReadStream: jest.fn(() => {
    // Reset events for each new stream
    Object.keys(mockReadStreamEvents).forEach(key => delete mockReadStreamEvents[key]);
    return mockReadStream;
  }),
}));

// Mock crypto - supports streaming (multiple update calls) and digest
jest.mock('crypto', () => ({
  createHash: jest.fn(() => ({
    update: jest.fn().mockReturnThis(),
    digest: jest.fn(() => 'mock-md5-hash'),
  })),
}));

// Mock uuid to return predictable values
let mockUuidCounter = 0;
jest.mock('uuid', () => ({
  v4: jest.fn(() => {
    mockUuidCounter++;
    return `mock-uuid-${mockUuidCounter}`;
  }),
}));

// Mock shared paths
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn(() => '/mock/user/data'),
  getSamplePacksDir: jest.fn(() => '/mock/user/data/sample-packs'),
}));

// Mock audio feature service
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockExtractAudioFeatures = jest.fn<any>();
jest.mock('../audio-feature-service', () => ({
  extractAudioFeatures: (...args: unknown[]) => mockExtractAudioFeatures(...args),
}));

// Mock sample library service - use explicit return types for Jest mocks
const mockSampleLibraryService = {
  getAllSamples: jest.fn(() => [] as Record<string, unknown>[]),
  getSampleByMd5Hash: jest.fn(() => null as Record<string, unknown> | null),
  createSample: jest.fn((params: Record<string, unknown>) => ({
    id: 'new-sample-id',
    ...params,
    storageFilename: (params.storageFilename as string) ?? (params.filename as string),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  })),
  deleteSample: jest.fn(),
};

jest.mock('../sample-library-service', () => ({
  getSampleLibraryService: jest.fn(() => mockSampleLibraryService),
}));

// Get mocked modules
/* eslint-disable @typescript-eslint/no-explicit-any */
const fsMock = jest.requireMock('fs/promises') as {
  access: jest.Mock<any>;
  readdir: jest.Mock<any>;
  readFile: jest.Mock<any>;
  stat: jest.Mock<any>;
  mkdir: jest.Mock<any>;
  copyFile: jest.Mock<any>;
};

const fsSyncMock = jest.requireMock('fs') as {
  existsSync: jest.Mock<any>;
  readdirSync: jest.Mock<any>;
  createReadStream: jest.Mock<any>;
};
/* eslint-enable @typescript-eslint/no-explicit-any */

describe('SampleIngestionService', () => {
  let service: SampleIngestionService;

  beforeEach(() => {
    jest.clearAllMocks();
    resetSampleIngestionService();
    service = getSampleIngestionService();

    // Reset UUID counter for predictable test values
    mockUuidCounter = 0;

    // Reset mock implementations
    fsMock.access.mockResolvedValue(undefined);
    fsMock.readdir.mockResolvedValue([]);
    fsMock.readFile.mockResolvedValue(Buffer.from('mock-audio-data'));
    fsMock.stat.mockResolvedValue({ size: 1024 });
    fsMock.mkdir.mockResolvedValue(undefined);
    fsMock.copyFile.mockResolvedValue(undefined);
    fsSyncMock.existsSync.mockReturnValue(true);
    fsSyncMock.readdirSync.mockReturnValue([]);

    mockSampleLibraryService.getAllSamples.mockReturnValue([]);
    mockSampleLibraryService.getSampleByMd5Hash.mockReturnValue(null);

    // Default: audio feature extraction returns no BPM
    mockExtractAudioFeatures.mockResolvedValue({ success: false });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Singleton pattern', () => {
    it('should return the same instance', () => {
      const instance1 = getSampleIngestionService();
      const instance2 = getSampleIngestionService();
      expect(instance1).toBe(instance2);
    });

    it('should create new instance after reset', () => {
      const instance1 = getSampleIngestionService();
      resetSampleIngestionService();
      const instance2 = getSampleIngestionService();
      expect(instance1).not.toBe(instance2);
    });
  });

  describe('getSamplesDirectory', () => {
    it('should return correct samples directory path', () => {
      const dir = getSamplesDirectory();
      expect(dir).toBe(path.join('/mock/user/data', 'samples'));
    });
  });

  describe('getSamplesCategoryDirectory', () => {
    it('should return correct category directory path', () => {
      const dir = getSamplesCategoryDirectory('drums');
      expect(dir).toBe(path.join('/mock/user/data', 'samples', 'drums'));
    });

    it('should handle uncategorized category', () => {
      const dir = getSamplesCategoryDirectory('uncategorized');
      expect(dir).toBe(path.join('/mock/user/data', 'samples', 'uncategorized'));
    });
  });

  describe('computeMD5', () => {
    it('should compute MD5 hash of a file using streaming', async () => {
      const hash = await computeMD5('/path/to/file.wav');
      expect(hash).toBe('mock-md5-hash');
      expect(fsSyncMock.createReadStream).toHaveBeenCalledWith('/path/to/file.wav');
    });
  });

  describe('importFromDirectory', () => {
    it('should return error when directory does not exist', async () => {
      fsMock.access.mockRejectedValue(new Error('ENOENT'));

      const result = await service.importFromDirectory('/nonexistent/path');

      expect(result.success).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].error).toBe('Directory does not exist');
    });

    it('should scan directory for audio files', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
        { name: 'snare.wav', isDirectory: () => false, isFile: () => true },
      ]);

      const result = await service.importFromDirectory('/samples');

      expect(result.success).toBe(true);
      expect(result.imported).toBe(2);
    });

    it('should skip duplicate files based on MD5 hash', async () => {
      mockSampleLibraryService.getSampleByMd5Hash.mockReturnValue({
        id: 'existing-sample',
        filename: 'existing.wav',
      });

      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
      ]);

      const result = await service.importFromDirectory('/samples');

      expect(result.success).toBe(true);
      expect(result.imported).toBe(0);
      expect(result.skipped).toBe(1);
    });

    it('should recursively scan subdirectories', async () => {
      fsMock.readdir
        .mockResolvedValueOnce([
          { name: 'subdir', isDirectory: () => true, isFile: () => false },
        ])
        .mockResolvedValueOnce([
          { name: 'nested.wav', isDirectory: () => false, isFile: () => true },
        ]);

      const result = await service.importFromDirectory('/samples');

      expect(result.success).toBe(true);
      expect(result.imported).toBe(1);
    });

    it('should skip hidden directories', async () => {
      fsMock.readdir
        .mockResolvedValueOnce([
          { name: '.hidden', isDirectory: () => true, isFile: () => false },
          { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
        ]);

      const result = await service.importFromDirectory('/samples');

      expect(result.success).toBe(true);
      expect(result.imported).toBe(1);
      // Should only have called readdir once (not recursing into .hidden)
      expect(fsMock.readdir).toHaveBeenCalledTimes(1);
    });

    it('should always call audio processor for BPM detection', async () => {
      mockExtractAudioFeatures.mockResolvedValue({
        success: true,
        features: {
          bpm: 140.0,
          durationSeconds: 10.0,
          sampleRate: 44100,
          channels: 2,
        },
      });

      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
      ]);

      // Even with BPM in path, should use audio processor
      await service.importFromDirectory('/samples/120/drums');

      expect(mockExtractAudioFeatures).toHaveBeenCalled();
      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          bpm: 140, // From audio processor, NOT from path
        })
      );
    });

    it('should guess category from filename', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'kick_heavy.wav', isDirectory: () => false, isFile: () => true },
      ]);

      await service.importFromDirectory('/samples');

      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'drums',
        })
      );
    });

    it('should default to "other" category when cannot guess', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'random_sample.wav', isDirectory: () => false, isFile: () => true },
      ]);

      await service.importFromDirectory('/samples');

      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          category: 'other',
        })
      );
    });

    it('should only import supported audio file types', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
        { name: 'snare.mp3', isDirectory: () => false, isFile: () => true },
        { name: 'hat.aiff', isDirectory: () => false, isFile: () => true },
        { name: 'readme.txt', isDirectory: () => false, isFile: () => true },
        { name: 'project.rpp', isDirectory: () => false, isFile: () => true },
      ]);

      const result = await service.importFromDirectory('/samples');

      expect(result.imported).toBe(3); // wav, mp3, aiff
    });

    it('should handle import errors gracefully', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
      ]);
      fsMock.copyFile.mockRejectedValue(new Error('Permission denied'));

      const result = await service.importFromDirectory('/samples');

      expect(result.success).toBe(true);
      expect(result.imported).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].error).toBe('Permission denied');
    });
  });

  describe('importFromDirectory progress callback', () => {
    it('should call onProgress for each file', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
        { name: 'snare.wav', isDirectory: () => false, isFile: () => true },
      ]);

      const onProgress = jest.fn();
      await service.importFromDirectory('/samples', onProgress);

      expect(onProgress).toHaveBeenCalledTimes(2);
      expect(onProgress).toHaveBeenCalledWith(1, 2, 'kick.wav');
      expect(onProgress).toHaveBeenCalledWith(2, 2, 'snare.wav');
    });

    it('should call onProgress for skipped duplicates', async () => {
      mockSampleLibraryService.getSampleByMd5Hash.mockReturnValue({
        id: 'existing-sample',
        filename: 'existing.wav',
      });

      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
      ]);

      const onProgress = jest.fn();
      await service.importFromDirectory('/samples', onProgress);

      expect(onProgress).toHaveBeenCalledWith(1, 1, 'kick.wav');
    });

    it('should call onProgress for errored files', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
      ]);
      fsMock.copyFile.mockRejectedValue(new Error('Permission denied'));

      const onProgress = jest.fn();
      await service.importFromDirectory('/samples', onProgress);

      expect(onProgress).toHaveBeenCalledWith(1, 1, 'kick.wav');
    });

    it('should work without onProgress callback', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
      ]);

      // Should not throw when no callback is provided
      const result = await service.importFromDirectory('/samples');
      expect(result.imported).toBe(1);
    });
  });

  describe('importSingleFile', () => {
    it('should import a single file', async () => {
      const result = await service.importSingleFile('/path/to/kick.wav');

      expect(result).not.toBeNull();
      expect(mockSampleLibraryService.createSample).toHaveBeenCalled();
    });

    it('should return existing sample if duplicate', async () => {
      const existingSample = {
        id: 'existing-id',
        filename: 'kick.wav',
        md5Hash: 'mock-md5-hash',
      };
      mockSampleLibraryService.getSampleByMd5Hash.mockReturnValue(existingSample);

      const result = await service.importSingleFile('/path/to/kick.wav');

      expect(result).toEqual(existingSample);
      expect(mockSampleLibraryService.createSample).not.toHaveBeenCalled();
    });

    it('should accept optional metadata overrides', async () => {
      await service.importSingleFile('/path/to/kick.wav', {
        bpm: 140,
        category: 'bass',
      });

      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          bpm: 140,
          category: 'bass',
        })
      );
    });

    it('should return null when file does not exist', async () => {
      fsMock.access.mockRejectedValue(new Error('ENOENT'));

      const result = await service.importSingleFile('/nonexistent/file.wav');

      expect(result).toBeNull();
    });
  });

  describe('syncLibraryWithFilesystem', () => {
    it('prunes DB rows whose backing file is gone', async () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([
        {
          id: 'sample-1',
          filename: 'missing.wav',
          filePath: '/mock/user/data/samples/missing.wav',
          md5Hash: 'hash-1',
        },
      ]);
      fsMock.access.mockRejectedValue(new Error('ENOENT'));

      const result = await service.syncLibraryWithFilesystem();

      expect(result.missing).toBe(1);
      expect(mockSampleLibraryService.deleteSample).toHaveBeenCalledWith('sample-1');
    });

    it('re-indexes orphaned files when reindexOrphanFiles is true', async () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([]);
      fsMock.readdir.mockResolvedValue([
        { name: 'orphan.wav', isDirectory: () => false, isFile: () => true },
      ]);

      const result = await service.syncLibraryWithFilesystem({ reindexOrphanFiles: true });

      expect(result.orphaned).toBe(1);
      expect(result.reindexed).toBe(1);
      expect(mockSampleLibraryService.createSample).toHaveBeenCalled();
    });

    it('detects orphan files but does NOT re-index them by default (prune-only)', async () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([]);
      fsMock.readdir.mockResolvedValue([
        { name: 'orphan.wav', isDirectory: () => false, isFile: () => true },
      ]);

      const result = await service.syncLibraryWithFilesystem(); // no flag → prune-only

      expect(result.orphaned).toBe(1);
      expect(result.reindexed).toBe(0);
      expect(mockSampleLibraryService.createSample).not.toHaveBeenCalled();
    });

    it('does not re-index a file whose hash is already known (dedupe)', async () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([
        {
          id: 'sample-1',
          filename: 'known.wav',
          filePath: '/mock/user/data/samples/known.wav',
          md5Hash: 'mock-md5-hash',
        },
      ]);
      fsMock.readdir.mockResolvedValue([
        { name: 'orphan.wav', isDirectory: () => false, isFile: () => true },
      ]);

      const result = await service.syncLibraryWithFilesystem({ reindexOrphanFiles: true });

      expect(result.reindexed).toBe(0);
    });

    it('skips the sync (no deletions) when the samples dir is missing — guards against mass-wipe', async () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([
        {
          id: 'sample-1',
          filename: 'a.wav',
          filePath: '/mock/user/data/samples/a.wav',
          md5Hash: 'h1',
        },
      ]);
      // Samples root absent → every path would falsely read as "missing".
      fsSyncMock.existsSync.mockReturnValue(false);

      const result = await service.syncLibraryWithFilesystem();

      expect(result.success).toBe(false);
      expect(result.missing).toBe(0);
      expect(mockSampleLibraryService.deleteSample).not.toHaveBeenCalled();
    });

    it('never re-indexes stock-pack content left under samples/<category>/', async () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([]);
      // findPackCategoryDirs() reads samples/ top-level dirs; "drums" holds a
      // _pack-version.json (existsSync default true) → recognized as a pack dir.
      fsSyncMock.readdirSync.mockReturnValue([{ name: 'drums', isDirectory: () => true }]);
      // scanDirectory walks samples/drums/kick/k.wav (pack content).
      fsMock.readdir.mockImplementation(async (dir: string) => {
        if (dir.endsWith(`${path.sep}samples`)) {
          return [{ name: 'drums', isDirectory: () => true, isFile: () => false }];
        }
        if (dir.endsWith(`${path.sep}drums`)) {
          return [{ name: 'kick', isDirectory: () => true, isFile: () => false }];
        }
        if (dir.endsWith(`${path.sep}kick`)) {
          return [{ name: 'k.wav', isDirectory: () => false, isFile: () => true }];
        }
        return [];
      });

      const result = await service.syncLibraryWithFilesystem({ reindexOrphanFiles: true });

      // Pack content is excluded — neither counted as an orphan nor ingested.
      expect(result.orphaned).toBe(0);
      expect(result.reindexed).toBe(0);
      expect(mockSampleLibraryService.createSample).not.toHaveBeenCalled();
    });

    it('handles deletion errors during sync gracefully', async () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([
        {
          id: 'sample-1',
          filename: 'file.wav',
          filePath: '/mock/user/data/samples/file.wav',
          md5Hash: 'hash-1',
        },
      ]);
      fsMock.access.mockRejectedValue(new Error('ENOENT'));
      mockSampleLibraryService.deleteSample.mockImplementation((() => {
        throw new Error('Delete failed');
      }) as () => void);

      const result = await service.syncLibraryWithFilesystem();

      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].error).toContain('Delete failed');
    });
  });

  describe('getLibraryStats', () => {
    it('should return correct statistics', () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([
        {
          id: 'sample-1',
          filename: 'kick.wav',
          fileSizeBytes: 1000,
          category: 'drums',
          bpm: 120,
          keyTonic: 'C',
        },
        {
          id: 'sample-2',
          filename: 'bass.wav',
          fileSizeBytes: 2000,
          category: 'bass',
          bpm: 120,
          keyTonic: null,
        },
        {
          id: 'sample-3',
          filename: 'pad.wav',
          fileSizeBytes: 3000,
          category: null,
          bpm: null,
          keyTonic: null,
        },
      ]);

      const stats = service.getLibraryStats();

      expect(stats.totalSamples).toBe(3);
      expect(stats.totalSizeBytes).toBe(6000);
      expect(stats.byCategory).toEqual({
        drums: 1,
        bass: 1,
        uncategorized: 1,
      });
      expect(stats.withBpm).toBe(2);
      expect(stats.withKey).toBe(1);
    });

    it('should handle empty library', () => {
      mockSampleLibraryService.getAllSamples.mockReturnValue([]);

      const stats = service.getLibraryStats();

      expect(stats.totalSamples).toBe(0);
      expect(stats.totalSizeBytes).toBe(0);
      expect(stats.byCategory).toEqual({});
      expect(stats.withBpm).toBe(0);
      expect(stats.withKey).toBe(0);
    });
  });

  describe('GUID-based storage filenames', () => {
    it('should use UUID for storage filename while preserving original filename', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'my_kick_sample.wav', isDirectory: () => false, isFile: () => true },
      ]);

      await service.importFromDirectory('/samples');

      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          filename: 'my_kick_sample.wav', // Original name preserved for display
          storageFilename: 'mock-uuid-1.wav', // UUID-based for disk storage
        })
      );
    });

    it('should copy file using storage filename', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'snare.wav', isDirectory: () => false, isFile: () => true },
      ]);

      await service.importFromDirectory('/samples');

      // File should be copied to path with UUID filename
      expect(fsMock.copyFile).toHaveBeenCalledWith(
        expect.stringContaining('snare.wav'),
        expect.stringContaining('mock-uuid-1.wav')
      );
    });

    it('should generate unique UUID for each file', async () => {
      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
        { name: 'snare.wav', isDirectory: () => false, isFile: () => true },
      ]);

      await service.importFromDirectory('/samples');

      const calls = mockSampleLibraryService.createSample.mock.calls as Record<string, unknown>[][];
      expect(calls[0][0].storageFilename).toBe('mock-uuid-1.wav');
      expect(calls[1][0].storageFilename).toBe('mock-uuid-2.wav');
    });
  });

  describe('BPM detection via audio processor', () => {
    it('should always detect BPM using audio processor', async () => {
      mockExtractAudioFeatures.mockResolvedValue({
        success: true,
        features: {
          bpm: 128.5,
          durationSeconds: 10.0,
          sampleRate: 44100,
          channels: 2,
        },
      });

      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
      ]);

      await service.importFromDirectory('/samples');

      expect(mockExtractAudioFeatures).toHaveBeenCalled();
      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          bpm: 129, // Rounded from 128.5
        })
      );
    });

    it('should call audio processor for each file', async () => {
      mockExtractAudioFeatures.mockResolvedValue({
        success: true,
        features: {
          bpm: 120.0,
          durationSeconds: 5.0,
          sampleRate: 44100,
          channels: 2,
        },
      });

      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
        { name: 'snare.wav', isDirectory: () => false, isFile: () => true },
        { name: 'hat.wav', isDirectory: () => false, isFile: () => true },
      ]);

      await service.importFromDirectory('/samples');

      // Audio processor should be called for each file
      expect(mockExtractAudioFeatures).toHaveBeenCalledTimes(3);
    });

    it('should handle BPM detection failure gracefully', async () => {
      mockExtractAudioFeatures.mockResolvedValue({
        success: false,
        error: 'Failed to analyze',
      });

      fsMock.readdir.mockResolvedValue([
        { name: 'kick.wav', isDirectory: () => false, isFile: () => true },
      ]);

      const result = await service.importFromDirectory('/samples');

      // Should still import successfully, just without BPM
      expect(result.imported).toBe(1);
      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          bpm: undefined,
        })
      );
    });

    it('should round detected BPM to integer', async () => {
      mockExtractAudioFeatures.mockResolvedValue({
        success: true,
        features: {
          bpm: 127.8,
          durationSeconds: 5.0,
          sampleRate: 44100,
          channels: 1,
        },
      });

      fsMock.readdir.mockResolvedValue([
        { name: 'loop.wav', isDirectory: () => false, isFile: () => true },
      ]);

      await service.importFromDirectory('/samples');

      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          bpm: 128, // Rounded from 127.8
        })
      );
    });
  });

  describe('importSingleFile with BPM detection', () => {
    it('should always detect BPM using audio processor for single file', async () => {
      mockExtractAudioFeatures.mockResolvedValue({
        success: true,
        features: {
          bpm: 135.0,
          durationSeconds: 8.0,
          sampleRate: 48000,
          channels: 2,
        },
      });

      await service.importSingleFile('/path/to/sample.wav');

      expect(mockExtractAudioFeatures).toHaveBeenCalled();
      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          bpm: 135,
        })
      );
    });

    it('should use metadata BPM and durationSeconds when explicitly provided (skip detection)', async () => {
      mockExtractAudioFeatures.mockResolvedValue({
        success: true,
        features: {
          bpm: 140.0,
          durationSeconds: 8.0,
          sampleRate: 48000,
          channels: 2,
        },
      });

      // Provide both BPM and durationSeconds to skip extraction entirely
      await service.importSingleFile('/path/to/sample.wav', { bpm: 128, durationSeconds: 4.0 });

      // Should NOT call audio feature extraction since both BPM and durationSeconds are provided
      expect(mockExtractAudioFeatures).not.toHaveBeenCalled();
      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          bpm: 128, // From metadata, not 140 from detector
          durationSeconds: 4.0, // From metadata
        })
      );
    });

    it('should call extraction for durationSeconds even when metadata BPM is provided', async () => {
      mockExtractAudioFeatures.mockResolvedValue({
        success: true,
        features: {
          bpm: 140.0,
          durationSeconds: 8.0,
          sampleRate: 48000,
          channels: 2,
        },
      });

      // Only provide BPM - should still call extraction for durationSeconds
      await service.importSingleFile('/path/to/sample.wav', { bpm: 128 });

      // Should call audio feature extraction to get durationSeconds
      expect(mockExtractAudioFeatures).toHaveBeenCalled();
      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          bpm: 128, // From metadata (takes priority)
          durationSeconds: 8.0, // From extraction
        })
      );
    });

    it('should use GUID storage filename for single file import', async () => {
      await service.importSingleFile('/path/to/my_sample.wav');

      expect(mockSampleLibraryService.createSample).toHaveBeenCalledWith(
        expect.objectContaining({
          filename: 'my_sample.wav', // Original name
          storageFilename: 'mock-uuid-1.wav', // UUID-based
        })
      );
    });
  });
});
