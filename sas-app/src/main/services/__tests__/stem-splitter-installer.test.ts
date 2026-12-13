/**
 * Tests for StemSplitterInstallerService
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const mockHomePath = '/tmp/test-stem-home';
let mockIsPackaged = false;
let mockArch = 'arm64';

jest.mock('../analytics', () => new Proxy({}, { get: () => jest.fn() }));

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn((name: string) => {
      if (name === 'home') return mockHomePath;
      if (name === 'appData') return `${mockHomePath}/AppData/Roaming`;
      return '/tmp';
    }),
    getAppPath: jest.fn(() => '/tmp/test-stem-app/dist/main'),
    get isPackaged() {
      return mockIsPackaged;
    },
    getVersion: jest.fn(() => '0.14.0'),
  },
}));

const originalArch = process.arch;
Object.defineProperty(process, 'arch', {
  get: () => mockArch,
  configurable: true,
});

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

const mockSpawnResult = {
  stdout: '',
  stderr: '',
  exitCode: 0,
  error: null as Error | null,
};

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

// Pin the platform to darwin for this suite. The service computes
// INSTALL_SUBPATH from process.platform at module-evaluation time, so the
// pin must happen BEFORE the module under test is loaded — a beforeAll()
// would be too late. The module is loaded via require() below so it is not
// hoisted above this defineProperty.
const originalPlatform = process.platform;
Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

const { StemSplitterInstallerService } =
  require('../stem-splitter-installer') as typeof import('../stem-splitter-installer');

/** Normalize Windows backslashes so assertions can compare '/'-separated shapes. */
const toPosix = (p: string): string => p.replace(/\\/g, '/');

describe('StemSplitterInstallerService', () => {
  const resourcesPath = path.join('/tmp/test-stem-app', 'resources', 'stem-splitter');
  const arm64SourcePath = path.join(resourcesPath, 'arm64');
  const x64SourcePath = path.join(resourcesPath, 'x86_64');

  const installPath = path.join(
    mockHomePath,
    'Library/Application Support/signals-and-sorcery/bin/stem-splitter'
  );
  const binaryPath = path.join(installPath, 'sas-stem-splitter');

  beforeEach(() => {
    Object.keys(mockStoreData).forEach((key) => delete mockStoreData[key]);

    [resourcesPath, installPath].forEach((dir) => {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    mockIsPackaged = false;
    mockArch = 'arm64';

    mockSpawnResult.stdout = '';
    mockSpawnResult.stderr = '';
    mockSpawnResult.exitCode = 0;
    mockSpawnResult.error = null;

    jest
      .spyOn(StemSplitterInstallerService, 'getModuleDir')
      .mockReturnValue('/tmp/test-stem-app/dist/main/services');
  });

  afterEach(() => {
    [resourcesPath, installPath].forEach((dir) => {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  afterAll(() => {
    Object.defineProperty(process, 'arch', {
      value: originalArch,
      configurable: true,
    });
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
  });

  describe('getInstallPath', () => {
    it('should return path under home directory', () => {
      const result = StemSplitterInstallerService.getInstallPath();
      expect(toPosix(result)).toContain(mockHomePath);
      expect(result).toContain('signals-and-sorcery');
      expect(result).toContain('bin');
    });
  });

  describe('getBinaryPath', () => {
    it('should return path to sas-stem-splitter binary', () => {
      const result = StemSplitterInstallerService.getBinaryPath();
      expect(result).toContain('sas-stem-splitter');
      expect(result).toContain('bin');
    });
  });

  describe('isAvailable', () => {
    it('should return false when binary does not exist', () => {
      expect(StemSplitterInstallerService.isAvailable()).toBe(false);
    });

    it('should return true when binary exists', () => {
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'mock binary');

      expect(StemSplitterInstallerService.isAvailable()).toBe(true);
    });
  });

  describe('install', () => {
    it('should install on first run when source exists', async () => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-stem-splitter'), 'mock binary');

      await StemSplitterInstallerService.install();

      expect(fs.existsSync(binaryPath)).toBe(true);
      expect(mockStoreData.stemSplitterInstallation).toBeDefined();
    });

    it('should silently skip when source does not exist', async () => {
      // No source directory exists — should not throw
      await StemSplitterInstallerService.install();

      expect(fs.existsSync(binaryPath)).toBe(false);
      expect(mockStoreData.stemSplitterInstallation).toBeUndefined();
    });

    it('should copy _internal folder', async () => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-stem-splitter'), 'mock binary');

      const internalPath = path.join(arm64SourcePath, '_internal');
      fs.mkdirSync(internalPath, { recursive: true });
      fs.writeFileSync(path.join(internalPath, 'lib.dylib'), 'mock lib');

      await StemSplitterInstallerService.install();

      expect(fs.existsSync(path.join(installPath, '_internal'))).toBe(true);
      expect(fs.existsSync(path.join(installPath, '_internal', 'lib.dylib'))).toBe(true);
    });

    it('should save installation info to electron-store', async () => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-stem-splitter'), 'mock binary');

      await StemSplitterInstallerService.install();

      const info = mockStoreData.stemSplitterInstallation as {
        installedVersion: string;
        architecture: string;
      };
      expect(info).toBeDefined();
      expect(info.installedVersion).toBe('0.14.0');
      expect(info.architecture).toBe('arm64');
    });

    it('should skip installation when already installed with matching version', async () => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-stem-splitter'), 'mock binary');

      await StemSplitterInstallerService.install();

      // Add a marker file
      fs.writeFileSync(path.join(installPath, 'marker.txt'), 'test');

      // Second install - should skip
      await StemSplitterInstallerService.install();

      expect(fs.existsSync(path.join(installPath, 'marker.txt'))).toBe(true);
    });

    it('should reinstall when version changes', async () => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-stem-splitter'), 'new binary');

      mockStoreData.stemSplitterInstallation = {
        installedVersion: '0.13.0',
        lastInstallDate: '2025-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64',
      };

      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'old binary');

      await StemSplitterInstallerService.install();

      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('new binary');
    });
  });

  describe('architecture detection', () => {
    beforeEach(() => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-stem-splitter'), 'arm64 binary');

      fs.mkdirSync(x64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(x64SourcePath, 'sas-stem-splitter'), 'x64 binary');
    });

    it('should use arm64 source on Apple Silicon', async () => {
      mockArch = 'arm64';
      await StemSplitterInstallerService.install();

      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('arm64 binary');
    });

    it('should use x86_64 source on Intel', async () => {
      mockArch = 'x64';
      await StemSplitterInstallerService.install();

      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('x64 binary');
    });
  });

  describe('ping', () => {
    beforeEach(() => {
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'mock binary');
    });

    it('should return ok when binary responds correctly', async () => {
      mockSpawnResult.stdout = '{"type": "ping", "status": "ok", "version": "1.0.0"}';
      mockSpawnResult.exitCode = 0;

      const result = await StemSplitterInstallerService.ping();
      expect(result.ok).toBe(true);
      expect(result.version).toBe('1.0.0');
    });

    it('should return error when binary not found', async () => {
      fs.unlinkSync(binaryPath);

      const result = await StemSplitterInstallerService.ping();
      expect(result.ok).toBe(false);
      expect(result.error).toBe('Binary not found');
    });

    it('should return error on non-zero exit code', async () => {
      mockSpawnResult.exitCode = 1;
      mockSpawnResult.stderr = 'Error message';

      const result = await StemSplitterInstallerService.ping();
      expect(result.ok).toBe(false);
    });

    it('should return error on spawn error', async () => {
      mockSpawnResult.error = new Error('Spawn failed');

      const result = await StemSplitterInstallerService.ping();
      expect(result.ok).toBe(false);
      expect(result.error).toBe('Spawn failed');
    });
  });

  describe('getInstallationStatus', () => {
    it('should return installed: false when no installation exists', () => {
      const status = StemSplitterInstallerService.getInstallationStatus();
      expect(status.installed).toBe(false);
      expect(status.binaryExists).toBe(false);
    });

    it('should return correct status when installed', async () => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-stem-splitter'), 'binary');

      await StemSplitterInstallerService.install();

      const status = StemSplitterInstallerService.getInstallationStatus();
      expect(status.installed).toBe(true);
      expect(status.version).toBe('0.14.0');
      expect(status.binaryExists).toBe(true);
      expect(status.architecture).toBe('arm64');
    });
  });

  describe('forceReinstall', () => {
    it('should clear store and reinstall', async () => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-stem-splitter'), 'binary v2');

      await StemSplitterInstallerService.install();

      mockStoreData.stemSplitterInstallation = {
        installedVersion: '0.9.0',
        lastInstallDate: '2024-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64',
      };

      await StemSplitterInstallerService.forceReinstall();

      const info = mockStoreData.stemSplitterInstallation as { installedVersion: string };
      expect(info.installedVersion).toBe('0.14.0');
    });
  });

  describe('win32 platform shape', () => {
    it('uses a .exe binary filename under the AppData install path on Windows', () => {
      const prevPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        // Fresh module instance so INSTALL_SUBPATH recomputes for win32.
        jest.isolateModules(() => {
          const { StemSplitterInstallerService: WinInstaller } =
            require('../stem-splitter-installer') as typeof import('../stem-splitter-installer');

          const binaryPathResult = WinInstaller.getBinaryPath();
          expect(binaryPathResult.endsWith('sas-stem-splitter.exe')).toBe(true);
          expect(toPosix(binaryPathResult)).toContain('AppData/Roaming/signals-and-sorcery/bin/stem-splitter');
        });
      } finally {
        Object.defineProperty(process, 'platform', { value: prevPlatform, configurable: true });
      }
    });
  });
});
