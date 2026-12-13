/**
 * Tests for Audio Texture Service
 *
 * Tests for Lyria 3 audio generation, file saving, and audio processing including:
 * - API authentication and error handling
 * - File save operations
 * - Audio processor integration
 * - Full generation pipeline
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

// Mock dependencies before importing the service
const mockHomePath = '/tmp/test-audio-texture-home';
const mockToken = 'test-auth-token';
let mockTokenValue: string | null = mockToken;

// Mock electron
jest.mock('electron', () => ({
  app: {
    getPath: jest.fn((name: string) => {
      if (name === 'home') return mockHomePath;
      return '/tmp';
    }),
    getAppPath: jest.fn(() => '/tmp/test-app/dist/main/main'),
    get isPackaged() {
      return false;
    },
  },
  BrowserWindow: {
    getFocusedWindow: jest.fn(() => ({
      webContents: {
        send: jest.fn()
      }
    })),
    getAllWindows: jest.fn(() => [
      {
        webContents: {
          send: jest.fn()
        }
      }
    ])
  }
}));

// The service's no-project fallback is getConsistentUserDataPath()/audio/…
// — the REAL userData dir unless mocked. Until 2026-08-29 this suite left
// 2,378 `test-texture_*` files in the live raw_audio/ directory.
const mockUserDataPath = path.join(mockHomePath, 'userData');
jest.mock('../../../shared/paths', () => {
  const actual = jest.requireActual('../../../shared/paths') as Record<string, unknown>;
  return { ...actual, getConsistentUserDataPath: (): string => mockUserDataPath };
});

// Mock token storage
jest.mock('../../auth/token-storage', () => ({
  getToken: jest.fn(() => mockTokenValue)
}));

// generateAudioTexture now sources its token via clerk-oauth.getValidAuthToken
// (proactive refresh). Delegate to the same mockTokenValue knob the tests toggle.
jest.mock('../../auth/clerk-oauth', () => ({
  getValidAuthToken: jest.fn(async () => mockTokenValue)
}));

// Mock electron-store for audio processor installer
const mockStoreData: { [key: string]: unknown } = {};
jest.mock('electron-store', () => {
  return jest.fn().mockImplementation(() => ({
    get: jest.fn((key: string) => mockStoreData[key]),
    set: jest.fn((key: string, value: unknown) => {
      mockStoreData[key] = value;
    }),
    delete: jest.fn((key: string) => {
      delete mockStoreData[key];
    }),
  }));
});

// Mock fetch - use explicit type for jest.fn
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockJsonFn = jest.fn<() => Promise<any>>();
const mockTextFn = jest.fn<() => Promise<string>>();

const mockFetchResponse = {
  ok: true,
  status: 200,
  json: mockJsonFn,
  text: mockTextFn
};

global.fetch = jest.fn(() => Promise.resolve(mockFetchResponse)) as unknown as typeof fetch;

// Mock spawn for audio processor
const mockSpawnResult = {
  exitCode: 0,
  error: null as Error | null,
};

jest.mock('child_process', () => ({
  spawn: jest.fn(() => {
    const EventEmitter = require('events');
    const proc = new EventEmitter();

    proc.stdout = new EventEmitter();
    proc.stderr = new EventEmitter();

    // Emit close on next tick
    setTimeout(() => {
      // Emit JSON progress events
      proc.stdout.emit('data', Buffer.from('{"type": "progress", "step": "analyzing"}\n'));
      proc.stdout.emit('data', Buffer.from('{"type": "complete"}\n'));

      if (mockSpawnResult.error) {
        proc.emit('error', mockSpawnResult.error);
      } else {
        proc.emit('close', mockSpawnResult.exitCode);
      }
    }, 10);

    return proc;
  }),
}));

// Mock undici Agent
jest.mock('undici', () => ({
  Agent: jest.fn().mockImplementation(() => ({}))
}));

// Mock audio processor installer
jest.mock('../audio-tool-installer', () => ({
  AudioToolInstallerService: {
    getBinaryPath: jest.fn(() => '/tmp/mock-binary/sas-audio-tool'),
    getInstallPath: jest.fn(() => '/tmp/mock-binary'),
    getInstallationStatus: jest.fn(() => ({
      installed: true,
      version: '1.0.0',
      binaryExists: true
    }))
  }
}));

// (DeclarAgent retired in Commit D — processAudio() now always uses
// the direct-spawn path, so we no longer need to mock declaragent-spawner
// or declaragent-runner.)

// Now import the service
import {
  generateAudioTexture,
  saveAudioFile,
  processAudio,
  generateAndSaveAudioTexture
} from '../audio-texture-service';

describe('Audio Texture Service', () => {
  const testProjectPath = path.join(mockHomePath, 'test-project', 'project.rpp');
  const testRawDir = path.join(mockHomePath, 'test-project', 'raw_audio');
  const testProcessedDir = path.join(mockHomePath, 'test-project', 'processed_audio');
  const fallbackDir = path.join(mockHomePath, 'Documents', 'SAS-Audio-Textures');

  beforeEach(() => {
    // Reset mocks
    mockTokenValue = mockToken;
    mockFetchResponse.ok = true;
    mockFetchResponse.status = 200;
    mockSpawnResult.exitCode = 0;
    mockSpawnResult.error = null;

    // Clear test directories
    [testRawDir, testProcessedDir, fallbackDir, mockUserDataPath].forEach(dir => {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    // Ensure project directory exists
    const projectDir = path.dirname(testProjectPath);
    if (!fs.existsSync(projectDir)) {
      fs.mkdirSync(projectDir, { recursive: true });
    }

    // Reset fetch mock
    (global.fetch as jest.Mock).mockClear();
    mockFetchResponse.json.mockReset();
    mockFetchResponse.text.mockReset();
  });

  afterEach(() => {
    // Cleanup
    [testRawDir, testProcessedDir, fallbackDir, path.dirname(testProjectPath)].forEach(dir => {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('generateAudioTexture', () => {
    const mockRequest = {
      bpm: 120,
      key: 'C major',
      chords: ['Cmaj', 'Am', 'Fmaj', 'Gmaj'],
      description: 'Ambient texture',
      bar_count: 4,
      time_sig: '4/4'
    };

    const mockResponse = {
      audio_content: 'base64encodedaudio',
      mime_type: 'audio/wav',
      duration_seconds: 8.0,
      sample_rate: 44100,
      prompt_used: 'test prompt',
      audio_usage_info: {
        tier: 'pro',
        tier_display_name: 'Pro',
        daily_used: 5,
        daily_limit: 100,
        daily_remaining: 95,
        monthly_used: 50,
        monthly_limit: 1000,
        monthly_remaining: 950
      }
    };

    it('should successfully generate audio texture with valid token', async () => {
      mockFetchResponse.json.mockResolvedValue(mockResponse);

      const result = await generateAudioTexture(mockRequest);

      expect(result.audio_content).toBe('base64encodedaudio');
      expect(result.duration_seconds).toBe(8.0);
      expect(result.audio_usage_info).toBeDefined();
    });

    it('should throw error when no auth token available', async () => {
      mockTokenValue = null;

      await expect(generateAudioTexture(mockRequest)).rejects.toThrow(
        'No authentication token available'
      );
    });

    it('should handle 401 authentication error', async () => {
      mockFetchResponse.ok = false;
      mockFetchResponse.status = 401;

      await expect(generateAudioTexture(mockRequest)).rejects.toThrow(
        'Authentication expired'
      );
    });

    it('should handle 429 rate limit error', async () => {
      mockFetchResponse.ok = false;
      mockFetchResponse.status = 429;
      mockFetchResponse.json.mockResolvedValue({
        detail: { message: 'Rate limit exceeded' }
      });

      await expect(generateAudioTexture(mockRequest)).rejects.toThrow(
        'Rate limit exceeded'
      );
    });

    it('should handle generic API errors', async () => {
      mockFetchResponse.ok = false;
      mockFetchResponse.status = 500;
      mockFetchResponse.text.mockResolvedValue('Internal Server Error');

      await expect(generateAudioTexture(mockRequest)).rejects.toThrow(
        'Audio generation failed: 500'
      );
    });
  });

  describe('saveAudioFile', () => {
    const mockBase64Audio = Buffer.from('mock audio data').toString('base64');

    it('should save file to project directory when path provided', async () => {
      const filePath = await saveAudioFile(
        mockBase64Audio,
        testProjectPath,
        'test-texture',
        'raw_audio'
      );

      expect(filePath).toContain('raw_audio');
      expect(filePath).toContain('test-texture');
      expect(fs.existsSync(filePath)).toBe(true);
    });

    it('should save file to fallback directory when no project path', async () => {
      const filePath = await saveAudioFile(
        mockBase64Audio,
        null,
        'test-texture',
        'raw_audio'
      );

      // Falls back to <userData>/audio/raw_audio — the MOCKED userData, never the live one.
      expect(filePath.startsWith(path.join(mockUserDataPath, 'audio', 'raw_audio'))).toBe(true);
      expect(fs.existsSync(filePath)).toBe(true);
    });

    it('should create subdirectory if it does not exist', async () => {
      // Ensure subdirectory doesn't exist
      expect(fs.existsSync(testRawDir)).toBe(false);

      await saveAudioFile(
        mockBase64Audio,
        testProjectPath,
        'test-texture',
        'raw_audio'
      );

      expect(fs.existsSync(testRawDir)).toBe(true);
    });

    it('should generate unique filename with timestamp', async () => {
      const filePath1 = await saveAudioFile(
        mockBase64Audio,
        testProjectPath,
        'test-texture',
        'raw_audio'
      );

      // Wait a bit to ensure different timestamp
      await new Promise(resolve => setTimeout(resolve, 10));

      const filePath2 = await saveAudioFile(
        mockBase64Audio,
        testProjectPath,
        'test-texture',
        'raw_audio'
      );

      expect(filePath1).not.toBe(filePath2);
    });

    it('should sanitize filename by removing special characters', async () => {
      const filePath = await saveAudioFile(
        mockBase64Audio,
        testProjectPath,
        'test@#$%texture!',
        'raw_audio'
      );

      expect(filePath).toContain('test____texture_');
      expect(filePath).not.toMatch(/[@#$%!]/);
    });
  });

  describe('processAudio', () => {
    const mockInputPath = '/tmp/test-input.wav';
    const mockOutputPath = '/tmp/test-output.wav';

    beforeEach(() => {
      // Create mock binary path directory
      fs.mkdirSync('/tmp/mock-binary', { recursive: true });
      fs.writeFileSync('/tmp/mock-binary/sas-audio-tool', 'mock binary');
    });

    afterEach(() => {
      if (fs.existsSync('/tmp/mock-binary')) {
        fs.rmSync('/tmp/mock-binary', { recursive: true, force: true });
      }
    });

    it('should return success: true on successful processing', async () => {
      mockSpawnResult.exitCode = 0;

      const result = await processAudio(mockInputPath, mockOutputPath, 120, 4, 4);

      expect(result.success).toBe(true);
      expect(result.error).toBeUndefined();
    });

    it('should return success: false on non-zero exit code', async () => {
      mockSpawnResult.exitCode = 1;

      const result = await processAudio(mockInputPath, mockOutputPath, 120, 4, 4);

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('should return success: false on spawn error', async () => {
      mockSpawnResult.error = new Error('Binary not found');

      const result = await processAudio(mockInputPath, mockOutputPath, 120, 4, 4);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Binary not found');
    });
  });

  describe('generateAndSaveAudioTexture', () => {
    const mockRequest = {
      bpm: 120,
      key: 'C major',
      chords: ['Cmaj', 'Am', 'Fmaj', 'Gmaj'],
      description: 'Ambient texture',
      bar_count: 4,
      time_sig: '4/4'
    };

    const mockApiResponse = {
      audio_content: Buffer.from('mock audio').toString('base64'),
      mime_type: 'audio/wav',
      duration_seconds: 8.0,
      sample_rate: 44100,
      prompt_used: 'test prompt',
      audio_usage_info: {
        tier: 'pro',
        tier_display_name: 'Pro',
        daily_used: 5,
        daily_limit: 100,
        daily_remaining: 95,
        monthly_used: 50,
        monthly_limit: 1000,
        monthly_remaining: 950
      }
    };

    beforeEach(() => {
      mockFetchResponse.json.mockResolvedValue(mockApiResponse);
      mockSpawnResult.exitCode = 0;

      // Create mock binary path
      fs.mkdirSync('/tmp/mock-binary', { recursive: true });
      fs.writeFileSync('/tmp/mock-binary/sas-audio-tool', 'mock binary');
    });

    afterEach(() => {
      if (fs.existsSync('/tmp/mock-binary')) {
        fs.rmSync('/tmp/mock-binary', { recursive: true, force: true });
      }
    });

    it('should return both rawFilePath and processedFilePath on success', async () => {
      const result = await generateAndSaveAudioTexture(mockRequest, testProjectPath);

      expect(result.success).toBe(true);
      expect(result.rawFilePath).toBeDefined();
      expect(result.rawFilePath).toContain('raw_audio');
      expect(result.processedFilePath).toBeDefined();
      expect(result.processedFilePath).toContain('processed_audio');
    });

    it('should return error on generation failure', async () => {
      mockTokenValue = null;

      const result = await generateAndSaveAudioTexture(mockRequest, testProjectPath);

      expect(result.success).toBe(false);
      expect(result.error).toContain('authentication token');
    });

    it('should include audio_usage_info in response', async () => {
      const result = await generateAndSaveAudioTexture(mockRequest, testProjectPath);

      expect(result.audio_usage_info).toBeDefined();
      expect(result.audio_usage_info?.tier).toBe('pro');
    });

    it('should use fallback directory when no project path', async () => {
      const result = await generateAndSaveAudioTexture(mockRequest, null);

      expect(result.success).toBe(true);
      // Should use /tmp/audio fallback directory
      expect(result.rawFilePath).toContain('raw_audio');
    });
  });
});
