/**
 * Tests for the /smoke endpoint in SimpleTestServer
 */

/* eslint-disable @typescript-eslint/no-require-imports */

// Mock electron before any imports
jest.mock('electron', () => ({
  app: { getVersion: jest.fn().mockReturnValue('1.0.0-test') },
  BrowserWindow: {
    getAllWindows: jest.fn().mockReturnValue([{ isDestroyed: jest.fn().mockReturnValue(false) }]),
  },
  ipcMain: { on: jest.fn(), once: jest.fn(), removeAllListeners: jest.fn() },
}));

// Mock all service imports used by runSmokeChecks
jest.mock('../services/audio-engine-manager', () => ({
  getAudioEngineManager: jest.fn().mockReturnValue({
    getStatus: jest.fn().mockResolvedValue({ status: 'running', pid: 1234, port: 9998 }),
  }),
}));

jest.mock('../services/audio-tool-installer', () => ({
  AudioToolInstallerService: {
    getInstallationStatus: jest.fn().mockReturnValue({
      installed: true,
      version: '1.0.0-test',
      binaryExists: true,
      installPath: '/mock/path',
      binaryPath: '/mock/path/sas-audio-tool',
      lastInstallDate: '2026-01-01',
      architecture: 'arm64',
    }),
    ping: jest.fn().mockResolvedValue({ ok: true, version: '1.0.0' }),
  },
}));

jest.mock('../services/engine-preset-installer', () => ({
  EnginePresetInstallerService: {
    getInstallationStatus: jest.fn().mockReturnValue({
      installed: true,
      version: '1.0',
      installPath: '/mock/presets',
      lastInstallDate: '2026-01-01',
    }),
  },
}));

// (DeclarAgent retired in Commit D — smoke check now reads the
// native MCP server's globalThis handle.)

import { SimpleTestServer } from '../simple-test-server';

describe('SimpleTestServer /smoke endpoint', () => {
  let server: SimpleTestServer;

  beforeEach(() => {
    jest.clearAllMocks();
    server = new SimpleTestServer();

    // Restore healthy defaults (clearAllMocks doesn't undo mockReturnValue overrides)
    const { getAudioEngineManager } = require('../services/audio-engine-manager');
    getAudioEngineManager.mockReturnValue({
      getStatus: jest.fn().mockResolvedValue({ status: 'running', pid: 1234, port: 9998 }),
    });

    const { AudioToolInstallerService } = require('../services/audio-tool-installer');
    AudioToolInstallerService.getInstallationStatus.mockReturnValue({
      installed: true,
      version: '1.0.0-test',
      binaryExists: true,
      installPath: '/mock/path',
      binaryPath: '/mock/path/sas-audio-tool',
      lastInstallDate: '2026-01-01',
      architecture: 'arm64',
    });
    AudioToolInstallerService.ping.mockResolvedValue({ ok: true, version: '1.0.0' });

    const { EnginePresetInstallerService } = require('../services/engine-preset-installer');
    EnginePresetInstallerService.getInstallationStatus.mockReturnValue({
      installed: true,
      version: '1.0',
      installPath: '/mock/presets',
      lastInstallDate: '2026-01-01',
    });

    // Smoke check reads `globalThis.__sasNativeMcpServer` directly;
    // simulate the booted native MCP for the "running" path.
    (globalThis as Record<string, unknown>).__sasNativeMcpServer = {
      getPort: () => 19100,
    };

    const { BrowserWindow } = require('electron');
    BrowserWindow.getAllWindows.mockReturnValue([{ isDestroyed: jest.fn().mockReturnValue(false) }]);
  });

  it('returns pass when all services are healthy', async () => {
    const result = await server.runSmokeChecks();

    expect(result.status).toBe('pass');
    expect(result.version).toBe('1.0.0-test');
    expect(result.failedChecks).toEqual([]);
    expect(result.timestamp).toBeDefined();
    expect(result.duration).toBeGreaterThanOrEqual(0);

    expect(result.checks.audioEngine.status).toBe('pass');
    expect(result.checks.audioTool.status).toBe('pass');
    expect(result.checks.presets.status).toBe('pass');
    // The music DB was retired (D-672): it is no dependency the smoke checks, so it can't fail the smoke.
    expect(result.checks.database).toBeUndefined();
    expect(result.checks.window.status).toBe('pass');
  });

  it('returns fail with failedChecks when audio engine is down', async () => {
    const { getAudioEngineManager } = require('../services/audio-engine-manager');
    getAudioEngineManager.mockReturnValue({
      getStatus: jest.fn().mockResolvedValue({ status: 'error', error: 'Binary not found' }),
    });

    const result = await server.runSmokeChecks();

    expect(result.status).toBe('fail');
    expect(result.failedChecks).toContain('audioEngine');
    expect(result.checks.audioEngine.status).toBe('fail');
  });

  it('returns fail when audio processor ping fails', async () => {
    const { AudioToolInstallerService } = require('../services/audio-tool-installer');
    AudioToolInstallerService.ping.mockResolvedValue({ ok: false, error: 'Timeout' });

    const result = await server.runSmokeChecks();

    expect(result.status).toBe('fail');
    expect(result.failedChecks).toContain('audioTool');
    expect(result.checks.audioTool.status).toBe('fail');
  });

  it('returns fail when audio processor binary does not exist', async () => {
    const { AudioToolInstallerService } = require('../services/audio-tool-installer');
    AudioToolInstallerService.getInstallationStatus.mockReturnValue({
      installed: false,
      version: null,
      binaryExists: false,
      installPath: '/mock/path',
      binaryPath: '/mock/path/sas-audio-tool',
      lastInstallDate: null,
      architecture: null,
    });

    const result = await server.runSmokeChecks();

    expect(result.status).toBe('fail');
    expect(result.failedChecks).toContain('audioTool');
    expect(result.checks.audioTool.details).toHaveProperty('error', 'Binary not found');
  });

  it('returns fail when presets are not installed', async () => {
    const { EnginePresetInstallerService } = require('../services/engine-preset-installer');
    EnginePresetInstallerService.getInstallationStatus.mockReturnValue({
      installed: false,
      version: null,
      installPath: '/mock/presets',
      lastInstallDate: null,
    });

    const result = await server.runSmokeChecks();

    expect(result.status).toBe('fail');
    expect(result.failedChecks).toContain('presets');
  });

  it('mcpServer not booted does not affect top-level status', async () => {
    delete (globalThis as Record<string, unknown>).__sasNativeMcpServer;

    const result = await server.runSmokeChecks();

    expect(result.status).toBe('pass');
    expect(result.failedChecks).toEqual([]);
    expect(result.checks.mcpServer.status).toBe('skipped');
  });

  it('returns fail when no windows exist', async () => {
    const { BrowserWindow } = require('electron');
    BrowserWindow.getAllWindows.mockReturnValue([]);

    const result = await server.runSmokeChecks();

    expect(result.status).toBe('fail');
    expect(result.failedChecks).toContain('window');
  });

  it('handles service import errors gracefully', async () => {
    const { getAudioEngineManager } = require('../services/audio-engine-manager');
    getAudioEngineManager.mockImplementation(() => {
      throw new Error('Module not found');
    });

    const result = await server.runSmokeChecks();

    expect(result.status).toBe('fail');
    expect(result.failedChecks).toContain('audioEngine');
    expect(result.checks.audioEngine.status).toBe('fail');
    expect(result.checks.audioEngine.details.error).toContain('Module not found');
    // Other checks should still run
    expect(result.checks.audioTool.status).toBe('pass');
  });
});
