/**
 * Tests for SamplePackDownloadService
 *
 * Tests for sample pack download, DMG mounting, sample import, and cleanup.
 */

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

// Mock electron
const mockMainWindow = {
  isDestroyed: jest.fn(() => false),
  webContents: {
    send: jest.fn(),
  },
};

jest.mock('electron', () => ({
  BrowserWindow: {
    getFocusedWindow: jest.fn(() => mockMainWindow),
  },
  app: {
    getPath: jest.fn(() => '/mock/userData'),
  },
}));

// Mock electron-store
const mockStoreData: Record<string, unknown> = {};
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

// Mock fs. The download path now uses stream.pipeline (backpressure fix), so
// createWriteStream must hand back a REAL Writable — a duck-typed fake lacks
// the event plumbing pipeline requires.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Writable } = require('stream') as typeof import('stream');
const makeWriteStream = (): InstanceType<typeof Writable> =>
  new Writable({
    write(_chunk, _enc, cb): void {
      cb();
    },
  });

const mockFs = {
  existsSync: jest.fn(() => false),
  unlinkSync: jest.fn(),
  rmSync: jest.fn(),
  mkdirSync: jest.fn(),
  mkdtempSync: jest.fn(() => '/mock/extract-dir'),
  createWriteStream: jest.fn(() => makeWriteStream()),
};
jest.mock('fs', () => mockFs);

// Mock child_process
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockExecAsync = jest.fn<any>();
jest.mock('util', () => ({
  promisify: jest.fn(() => mockExecAsync),
}));

// Mock sample-ingestion-service
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockImportFromDirectory = jest.fn<any>();
jest.mock('../sample-ingestion-service', () => ({
  getSampleIngestionService: jest.fn(() => ({
    importFromDirectory: mockImportFromDirectory,
  })),
}));

// Mock fetch. The download path consumes response.body via Readable.fromWeb,
// which requires a REAL web ReadableStream (a getReader() duck fails with
// ERR_INVALID_ARG_TYPE). Streams are single-use, so build a fresh response
// per fetch call.
const makeFetchResponse = (): Record<string, unknown> => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  headers: {
    get: jest.fn((name: string) => {
      if (name === 'content-length') return '1000';
      return null;
    }),
  },
  body: new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.enqueue(new Uint8Array(500));
      controller.enqueue(new Uint8Array(500));
      controller.close();
    },
  }),
});

// Store original fetch
const originalFetch = global.fetch;

describe('SamplePackDownloadService', () => {
  // Import service after mocks are set up
  let SamplePackDownloadService: typeof import('../sample-pack-download-service').SamplePackDownloadService;

  // This suite exercises the DARWIN flow (DMG download + hdiutil mount); the
  // service platform-branches at call time, so pin the platform for the
  // suite. Windows-flow coverage lives in the dedicated describe at the end.
  const originalPlatform = process.platform;
  beforeAll(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
  });
  afterAll(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  beforeEach(async () => {
    // Clear mock data
    Object.keys(mockStoreData).forEach(key => delete mockStoreData[key]);

    // Reset all mocks
    jest.clearAllMocks();
    mockMainWindow.isDestroyed.mockReturnValue(false);
    mockFs.existsSync.mockReturnValue(false);
    mockImportFromDirectory.mockResolvedValue({
      imported: 50,
      skipped: 5,
      errors: [],
    });

    // Mock fetch globally
    global.fetch = jest.fn(() => Promise.resolve(makeFetchResponse())) as unknown as typeof fetch;

    // Mock hdiutil commands
    mockExecAsync.mockImplementation((command: string) => {
      if (command.includes('hdiutil attach')) {
        return Promise.resolve({
          stdout: '/dev/disk2\tApple_HFS\t/Volumes/SAS Sample Library',
        });
      }
      if (command.includes('hdiutil detach')) {
        return Promise.resolve({ stdout: '' });
      }
      if (command.includes('hdiutil info')) {
        return Promise.resolve({ stdout: '' });
      }
      return Promise.resolve({ stdout: '' });
    });

    // Re-import service to pick up mocks
    jest.resetModules();
    const module = await import('../sample-pack-download-service');
    SamplePackDownloadService = module.SamplePackDownloadService;
  });

  afterEach(() => {
    // Restore original fetch
    global.fetch = originalFetch;
  });

  describe('getAvailablePacks', () => {
    it('should return the configured sample pack', () => {
      const packs = SamplePackDownloadService.getAvailablePacks();

      expect(packs).toHaveLength(1);
      expect(packs[0].id).toBe('sas-sample-library');
      expect(packs[0].name).toBe('Signals & Sorcery Sample Library');
      expect(packs[0].version).toBe('1');
      expect(packs[0].downloadUrl).toContain('sas-sample-library-v1.dmg');
    });
  });

  describe('isPackInstalled', () => {
    it('should return false when pack is not installed', () => {
      const installed = SamplePackDownloadService.isPackInstalled('sas-sample-library');
      expect(installed).toBe(false);
    });

    it('should return true when pack is installed with matching version', () => {
      mockStoreData.samplePackInstallations = {
        'sas-sample-library': {
          packId: 'sas-sample-library',
          packVersion: '1',
          installedAt: new Date().toISOString(),
          samplesImported: 50,
        },
      };

      const installed = SamplePackDownloadService.isPackInstalled('sas-sample-library');
      expect(installed).toBe(true);
    });

    it('should return false when installed version differs from current version', () => {
      mockStoreData.samplePackInstallations = {
        'sas-sample-library': {
          packId: 'sas-sample-library',
          packVersion: '0', // Old version
          installedAt: new Date().toISOString(),
          samplesImported: 50,
        },
      };

      const installed = SamplePackDownloadService.isPackInstalled('sas-sample-library');
      expect(installed).toBe(false);
    });

    it('should return false for unknown pack ID', () => {
      const installed = SamplePackDownloadService.isPackInstalled('unknown-pack');
      expect(installed).toBe(false);
    });
  });

  describe('getPackInstallInfo', () => {
    it('should return null when pack is not installed', () => {
      const info = SamplePackDownloadService.getPackInstallInfo('sas-sample-library');
      expect(info).toBeNull();
    });

    it('should return installation info when pack is installed', () => {
      const installDate = new Date().toISOString();
      mockStoreData.samplePackInstallations = {
        'sas-sample-library': {
          packId: 'sas-sample-library',
          packVersion: '1',
          installedAt: installDate,
          samplesImported: 50,
        },
      };

      const info = SamplePackDownloadService.getPackInstallInfo('sas-sample-library');
      expect(info).not.toBeNull();
      expect(info?.packId).toBe('sas-sample-library');
      expect(info?.packVersion).toBe('1');
      expect(info?.installedAt).toBe(installDate);
      expect(info?.samplesImported).toBe(50);
    });
  });

  describe('markAsInstalled', () => {
    it('should create an installation record for a known pack', () => {
      SamplePackDownloadService.markAsInstalled('sas-sample-library', 100);

      expect(SamplePackDownloadService.isPackInstalled('sas-sample-library')).toBe(true);
      const info = SamplePackDownloadService.getPackInstallInfo('sas-sample-library');
      expect(info).not.toBeNull();
      expect(info?.packVersion).toBe('1');
      expect(info?.samplesImported).toBe(100);
    });

    it('should silently ignore an unknown pack ID', () => {
      SamplePackDownloadService.markAsInstalled('unknown-pack', 50);

      expect(SamplePackDownloadService.isPackInstalled('unknown-pack')).toBe(false);
      expect(SamplePackDownloadService.getPackInstallInfo('unknown-pack')).toBeNull();
    });

    it('should use the correct version from getAvailablePacks', () => {
      SamplePackDownloadService.markAsInstalled('sas-sample-library', 75);

      const info = SamplePackDownloadService.getPackInstallInfo('sas-sample-library');
      const packs = SamplePackDownloadService.getAvailablePacks();
      const expectedVersion = packs.find(p => p.id === 'sas-sample-library')?.version;
      expect(info?.packVersion).toBe(expectedVersion);
    });
  });

  describe('clearInstallation', () => {
    it('should remove an existing installation record', () => {
      mockStoreData.samplePackInstallations = {
        'sas-sample-library': {
          packId: 'sas-sample-library',
          packVersion: '1',
          installedAt: new Date().toISOString(),
          samplesImported: 50,
        },
      };

      SamplePackDownloadService.clearInstallation('sas-sample-library');

      // After clearing, isPackInstalled should return false
      expect(SamplePackDownloadService.isPackInstalled('sas-sample-library')).toBe(false);
    });

    it('should handle clearing a non-existent pack gracefully', () => {
      expect(() => SamplePackDownloadService.clearInstallation('non-existent-pack')).not.toThrow();
    });
  });

  describe('getStatus', () => {
    it('should return idle status initially', () => {
      const status = SamplePackDownloadService.getStatus();

      expect(status.status).toBe('idle');
      expect(status.progress).toBe(0);
    });
  });

  describe('startDownload', () => {
    it('should return error for unknown pack ID', async () => {
      const result = await SamplePackDownloadService.startDownload('unknown-pack', null);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Unknown pack ID');
    });

    it('should return error when pack is already installed', async () => {
      mockStoreData.samplePackInstallations = {
        'sas-sample-library': {
          packId: 'sas-sample-library',
          packVersion: '1',
          installedAt: new Date().toISOString(),
          samplesImported: 50,
        },
      };

      const result = await SamplePackDownloadService.startDownload('sas-sample-library', null);

      expect(result.success).toBe(false);
      expect(result.error).toContain('already installed');
    });

    it('should download, extract, import, and cleanup successfully', async () => {
      const result = await SamplePackDownloadService.startDownload(
        'sas-sample-library',
        mockMainWindow as unknown as import('electron').BrowserWindow
      );

      expect(result.success).toBe(true);
      expect(result.samplesImported).toBe(50);

      // Verify download was called
      expect(global.fetch).toHaveBeenCalled();

      // Verify import was called with DMG mount point and progress callback
      expect(mockImportFromDirectory).toHaveBeenCalledWith(
        '/Volumes/SAS Sample Library',
        expect.any(Function)
      );

      // Verify installation was saved
      expect(mockStoreData.samplePackInstallations).toBeDefined();
      const installation = (mockStoreData.samplePackInstallations as Record<string, unknown>)['sas-sample-library'];
      expect(installation).toBeDefined();
    });

    it('should send progress updates to mainWindow', async () => {
      await SamplePackDownloadService.startDownload(
        'sas-sample-library',
        mockMainWindow as unknown as import('electron').BrowserWindow
      );

      // Verify progress events were sent
      expect(mockMainWindow.webContents.send).toHaveBeenCalledWith(
        'sample-pack:progress',
        expect.objectContaining({
          status: expect.any(String),
          progress: expect.any(Number),
          message: expect.any(String),
        })
      );
    });

    it('should not send progress if window is destroyed', async () => {
      mockMainWindow.isDestroyed.mockReturnValue(true);

      await SamplePackDownloadService.startDownload(
        'sas-sample-library',
        mockMainWindow as unknown as import('electron').BrowserWindow
      );

      // Should not throw, and should not send events
      expect(mockMainWindow.webContents.send).not.toHaveBeenCalled();
    });

    it('should handle download failure gracefully', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (global.fetch as jest.Mock<any>).mockRejectedValueOnce(new Error('Network error'));

      const result = await SamplePackDownloadService.startDownload('sas-sample-library', null);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Network error');
    });

    it('should handle HTTP error response', async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (global.fetch as jest.Mock<any>).mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: 'Not Found',
      });

      const result = await SamplePackDownloadService.startDownload('sas-sample-library', null);

      expect(result.success).toBe(false);
      expect(result.error).toContain('404');
    });

    it('should handle mount failure gracefully', async () => {
      // Mock hdiutil attach to fail
      mockExecAsync.mockImplementationOnce((command: string) => {
        if (command.includes('hdiutil attach')) {
          return Promise.reject(new Error('Mount failed'));
        }
        return Promise.resolve({ stdout: '' });
      });

      const result = await SamplePackDownloadService.startDownload('sas-sample-library', null);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Mount failed');
    });

    it('should handle import failure gracefully', async () => {
      mockImportFromDirectory.mockRejectedValueOnce(new Error('Import failed'));

      const result = await SamplePackDownloadService.startDownload('sas-sample-library', null);

      expect(result.success).toBe(false);
      expect(result.error).toContain('Import failed');
    });

    it('should cleanup on error', async () => {
      mockImportFromDirectory.mockRejectedValueOnce(new Error('Import failed'));
      // Mock existsSync to return true so cleanup actually calls unlinkSync for DMG
      mockFs.existsSync.mockReturnValue(true);

      await SamplePackDownloadService.startDownload('sas-sample-library', null);

      // Verify cleanup was attempted (hdiutil detach for mount, unlinkSync for DMG file)
      expect(mockExecAsync).toHaveBeenCalledWith(
        expect.stringContaining('hdiutil detach')
      );
      expect(mockFs.unlinkSync).toHaveBeenCalled();
    });
  });

  describe('cancelDownload', () => {
    it('should cancel without error when no download in progress', async () => {
      await expect(SamplePackDownloadService.cancelDownload()).resolves.not.toThrow();
    });

    it('should reset status to idle after cancel', async () => {
      await SamplePackDownloadService.cancelDownload();

      const status = SamplePackDownloadService.getStatus();
      expect(status.status).toBe('idle');
      expect(status.message).toContain('cancelled');
    });
  });

  describe('progress tracking', () => {
    it('should update progress during download phase (0-65%)', async () => {
      const progressUpdates: number[] = [];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mockMainWindow.webContents.send as jest.Mock<any>).mockImplementation(
        (_channel: string, data: { progress: number }) => {
          progressUpdates.push(data.progress);
        }
      );

      await SamplePackDownloadService.startDownload(
        'sas-sample-library',
        mockMainWindow as unknown as import('electron').BrowserWindow
      );

      // Should have progress updates in downloading phase (0-65%)
      const downloadingProgress = progressUpdates.filter(p => p > 0 && p <= 65);
      expect(downloadingProgress.length).toBeGreaterThan(0);
    });

    it('should reach 100% on completion', async () => {
      const progressUpdates: number[] = [];

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mockMainWindow.webContents.send as jest.Mock<any>).mockImplementation(
        (_channel: string, data: { progress: number }) => {
          progressUpdates.push(data.progress);
        }
      );

      await SamplePackDownloadService.startDownload(
        'sas-sample-library',
        mockMainWindow as unknown as import('electron').BrowserWindow
      );

      expect(progressUpdates).toContain(100);
    });
  });

  describe('per-file import progress', () => {
    it('should send per-file progress updates via the onProgress callback', async () => {
      // Make importFromDirectory invoke the progress callback
      mockImportFromDirectory.mockImplementation(
        async (_mountPoint: string, onProgress?: (current: number, total: number, filename: string) => void) => {
          if (onProgress) {
            onProgress(1, 3, 'kick.wav');
            onProgress(2, 3, 'snare.wav');
            onProgress(3, 3, 'hat.wav');
          }
          return { imported: 3, skipped: 0, errors: [] };
        }
      );

      await SamplePackDownloadService.startDownload(
        'sas-sample-library',
        mockMainWindow as unknown as import('electron').BrowserWindow
      );

      // Find per-file progress calls during import phase (80-95%)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const progressCalls = (mockMainWindow.webContents.send as jest.Mock<any>).mock.calls
        .filter((call: unknown[]) => call[0] === 'sample-pack:progress')
        .map((call: unknown[]) => call[1] as { status: string; progress: number; message: string });

      const importCalls = progressCalls.filter(
        (p) => p.message.startsWith('Importing sample ')
      );

      expect(importCalls).toHaveLength(3);
      expect(importCalls[0].message).toBe('Importing sample 1 of 3: kick.wav');
      expect(importCalls[1].message).toBe('Importing sample 2 of 3: snare.wav');
      expect(importCalls[2].message).toBe('Importing sample 3 of 3: hat.wav');

      // Progress should scale from 80% to 95%
      expect(importCalls[0].progress).toBe(85); // 80 + round(1/3 * 15) = 85
      expect(importCalls[2].progress).toBe(95); // 80 + round(3/3 * 15) = 95
    });
  });

  describe('DMG mounting', () => {
    it('should mount DMG and import from mount point', async () => {
      await SamplePackDownloadService.startDownload('sas-sample-library', null);

      // Verify hdiutil attach was called
      expect(mockExecAsync).toHaveBeenCalledWith(
        expect.stringContaining('hdiutil attach')
      );

      // Verify import was called with DMG mount point and progress callback
      expect(mockImportFromDirectory).toHaveBeenCalledWith(
        '/Volumes/SAS Sample Library',
        expect.any(Function)
      );
    });

    it('should detach DMG during cleanup', async () => {
      mockFs.existsSync.mockReturnValue(true);

      await SamplePackDownloadService.startDownload('sas-sample-library', null);

      // Verify hdiutil detach was called during cleanup
      expect(mockExecAsync).toHaveBeenCalledWith(
        expect.stringContaining('hdiutil detach')
      );
    });
  });

  describe('Windows flow (ZIP + Expand-Archive)', () => {
    // Flip the suite-level darwin pin for these tests only. The service reads
    // process.platform at call time, so no re-import is needed.
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
    });
    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
    });

    it('exposes the ZIP artifact for the pack on win32', () => {
      const packs = SamplePackDownloadService.getAvailablePacks();
      expect(packs[0].downloadUrl).toContain('.zip');
    });

    it('downloads, extracts via Expand-Archive, imports, and cleans up', async () => {
      const result = await SamplePackDownloadService.startDownload(
        'sas-sample-library',
        mockMainWindow as unknown as import('electron').BrowserWindow
      );

      expect(result.success).toBe(true);
      expect(result.samplesImported).toBe(50);
      expect(mockExecAsync).toHaveBeenCalledWith(
        'powershell.exe',
        expect.arrayContaining([expect.stringContaining('Expand-Archive')]),
        expect.anything()
      );
      // Import runs against the extracted temp dir, not a mount point.
      expect(mockImportFromDirectory).toHaveBeenCalledWith(
        '/mock/extract-dir',
        expect.any(Function)
      );
      // No hdiutil involvement anywhere in the win32 flow.
      const hdiutilCalls = mockExecAsync.mock.calls.filter((c) =>
        String(c[0]).includes('hdiutil')
      );
      expect(hdiutilCalls).toHaveLength(0);
    });
  });
});
