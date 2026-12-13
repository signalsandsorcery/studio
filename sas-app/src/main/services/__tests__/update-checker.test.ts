/**
 * Update Checker Service Tests
 */
import { describe, it, expect, beforeEach, jest, afterEach } from '@jest/globals';

// Mock electron
const mockSend = jest.fn();
const mockApp = {
  getVersion: jest.fn().mockReturnValue('2.30.0'),
};
const mockMainWindow = {
  isDestroyed: jest.fn().mockReturnValue(false),
  webContents: { send: mockSend },
};
const mockHandlers: Record<string, (...args: unknown[]) => unknown> = {};

jest.mock('electron', () => ({
  app: mockApp,
  ipcMain: {
    handle: jest.fn((channel: unknown, handler: unknown) => {
      mockHandlers[channel as string] = handler as (...args: unknown[]) => unknown;
    }),
  },
}));

// Mock electron-store
const mockStoreData: Record<string, unknown> = {};
const mockStore = {
  get: jest.fn((key: unknown) => mockStoreData[key as string]),
  set: jest.fn((key: unknown, value: unknown) => {
    mockStoreData[key as string] = value;
  }),
  delete: jest.fn((key: unknown) => {
    delete mockStoreData[key as string];
  }),
};

jest.mock('electron-store', () => {
  return jest.fn().mockImplementation(() => mockStore);
});

// Mock fetch
const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch;

// Import after mocks
import { getUpdateStatus, initUpdateChecker, isLinuxArtifactUrl, isNewerVersion, pickDownloadUrl, pickPlatformEntry, pickReleaseNotesUrl, runningLinuxFormat } from '../update-checker';
import type { BrowserWindow } from 'electron';
import type { DownloadsManifest, PlatformDownloadEntry } from '../../../shared/types/update-checker.types';

const FALLBACK_URL = 'https://signalsandsorcery.com/getting-started/';
const WINDOWS_233 = 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-2_33_0-win-x64.exe';
const WINDOWS_600 = 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-6_0_0-win-x64.exe';
const WINDOWS_510 = 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-5_1_0-win-x64.exe';
const HOST_INSTALLER = 'https://example.com/host-installer';

function makeManifest(overrides: Partial<DownloadsManifest> = {}): DownloadsManifest {
  return {
    latest: { version: '2.33.0', date: '2026-04-08T00:00:00Z' },
    platforms: {
      mac: {
        arm64: {
          url: 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-2_33_0-arm64.dmg',
          version: '2.33.0',
          size: '800 MB',
          date: '2026-04-08T00:00:00Z',
        },
        x64: {
          url: 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-2_33_0-x64.dmg',
          version: '2.33.0',
          size: '850 MB',
          date: '2026-04-08T00:00:00Z',
        },
      },
    },
    ...overrides,
  };
}

describe('update-checker', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    Object.keys(mockStoreData).forEach((key: string) => delete mockStoreData[key]);
    mockApp.getVersion.mockReturnValue('2.30.0');
    mockMainWindow.isDestroyed.mockReturnValue(false);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function makeResponse(body: unknown, ok = true): Response {
    return {
      ok,
      json: () => Promise.resolve(body),
    } as Response;
  }

  describe('isNewerVersion', () => {
    it('returns true when latest major is higher', () => {
      expect(isNewerVersion('3.0.0', '2.30.0')).toBe(true);
    });

    it('returns true when latest minor is higher', () => {
      expect(isNewerVersion('2.31.0', '2.30.0')).toBe(true);
    });

    it('returns true when latest patch is higher', () => {
      expect(isNewerVersion('2.30.1', '2.30.0')).toBe(true);
    });

    it('returns false when versions are equal', () => {
      expect(isNewerVersion('2.30.0', '2.30.0')).toBe(false);
    });

    it('returns false when current is newer', () => {
      expect(isNewerVersion('2.29.0', '2.30.0')).toBe(false);
    });

    it('returns false for invalid version strings', () => {
      expect(isNewerVersion('not-a-version', '2.30.0')).toBe(false);
      expect(isNewerVersion('2.30.0', 'abc')).toBe(false);
      expect(isNewerVersion('2.30', '2.30.0')).toBe(false);
      expect(isNewerVersion('2.30.0.1', '2.30.0')).toBe(false);
    });
  });

  describe('pickDownloadUrl', () => {
    it('returns arm64 DMG URL on darwin arm64', () => {
      const manifest = makeManifest();
      expect(pickDownloadUrl(manifest, 'darwin', 'arm64', FALLBACK_URL)).toBe(
        'https://storage.googleapis.com/docs-assets/signals-and-sorcery-2_33_0-arm64.dmg'
      );
    });

    it('returns x64 DMG URL on darwin x64', () => {
      const manifest = makeManifest();
      expect(pickDownloadUrl(manifest, 'darwin', 'x64', FALLBACK_URL)).toBe(
        'https://storage.googleapis.com/docs-assets/signals-and-sorcery-2_33_0-x64.dmg'
      );
    });

    it('treats unknown darwin arch as x64 (Electron only ships arm64 and x64)', () => {
      const manifest = makeManifest();
      expect(pickDownloadUrl(manifest, 'darwin', 'ia32', FALLBACK_URL)).toBe(
        'https://storage.googleapis.com/docs-assets/signals-and-sorcery-2_33_0-x64.dmg'
      );
    });

    it('falls back to page URL on linux when no Linux entry is published', () => {
      const manifest = makeManifest();
      expect(pickDownloadUrl(manifest, 'linux', 'x64', FALLBACK_URL)).toBe(FALLBACK_URL);
    });

    describe('linux (E12: the Debian package and the AppImage)', () => {
      const ROOT = 'https://storage.googleapis.com/docs-assets';
      const DEB = `${ROOT}/signals-and-sorcery_2.33.0_amd64.deb`;
      const IMG = `${ROOT}/signals-and-sorcery-2.33.0-x86_64.AppImage`;
      const entry = (url: string, version = '2.33.0'): PlatformDownloadEntry => ({ url, version, size: '300 MB', date: '2026-12-04T00:00:00Z' });
      const linux = (deb?: PlatformDownloadEntry, img?: PlatformDownloadEntry): DownloadsManifest => makeManifest({
        platforms: { ...makeManifest().platforms, linux: { ...(deb ? { x64: deb } : {}), ...(img ? { x64AppImage: img } : {}) } },
      });
      const saved = process.env.APPIMAGE;
      afterEach(() => {
        if (saved === undefined) delete process.env.APPIMAGE; else process.env.APPIMAGE = saved;
      });

      it('reads the format from APPIMAGE', () => {
        expect(runningLinuxFormat({})).toBe('deb');
        expect(runningLinuxFormat({ APPIMAGE: '' })).toBe('deb');
        expect(runningLinuxFormat({ APPIMAGE: '/home/u/S.AppImage' })).toBe('appimage');
      });

      it('offers a .deb copy the .deb, and an AppImage copy the AppImage, never the other', () => {
        delete process.env.APPIMAGE;
        expect(pickDownloadUrl(linux(entry(DEB), entry(IMG)), 'linux', 'x64', FALLBACK_URL)).toBe(DEB);
        expect(pickDownloadUrl(linux(undefined, entry(IMG)), 'linux', 'x64', FALLBACK_URL)).toBe(FALLBACK_URL);
        process.env.APPIMAGE = '/home/u/S.AppImage';
        expect(pickDownloadUrl(linux(entry(DEB), entry(IMG)), 'linux', 'x64', FALLBACK_URL)).toBe(IMG);
        expect(pickDownloadUrl(linux(entry(DEB)), 'linux', 'x64', FALLBACK_URL)).toBe(FALLBACK_URL);
        expect(pickPlatformEntry(linux(entry(DEB), entry(IMG)), 'linux', 'x64', 'deb')?.url).toBe(DEB);
        expect(pickPlatformEntry(linux(entry(DEB), entry(IMG)), 'linux', 'arm64', 'deb')).toBeUndefined();
      });

      it('sends a wrong-looking Linux URL to the download page', () => {
        delete process.env.APPIMAGE;
        for (const bad of [
          `${ROOT}/signals-and-sorcery_2.32.0_amd64.deb`, // another version's file
          IMG, // the other format
          'http://storage.googleapis.com/docs-assets/signals-and-sorcery_2.33.0_amd64.deb', // not https
          'https://evil.example/docs-assets/signals-and-sorcery_2.33.0_amd64.deb', // another host
          `${ROOT}-x/signals-and-sorcery_2.33.0_amd64.deb`, // another bucket path
          `${DEB}?x=1`,
          'not a url',
        ]) {
          expect(pickDownloadUrl(linux(entry(bad)), 'linux', 'x64', FALLBACK_URL)).toBe(FALLBACK_URL);
        }
        expect(isLinuxArtifactUrl(DEB, '2.33.0', 'deb')).toBe(true);
        expect(isLinuxArtifactUrl(IMG, '2.33.0', 'appimage')).toBe(true);
        expect(isLinuxArtifactUrl(DEB, 'nope', 'deb')).toBe(false);
      });
    });

    it('falls back to page URL on win32 when no Windows entry is published yet (staggered lag)', () => {
      // makeManifest carries mac entries only — the pre-first-Windows-release
      // manifest shape. Must NOT serve a DMG to a Windows user.
      const manifest = makeManifest();
      expect(pickDownloadUrl(manifest, 'win32', 'x64', FALLBACK_URL)).toBe(FALLBACK_URL);
    });

    it('returns the NSIS installer URL on win32 when platforms.windows.x64 is published', () => {
      const manifest = makeManifest({
        platforms: {
          ...makeManifest().platforms,
          windows: {
            x64: {
              url: 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-2_33_0-win-x64.exe',
              version: '2.33.0',
              size: '700 MB',
              date: '2026-04-08T00:00:00Z',
            },
          },
        },
      });
      expect(pickDownloadUrl(manifest, 'win32', 'x64', FALLBACK_URL)).toBe(
        'https://storage.googleapis.com/docs-assets/signals-and-sorcery-2_33_0-win-x64.exe'
      );
    });

    it('falls back when manifest has no platforms field (older/cached manifest)', () => {
      const manifest: DownloadsManifest = {
        latest: { version: '2.33.0', date: '2026-04-08T00:00:00Z' },
      };
      expect(pickDownloadUrl(manifest, 'darwin', 'arm64', FALLBACK_URL)).toBe(FALLBACK_URL);
    });

    it('falls back when the user-arch entry is missing (only the OTHER arch is published)', () => {
      const manifest = makeManifest({
        platforms: {
          mac: {
            arm64: {
              url: 'https://storage.googleapis.com/docs-assets/signals-and-sorcery-2_33_0-arm64.dmg',
              version: '2.33.0',
              size: '800 MB',
              date: '2026-04-08T00:00:00Z',
            },
          },
        },
      });
      // x64 user, only arm64 is in the manifest — must NOT serve them the
      // wrong-arch DMG. Wrong-arch download is worse than the page.
      expect(pickDownloadUrl(manifest, 'darwin', 'x64', FALLBACK_URL)).toBe(FALLBACK_URL);
    });

    it('falls back when url field is empty string', () => {
      const manifest = makeManifest({
        platforms: {
          mac: {
            arm64: { url: '', version: '2.33.0', size: '0', date: '2026-04-08T00:00:00Z' },
            x64: { url: '', version: '2.33.0', size: '0', date: '2026-04-08T00:00:00Z' },
          },
        },
      });
      expect(pickDownloadUrl(manifest, 'darwin', 'arm64', FALLBACK_URL)).toBe(FALLBACK_URL);
    });
  });

  const nativeHost = { platform: process.platform, arch: process.arch };
  const simulatedHosts = [
    { platform: 'darwin', arch: 'arm64' },
    { platform: 'darwin', arch: 'x64' },
    { platform: 'win32', arch: 'x64' },
  ] as const;

  describe.each(simulatedHosts)('staggered per-platform update offers ($platform/$arch)', ({ platform, arch }) => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: platform });
      Object.defineProperty(process, 'arch', { value: arch });
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: nativeHost.platform });
      Object.defineProperty(process, 'arch', { value: nativeHost.arch });
    });

    function makeStaggeredManifest(
      latestVersion: string,
      hostEntry: Record<string, unknown>,
    ): unknown {
      const entry = {
        url: process.platform === 'win32'
          ? hostEntry.version === '6.0.0' ? WINDOWS_600 : WINDOWS_233
          : HOST_INSTALLER,
        size: '800 MB',
        date: '2026-04-08T00:00:00Z',
        ...hostEntry,
      };
      const platforms =
        platform === 'win32'
          ? { windows: { x64: entry } }
          : { mac: { [arch]: entry } };
      return {
        latest: { version: latestVersion, date: '2026-04-08T00:00:00Z' },
        platforms,
      };
    }

    it('does NOT notify when latest.version is newer but this platform is still at the current version', async () => {
      // The other OS released 2.34.0; this platform's entry is pinned at the
      // user's current 2.33.0. Pre-fix this nagged the user with a download
      // they already have (the retired-Intel forever-nag bug).
      mockApp.getVersion.mockReturnValue('2.33.0');
      mockFetch.mockResolvedValueOnce(
        makeResponse(makeStaggeredManifest('2.34.0', { version: '2.33.0' }))
      );

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('offers THIS platform\'s entry version and URL when it is newer, even if latest.version is newer still', async () => {
      mockApp.getVersion.mockReturnValue('2.32.0');
      mockFetch.mockResolvedValueOnce(
        makeResponse(makeStaggeredManifest('2.34.0', { version: '2.33.0' }))
      );

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).toHaveBeenCalledWith('version:update-available', {
        currentVersion: '2.32.0',
        latestVersion: '2.33.0',
        downloadUrl: process.platform === 'win32' ? WINDOWS_233 : HOST_INSTALLER,
      });
    });

    // S-903 (D-721, Steve: "Offer normally"): the notice links the release notes when the manifest names them
    it('carries releaseNotesUrl when this platform\'s offered entry names the notes page', async () => {
      mockApp.getVersion.mockReturnValue('5.1.0');
      const notes = 'https://signalsandsorcery.com/release-notes/6.0.0.html';
      mockFetch.mockResolvedValueOnce(makeResponse(makeStaggeredManifest('6.0.0', { version: '6.0.0', releaseNotesUrl: notes })));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      const payload = {
        currentVersion: '5.1.0',
        latestVersion: '6.0.0',
        downloadUrl: process.platform === 'win32' ? WINDOWS_600 : HOST_INSTALLER,
        releaseNotesUrl: notes,
      };
      expect(mockSend).toHaveBeenCalledWith('version:update-available', payload);
      // headless (app_update_status) reads the same offer
      expect(getUpdateStatus()).toMatchObject({ currentVersion: '5.1.0', offer: payload, dismissedVersion: null });
      expect(getUpdateStatus().lastCheckedAt).toEqual(expect.any(Number));
    });

    it('no notes link without a releaseNotesUrl, or with one off the docs site', async () => {
      for (const releaseNotesUrl of [undefined, 'http://signalsandsorcery.com/release-notes/6.0.0.html', 'https://evil.example/release-notes/6.0.0.html', 'https://signalsandsorcery.com/other.html', 'not a url']) {
        jest.clearAllMocks();
        Object.keys(mockStoreData).forEach((key: string) => delete mockStoreData[key]);
        mockApp.getVersion.mockReturnValue('5.1.0');
        mockFetch.mockResolvedValueOnce(makeResponse(makeStaggeredManifest('6.0.0', { version: '6.0.0', ...(releaseNotesUrl ? { releaseNotesUrl } : {}) })));
        initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
        jest.advanceTimersByTime(10_000);
        await jest.advanceTimersByTimeAsync(0);
        expect(mockSend).toHaveBeenCalledWith('version:update-available', {
          currentVersion: '5.1.0',
          latestVersion: '6.0.0',
          downloadUrl: process.platform === 'win32' ? WINDOWS_600 : HOST_INSTALLER,
        });
      }
      expect(pickReleaseNotesUrl(undefined)).toBeUndefined();
    });

    it('getUpdateStatus: no offer once the running version caught up; cleared when no update is on offer', async () => {
      mockStoreData['updateChecker.lastOffer'] = { currentVersion: '5.1.0', latestVersion: '6.0.0', downloadUrl: 'x' };
      mockApp.getVersion.mockReturnValue('6.0.0');
      expect(getUpdateStatus().offer).toBeNull();
      mockFetch.mockResolvedValueOnce(makeResponse(makeStaggeredManifest('6.0.0', { version: '6.0.0' })));
      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockStoreData['updateChecker.lastOffer']).toBeUndefined();
    });

    it('falls back to the latest.version comparison when the entry has no version field (older manifest shape)', async () => {
      mockApp.getVersion.mockReturnValue('2.32.0');
      mockFetch.mockResolvedValueOnce(
        makeResponse(makeStaggeredManifest('2.33.0', { version: undefined }))
      );

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).toHaveBeenCalledWith('version:update-available', {
        currentVersion: '2.32.0',
        latestVersion: '2.33.0',
        downloadUrl: process.platform === 'win32' ? FALLBACK_URL : HOST_INSTALLER,
      });
    });

    it('suppresses the toast when the user dismissed the per-platform offered version', async () => {
      mockApp.getVersion.mockReturnValue('2.32.0');
      mockStoreData['updateChecker.dismissedVersion'] = '2.33.0';
      mockFetch.mockResolvedValueOnce(
        makeResponse(makeStaggeredManifest('2.34.0', { version: '2.33.0' }))
      );

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  if (nativeHost.platform === 'linux') {
    it('offers the generic page on native Linux when only macOS and Windows entries exist', async () => {
      const manifest = makeManifest();
      manifest.latest.version = '2.35.0';
      const platforms = manifest.platforms;
      if (!platforms) throw new Error('Expected the macOS fixture entries');
      platforms.windows = {
        x64: { version: '2.34.0', url: 'https://example.com/windows-installer', size: '800 MB', date: manifest.latest.date },
      };
      mockFetch.mockResolvedValueOnce(makeResponse(manifest));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(process.platform).toBe('linux');
      const offer = { currentVersion: '2.30.0', latestVersion: '2.35.0', downloadUrl: FALLBACK_URL };
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend).toHaveBeenCalledWith('version:update-available', offer);
      expect(getUpdateStatus().offer).toEqual(offer);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  }

  describe('Windows installer offer identity', () => {
    const nativePlatform = process.platform;
    const nativeArch = process.arch;
    const deb = 'https://storage.googleapis.com/docs-assets/signals-and-sorcery_7.3.0_amd64.deb';
    const windowsNotes = 'https://signalsandsorcery.com/release-notes/5.1.0.html';
    const linuxNotes = 'https://signalsandsorcery.com/release-notes/7.3.0.html';
    const historical = { version: '5.1.0', url: WINDOWS_510, size: '1039.6 MB', date: '2026-10-20' };

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      Object.defineProperty(process, 'arch', { value: 'x64' });
      mockApp.getVersion.mockReturnValue('5.0.0');
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: nativePlatform });
      Object.defineProperty(process, 'arch', { value: nativeArch });
    });

    function manifest(entry: unknown): unknown {
      return {
        latest: { version: '7.3.0' },
        platforms: {
          ...(entry === undefined ? {} : { windows: { x64: entry } }),
          linux: { amd64: { version: '7.3.0', url: deb } },
        },
      };
    }

    async function checkForOffer(data: unknown): Promise<void> {
      mockFetch.mockResolvedValueOnce(makeResponse(data));
      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      await jest.advanceTimersByTimeAsync(10_000);
    }

    it.each([
      { name: 'historical version without digest or byte count', entry: historical, version: '5.1.0', url: WINDOWS_510 },
      { name: 'missing Windows slot', entry: undefined, version: '7.3.0', url: FALLBACK_URL },
      { name: 'unversioned Windows slot', entry: { url: WINDOWS_510 }, version: '7.3.0', url: FALLBACK_URL },
      { name: 'scalar Windows slot', entry: deb, version: '7.3.0', url: FALLBACK_URL },
      { name: 'Linux package in the Windows slot', entry: { ...historical, url: deb, releaseNotesUrl: windowsNotes }, version: '5.1.0', url: FALLBACK_URL },
      { name: 'different Windows version in the URL', entry: { ...historical, url: WINDOWS_600 }, version: '5.1.0', url: FALLBACK_URL },
      { name: 'query on canonical URL', entry: { ...historical, url: WINDOWS_510 + '?download=1' }, version: '5.1.0', url: FALLBACK_URL },
      { name: 'notes from the global version', entry: { ...historical, releaseNotesUrl: linuxNotes }, version: '5.1.0', url: WINDOWS_510 },
    ])('resolves $name', async ({ entry, version, url }) => {
      await checkForOffer(manifest(entry));
      const offer = { currentVersion: '5.0.0', latestVersion: version, downloadUrl: url };
      expect(mockSend).toHaveBeenCalledWith('version:update-available', offer);
      expect(getUpdateStatus().offer).toEqual(offer);
    });

    it('uses the Windows version for dismissal even when the direct URL is invalid', async () => {
      mockStoreData['updateChecker.dismissedVersion'] = '5.1.0';
      await checkForOffer(manifest({ ...historical, url: deb }));
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('keeps throttling while sanitizing a stale direct URL from a previous client', async () => {
      mockStoreData['updateChecker.lastCheckTimestamp'] = Date.now() - 1000;
      mockStoreData['updateChecker.lastCheckVersion'] = '5.0.0';
      mockStoreData['updateChecker.lastOffer'] = {
        currentVersion: '5.0.0', latestVersion: '7.3.0', downloadUrl: WINDOWS_510, releaseNotesUrl: linuxNotes,
      };
      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
      expect(getUpdateStatus().offer).toEqual({
        currentVersion: '5.0.0', latestVersion: '7.3.0', downloadUrl: FALLBACK_URL,
      });
    });

    it('gives unsupported native architectures the generic page', async () => {
      Object.defineProperty(process, 'arch', { value: 'arm64' });
      await checkForOffer(manifest(historical));
      expect(getUpdateStatus().offer).toEqual({
        currentVersion: '5.0.0', latestVersion: '7.3.0', downloadUrl: FALLBACK_URL,
      });
    });
  });

  describe('initUpdateChecker', () => {
    it('registers the dismiss IPC handler', () => {
      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      expect(mockHandlers['version:dismiss-update']).toBeDefined();
    });

    it('sends IPC when newer version is available', async () => {
      mockFetch.mockResolvedValueOnce(makeResponse({
        latest: { version: '2.33.0', date: '2026-04-08T00:00:00Z' },
      }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);

      // Advance past the 10-second startup delay
      jest.advanceTimersByTime(10_000);
      // Flush the microtask queue for the async performCheck
      await jest.advanceTimersByTimeAsync(0);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSend).toHaveBeenCalledWith('version:update-available', {
        currentVersion: '2.30.0',
        latestVersion: '2.33.0',
        downloadUrl: 'https://signalsandsorcery.com/getting-started/',
      });
    });

    it('does not notify when version is current', async () => {
      mockApp.getVersion.mockReturnValue('2.33.0');
      mockFetch.mockResolvedValueOnce(makeResponse({
        latest: { version: '2.33.0', date: '2026-04-08T00:00:00Z' },
      }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('does not notify when latest matches dismissed version', async () => {
      mockStoreData['updateChecker.dismissedVersion'] = '2.33.0';
      mockFetch.mockResolvedValueOnce(makeResponse({
        latest: { version: '2.33.0', date: '2026-04-08T00:00:00Z' },
      }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('skips fetch when last check was less than 24 hours ago and version unchanged', async () => {
      mockStoreData['updateChecker.lastCheckTimestamp'] = Date.now() - 1000;
      mockStoreData['updateChecker.lastCheckVersion'] = '2.30.0';

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('re-checks when app version changed even if last check was recent', async () => {
      mockStoreData['updateChecker.lastCheckTimestamp'] = Date.now() - 1000;
      mockStoreData['updateChecker.lastCheckVersion'] = '2.36.0'; // was on 2.36.0
      mockApp.getVersion.mockReturnValue('2.32.0'); // downgraded to 2.32.0
      mockFetch.mockResolvedValueOnce(makeResponse({
        latest: { version: '2.36.0', date: '2026-04-08T00:00:00Z' },
      }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSend).toHaveBeenCalledWith('version:update-available', {
        currentVersion: '2.32.0',
        latestVersion: '2.36.0',
        downloadUrl: 'https://signalsandsorcery.com/getting-started/',
      });
    });

    it('fetches when last check was more than 24 hours ago', async () => {
      mockStoreData['updateChecker.lastCheckTimestamp'] = Date.now() - (25 * 60 * 60 * 1000);
      mockFetch.mockResolvedValueOnce(makeResponse({
        latest: { version: '2.33.0', date: '2026-04-08T00:00:00Z' },
      }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockSend).toHaveBeenCalled();
    });

    it('handles network failure silently', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).not.toHaveBeenCalled();
      // No throw — the test passing IS the assertion
    });

    it('handles non-OK response silently', async () => {
      mockFetch.mockResolvedValueOnce(makeResponse({}, false));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('handles malformed JSON silently', async () => {
      mockFetch.mockResolvedValueOnce(makeResponse({ latest: null }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('handles missing latest.version silently', async () => {
      mockFetch.mockResolvedValueOnce(makeResponse({ latest: { date: '2026-01-01' } }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('handles invalid version format in manifest', async () => {
      mockFetch.mockResolvedValueOnce(makeResponse({
        latest: { version: 'not-semver', date: '2026-01-01' },
      }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('does not send when window is destroyed', async () => {
      mockMainWindow.isDestroyed.mockReturnValue(true);
      mockFetch.mockResolvedValueOnce(makeResponse({
        latest: { version: '2.33.0', date: '2026-04-08T00:00:00Z' },
      }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('persists lastCheckTimestamp and lastCheckVersion after successful check', async () => {
      mockFetch.mockResolvedValueOnce(makeResponse({
        latest: { version: '2.33.0', date: '2026-04-08T00:00:00Z' },
      }));

      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      jest.advanceTimersByTime(10_000);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockStore.set).toHaveBeenCalledWith(
        'updateChecker.lastCheckTimestamp',
        expect.any(Number)
      );
      expect(mockStore.set).toHaveBeenCalledWith(
        'updateChecker.lastCheckVersion',
        '2.30.0'
      );
    });
  });

  describe('dismiss handler', () => {
    it('persists the dismissed version in store', () => {
      initUpdateChecker(mockMainWindow as unknown as BrowserWindow);
      const handler = mockHandlers['version:dismiss-update'];
      handler({}, '2.33.0');
      expect(mockStore.set).toHaveBeenCalledWith('updateChecker.dismissedVersion', '2.33.0');
    });
  });
});
