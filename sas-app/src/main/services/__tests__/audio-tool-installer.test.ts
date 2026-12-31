/**
 * Tests for AudioToolInstallerService
 *
 * Comprehensive tests for sas-audio-tool binary installation including:
 * - Version detection and upgrade logic
 * - Architecture detection (arm64 vs x64)
 * - Installation and file copying
 * - Ping functionality for health checks
 * - Force reinstall capability
 */

import { describe, it, expect, beforeEach, afterEach, afterAll, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** The mode Windows reports for any file it may write; it has no such bits (the folder's own rights hold there). */
const onWindows = process.platform === 'win32'; // read before the tests name another system
const mode = (unix: number): number => (onWindows ? 0o666 : unix);

// Mock electron app APIs
const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-audio-installer-unit-'));
const mockHomePath = path.join(fixtureRoot, 'home');
const mockProject = path.join(fixtureRoot, 'project');
const mockAppPath = path.join(mockProject, 'dist', 'main');
const packagedResources = path.join(fixtureRoot, 'packaged');
afterAll(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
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
    getAppPath: jest.fn(() => mockAppPath),
    get isPackaged() {
      return mockIsPackaged;
    },
    getVersion: jest.fn(() => '0.14.0'),
  }
}));

// Mock process.arch as a getter
const originalArch = process.arch;
Object.defineProperty(process, 'arch', {
  get: () => mockArch,
  configurable: true
});

// Mock electron-store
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

// Mock child_process.spawn for ping tests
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

// Pin the platform to darwin for this suite. The service computes
// INSTALL_SUBPATH / LEGACY_PROCESSOR_SUBPATH from process.platform at
// module-evaluation time, so the pin must happen BEFORE the module under
// test is loaded — a beforeAll() would be too late. The module is loaded
// via require() below so it is not hoisted above this defineProperty.
const originalPlatform = process.platform;
Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });

const { AudioToolInstallerService } =
  require('../audio-tool-installer') as typeof import('../audio-tool-installer');

/** Normalize Windows backslashes so assertions can compare '/'-separated shapes. */
const toPosix = (p: string): string => p.replace(/\\/g, '/');

describe('AudioToolInstallerService', () => {
  const resourcesPath = path.join(mockProject, 'resources', 'audio-tool');
  const arm64SourcePath = path.join(resourcesPath, 'arm64');
  const x64SourcePath = path.join(resourcesPath, 'x86_64');

  // Install path
  const installPath = path.join(mockHomePath, 'Library/Application Support/signals-and-sorcery/bin/audio-tool');
  const binaryPath = path.join(installPath, 'sas-audio-tool');

  beforeEach(() => {
    // Clear mock store
    Object.keys(mockStoreData).forEach(key => delete mockStoreData[key]);

    // Clean up file system
    [resourcesPath, installPath].forEach(dir => {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    // Reset mocks
    mockIsPackaged = false;
    mockArch = 'arm64';

    // Reset spawn mock result
    mockSpawnResult.stdout = '{"type":"ping","success":true,"status":"ok","version":"0.14.0"}';
    mockSpawnResult.stderr = '';
    mockSpawnResult.exitCode = 0;
    mockSpawnResult.error = null;

    jest.spyOn(AudioToolInstallerService, 'getModuleDir').mockReturnValue(path.join(mockAppPath, 'services'));
  });

  afterEach(() => {
    // Clean up
    [resourcesPath, installPath].forEach(dir => {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // Restore original arch and platform after all tests
  afterAll(() => {
    Object.defineProperty(process, 'arch', {
      value: originalArch,
      configurable: true
    });
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true
    });
  });

  describe('getInstallPath', () => {
    it('should return path under home directory', () => {
      const installPathResult = AudioToolInstallerService.getInstallPath();

      expect(toPosix(installPathResult)).toContain(toPosix(mockHomePath));
      expect(installPathResult).toContain('signals-and-sorcery');
      expect(installPathResult).toContain('bin');
    });
  });

  describe('getBinaryPath', () => {
    it('should return path to sas-audio-tool binary', () => {
      const binaryPathResult = AudioToolInstallerService.getBinaryPath();

      expect(binaryPathResult).toContain('sas-audio-tool');
      expect(binaryPathResult).toContain('bin');
    });
  });

  describe('version tracking', () => {
    beforeEach(() => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'mock binary');
    });

    it('should use app.getVersion() as processor version', async () => {
      await AudioToolInstallerService.install();

      const info = mockStoreData.audioToolInstallation as { installedVersion: string };
      // The mock app.getVersion() returns '0.14.0'
      expect(info.installedVersion).toBe('0.14.0');
    });

    it('should reinstall when app version changes', async () => {
      // Simulate a previous install with an older app version
      mockStoreData.audioToolInstallation = {
        installedVersion: '0.13.0',
        lastInstallDate: '2025-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64',
      };

      // Write old binary content
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'old binary');

      await AudioToolInstallerService.install();

      // Should have reinstalled with new app version
      const info = mockStoreData.audioToolInstallation as { installedVersion: string };
      expect(info.installedVersion).toBe('0.14.0');
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('mock binary');
    });
  });

  describe('needsInstallation (via install behavior)', () => {
    beforeEach(() => {
      // Setup bundled resources
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'mock binary');
    });

    it('should install on first run (no store data)', async () => {
      await AudioToolInstallerService.install();

      expect(fs.existsSync(binaryPath)).toBe(true);
      expect(mockStoreData.audioToolInstallation).toBeDefined();
    });

    it('should skip installation when already installed with matching version', async () => {
      // First install
      await AudioToolInstallerService.install();

      // Create a marker file in the install directory
      fs.writeFileSync(path.join(installPath, 'marker.txt'), 'test');

      // Second install - should skip
      await AudioToolInstallerService.install();

      // Marker should still exist (wasn't overwritten)
      expect(fs.existsSync(path.join(installPath, 'marker.txt'))).toBe(true);
    });

    it('should reinstall when binary is missing', async () => {
      // First install
      await AudioToolInstallerService.install();

      // Delete binary
      fs.unlinkSync(binaryPath);

      // Should reinstall
      await AudioToolInstallerService.install();

      expect(fs.existsSync(binaryPath)).toBe(true);
    });
  });

  describe('install', () => {
    beforeEach(() => {
      // Single statically-linked binary — no _internal/ folder, no Python framework.
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'mock binary content');
    });

    it('should copy the binary into the install directory', async () => {
      await AudioToolInstallerService.install();

      expect(fs.existsSync(binaryPath)).toBe(true);
    });

    it('should save installation info to electron-store', async () => {
      await AudioToolInstallerService.install();

      const info = mockStoreData.audioToolInstallation as {
        installedVersion: string;
        lastInstallDate: string;
        installPath: string;
        architecture: string;
      };

      expect(info).toBeDefined();
      expect(info.installedVersion).toBe('0.14.0');
      expect(info.architecture).toBe('arm64');
      expect(info.installPath).toBe(installPath);
      expect(info.lastInstallDate).toBeDefined();
    });

    it('should throw error if source binary does not exist', async () => {
      // Remove source
      fs.rmSync(arm64SourcePath, { recursive: true, force: true });

      await expect(AudioToolInstallerService.install()).rejects.toThrow(
        'Audio tool source binary not found'
      );
    });

    it('should create install directory if it does not exist', async () => {
      // Ensure install directory doesn't exist
      if (fs.existsSync(installPath)) {
        fs.rmSync(installPath, { recursive: true, force: true });
      }

      await AudioToolInstallerService.install();

      expect(fs.existsSync(installPath)).toBe(true);
    });
  });

  describe('architecture detection', () => {
    beforeEach(() => {
      // Setup both architecture sources
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'arm64 binary');

      fs.mkdirSync(x64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(x64SourcePath, 'sas-audio-tool'), 'x64 binary');
    });

    it('should use arm64 source on Apple Silicon', async () => {
      mockArch = 'arm64';

      await AudioToolInstallerService.install();

      const content = fs.readFileSync(binaryPath, 'utf8');
      expect(content).toBe('arm64 binary');

      const info = mockStoreData.audioToolInstallation as { architecture: string };
      expect(info.architecture).toBe('arm64');
    });

    it('should use x86_64 source on Intel', async () => {
      mockArch = 'x64';

      await AudioToolInstallerService.install();

      const content = fs.readFileSync(binaryPath, 'utf8');
      expect(content).toBe('x64 binary');

      const info = mockStoreData.audioToolInstallation as { architecture: string };
      expect(info.architecture).toBe('x86_64');
    });
  });

  describe('ping', () => {
    beforeEach(() => {
      // Setup installed binary
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'mock binary');
    });

    it('should return ok: true when binary responds correctly', async () => {
      mockSpawnResult.stdout = '{"type": "ping", "status": "ok", "version": "1.0.0"}';
      mockSpawnResult.exitCode = 0;

      const result = await AudioToolInstallerService.ping();

      expect(result.ok).toBe(true);
      expect(result.version).toBe('1.0.0');
    });

    it('should return ok: false when binary not found', async () => {
      fs.unlinkSync(binaryPath);

      const result = await AudioToolInstallerService.ping();

      expect(result.ok).toBe(false);
      expect(result.error).toBe('Binary not found');
    });

    it('should return ok: false on non-zero exit code', async () => {
      mockSpawnResult.exitCode = 1;
      mockSpawnResult.stderr = 'Error message';

      const result = await AudioToolInstallerService.ping();

      expect(result.ok).toBe(false);
      expect(result.error).toBe('Error message');
    });

    it('should return ok: false on spawn error', async () => {
      mockSpawnResult.error = new Error('Spawn failed');

      const result = await AudioToolInstallerService.ping();

      expect(result.ok).toBe(false);
      expect(result.error).toBe('Spawn failed');
    });

    it('should return ok: false on invalid JSON response', async () => {
      mockSpawnResult.stdout = 'not valid json';
      mockSpawnResult.exitCode = 0;

      const result = await AudioToolInstallerService.ping();

      expect(result.ok).toBe(false);
      expect(result.error).toBe('Failed to parse ping response');
    });

    it('should return ok: false on unexpected ping response format', async () => {
      mockSpawnResult.stdout = '{"type": "other", "status": "ok"}';
      mockSpawnResult.exitCode = 0;

      const result = await AudioToolInstallerService.ping();

      expect(result.ok).toBe(false);
      expect(result.error).toBe('Unexpected ping response');
    });
  });

  describe('getInstallationStatus', () => {
    it('should return installed: false when no installation exists', () => {
      // Ensure clean state - no store data and no binary
      Object.keys(mockStoreData).forEach(key => delete mockStoreData[key]);
      // Also clean the install directory
      if (fs.existsSync(installPath)) {
        fs.rmSync(installPath, { recursive: true, force: true });
      }

      const status = AudioToolInstallerService.getInstallationStatus();

      expect(status.installed).toBe(false);
      expect(status.version).toBeNull();
      expect(status.binaryExists).toBe(false);
    });

    it('should return correct status when installed', async () => {
      // Setup bundled resources
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'binary');

      await AudioToolInstallerService.install();

      const status = AudioToolInstallerService.getInstallationStatus();

      expect(status.installed).toBe(true);
      expect(status.version).toBe('0.14.0');
      expect(status.binaryExists).toBe(true);
      expect(status.architecture).toBe('arm64');
      expect(status.lastInstallDate).toBeDefined();
    });
  });

  describe('forceReinstall', () => {
    beforeEach(() => {
      // Setup bundled resources
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'binary v2');
    });

    it('should replace the store record after a successful reinstall', async () => {
      // First install
      await AudioToolInstallerService.install();

      // Simulate older version in store
      mockStoreData.audioToolInstallation = {
        installedVersion: '0.9.0',
        lastInstallDate: '2024-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64'
      };

      // Force reinstall should work
      await AudioToolInstallerService.forceReinstall();

      const info = mockStoreData.audioToolInstallation as { installedVersion: string };
      expect(info.installedVersion).toBe('0.14.0');
    });

    it('should reinstall even when versions match', async () => {
      // First install
      await AudioToolInstallerService.install();

      // Change the source binary
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'updated binary');

      // Force reinstall
      await AudioToolInstallerService.forceReinstall();

      const content = fs.readFileSync(binaryPath, 'utf8');
      expect(content).toBe('updated binary');
    });
  });

  describe('binary replacement on new release', () => {
    beforeEach(() => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'new release binary');
    });

    it('should replace existing binary when app version changes', async () => {
      // Simulate a previous installation with older version
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'old binary from previous release');

      mockStoreData.audioToolInstallation = {
        installedVersion: '0.13.0',  // Different from mock app version '0.14.0'
        lastInstallDate: '2025-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64',
      };

      await AudioToolInstallerService.install();

      // Binary should be replaced with the new one
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('new release binary');
      // Version should be updated
      const info = mockStoreData.audioToolInstallation as { installedVersion: string };
      expect(info.installedVersion).toBe('0.14.0');
    });

    it('should NOT replace binary when app version matches AND installed hash matches source hash', async () => {
      // The "skip install" fast-path requires BOTH conditions:
      //   1. App version matches (already tested).
      //   2. Installed binary content matches the source binary content
      //      (dev-rebuild detection — added with Apr 2026 hash-drift work).
      // The `binary replacement on new release` beforeEach wrote
      // 'new release binary' to the source. Overwrite the installed binary
      // with the same content so we're testing the "healthy install" case.
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'new release binary', { mode: 0o755 });

      mockStoreData.audioToolInstallation = {
        installedVersion: '0.14.0',  // Same as mock app version
        lastInstallDate: '2025-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64',
      };

      await AudioToolInstallerService.install();

      // Binary should NOT be overwritten (healthy install — installed == source).
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('new release binary');
    });

    it('should reinstall when installed binary hash differs from source hash (dev rebuild detection)', async () => {
      // Simulate: app version matches, existing binary exists, but a dev
      // ran `npm run build:native:tool` which replaced the resources
      // binary with one of a different hash. The installer must detect that
      // drift by comparing the INSTALLED binary's hash to the SOURCE
      // binary's hash and reinstall — otherwise new CLI commands (e.g. the
      // v1 transition generator's `trim-range`) never reach users.
      //
      // The comparison is fresh-from-disk every launch — no dependency on
      // whatever `sourceBinaryHash` is (or isn't) stored.
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'stale installed binary');

      // Fresh source binary with DIFFERENT content from the installed one.
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'rebuilt binary with trim-range');

      // The stored `sourceBinaryHash` value is irrelevant to the new
      // design — the installer hashes the actual files. Intentionally leave
      // it absent to prove the decision doesn't depend on it.
      mockStoreData.audioToolInstallation = {
        installedVersion: '0.14.0',
        lastInstallDate: '2025-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64',
      };

      await AudioToolInstallerService.install();

      // Binary replaced with the rebuilt content.
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('rebuilt binary with trim-range');

      // And the fresh install() records the new source hash for observability.
      const crypto = require('crypto');
      const rebuiltHash = crypto.createHash('sha256').update('rebuilt binary with trim-range').digest('hex');
      expect((mockStoreData.audioToolInstallation as { sourceBinaryHash?: string }).sourceBinaryHash).toBe(rebuiltHash);
    });

    it('does NOT reinstall when installed binary hash matches source hash (legacy install, no stored hash)', async () => {
      // Legacy install: version matches, existing binary exists, no
      // `sourceBinaryHash` in the store. The installed binary content
      // matches the source (the common case for a healthy install that
      // predates drift detection). The installer must NOT reinstall.
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'matching binary content');

      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.writeFileSync(path.join(arm64SourcePath, 'sas-audio-tool'), 'matching binary content');

      mockStoreData.audioToolInstallation = {
        installedVersion: '0.14.0',
        lastInstallDate: '2025-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64',
        // sourceBinaryHash intentionally absent — legacy install
      };

      await AudioToolInstallerService.install();

      // Binary untouched (no reinstall fired).
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('matching binary content');
    });

    it('falls through (no reinstall) when source path is absent — packaged app without accessible resources', async () => {
      // In some packaged configurations, resources/<arch>/sas-audio-tool
      // may not exist at runtime (e.g. when the binary is only shipped for
      // a different arch than the current platform). The installer must
      // trust what's installed rather than refuse to run.
      //
      // The enclosing describe's beforeEach creates a source binary;
      // remove it for this test so `fs.existsSync(source)` → false.
      fs.rmSync(arm64SourcePath, { recursive: true, force: true });

      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'only installed, no source', { mode: 0o755 });

      mockStoreData.audioToolInstallation = {
        installedVersion: '0.14.0',
        lastInstallDate: '2025-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64',
      };

      await AudioToolInstallerService.install();

      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('only installed, no source');
    });

    it('should replace binary even when old binary is functional (version mismatch)', async () => {
      // Old binary exists and is "functional" but version doesn't match
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(binaryPath, 'functional old binary');
      fs.chmodSync(binaryPath, 0o755);

      mockStoreData.audioToolInstallation = {
        installedVersion: '0.12.0',  // Old version
        lastInstallDate: '2025-01-01T00:00:00.000Z',
        installPath,
        architecture: 'arm64',
      };

      await AudioToolInstallerService.install();

      // Should be replaced with new bundled version
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('new release binary');
    });
  });

  describe('Darwin staged installation', () => {
    const metadata = {
      installedVersion: '0.14.0',
      lastInstallDate: '2025-01-01T00:00:00.000Z',
      installPath,
      architecture: 'arm64',
    };
    const sibling = path.join(installPath, 'unrelated.txt');
    const source = path.join(arm64SourcePath, 'sas-audio-tool');

    beforeEach(() => {
      fs.mkdirSync(arm64SourcePath, { recursive: true });
      fs.mkdirSync(installPath, { recursive: true });
      fs.writeFileSync(source, 'new binary');
      fs.writeFileSync(binaryPath, 'working old binary', { mode: 0o755 });
      fs.writeFileSync(sibling, 'neighbor');
      mockStoreData.audioToolInstallation = metadata;
    });

    it('repairs execute permission and preserves the warm record', async () => {
      fs.writeFileSync(source, 'working old binary');
      fs.chmodSync(binaryPath, 0o644);
      await AudioToolInstallerService.install();
      expect(fs.statSync(binaryPath).mode & 0o777).toBe(mode(0o755));
      expect(fs.readFileSync(sibling, 'utf8')).toBe('neighbor');
      expect(mockStoreData.audioToolInstallation).toBe(metadata);
      const warmed = fs.statSync(binaryPath);
      await AudioToolInstallerService.install();
      expect(fs.statSync(binaryPath).ino).toBe(warmed.ino);
    });

    it('preserves the working helper and metadata if the staged ping fails, then retries', async () => {
      mockSpawnResult.stdout = '{"type":"not-a-ping","status":"ok"}';
      await expect(AudioToolInstallerService.install()).rejects.toThrow('Staged audio tool failed its ping');
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('working old binary');
      expect(fs.readdirSync(installPath).sort()).toEqual(['sas-audio-tool', 'unrelated.txt']);
      expect(mockStoreData.audioToolInstallation).toBe(metadata);

      mockSpawnResult.stdout = '{"type":"ping","success":true,"status":"ok","version":"new"}';
      await AudioToolInstallerService.install();
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('new binary');
      expect(fs.readFileSync(sibling, 'utf8')).toBe('neighbor');
      expect(mockStoreData.audioToolInstallation).not.toBe(metadata);
    });

    it.each([
      { success: false, version: 'new' },
      { version: 'new' },
      { success: true },
      { success: true, version: ' ' },
      { success: true, version: 1 },
    ])('refuses an incomplete native success envelope for replacement (%j)', async extra => {
      mockSpawnResult.stdout = JSON.stringify({ type: 'ping', status: 'ok', ...extra });
      await expect(AudioToolInstallerService.forceReinstall()).rejects.toThrow('Staged audio tool failed its ping');
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('working old binary');
      expect(fs.readFileSync(sibling, 'utf8')).toBe('neighbor');
      expect(mockStoreData.audioToolInstallation).toBe(metadata);
    });

    it('does not clear the Darwin record when a forced reinstall cannot find a source', async () => {
      fs.unlinkSync(source);
      await expect(AudioToolInstallerService.forceReinstall()).rejects.toThrow('Audio tool source binary not found');
      expect(mockStoreData.audioToolInstallation).toBe(metadata);
      expect(fs.readFileSync(binaryPath, 'utf8')).toBe('working old binary');
    });
  });

  describe('path handling', () => {
    it('should use dynamic paths from Electron APIs', () => {
      const status = AudioToolInstallerService.getInstallationStatus();

      expect(toPosix(status.installPath)).toContain(toPosix(mockHomePath));
    });

    it('should work in production mode (app.isPackaged=true)', () => {
      mockIsPackaged = true;

      const productionResourcesPath = path.join(packagedResources, 'audio-tool', 'arm64');

      // Mock process.resourcesPath
      const originalResourcesPath = process.resourcesPath;
      (process as unknown as { resourcesPath: string }).resourcesPath = packagedResources;

      try {
        // Setup bundled resources in "production" location
        fs.mkdirSync(productionResourcesPath, { recursive: true });
        fs.writeFileSync(path.join(productionResourcesPath, 'sas-audio-tool'), 'prod binary');

        // Clear any existing installation
        Object.keys(mockStoreData).forEach(key => delete mockStoreData[key]);

        // The service should use the production path
        // We can't easily test this without accessing private methods,
        // but the install should work if paths are correct
        expect(() => AudioToolInstallerService.getInstallationStatus()).not.toThrow();
      } finally {
        // Cleanup
        fs.rmSync(packagedResources, { recursive: true, force: true });
        if (originalResourcesPath) {
          (process as unknown as { resourcesPath: string }).resourcesPath = originalResourcesPath;
        }
      }
    });
  });

  describe('the folder older builds left behind', () => {
    const lab = path.join(mockHomePath, 'legacy-sweep');
    const legacyIn = (base: string): string => path.join(base, 'signals-and-sorcery', 'bin', 'audio-processor');
    const sweep = (platform: NodeJS.Platform, folders: Record<string, string>): void => {
      const prev = process.platform;
      const { app } = jest.requireMock('electron') as { app: { getPath: jest.Mock } };
      const usual = app.getPath.getMockImplementation();
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      app.getPath.mockImplementation((name: unknown) => folders[String(name)]);
      // Linux: the home folder and XDG_CONFIG_HOME, as the rest of the app reads them.
      const config = process.env.XDG_CONFIG_HOME;
      if (folders.config === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = folders.config;
      try {
        jest.isolateModules(() => {
          jest.doMock('os', () => ({ ...jest.requireActual<typeof import('os')>('os'), homedir: () => folders.home }));
          const { AudioToolInstallerService: Fresh } = require('../audio-tool-installer') as typeof import('../audio-tool-installer');
          (Fresh as unknown as { cleanupLegacyInstall(): void }).cleanupLegacyInstall();
        });
      } finally {
        jest.dontMock('os');
        if (config === undefined) delete process.env.XDG_CONFIG_HOME;
        else process.env.XDG_CONFIG_HOME = config;
        app.getPath.mockImplementation(usual!);
        Object.defineProperty(process, 'platform', { value: prev, configurable: true });
      }
    };
    let log: { mockRestore(): void };
    beforeEach(() => {
      log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => {
      log.mockRestore();
      fs.rmSync(lab, { recursive: true, force: true });
    });

    it('is removed on Windows from the app data folder, never from the real profile', () => {
      const real = path.join(lab, 'real-home');
      const appData = path.join(lab, 'own', 'Roaming');
      const inReal = legacyIn(path.join(real, 'AppData', 'Roaming'));
      for (const dir of [inReal, legacyIn(appData)]) fs.mkdirSync(dir, { recursive: true });
      sweep('win32', { home: real, appData });
      expect(fs.existsSync(legacyIn(appData))).toBe(false);
      expect(fs.existsSync(inReal)).toBe(true);
    });

    it('is removed on Linux from the run\'s own config folder, never from the home folder', () => {
      const real = path.join(lab, 'real-home');
      const config = path.join(lab, 'own', 'config');
      const inReal = legacyIn(path.join(real, '.config'));
      for (const dir of [inReal, legacyIn(config)]) fs.mkdirSync(dir, { recursive: true });
      sweep('linux', { home: real, config });
      expect(fs.existsSync(legacyIn(config))).toBe(false);
      expect(fs.existsSync(inReal)).toBe(true);
    });

    it.each([
      ['darwin', 'Library/Application Support'],
      ['linux', '.config'],
    ] as Array<[NodeJS.Platform, string]>)('is removed on %s from below the home folder, as before', (platform, base) => {
      const old = legacyIn(path.join(lab, base));
      const current = path.join(path.dirname(old), 'audio-tool');
      for (const dir of [old, current]) fs.mkdirSync(dir, { recursive: true });
      sweep(platform, { home: lab, appData: path.join(lab, 'elsewhere') });
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(current)).toBe(true);
    });
  });

  describe('win32 platform shape', () => {
    it('uses a .exe binary filename under the AppData install path on Windows', () => {
      const prevPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      try {
        // Fresh module instance so INSTALL_SUBPATH recomputes for win32.
        jest.isolateModules(() => {
          const { AudioToolInstallerService: WinInstaller } =
            require('../audio-tool-installer') as typeof import('../audio-tool-installer');

          const binaryPathResult = WinInstaller.getBinaryPath();
          expect(binaryPathResult.endsWith('sas-audio-tool.exe')).toBe(true);
          expect(toPosix(binaryPathResult)).toContain('AppData/Roaming/signals-and-sorcery/bin/audio-tool');
        });
      } finally {
        Object.defineProperty(process, 'platform', { value: prevPlatform, configurable: true });
      }
    });
  });
});
