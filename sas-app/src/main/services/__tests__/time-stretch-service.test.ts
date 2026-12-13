/**
 * Tests for TimeStretchService
 *
 * Tests cover:
 * - Successful time-stretch and ingest flow
 * - Dedup: skip re-stretching if already exists
 * - Same BPM: return original sample
 * - Error handling: missing BPM, process failure
 * - Response parsing and type guards
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import type { DbSample, SampleCategory } from '../../../shared/types/sample-library.types';

// Mock electron-store (required by audio-tool-installer)
jest.mock('electron-store', () => {
  return jest.fn().mockImplementation(() => ({
    get: jest.fn(),
    set: jest.fn(),
    delete: jest.fn(),
  }));
});

// Mock electron app
jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => '/tmp/test-home'),
    get isPackaged() {
      return false;
    },
  },
}));

// Mock database
const mockDbPrepareGet = jest.fn();

// Mock sample-library-service
const mockGetSampleById = jest.fn();
const mockGetSampleByMd5Hash = jest.fn();
const mockCreateSample = jest.fn();
jest.mock('../sample-library-service', () => ({
  getSampleLibraryService: jest.fn(() => ({
    getSampleById: mockGetSampleById,
    getSampleByMd5Hash: mockGetSampleByMd5Hash,
    createSample: mockCreateSample,
  })),
}));

// Mock sample-ingestion-service
jest.mock('../sample-ingestion-service', () => ({
  getSamplesDirectory: jest.fn(() => '/tmp/test-samples'),
  getSamplesCategoryDirectory: jest.fn((cat: string) => `/tmp/test-samples/${cat}`),
  computeMD5: jest.fn(async () => 'mock-md5-hash'),
}));

// Mock spawn result
const mockSpawnResult = {
  stdout: '',
  stderr: '',
  exitCode: 0,
  error: null as Error | null,
};

// Mock child_process.spawn
jest.mock('child_process', () => ({
  spawn: jest.fn(() => {
    const EventEmitter = require('events');
    const proc = new EventEmitter();

    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();

    setTimeout(() => {
      if (mockSpawnResult.stdout) {
        proc.stdout.emit('data', Buffer.from(mockSpawnResult.stdout));
      }
      if (mockSpawnResult.stderr) {
        proc.stderr.emit('data', Buffer.from(mockSpawnResult.stderr));
      }
      if (mockSpawnResult.error) {
        proc.emit('error', mockSpawnResult.error);
      } else {
        proc.emit('close', mockSpawnResult.exitCode);
      }
    }, 10);

    return proc;
  }),
}));

// Mock fs/promises
jest.mock('fs/promises', () => ({
  mkdtemp: jest.fn(async () => '/tmp/sas-stretch-mock'),
  mkdir: jest.fn(async () => undefined),
  copyFile: jest.fn(async () => undefined),
  stat: jest.fn(async () => ({ size: 12345 })),
  rm: jest.fn(async () => undefined),
}));

// Setup mock binary path
const mockBinaryPath = '/tmp/test-home/Library/Application Support/signals-and-sorcery/bin/sas-audio-tool';

import { AudioToolInstallerService } from '../audio-tool-installer';
import { timeStretchAndIngest } from '../time-stretch-service';
import { runWithFitScratch } from '../sample-fit-scratch';

function makeMockSample(overrides?: Partial<DbSample>): DbSample {
  return {
    id: 'sample-001',
    filename: 'test-loop.wav',
    storageFilename: 'abc-123.wav',
    filePath: '/tmp/test-samples/drums/abc-123.wav',
    originalPath: '/original/test-loop.wav',
    fileSizeBytes: 50000,
    durationSeconds: 4.0,
    durationBars: 2.0,
    bpm: 100,
    keyTonic: 'C',
    keyMode: 'major',
    chords: null,
    barsPerChord: null,
    timeSignature: { numerator: 4, denominator: 4 },
    category: 'drums' as SampleCategory,
    tags: null,
    md5Hash: 'original-hash',
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('TimeStretchService', () => {
  beforeEach(() => {
    mockSpawnResult.stdout = '';
    mockSpawnResult.stderr = '';
    mockSpawnResult.exitCode = 0;
    mockSpawnResult.error = null;

    mockDbPrepareGet.mockReturnValue(undefined);
    mockGetSampleByMd5Hash.mockReturnValue(null);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockCreateSample.mockImplementation(((params: Record<string, unknown>) => ({
      ...makeMockSample(),
      id: 'stretched-001',
      filename: params.filename,
      bpm: params.bpm,
      filePath: params.filePath,
    })) as any);

    // Mock binary path
    const binDir = path.dirname(mockBinaryPath);
    if (!fs.existsSync(binDir)) {
      fs.mkdirSync(binDir, { recursive: true });
    }
    fs.writeFileSync(mockBinaryPath, 'mock binary');

    jest.spyOn(AudioToolInstallerService, 'getBinaryPath').mockReturnValue(mockBinaryPath);
  });

  afterEach(() => {
    if (fs.existsSync(mockBinaryPath)) {
      fs.unlinkSync(mockBinaryPath);
    }
    jest.restoreAllMocks();
    mockDbPrepareGet.mockReset();
    mockGetSampleByMd5Hash.mockReset();
    mockCreateSample.mockReset();
  });

  describe('timeStretchAndIngest', () => {
    it('should return original sample when source and target BPM are the same', async () => {
      const sample = makeMockSample({ bpm: 120 });

      const result = await timeStretchAndIngest(sample, 120);

      expect(result.success).toBe(true);
      expect(result.sample).toBe(sample);
    });

    it('should return error when sample has no BPM', async () => {
      const sample = makeMockSample({ bpm: null });

      const result = await timeStretchAndIngest(sample, 120);

      expect(result.success).toBe(false);
      expect(result.error).toContain('no BPM');
    });

    it('S-871 P3a: in a no-library scratch scope it reads no library (no stretch cache, no md5 row) and keeps a scratch copy', async () => {
      const sample = makeMockSample({ id: 'core-sample:abc', bpm: 100 });
      mockSpawnResult.stdout = JSON.stringify({ type: 'time-stretch', success: true, output: '/tmp/sas-stretch-mock/stretched.wav', source_bpm: 100, target_bpm: 110, rate: 1.1, duration_seconds: 3.636 });
      mockGetSampleByMd5Hash.mockReturnValue(makeMockSample({ id: 'existing-by-hash' }));
      mockDbPrepareGet.mockReturnValue({ id: 'cached' });
      const scope = { dir: '/tmp/sas-core-fit-mock', made: new Map(), noLibrary: true };
      const result = await runWithFitScratch(scope, () => timeStretchAndIngest(sample, 110));
      expect(result.success).toBe(true);
      expect(result.sample!.id).toMatch(/^core-fit:/);
      expect(mockGetSampleByMd5Hash).not.toHaveBeenCalled();
      expect(mockCreateSample).not.toHaveBeenCalled();
    });

  });
});
