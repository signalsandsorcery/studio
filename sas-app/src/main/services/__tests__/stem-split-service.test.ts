/**
 * Tests for Stem Split Service
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { spawn } from 'child_process';
import type { StemSplitResult, StemSplitProgressCallback } from '../stem-split-service';

// Mock the stem splitter installer
const mockIsAvailable = jest.fn<() => boolean>();
const mockGetBinaryPath = jest.fn<() => string>();
const mockGetModelPath = jest.fn<(name: string) => string | Promise<string>>(
  () => '/mock/resources/stem-splitter/models/htdemucs'
);

jest.mock('../stem-splitter-installer', () => ({
  StemSplitterInstallerService: {
    isAvailable: () => mockIsAvailable(),
    getBinaryPath: () => mockGetBinaryPath(),
    getModelPath: (name: string) => mockGetModelPath(name),
  },
}));

jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));

// Mock child_process.spawn
interface MockSpawnConfig {
  stdout: string;
  stderr: string;
  exitCode: number;
  error: Error | null;
}

const mockSpawnConfig: MockSpawnConfig = {
  stdout: '',
  stderr: '',
  exitCode: 0,
  error: null,
};

jest.mock('child_process', () => ({
  spawn: jest.fn(() => {
    const EventEmitter = require('events');
    const proc = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();

    setTimeout(() => {
      if (mockSpawnConfig.stdout) {
        proc.stdout.emit('data', Buffer.from(mockSpawnConfig.stdout));
      }
      if (mockSpawnConfig.stderr) {
        proc.stderr.emit('data', Buffer.from(mockSpawnConfig.stderr));
      }
      if (mockSpawnConfig.error) {
        proc.emit('error', mockSpawnConfig.error);
      } else {
        proc.emit('close', mockSpawnConfig.exitCode);
      }
    }, 10);

    return proc;
  }),
}));

// Mock fs/promises for access check
const mockFileExists = jest.fn<() => Promise<void>>();
jest.mock('fs/promises', () => {
  const mkdtempMock = jest.fn<(prefix: string) => Promise<string>>();
  mkdtempMock.mockResolvedValue('/tmp/sas-stems-test123');
  const rmMock = jest.fn<(path: string, opts?: unknown) => Promise<void>>();
  rmMock.mockResolvedValue(undefined);
  return {
    access: (..._args: unknown[]) => mockFileExists(),
    mkdtemp: mkdtempMock,
    rm: rmMock,
  };
});

// Import after mocks
import { splitStems } from '../stem-split-service';

describe('Stem Split Service', () => {
  beforeEach(() => {
    mockIsAvailable.mockReturnValue(true);
    mockGetBinaryPath.mockReturnValue('/usr/local/bin/sas-stem-splitter');
    mockFileExists.mockResolvedValue(undefined);

    mockSpawnConfig.stdout = '';
    mockSpawnConfig.stderr = '';
    mockSpawnConfig.exitCode = 0;
    mockSpawnConfig.error = null;
  });

  describe('splitStems', () => {
    it('should return error when stem splitter is not available', async () => {
      mockIsAvailable.mockReturnValue(false);

      const result: StemSplitResult = await splitStems('/path/to/input.wav');

      expect(result.success).toBe(false);
      expect(result.error).toContain('not installed');
      expect(result.stems).toHaveLength(0);
    });

    it('should return error when input file does not exist', async () => {
      mockFileExists.mockRejectedValue(new Error('ENOENT'));

      const result: StemSplitResult = await splitStems('/path/to/missing.wav');

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });

    it('should return success with stem files on successful split', async () => {
      const stemResponse = JSON.stringify({
        type: 'stem-split',
        success: true,
        stems: {
          vocals: '/tmp/sas-stems-test123/vocals.wav',
          drums: '/tmp/sas-stems-test123/drums.wav',
          bass: '/tmp/sas-stems-test123/bass.wav',
          other: '/tmp/sas-stems-test123/other.wav',
        },
        model: 'htdemucs',
        stem_names: ['vocals', 'drums', 'bass', 'other'],
      });

      mockSpawnConfig.stdout = [
        '{"type": "progress", "stage": "loading_model", "percent": 5}',
        '{"type": "progress", "stage": "separating", "percent": 50}',
        stemResponse,
      ].join('\n');
      mockSpawnConfig.exitCode = 0;

      const result: StemSplitResult = await splitStems('/path/to/input.wav');

      expect(result.success).toBe(true);
      expect(result.stems).toHaveLength(4);

      const stemTypes = result.stems.map((s) => s.stemType).sort();
      expect(stemTypes).toEqual(['bass', 'drums', 'other', 'vocals']);

      for (const stem of result.stems) {
        expect(stem.filePath).toContain(stem.stemType);
      }
    });

    it('waits for model verification before spawning with the selected path', async () => {
      let reportLookup!: () => void;
      let resolvePath!: (path: string) => void;
      const lookup = new Promise<void>(resolve => { reportLookup = resolve; });
      const path = new Promise<string>(resolve => { resolvePath = resolve; });
      const child = jest.mocked(spawn);
      child.mockClear();
      mockGetModelPath.mockImplementationOnce(() => {
        reportLookup();
        return path;
      });
      const splitting = splitStems('/path/to/input.wav');
      try {
        await lookup;
        expect(child).not.toHaveBeenCalled();
      } finally {
        resolvePath('/mock/models/verified-fallback');
        await splitting;
      }
      expect(child).toHaveBeenCalledWith('/usr/local/bin/sas-stem-splitter', expect.arrayContaining([
        '--model-path', '/mock/models/verified-fallback',
      ]));
    });

    it('should call progress callback with progress events', async () => {
      const stemResponse = JSON.stringify({
        type: 'stem-split',
        success: true,
        stems: {
          vocals: '/tmp/out/vocals.wav',
          drums: '/tmp/out/drums.wav',
          bass: '/tmp/out/bass.wav',
          other: '/tmp/out/other.wav',
        },
        model: 'htdemucs',
        stem_names: ['vocals', 'drums', 'bass', 'other'],
      });

      mockSpawnConfig.stdout = [
        '{"type": "progress", "stage": "loading_model", "percent": 5}',
        '{"type": "progress", "stage": "separating", "percent": 50}',
        stemResponse,
      ].join('\n');
      mockSpawnConfig.exitCode = 0;

      const progressCalls: Array<{ stage: string; percent: number }> = [];
      const onProgress: StemSplitProgressCallback = (stage, percent) => {
        progressCalls.push({ stage, percent });
      };

      await splitStems('/path/to/input.wav', onProgress);

      expect(progressCalls.length).toBeGreaterThanOrEqual(2);
      expect(progressCalls[0]).toEqual({ stage: 'loading_model', percent: 5 });
      expect(progressCalls[1]).toEqual({ stage: 'separating', percent: 50 });
    });

    it('should handle non-zero exit code', async () => {
      mockSpawnConfig.exitCode = 1;
      mockSpawnConfig.stderr = '{"type": "error", "code": "SPLIT_FAILED", "message": "Model not found", "severity": "fatal"}';

      const result: StemSplitResult = await splitStems('/path/to/input.wav');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Model not found');
    });

    it('should handle spawn error', async () => {
      mockSpawnConfig.error = new Error('Binary not executable');

      const result: StemSplitResult = await splitStems('/path/to/input.wav');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Binary not executable');
    });

    it('should handle malformed JSON response', async () => {
      mockSpawnConfig.stdout = 'not valid json at all';
      mockSpawnConfig.exitCode = 0;

      const result: StemSplitResult = await splitStems('/path/to/input.wav');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to parse');
    });

    it('should handle unexpected response format', async () => {
      mockSpawnConfig.stdout = '{"type": "something-else", "data": 123}';
      mockSpawnConfig.exitCode = 0;

      const result: StemSplitResult = await splitStems('/path/to/input.wav');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Unexpected response format');
    });

    it('should ignore unknown stem types', async () => {
      mockSpawnConfig.stdout = JSON.stringify({
        type: 'stem-split',
        success: true,
        stems: {
          vocals: '/tmp/out/vocals.wav',
          drums: '/tmp/out/drums.wav',
          bass: '/tmp/out/bass.wav',
          other: '/tmp/out/other.wav',
          unknown_stem: '/tmp/out/unknown.wav',
        },
        model: 'htdemucs',
        stem_names: ['vocals', 'drums', 'bass', 'other', 'unknown_stem'],
      });
      mockSpawnConfig.exitCode = 0;

      const result: StemSplitResult = await splitStems('/path/to/input.wav');

      expect(result.success).toBe(true);
      // Should only have the 4 known stem types
      expect(result.stems).toHaveLength(4);
    });
  });
});
