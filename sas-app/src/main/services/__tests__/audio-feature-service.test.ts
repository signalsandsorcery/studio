/**
 * Tests for AudioFeatureService
 *
 * Tests cover:
 * - Successful BPM extraction from audio files
 * - Error handling for missing files
 * - Error handling for missing binary
 * - Parsing of audio processor output
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import {
  extractAudioFeatures,
  detectKey,
  measureLoudness,
  extractOnsets,
} from '../audio-feature-service';
import { AudioToolInstallerService } from '../audio-tool-installer';

// Mock electron-store (required by audio-tool-installer)
jest.mock('electron-store', () => {
  return jest.fn().mockImplementation(() => ({
    get: jest.fn(),
    set: jest.fn(),
    delete: jest.fn(),
  }));
});

// Mock electron app (required by audio-tool-installer)
jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => '/tmp/test-home'),
    get isPackaged() {
      return false;
    },
  }
}));

// Setup mock binary path
const mockBinaryPath = '/tmp/test-home/Library/Application Support/signals-and-sorcery/bin/sas-audio-tool';
const mockInputPath = '/tmp/test-samples/test-audio.wav';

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

    // Emit data on next tick to simulate async behavior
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

describe('AudioFeatureService', () => {
  beforeEach(() => {
    // Reset spawn mock result
    mockSpawnResult.stdout = '';
    mockSpawnResult.stderr = '';
    mockSpawnResult.exitCode = 0;
    mockSpawnResult.error = null;

    // Create directories and files
    const binDir = path.dirname(mockBinaryPath);
    if (!fs.existsSync(binDir)) {
      fs.mkdirSync(binDir, { recursive: true });
    }
    fs.writeFileSync(mockBinaryPath, 'mock binary');

    const sampleDir = path.dirname(mockInputPath);
    if (!fs.existsSync(sampleDir)) {
      fs.mkdirSync(sampleDir, { recursive: true });
    }
    fs.writeFileSync(mockInputPath, 'mock audio data');

    // Mock getBinaryPath to return our test path
    jest.spyOn(AudioToolInstallerService, 'getBinaryPath').mockReturnValue(mockBinaryPath);
  });

  afterEach(() => {
    // Cleanup
    if (fs.existsSync(mockBinaryPath)) {
      fs.unlinkSync(mockBinaryPath);
    }
    if (fs.existsSync(mockInputPath)) {
      fs.unlinkSync(mockInputPath);
    }
    jest.restoreAllMocks();
  });

  describe('extractAudioFeatures', () => {
    it('should return audio features on successful analysis', async () => {
      mockSpawnResult.stdout = JSON.stringify({
        type: 'analyze',
        success: true,
        bpm: 128.0,
        duration_seconds: 10.5,
        sample_rate: 44100,
        channels: 2,
      });
      mockSpawnResult.exitCode = 0;

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(true);
      expect(result.features).toBeDefined();
      expect(result.features!.bpm).toBe(128.0);
      expect(result.features!.durationSeconds).toBe(10.5);
      expect(result.features!.sampleRate).toBe(44100);
      expect(result.features!.channels).toBe(2);
    });

    it('should handle streaming output with multiple JSON lines', async () => {
      // Processor may emit progress updates before final result
      mockSpawnResult.stdout = [
        '{"type": "progress", "percent": 50}',
        '{"type": "analyze", "success": true, "bpm": 140.5, "duration_seconds": 8.2, "sample_rate": 48000, "channels": 1}',
      ].join('\n');
      mockSpawnResult.exitCode = 0;

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(true);
      expect(result.features!.bpm).toBe(140.5);
    });

    it('should return error when binary not found', async () => {
      // Delete the mock binary
      fs.unlinkSync(mockBinaryPath);

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(false);
      expect(result.error).toContain('binary not found');
    });

    it('should return error when input file not found', async () => {
      const result = await extractAudioFeatures('/nonexistent/file.wav');

      expect(result.success).toBe(false);
      expect(result.error).toContain('Input file not found');
    });

    it('should handle non-zero exit code with error message', async () => {
      mockSpawnResult.exitCode = 1;
      mockSpawnResult.stderr = JSON.stringify({
        type: 'error',
        code: 'ANALYSIS_ERROR',
        message: 'Failed to load audio file',
        severity: 'fatal',
      });

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Failed to load audio file');
    });

    it('should handle non-JSON error output', async () => {
      mockSpawnResult.exitCode = 1;
      mockSpawnResult.stderr = 'Some plain text error';

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Some plain text error');
    });

    it('should handle spawn error', async () => {
      mockSpawnResult.error = new Error('Permission denied');

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Permission denied');
    });

    it('should handle invalid JSON response', async () => {
      mockSpawnResult.stdout = 'not valid json at all';
      mockSpawnResult.exitCode = 0;

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Failed to parse');
    });

    it('should handle unexpected response format', async () => {
      mockSpawnResult.stdout = JSON.stringify({
        type: 'something_else',
        data: 'unexpected',
      });
      mockSpawnResult.exitCode = 0;

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Unexpected response format');
    });

    it('should handle analysis response missing required fields', async () => {
      mockSpawnResult.stdout = JSON.stringify({
        type: 'analyze',
        success: true,
        bpm: 120.0,
        // Missing duration_seconds, sample_rate, channels
      });
      mockSpawnResult.exitCode = 0;

      const result = await extractAudioFeatures(mockInputPath);

      // Should fail because response doesn't have all required fields
      expect(result.success).toBe(false);
      expect(result.error).toContain('Unexpected response format');
    });

    it('should handle empty stdout with zero exit code', async () => {
      mockSpawnResult.stdout = '';
      mockSpawnResult.exitCode = 0;

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(false);
      expect(result.error).toContain('parse');
    });

    it('should report signal name when process is killed by signal', async () => {
      // Override the spawn mock to emit close with (null, 'SIGTERM')
      const { spawn } = require('child_process');
      const EventEmitter = require('events');

      (spawn as jest.Mock).mockImplementationOnce(() => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();

        setTimeout(() => {
          proc.emit('close', null, 'SIGTERM');
        }, 10);

        return proc;
      });

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Audio processor killed by signal SIGTERM');
    });

    it('should report signal name SIGKILL for OOM-killed process', async () => {
      const { spawn } = require('child_process');
      const EventEmitter = require('events');

      (spawn as jest.Mock).mockImplementationOnce(() => {
        const proc = new EventEmitter();
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();

        setTimeout(() => {
          proc.emit('close', null, 'SIGKILL');
        }, 10);

        return proc;
      });

      const result = await extractAudioFeatures(mockInputPath);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Audio processor killed by signal SIGKILL');
    });

    it('should default to 60s timeout', async () => {
      mockSpawnResult.stdout = JSON.stringify({
        type: 'analyze',
        success: true,
        bpm: 120.0,
        duration_seconds: 5.0,
        sample_rate: 44100,
        channels: 2,
      });
      mockSpawnResult.exitCode = 0;

      await extractAudioFeatures(mockInputPath);

      const { spawn } = require('child_process');
      expect(spawn).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Array),
        expect.objectContaining({ timeout: 60000 })
      );
    });
  });

  describe('detectKey', () => {
    // Reuses the parent describe's beforeEach: it creates real files at
    // mockBinaryPath and mockInputPath and spies AudioToolInstallerService.

    it('parses a successful detect-key response into a KeyEstimate', async () => {
      mockSpawnResult.stdout = JSON.stringify({
        type: 'detect-key',
        success: true,
        key: 'F',
        mode: 'minor',
        key_label: 'F minor',
        confidence: 0.83,
      });
      mockSpawnResult.exitCode = 0;

      const result = await detectKey(mockInputPath);

      expect(result.success).toBe(true);
      expect(result.estimate).toEqual({
        key: 'F',
        mode: 'minor',
        keyLabel: 'F minor',
        confidence: 0.83,
      });
      const { spawn } = require('child_process');
      expect(spawn).toHaveBeenCalledWith(
        mockBinaryPath,
        ['detect-key', '--input', mockInputPath],
        expect.any(Object),
      );
    });

    it('returns error when the binary is missing', async () => {
      // Remove the staged binary so existsSync returns false for it.
      if (fs.existsSync(mockBinaryPath)) fs.unlinkSync(mockBinaryPath);
      const result = await detectKey(mockInputPath);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Audio processor binary not found/);
    });

    it('returns error when the input file is missing', async () => {
      if (fs.existsSync(mockInputPath)) fs.unlinkSync(mockInputPath);
      const result = await detectKey(mockInputPath);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Input file not found/);
    });

    it('parses a structured error from stderr on non-zero exit', async () => {
      mockSpawnResult.stderr = JSON.stringify({
        type: 'error',
        code: 'AUDIO_FILE_ERROR',
        message: 'Could not decode WAV',
        severity: 'error',
      });
      mockSpawnResult.exitCode = 1;

      const result = await detectKey(mockInputPath);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Could not decode WAV');
    });

    it('returns error when the response shape is wrong', async () => {
      mockSpawnResult.stdout = JSON.stringify({ type: 'something-else', success: true });
      mockSpawnResult.exitCode = 0;
      const result = await detectKey(mockInputPath);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Unexpected detect-key response shape/);
    });
  });

  describe('measureLoudness', () => {
    it('parses a successful loudness response into a LoudnessMeasurement', async () => {
      mockSpawnResult.stdout = JSON.stringify({
        type: 'loudness',
        success: true,
        lufs: -14.5,
        peak_db: -1.2,
        peak_linear: 0.872,
      });
      mockSpawnResult.exitCode = 0;

      const result = await measureLoudness(mockInputPath);

      expect(result.success).toBe(true);
      expect(result.measurement).toEqual({
        lufs: -14.5,
        peakDb: -1.2,
        peakLinear: 0.872,
      });
      const { spawn } = require('child_process');
      expect(spawn).toHaveBeenCalledWith(
        mockBinaryPath,
        ['loudness', '--input', mockInputPath],
        expect.any(Object),
      );
    });

    it('returns error when the binary is missing', async () => {
      if (fs.existsSync(mockBinaryPath)) fs.unlinkSync(mockBinaryPath);
      const result = await measureLoudness(mockInputPath);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Audio processor binary not found/);
    });
  });

  describe('extractOnsets', () => {
    it('parses a successful onset response into an OnsetDetection', async () => {
      mockSpawnResult.stdout = JSON.stringify({
        type: 'onset',
        success: true,
        onsets: [0.232, 0.488, 0.731],
        count: 3,
        duration_seconds: 4.0,
        sample_rate: 44100,
        channels: 2,
        threshold: 1.5,
        min_interval_ms: 30,
      });
      mockSpawnResult.exitCode = 0;

      const result = await extractOnsets(mockInputPath);

      expect(result.success).toBe(true);
      expect(result.detection).toEqual({
        onsets: [0.232, 0.488, 0.731],
        count: 3,
        durationSeconds: 4.0,
        sampleRate: 44100,
        channels: 2,
        threshold: 1.5,
        minIntervalMs: 30,
      });
      const { spawn } = require('child_process');
      expect(spawn).toHaveBeenCalledWith(
        mockBinaryPath,
        ['onset', '--input', mockInputPath],
        expect.any(Object),
      );
    });

    it('passes --threshold and --min-interval-ms when options are provided', async () => {
      mockSpawnResult.stdout = JSON.stringify({
        type: 'onset',
        success: true,
        onsets: [],
        count: 0,
        duration_seconds: 1.0,
        sample_rate: 44100,
        channels: 1,
        threshold: 3.0,
        min_interval_ms: 100,
      });
      mockSpawnResult.exitCode = 0;

      const result = await extractOnsets(mockInputPath, {
        threshold: 3.0,
        minIntervalMs: 100,
      });

      expect(result.success).toBe(true);
      expect(result.detection?.threshold).toBe(3.0);
      expect(result.detection?.minIntervalMs).toBe(100);
      const { spawn } = require('child_process');
      expect(spawn).toHaveBeenCalledWith(
        mockBinaryPath,
        [
          'onset',
          '--input',
          mockInputPath,
          '--threshold',
          '3',
          '--min-interval-ms',
          '100',
        ],
        expect.any(Object),
      );
    });

    it('filters non-numeric entries out of the onsets array', async () => {
      mockSpawnResult.stdout = JSON.stringify({
        type: 'onset',
        success: true,
        onsets: [0.1, 'bogus', 0.5, null, 0.9],
        count: 5,
        duration_seconds: 2.0,
        sample_rate: 44100,
        channels: 1,
      });
      mockSpawnResult.exitCode = 0;

      const result = await extractOnsets(mockInputPath);
      expect(result.success).toBe(true);
      expect(result.detection?.onsets).toEqual([0.1, 0.5, 0.9]);
    });

    it('returns error when the binary is missing', async () => {
      if (fs.existsSync(mockBinaryPath)) fs.unlinkSync(mockBinaryPath);
      const result = await extractOnsets(mockInputPath);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Audio processor binary not found/);
    });
  });
});
