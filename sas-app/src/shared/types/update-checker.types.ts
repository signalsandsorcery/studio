/**
 * One platform+arch entry in downloads.json. Releases are cut per-OS and may
 * be staggered, so each entry carries the version THAT platform is actually
 * published at — `version` here can lag (or lead) `latest.version`.
 */
export interface PlatformDownloadEntry {
  url: string;
  version: string;
  size: string;
  date: string;
  /** The artifact's sha256 and byte length (release.js writes them; the release checks the public bytes). */
  sha256?: string;
  bytes?: number;
  /** S-903 (D-721): the release notes page for this version, when the release has notes. Older manifests omit it. */
  releaseNotesUrl?: string;
}

/** Shape of downloads.json served from GCP bucket */
export interface DownloadsManifest {
  latest: {
    version: string;
    date: string;
  };
  versions?: Array<{
    version: string;
    date: string;
    downloads: {
      mac?: {
        arm64?: string;
        x64?: string;
      };
      windows?: {
        x64?: string;
      };
    };
    changelog?: string;
  }>;
  platforms?: {
    mac?: {
      arm64?: PlatformDownloadEntry;
      /** Intel — retired from the release matrix; stays pinned at the last published Intel version. */
      x64?: PlatformDownloadEntry;
    };
    windows?: {
      x64?: PlatformDownloadEntry;
    };
    /** E12 (Steve, 2026-12-04: in-app check + site): the Debian package and the AppImage, each its own entry. */
    linux?: {
      x64?: PlatformDownloadEntry;
      x64AppImage?: PlatformDownloadEntry;
    };
  };
}

/** Payload sent to renderer via IPC when an update is available */
export interface UpdateAvailablePayload {
  currentVersion: string;
  latestVersion: string;
  downloadUrl: string;
  /** S-903 (D-721): the offered version's release notes page; absent = the notice shows no notes link */
  releaseNotesUrl?: string;
}

/**
 * S-903 (D-721, D-499): the update check as the headless `app_update_status` tool reads it. `offer` is the last
 * update the notice offered (persisted, so it survives a restart inside the 24 h check window), else null.
 */
export interface UpdateStatus {
  currentVersion: string;
  /** When the manifest was last fetched (ms since the epoch), or null when it never was. */
  lastCheckedAt: number | null;
  offer: UpdateAvailablePayload | null;
  /** The version the user dismissed in the notice, or null. */
  dismissedVersion: string | null;
}
