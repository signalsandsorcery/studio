/**
 * Update Checker Service
 *
 * Silently checks for newer app versions on startup by fetching downloads.json
 * from the GCP bucket. If a newer version is available (and not dismissed),
 * sends an IPC event to the renderer which shows a toast notification.
 *
 * - Checks at most once per 24 hours (persisted via electron-store)
 * - 10-second startup delay to avoid competing with critical init
 * - All errors are caught silently — this is strictly non-blocking
 */
import { app, ipcMain, type BrowserWindow } from 'electron';
import Store from 'electron-store';
import { refuseOffline } from './trial-offline';
import type {
  DownloadsManifest,
  PlatformDownloadEntry,
  UpdateAvailablePayload,
  UpdateStatus,
} from '../../shared/types/update-checker.types';

const store = new Store();

const DOWNLOADS_ROOT = 'https://storage.googleapis.com/docs-assets';
const DOWNLOADS_URL = `${DOWNLOADS_ROOT}/downloads.json`;
const DOWNLOAD_PAGE_URL = 'https://signalsandsorcery.com/getting-started/';
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const STARTUP_DELAY_MS = 10_000; // 10 seconds
const FETCH_TIMEOUT_MS = 10_000; // 10 seconds

function isManifestVersion(version: unknown): version is string {
  return typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version);
}

/**
 * Compare two semver strings. Returns true if `latest` is newer than `current`.
 */
export function isNewerVersion(latest: string, current: string): boolean {
  const latestParts = latest.split('.').map(Number);
  const currentParts = current.split('.').map(Number);

  if (latestParts.length !== 3 || currentParts.length !== 3) return false;
  if (latestParts.some(isNaN) || currentParts.some(isNaN)) return false;

  for (let i = 0; i < 3; i++) {
    if (latestParts[i] > currentParts[i]) return true;
    if (latestParts[i] < currentParts[i]) return false;
  }
  return false; // equal
}

/**
 * Validate that a parsed object looks like a DownloadsManifest with a usable
 * latest.version field.
 */
function isValidManifest(data: unknown): data is DownloadsManifest {
  if (typeof data !== 'object' || data === null) return false;
  const obj = data as Record<string, unknown>;
  if (typeof obj.latest !== 'object' || obj.latest === null) return false;
  const latest = obj.latest as Record<string, unknown>;
  return isManifestVersion(latest.version);
}

/**
 * Resolve the manifest entry for the user's platform+arch:
 *   darwin/arm64 → platforms.mac.arm64
 *   darwin/other → platforms.mac.x64 (Electron on darwin only ships arm64 + x64;
 *                  Intel is retired, so this entry stays pinned at the last
 *                  published Intel version)
 *   win32/x64    → platforms.windows.x64 (the only Windows target we ship)
 *   linux/x64    → platforms.linux.x64 (the Debian package) or platforms.linux.x64AppImage (an AppImage copy:
 *                  APPIMAGE is set), never the other format's (E12)
 *   anything else → undefined
 *
 * Releases are cut per-OS and may be staggered, so the entry's `version` is
 * the authority on what THIS platform can actually download — `latest.version`
 * may reflect the other OS's newer release.
 *
 * Exported for unit testing.
 */
export function pickPlatformEntry(
  data: DownloadsManifest,
  platform: NodeJS.Platform,
  arch: string,
  linuxFormat: LinuxFormat = runningLinuxFormat(),
): PlatformDownloadEntry | undefined {
  if (platform === 'darwin') {
    const archKey: 'arm64' | 'x64' = arch === 'arm64' ? 'arm64' : 'x64';
    return data.platforms?.mac?.[archKey];
  }
  if (platform === 'win32' && arch === 'x64') {
    const entry = data.platforms?.windows?.x64;
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) return entry;
  }
  // E12: the format this copy runs as (an AppImage, else the Debian package); never the other format's entry.
  if (platform === 'linux' && arch === 'x64') {
    const entry = linuxFormat === 'appimage' ? data.platforms?.linux?.x64AppImage : data.platforms?.linux?.x64;
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) return entry;
  }
  return undefined;
}

/** How a Linux copy was installed: an AppImage (its runtime sets APPIMAGE) or the Debian package. */
export type LinuxFormat = 'deb' | 'appimage';

/** This process's Linux format (APPIMAGE is set by the AppImage runtime, to the image's own path). */
export function runningLinuxFormat(env: NodeJS.ProcessEnv = process.env): LinuxFormat {
  return typeof env.APPIMAGE === 'string' && env.APPIMAGE.length > 0 ? 'appimage' : 'deb';
}

/**
 * E12: a Linux artifact URL the checker offers directly: https on the downloads host, the format's extension, and the
 * entry's own version in its file name. Anything else sends the user to the download page (never a wrong artifact).
 */
export function isLinuxArtifactUrl(url: unknown, version: unknown, format: LinuxFormat): boolean {
  if (typeof url !== 'string' || !isManifestVersion(version)) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const root = new URL(DOWNLOADS_ROOT);
  const file = u.pathname.slice(u.pathname.lastIndexOf('/') + 1);
  const ext = format === 'appimage' ? '.AppImage' : '_amd64.deb';
  return u.protocol === 'https:' && u.host === root.host && u.pathname.startsWith(root.pathname + '/') &&
    file.endsWith(ext) && file.includes(version) && !u.search && !u.hash;
}

/**
 * Pick the most specific download URL we can offer for the user's platform.
 * Falls back to the generic landing page when:
 *   - the platform is one we don't ship (Linux dev builds)
 *   - the manifest doesn't carry an entry for this platform+arch (older
 *     manifest, or this OS hasn't published yet in a staggered release)
 *
 * NEVER falls back to a wrong-arch or wrong-OS artifact — a wrong-arch
 * download fails silently for users (Intel binary on Apple Silicon "works"
 * until first x86_64 instruction; arm64 binary refuses to launch on Intel).
 * Better to send them to the page where they can choose.
 *
 * Exported for unit testing.
 */
export function pickDownloadUrl(
  data: DownloadsManifest,
  platform: NodeJS.Platform,
  arch: string,
  fallback: string,
): string {
  const entry = pickPlatformEntry(data, platform, arch);
  if (platform === 'win32' && !isWindowsInstallerUrl(entry?.url, entry?.version)) return fallback;
  if (platform === 'linux' && !isLinuxArtifactUrl(entry?.url, entry?.version, runningLinuxFormat())) return fallback;
  const url = entry?.url;
  return typeof url === 'string' && url.length > 0 ? url : fallback;
}

function isWindowsInstallerUrl(url: unknown, version: unknown): boolean {
  return isManifestVersion(version) &&
    url === `${DOWNLOADS_ROOT}/signals-and-sorcery-${version.replace(/\./g, '_')}-win-x64.exe`;
}

function windowsOfferLinks(payload: UpdateAvailablePayload, arch: string): UpdateAvailablePayload {
  const { currentVersion, latestVersion, downloadUrl, releaseNotesUrl } = payload;
  const direct = arch === 'x64' && isWindowsInstallerUrl(downloadUrl, latestVersion);
  const notesMatch = direct && releaseNotesUrl === `https://signalsandsorcery.com/release-notes/${latestVersion}.html`;
  return {
    currentVersion,
    latestVersion,
    downloadUrl: direct ? downloadUrl : DOWNLOAD_PAGE_URL,
    ...(notesMatch ? { releaseNotesUrl } : {}),
  };
}

/**
 * S-903 (D-721): the release notes link of an entry, only when it is the docs site's notes page over https
 * (https://signalsandsorcery.com/release-notes/<version>.html). Anything else, or none, gives undefined: the notice
 * then shows no link, as with every older manifest. Exported for unit testing.
 */
export function pickReleaseNotesUrl(entry: PlatformDownloadEntry | undefined): string | undefined {
  const raw = entry?.releaseNotesUrl;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' || u.host !== 'signalsandsorcery.com' || !/^\/release-notes\/[\w.-]+\.html$/.test(u.pathname)) return undefined;
    return u.toString();
  } catch {
    return undefined;
  }
}

/** S-903 (D-721, D-499): the update check for the headless door (app_update_status). No fetch: what was last seen. */
export function getUpdateStatus(): UpdateStatus {
  const cached = store.get('updateChecker.lastOffer') as UpdateAvailablePayload | undefined;
  const offer = cached && process.platform === 'win32' ? windowsOfferLinks(cached, process.arch) : cached;
  const currentVersion = app.getVersion();
  return {
    currentVersion,
    lastCheckedAt: (store.get('updateChecker.lastCheckTimestamp') as number | undefined) ?? null,
    // an offer for the version now running (or older) is no longer an offer
    offer: offer && isNewerVersion(offer.latestVersion, currentVersion) ? offer : null,
    dismissedVersion: (store.get('updateChecker.dismissedVersion') as string | undefined) ?? null,
  };
}

async function performCheck(mainWindow: BrowserWindow): Promise<void> {
  // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1: no manifest fetch
  if (refuseOffline('the update check')) return;
  const currentVersion = app.getVersion();

  // Rate-limit: skip if last check was less than 24 hours ago AND version hasn't changed
  const lastCheck = store.get('updateChecker.lastCheckTimestamp') as number | undefined;
  const lastCheckVersion = store.get('updateChecker.lastCheckVersion') as string | undefined;
  const versionChanged = lastCheckVersion !== currentVersion;
  if (lastCheck && Date.now() - lastCheck < CHECK_INTERVAL_MS && !versionChanged) {
    return;
  }

  // Fetch the manifest
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetch(DOWNLOADS_URL, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }

  if (!response.ok) return;

  const data: unknown = await response.json();
  if (!isValidManifest(data)) return;

  // Persist that we checked (even if no update — avoids re-fetching uselessly)
  store.set('updateChecker.lastCheckTimestamp', Date.now());
  store.set('updateChecker.lastCheckVersion', currentVersion);

  // Staggered per-OS releases: each platform entry carries the version that
  // platform is actually published at. When an entry exists for this
  // platform, IT decides whether an update is on offer — latest.version may
  // reflect the other OS's newer release (or, on retired Intel macs, a
  // version that platform will never receive; comparing against
  // latest.version there would nag users forever with a download they
  // already have). Manifests without a usable entry (older shape, Linux dev
  // builds) fall back to the latest.version comparison as before.
  const entry = pickPlatformEntry(data, process.platform, process.arch);
  const entryVersion = isManifestVersion(entry?.version) ? entry.version : undefined;
  const offeredVersion = entryVersion ?? data.latest.version;

  if (!isNewerVersion(offeredVersion, currentVersion)) {
    store.delete('updateChecker.lastOffer');
    return;
  }

  // Skip if user already dismissed this version
  const dismissed = store.get('updateChecker.dismissedVersion') as string | undefined;
  if (dismissed === offeredVersion) return;

  const windows = process.platform === 'win32';
  const downloadUrl = windows
    ? (entryVersion && entry?.url) || DOWNLOAD_PAGE_URL
    : pickDownloadUrl(data, process.platform, process.arch, DOWNLOAD_PAGE_URL);
  // S-903 (D-721): the notes link only when THIS platform's entry is the one on offer (it names that version's notes)
  const releaseNotesUrl = windows
    ? entry?.releaseNotesUrl
    : entryVersion === offeredVersion ? pickReleaseNotesUrl(entry) : undefined;
  const offer: UpdateAvailablePayload = {
    currentVersion,
    latestVersion: offeredVersion,
    downloadUrl,
    ...(releaseNotesUrl ? { releaseNotesUrl } : {}),
  };
  const payload = windows ? windowsOfferLinks(offer, process.arch) : offer;
  store.set('updateChecker.lastOffer', payload);

  if (!mainWindow.isDestroyed()) {
    mainWindow.webContents.send('version:update-available', payload);
  }
}

/**
 * Initialize the update checker. Call once after the main window is created.
 * Registers the dismiss IPC handler and schedules a version check after a delay.
 */
export function initUpdateChecker(mainWindow: BrowserWindow): void {
  // Register dismiss handler (idempotent — safe to call once)
  ipcMain.handle('version:dismiss-update', (_event: Electron.IpcMainInvokeEvent, version: string) => {
    store.set('updateChecker.dismissedVersion', version);
  });

  // Schedule the check after a startup delay
  setTimeout(() => {
    performCheck(mainWindow).catch(() => {
      // Silent — update checks are non-critical
    });
  }, STARTUP_DELAY_MS);
}
