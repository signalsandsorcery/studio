/**
 * Pack Download Service
 *
 * Downloads + installs versioned sample packs (drums, instruments) from GCP.
 *
 * Storage layout on disk (per `getConsistentUserDataPath`):
 *
 *   <userData>/sample-packs/      <- stock packs ONLY (this service owns it)
 *     drums/                  <- DRUM_PACK install dir
 *       _pack-version.json    <- install marker
 *       <role>/<sample>.wav
 *     instruments/            <- INSTRUMENT_PACK install dir
 *       _pack-version.json
 *       <category>/<id>/...
 *     .drums-staging/         <- transient; extract destination during download
 *     .drums-install-previous/ <- saved install during promotion or recovery
 *
 *   <userData>/samples/           <- user-generated clips ONLY (NOT this service)
 *     <category>/<uuid>.wav       <- owned by sample-ingestion-service
 *
 * IMPORTANT: stock packs live under `sample-packs/`, deliberately a SIBLING of
 * the user-clip dir `samples/`. Earlier installs shared `samples/<category>/`,
 * so replacing a pack could wipe user clips. Promotion and recovery only use
 * the stock pack's own sibling directories. `relocateLegacyInstalls()` handles
 * the older layout.
 *
 * Install marker (`_pack-version.json`) is the source-of-truth for
 * "is this pack installed and at what version" — NOT electron-store.
 * That makes the system self-healing: if the user deletes the pack
 * folder, the next plugin activate sees the marker is gone and prompts
 * a fresh download.
 *
 * Recoverable install:
 *   0. Preflight: verify enough free disk space for zip + extracted content
 *   1. Stream zip → temp file in os.tmpdir()
 *   2. Verify size (and sha256 if config provides one)
 *   3. Extract zip → <userData>/sample-packs/.<installSubdir>-staging/,
 *      then delete the temp zip (peak transient usage ends here)
 *   4. Confirm staging dir contains _pack-version.json
 *   5. Rename the existing install to its saved sibling, if present
 *   6. Promote staging to the installed path, then remove the saved copy
 *
 * If promotion fails, restore the saved copy. If the process exits during
 * the swap, recovery restores it when the installed path is absent. An
 * installed path that survived promotion takes precedence. The next attempt
 * reclaims stale staging files and any previous copy from a completed swap.
 *
 * NOTE: the temp zip is removed with `fs.unlink`, deliberately NOT
 * `shell.trashItem`. Trashing a 26.6 GB instrument-pack archive keeps it on
 * disk until the user empties the Trash, which defeats `ensureDiskSpace()`.
 * The zip is a byte-identical, re-downloadable copy of a GCS object, so there
 * is nothing to recover from the Trash.
 */

import * as fs from 'fs';
import * as fsSync from 'fs';
import { randomUUID } from 'crypto';
import { retryOnBusy } from '../../shared/retry-fs';
import * as os from 'os';
import * as path from 'path';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { BrowserWindow } from 'electron';
import yauzl from 'yauzl';
import { getConsistentUserDataPath, getSamplePacksDir } from '../../shared/paths';
import {
  ALL_PACKS,
  getPackById,
  type PackConfig,
  type PackVariantName,
} from '../../shared/constants/sample-packs';
import { trackSamplePackInstallStarted, trackSamplePackInstall } from './analytics';
import { refuseOffline, TrialOfflineError } from './trial-offline';

export type PackStatus =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'installing'
  | 'complete'
  | 'error';

export interface PackProgress {
  packId: string;
  status: PackStatus;
  /** 0-100 */
  progress: number;
  message: string;
  error?: string;
}

export type PackCancelOutcome =
  | { status: 'cancelled' | 'complete' | 'inactive' }
  | { status: 'error'; error: string };

/** Download parameters for one concrete variant of a pack. */
export interface ResolvedPackVariant {
  variant: PackVariantName;
  downloadUrl: string;
  sizeBytes: number;
  sha256?: string;
  installedSizeBytes?: number;
}

/** What's on disk for a pack, straight from its `_pack-version.json`. */
export interface InstalledPackInfo {
  packId: string;
  version: string;
  /** Marker `variant`; packs published before variants existed read as 'large'. */
  variant: PackVariantName;
  sizeBytesUncompressed?: number;
  fileCount?: number;
}

interface DownloadState {
  status: PackStatus;
  progress: number;
  message: string;
  error?: string;
  abortController?: AbortController;
  finished?: Promise<void>;
  tempZipPath?: string;
  stagingDir?: string;
  previousMarker?: Record<string, unknown> | null;
}

const PROGRESS_CHANNEL = 'pack:progress';
const VERSION_MARKER_NAME = '_pack-version.json';

/** Headroom the disk-space preflight requires beyond the computed peak usage. */
const DISK_SPACE_MARGIN_BYTES = 1024 ** 3; // 1 GiB

/** Base-1024 GB, matching the SDK DownloadPackButton's formatter. */
function formatGiB(bytes: number): string {
  const gib = bytes / 1024 ** 3;
  return gib >= 10 ? `${Math.round(gib)} GB` : `${gib.toFixed(1)} GB`;
}

/** Per-pack in-flight state, keyed by packId. */
const downloads = new Map<string, DownloadState>();
const disablingPacks = new Set<string>();

export class PackDownloadService {
  /**
   * Parent dir for ALL stock pack installs. Deliberately a SIBLING of the
   * user-clip dir (`<userData>/samples/`) — see the file header for why the
   * two must not share a root.
   */
  static getPackParentDir(): string {
    return getSamplePacksDir();
  }

  /** Absolute path where this pack's install lives (whether or not present). */
  static getSampleRoot(packId: string): string | null {
    const config = getPackById(packId);
    if (!config) return null;
    const finalDir = this.getInstallDir(config);
    this.recoverBeforeRead(config);
    return finalDir;
  }

  private static getInstallDir(config: PackConfig): string {
    return path.join(this.getPackParentDir(), config.installSubdir);
  }

  private static getPreviousInstallDir(config: PackConfig): string {
    return path.join(this.getPackParentDir(), `.${config.installSubdir}-install-previous`);
  }

  /** Where the staging dir lives during an in-flight extract. */
  private static getStagingDir(config: PackConfig): string {
    return path.join(this.getPackParentDir(), `.${config.installSubdir}-staging`);
  }

  /**
   * One-time migration: move already-installed packs out of the legacy
   * `<userData>/samples/<installSubdir>/` location into the new
   * `<userData>/sample-packs/<installSubdir>/` root.
   *
   * Packs used to install into `samples/<category>/` — the same tree as
   * user-generated clips — so the installer's `rm -rf` could wipe user clips.
   * This relocates existing installs to the separate root so that can't happen,
   * WITHOUT forcing a multi-GB re-download.
   *
   * Safety:
   *  - Moves ONLY pack content: the `_pack-version.json` marker + nested
   *    directories (drum roles / instrument categories). Pack content is always
   *    nested; any flat file at the category root is a USER clip and is LEFT in
   *    place under `samples/`.
   *  - Idempotent + crash-safe: the marker moves LAST, so an interrupted run
   *    leaves the new root marker-less and the next run resumes. Once a pack's
   *    marker exists at the new root (or no legacy marker exists), the pack is a
   *    cheap no-op (two existsSync checks).
   *  - Handles cross-volume moves (EXDEV) via copy-then-delete.
   *
   * Never throws — logs + returns a summary; must not block startup.
   */
  static async relocateLegacyInstalls(): Promise<{
    relocated: string[];
    skipped: string[];
    errors: Array<{ packId: string; error: string }>;
  }> {
    const summary = {
      relocated: [] as string[],
      skipped: [] as string[],
      errors: [] as Array<{ packId: string; error: string }>,
    };
    const legacyParent = path.join(getConsistentUserDataPath(), 'samples');

    for (const config of ALL_PACKS) {
      const packId = config.packId;
      try {
        const legacyRoot = path.join(legacyParent, config.installSubdir);
        const newRoot = this.getSampleRoot(packId)!;
        const legacyMarker = path.join(legacyRoot, VERSION_MARKER_NAME);
        const newMarker = path.join(newRoot, VERSION_MARKER_NAME);

        // Already migrated (or a fresh install already exists in the new root).
        if (fsSync.existsSync(newMarker)) {
          summary.skipped.push(packId);
          continue;
        }
        // Nothing installed in the legacy location → nothing to move.
        if (!fsSync.existsSync(legacyMarker)) {
          summary.skipped.push(packId);
          continue;
        }

        await fs.promises.mkdir(newRoot, { recursive: true });

        // Move nested pack content (directories) first; leave flat files
        // (user clips) behind. Move the marker LAST as the completion signal.
        const entries = await fs.promises.readdir(legacyRoot, { withFileTypes: true });
        let dirsMoved = 0;
        let userFilesLeft = 0;
        for (const entry of entries) {
          if (entry.name === VERSION_MARKER_NAME) continue; // marker handled last
          const src = path.join(legacyRoot, entry.name);
          if (entry.isDirectory()) {
            await this.moveEntry(src, path.join(newRoot, entry.name));
            dirsMoved++;
          } else {
            // Flat file at the category root = user clip; leave under samples/.
            userFilesLeft++;
          }
        }
        // Marker last → its presence at newRoot means "fully relocated".
        await this.moveEntry(legacyMarker, newMarker);

        // Tidy up: remove the legacy dir only if no user clips remain in it.
        const remaining = await fs.promises.readdir(legacyRoot);
        if (remaining.length === 0) {
          await fs.promises.rm(legacyRoot, { recursive: true, force: true });
        }

        console.log(
          `[PackDownloadService] Relocated ${packId}: moved ${dirsMoved} dir(s) → ${newRoot}; left ${userFilesLeft} user file(s) in ${legacyRoot}`
        );
        summary.relocated.push(packId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[PackDownloadService] Relocation failed for ${packId}:`, msg);
        summary.errors.push({ packId, error: msg });
      }
    }

    return summary;
  }

  /**
   * Delete pack archives orphaned in `os.tmpdir()` by an interrupted download.
   *
   * The happy path unlinks the zip the instant extraction lands (step 3), but a
   * crash/kill anywhere between "download started" and that unlink strands a
   * multi-GB file in tmp. Retries own different files, so startup reclaims
   * abandoned archives even when their version or variant has changed.
   *
   * Safety — this deletes files outside the app's own data dir, so matching is
   * deliberately narrow:
   *  - top level of `os.tmpdir()` only, never recursive;
   *  - basename must start with a known pack id (or a legacy archive prefix)
   *    AND carry a `-v<version>` segment AND a `.zip`/`.dmg` extension, so an
   *    unrelated file merely sharing a prefix is left alone;
   *  - regular files only (a symlink/dir named like a pack is skipped);
   *  - any path registered as an in-flight `tempZipPath` is skipped, so this is
   *    safe to run while a download is mid-flight.
   *
   * Never throws — logs + returns a summary; must not block startup.
   */
  static async cleanupOrphanedTempZips(): Promise<{
    deleted: string[];
    bytesReclaimed: number;
    errors: Array<{ file: string; error: string }>;
  }> {
    const summary = {
      deleted: [] as string[],
      bytesReclaimed: 0,
      errors: [] as Array<{ file: string; error: string }>,
    };

    // Legacy prefix: SamplePackDownloadService stages sas-sample-library-v<N>.{dmg,zip}.
    const prefixes = [...ALL_PACKS.map((p) => p.packId), 'sas-sample-library'];
    const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const orphanPattern = new RegExp(`^(?:${prefixes.map(escape).join('|')})-v[^/\\\\]*\\.(?:zip|dmg)$`);

    const tmpDir = os.tmpdir();
    let entries: string[];
    try {
      entries = await fs.promises.readdir(tmpDir);
    } catch (err) {
      console.warn('[PackDownloadService] Could not scan tmp for orphaned zips:', err);
      return summary;
    }

    for (const name of entries) {
      if (!orphanPattern.test(name)) continue;
      const full = path.join(tmpDir, name);
      try {
        // lstat, not stat: a symlink named like a pack must not be followed.
        const stat = await fs.promises.lstat(full);
        if (!stat.isFile() || [...downloads.values()].some((s) => s.tempZipPath === full)) continue;
        await fs.promises.unlink(full);
        summary.deleted.push(name);
        summary.bytesReclaimed += stat.size;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        summary.errors.push({ file: name, error: msg });
      }
    }

    if (summary.deleted.length > 0) {
      console.log(
        `[PackDownloadService] Reclaimed ${formatGiB(summary.bytesReclaimed)} from ` +
          `${summary.deleted.length} orphaned pack archive(s): ${summary.deleted.join(', ')}`
      );
    }
    return summary;
  }

  /**
   * Move `src` → `dest`, replacing any pre-existing (interrupted) `dest`.
   * Uses rename (atomic, same-volume) with a copy+delete fallback for
   * cross-volume (EXDEV) moves.
   */
  private static async moveEntry(src: string, dest: string): Promise<void> {
    // A pre-existing dest is leftover from an interrupted prior run (the marker
    // hasn't moved yet, so it can't be trusted) — discard and re-move.
    if (fsSync.existsSync(dest)) {
      await fs.promises.rm(dest, { recursive: true, force: true });
    }
    try {
      await fs.promises.rename(src, dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EXDEV') {
        await fs.promises.cp(src, dest, { recursive: true });
        await fs.promises.rm(src, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  }

  /**
   * Read + parse a pack's install marker (<packRoot>/_pack-version.json).
   * Returns null if the pack isn't installed or the marker is corrupt.
   */
  private static async readMarker(packId: string): Promise<Record<string, unknown> | null> {
    const root = this.getSampleRoot(packId);
    if (!root) return null;
    const state = downloads.get(packId);
    if (state?.previousMarker !== undefined) return state.previousMarker;
    const marker = await this.readMarkerAt(root);
    // A swap may have started while the marker read was in flight.
    return state?.previousMarker === undefined ? marker : state.previousMarker;
  }

  private static async readMarkerAt(root: string): Promise<Record<string, unknown> | null> {
    try {
      const raw = await fs.promises.readFile(path.join(root, VERSION_MARKER_NAME), 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  /**
   * Read the installed pack version (from <packRoot>/_pack-version.json).
   * Returns null if the pack isn't installed or the marker is corrupt.
   */
  static async getInstalledVersion(packId: string): Promise<string | null> {
    const marker = await this.readMarker(packId);
    const v = marker?.version;
    return typeof v === 'string' ? v : null;
  }

  /**
   * Which variant is on disk. Markers written before variants existed have no
   * `variant` field — those are all full installs, so absent reads as 'large'.
   * Returns null when the pack isn't installed at all.
   */
  static async getInstalledVariant(packId: string): Promise<PackVariantName | null> {
    const marker = await this.readMarker(packId);
    if (typeof marker?.version !== 'string') return null;
    return marker.variant === 'small' ? 'small' : 'large';
  }

  /**
   * Everything Settings needs to show "what's installed" for a pack, straight
   * from the marker (including the true on-disk size the build stamped in).
   */
  static async getInstalledInfo(packId: string): Promise<InstalledPackInfo | null> {
    const marker = await this.readMarker(packId);
    if (typeof marker?.version !== 'string') return null;
    return {
      packId,
      version: marker.version,
      variant: marker.variant === 'small' ? 'small' : 'large',
      sizeBytesUncompressed:
        typeof marker.sizeBytesUncompressed === 'number' ? marker.sizeBytesUncompressed : undefined,
      fileCount: typeof marker.fileCount === 'number' ? marker.fileCount : undefined,
    };
  }

  /**
   * Resolve which zip to fetch for a pack + variant. The top-level config
   * fields ARE the 'large'/default variant; 'small' must be explicitly
   * published (`variants.small` with a non-zero size) to be downloadable.
   */
  static resolveVariant(config: PackConfig, variant?: PackVariantName): ResolvedPackVariant {
    const name: PackVariantName = variant ?? 'large';
    if (name === 'large') {
      return {
        variant: 'large',
        downloadUrl: config.downloadUrl,
        sizeBytes: config.sizeBytes,
        sha256: config.sha256,
        installedSizeBytes: config.installedSizeBytes,
      };
    }
    const small = config.variants?.small;
    if (!small || small.sizeBytes <= 0) {
      throw new Error(`No published '${name}' variant for ${config.packId}`);
    }
    return {
      variant: 'small',
      downloadUrl: small.downloadUrl,
      sizeBytes: small.sizeBytes,
      sha256: small.sha256,
      installedSizeBytes: small.installedSizeBytes,
    };
  }

  /**
   * True iff installed version matches the build's expected version.
   * False for missing-pack AND for stale-pack.
   */
  static async isCurrent(packId: string): Promise<boolean> {
    const installed = await this.getInstalledVersion(packId);
    const config = getPackById(packId);
    if (!config || installed === null) return false;
    return installed === config.expectedVersion;
  }

  /**
   * Disable an installed stock pack by renaming its on-disk folder to a
   * `<installSubdir>-backup` sibling. The drum / instrument resolvers skip a
   * pack whose `_pack-version.json` is gone (`getSampleRoot` is fed through the
   * `isCurrent` gate, which goes false once the marker disappears), so this
   * makes the user's imported packs the ONLY library for that kind — WITHOUT
   * deleting the stock content. The user restores it by renaming the backup
   * folder back to `<installSubdir>`.
   *
   * - Idempotent: a no-op (`alreadyDisabled`) when the pack isn't installed.
   * - Never clobbers an existing backup — falls through to `-backup-2`,
   *   `-backup-3`, … so a prior backup is preserved.
   * - Requires an app restart to take effect (the running resolver caches its
   *   file listing); the caller surfaces that to the user.
   */
  static async disableStockPack(packId: string): Promise<{
    success: boolean;
    movedTo?: string;
    alreadyDisabled?: boolean;
    error?: string;
  }> {
    const config = getPackById(packId);
    if (!config) return { success: false, error: `Unknown packId: ${packId}` };
    if (downloads.get(packId)?.finished || disablingPacks.has(packId)) {
      return { success: false, error: 'Another operation on this pack is already in progress' };
    }
    disablingPacks.add(packId);
    try {
      // Clear a settled upgrade's recovery copy before moving the installed
      // pack aside, so a later read cannot undo this deliberate disable.
      await this.prepareInstall(config);
      const src = this.getInstallDir(config);
      if (!fsSync.existsSync(src)) return { success: true, alreadyDisabled: true };

      // Pick a non-colliding backup name so a prior backup is never destroyed.
      let dest = `${src}-backup`;
      for (let n = 2; fsSync.existsSync(dest); n++) {
        dest = `${src}-backup-${n}`;
      }
      // The engine may hold a pack WAV open on Windows (EBUSY/EPERM).
      await retryOnBusy(() => fs.promises.rename(src, dest));
      return { success: true, movedTo: dest };
    } finally {
      disablingPacks.delete(packId);
    }
  }

  /**
   * The reverse of `disableStockPack`: the newest `-backup` folder gets its name back. Refused when the pack was
   * installed again since, so neither copy is lost. Needs an app restart too.
   */
  static async enableStockPack(packId: string): Promise<{
    success: boolean;
    restoredFrom?: string;
    nothingToRestore?: boolean;
    error?: string;
  }> {
    const config = getPackById(packId);
    if (!config) return { success: false, error: `Unknown packId: ${packId}` };
    if (downloads.get(packId)?.finished || disablingPacks.has(packId)) {
      return { success: false, error: 'Another operation on this pack is already in progress' };
    }
    disablingPacks.add(packId);
    try {
      await this.prepareInstall(config);
      const home = this.getInstallDir(config);
      const restoredFrom = await this.stockPackAside(config);
      if (!restoredFrom) return { success: true, nothingToRestore: true };
      if (fsSync.existsSync(home)) {
        return { success: false, error: 'The pack was installed again since, so the one set aside was left where it is' };
      }
      await retryOnBusy(() => fs.promises.rename(restoredFrom, home));
      return { success: true, restoredFrom };
    } finally {
      disablingPacks.delete(packId);
    }
  }

  /** True when a pack is set aside and can be brought back: none is installed in its place. */
  static async canEnableStockPack(packId: string): Promise<boolean> {
    const config = getPackById(packId);
    if (!config || fsSync.existsSync(this.getInstallDir(config))) return false;
    return (await this.stockPackAside(config)) !== null;
  }

  /** The folder of the pack that `disableStockPack` set aside last. */
  private static async stockPackAside(config: PackConfig): Promise<string | null> {
    const home = this.getInstallDir(config);
    const names = await fs.promises.readdir(path.dirname(home)).catch(() => [] as string[]);
    const backup = `${path.basename(home)}-backup`;
    const numbered = names.flatMap((name) => {
      const rest = name.startsWith(backup) ? /^(?:-(\d+))?$/.exec(name.slice(backup.length)) : null;
      return rest ? [{ name, n: Number(rest[1] ?? 1) }] : [];
    });
    const newest = numbered.sort((a, b) => b.n - a.n)[0];
    return newest ? path.join(path.dirname(home), newest.name) : null;
  }

  /** Snapshot of in-flight progress (defaults to idle if no download active). */
  static getStatus(packId: string): PackProgress {
    const config = getPackById(packId);
    const recoveryError = config && this.recoverBeforeRead(config);
    if (recoveryError) {
      return { packId, status: 'error', progress: 0, message: 'Could not recover the installed pack', error: recoveryError };
    }
    const state = downloads.get(packId);
    if (!state) {
      return { packId, status: 'idle', progress: 0, message: '' };
    }
    return {
      packId,
      status: state.status,
      progress: state.progress,
      message: state.message,
      error: state.error,
    };
  }

  static getAvailablePacks(): readonly PackConfig[] {
    return ALL_PACKS;
  }

  /**
   * Start downloading + installing a pack. Sends progress events on the
   * `pack:progress` IPC channel keyed by packId; resolves when install
   * completes (or fails).
   */
  static async startDownload(
    packId: string,
    mainWindow: BrowserWindow | null,
    variant?: PackVariantName
  ): Promise<{ success: boolean; error?: string }> {
    const config = getPackById(packId);
    if (!config) {
      return { success: false, error: `Unknown packId: ${packId}` };
    }
    // S-700 (dev-only, never packaged): SAS_TRIAL_OFFLINE=1: no pack download
    if (refuseOffline(`the ${packId} download`)) {
      return { success: false, error: new TrialOfflineError(`the ${packId} download`).message };
    }

    // Per-pack mutex
    if (downloads.get(packId)?.finished) {
      return { success: false, error: 'A download for this pack is already in progress' };
    }
    if (disablingPacks.has(packId)) {
      return { success: false, error: 'Another operation on this pack is already in progress' };
    }

    const abortController = new AbortController();
    const { signal } = abortController;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const state: DownloadState = {
      status: 'downloading',
      progress: 0,
      message: 'Starting download...',
      abortController,
      finished,
    };
    downloads.set(packId, state);

    try {
      this.sendProgress(packId, mainWindow);
      trackSamplePackInstallStarted(packId);
      // Which zip this install fetches (variant-aware; 'large' is the default).
      const resolved = this.resolveVariant(config, variant);

      // Restore the previous install before clearing any interrupted staging files.
      await this.prepareInstall(config);
      await this.cleanupStaging(config);

      // Step 0.5: refuse a doomed install up front — a raw ENOSPC deep into a
      // 26 GB download/extract is a far worse failure mode than a clear error
      // before any bytes move.
      this.update(packId, 'downloading', 0, 'Checking disk space...');
      this.sendProgress(packId, mainWindow);
      await this.ensureDiskSpace(config.displayName, resolved);
      signal.throwIfAborted();

      // Step 1: stream zip → temp
      const zipPath = await this.downloadZip(packId, config, resolved, mainWindow);
      signal.throwIfAborted();

      // Step 2: verify size
      this.update(packId, 'verifying', 80, 'Verifying download...');
      this.sendProgress(packId, mainWindow);
      await this.verifyZip(zipPath, resolved);
      signal.throwIfAborted();

      // Step 3: extract to staging
      this.update(packId, 'extracting', 85, 'Extracting...');
      this.sendProgress(packId, mainWindow);
      const stagingDir = this.getStagingDir(config);
      state.stagingDir = stagingDir;
      await this.extractZip(zipPath, stagingDir);
      signal.throwIfAborted();

      // The zip is spent once extraction lands — delete it NOW rather than
      // after install, so the validation + import/install phases don't hold
      // the zip and the extracted copy concurrently (a 26.6 GB difference for
      // the instrument pack).
      await retryOnBusy(() => fs.promises.unlink(zipPath)).catch((e) => {
        console.warn(`[PackDownloadService] Failed to delete temp zip ${zipPath}:`, e);
      });
      state.tempZipPath = undefined;

      // Step 3.5: sanity-check the staged install
      const stagedMarker = path.join(stagingDir, VERSION_MARKER_NAME);
      if (!fsSync.existsSync(stagedMarker)) {
        throw new Error(`Pack zip missing ${VERSION_MARKER_NAME} at root — bundle is malformed`);
      }
      const stagedRaw = await fs.promises.readFile(stagedMarker, 'utf-8');
      const stagedManifest = JSON.parse(stagedRaw);
      if (stagedManifest.packId !== config.packId) {
        throw new Error(
          `Pack zip identifies as ${stagedManifest.packId} but expected ${config.packId}`
        );
      }
      if (stagedManifest.version !== config.expectedVersion) {
        throw new Error(
          `Pack zip is version ${stagedManifest.version} but build expects ${config.expectedVersion}`
        );
      }
      const stagedVariant: PackVariantName = stagedManifest.variant === 'small' ? 'small' : 'large';
      if (stagedVariant !== resolved.variant) {
        throw new Error(
          `Pack zip is the '${stagedVariant}' variant but '${resolved.variant}' was requested`
        );
      }

      // Step 4: install: atomic swap staging → final. #608: a library pack's index is built in staging first, so the
      // swap lands the files and their index together (the keys are analysed in the background afterwards).
      if (config.libraryIndex) {
        this.update(packId, 'installing', 90, 'Indexing the library...');
        this.sendProgress(packId, mainWindow);
        const { buildInitialIndex, writeLibraryIndex } = await import('./loop-library-index');
        writeLibraryIndex(stagingDir, buildInitialIndex(stagingDir, packId, config.expectedVersion));
      }
      signal.throwIfAborted();
      // Once the final swap starts, finish it before acknowledging another request.
      state.abortController = undefined;
      this.update(packId, 'installing', 95, 'Installing...');
      this.sendProgress(packId, mainWindow);
      await this.promoteInstall(config, stagingDir, state);
      if (config.libraryIndex) {
        const { startLibraryKeyAnalysis } = await import('./loop-library');
        void startLibraryKeyAnalysis(packId);
      }

      this.update(packId, 'complete', 100, 'Installation complete!');
      this.sendProgress(packId, mainWindow);

      trackSamplePackInstall(packId, true);
      return { success: true };
    } catch (err) {
      const cancelled = signal.aborted;
      state.abortController = undefined;
      const errorMessage = cancelled ? 'Download cancelled' : err instanceof Error ? err.message : String(err);

      // The pipeline and any extraction have settled before this attempt releases its files.
      const zipPath = state.tempZipPath;
      if (zipPath) {
        await retryOnBusy(() => fs.promises.unlink(zipPath)).catch((e) => {
          console.warn(`[PackDownloadService] Failed to delete temp zip ${zipPath}:`, e);
        });
      }
      const stagingDir = state.stagingDir;
      if (stagingDir) {
        await retryOnBusy(() => fs.promises.rm(stagingDir, { recursive: true, force: true })).catch(() => {});
      }

      if (cancelled) {
        this.update(packId, 'idle', 0, errorMessage);
      } else {
        console.error(`[PackDownloadService] Download failed for ${packId}:`, errorMessage);
        this.update(packId, 'error', 0, 'Download failed', errorMessage);
        trackSamplePackInstall(packId, false, errorMessage);
      }
      this.sendProgress(packId, mainWindow);
      return { success: false, error: errorMessage };
    } finally {
      state.tempZipPath = undefined;
      state.stagingDir = undefined;
      state.previousMarker = undefined;
      state.abortController = undefined;
      state.finished = undefined;
      finish();
    }
  }

  static async cancelDownload(packId: string): Promise<PackCancelOutcome> {
    const state = downloads.get(packId);
    if (!state?.finished) return { status: 'inactive' };
    state.abortController?.abort();
    await state.finished;
    // Read this attempt's state; a retry may already own the map entry.
    if (state.status === 'idle') return { status: 'cancelled' };
    if (state.status === 'complete') return { status: 'complete' };
    return { status: 'error', error: state.error ?? state.message };
  }

  // ==========================================================================
  // Internals
  // ==========================================================================

  /**
   * Peak transient disk usage of an install: the zip (in os.tmpdir()) and the
   * fully-extracted staging copy exist SIMULTANEOUSLY between extract-complete
   * and the zip delete. `installedSizeBytes` comes from the pack build
   * (`sizeBytesUncompressed` in `_pack-version.json`); for a config that
   * predates the field, floor the extracted size at the zip size — deflate
   * doesn't expand content, so extracted >= zip is a structural lower bound.
   */
  static getRequiredDiskBytes(params: {
    sizeBytes: number;
    installedSizeBytes?: number;
  }): { zipBytes: number; extractedBytes: number } {
    return {
      zipBytes: params.sizeBytes,
      extractedBytes: params.installedSizeBytes ?? params.sizeBytes,
    };
  }

  /** Device id of the volume holding `dir`. A seam so tests can simulate split volumes. */
  static volumeDeviceId(dir: string): number {
    return fsSync.statSync(dir).dev;
  }

  /**
   * Throw (with an actionable message) when the install cannot fit. The zip
   * lands on the tmp volume and the extracted copy on the install volume —
   * checked jointly when both paths share a device, separately when they
   * don't (e.g. Windows temp on another drive).
   */
  private static async ensureDiskSpace(
    displayName: string,
    params: { sizeBytes: number; installedSizeBytes?: number }
  ): Promise<void> {
    const { zipBytes, extractedBytes } = this.getRequiredDiskBytes(params);
    const tmpDir = os.tmpdir();
    const installParent = this.getPackParentDir();
    await fs.promises.mkdir(installParent, { recursive: true });

    const shortfall = async (dir: string, needed: number): Promise<string | null> => {
      const stats = await fs.promises.statfs(dir);
      const available = stats.bavail * stats.bsize;
      if (available >= needed + DISK_SPACE_MARGIN_BYTES) return null;
      return `needs ~${formatGiB(needed + DISK_SPACE_MARGIN_BYTES)} free but only ${formatGiB(available)} is available`;
    };

    const sameVolume = this.volumeDeviceId(tmpDir) === this.volumeDeviceId(installParent);
    const problem = sameVolume
      ? await shortfall(installParent, zipBytes + extractedBytes)
      : (await shortfall(tmpDir, zipBytes)) ?? (await shortfall(installParent, extractedBytes));

    if (problem) {
      throw new Error(
        `Not enough free disk space to install ${displayName}: ${problem} ` +
          `(${formatGiB(zipBytes)} download + ~${formatGiB(extractedBytes)} extracted). ` +
          `Free up space and try again.`
      );
    }
  }

  private static async downloadZip(
    packId: string,
    config: PackConfig,
    resolved: ResolvedPackVariant,
    mainWindow: BrowserWindow | null
  ): Promise<string> {
    const state = downloads.get(packId)!;
    const signal = state.abortController?.signal;
    const response = await fetch(resolved.downloadUrl, {
      signal,
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} fetching ${resolved.downloadUrl}`);
    }
    const body = response.body;
    if (!body) {
      throw new Error('Response body is null');
    }

    const contentLength = response.headers.get('content-length');
    const totalBytes = contentLength ? parseInt(contentLength, 10) : resolved.sizeBytes;

    // stream.pipeline handles backpressure (a fast network can no longer
    // balloon the write buffer while the disk — or an AV scanner — lags),
    // completion, and error/abort propagation. The old hand-rolled loop
    // attached its 'finish' listener after end(), which could hang forever
    // at the 75% mark if the event had already fired.
    let downloaded = 0;
    const progressTap = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        downloaded += chunk.length;
        // download spans 0-75% of the overall progress bar
        const pct = totalBytes > 0 ? Math.round((downloaded / totalBytes) * 75) : 0;
        const userPct = totalBytes > 0 ? Math.round((downloaded / totalBytes) * 100) : 0;
        this.update(packId, 'downloading', pct, `Downloading... ${userPct}%`);
        this.sendProgress(packId, mainWindow);
        callback(null, chunk);
      },
    });

    const zipName = `${config.packId}-v${config.expectedVersion}-${resolved.variant}-${randomUUID()}.zip`;
    const zipPath = path.join(os.tmpdir(), zipName);
    state.tempZipPath = zipPath;
    const file = await fs.promises.open(zipPath, 'wx').catch(async (error: unknown) => {
      state.tempZipPath = undefined;
      await body.cancel().catch(() => {});
      throw error;
    });
    try {
      await pipeline(
        Readable.fromWeb(body as unknown as import('stream/web').ReadableStream),
        progressTap,
        file.createWriteStream(),
        { signal }
      );
    } finally {
      await file.close();
    }

    return zipPath;
  }

  private static async verifyZip(zipPath: string, resolved: ResolvedPackVariant): Promise<void> {
    const stat = await fs.promises.stat(zipPath);
    if (resolved.sizeBytes > 0 && stat.size !== resolved.sizeBytes) {
      throw new Error(
        `Downloaded zip size ${stat.size} doesn't match expected ${resolved.sizeBytes} — corrupt or wrong file`
      );
    }
    if (resolved.sha256) {
      const crypto = await import('crypto');
      const hash = crypto.createHash('sha256');
      const stream = fsSync.createReadStream(zipPath);
      await new Promise<void>((resolve, reject) => {
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve());
        stream.on('error', reject);
      });
      const actual = hash.digest('hex');
      if (actual !== resolved.sha256) {
        throw new Error(
          `Downloaded zip sha256 ${actual} doesn't match expected ${resolved.sha256} — corrupt`
        );
      }
    }
  }

  /**
   * Extract `zipPath` to `targetDir`. Creates targetDir fresh. Guards against
   * path-traversal entries (e.g. "../../../etc/passwd" inside the zip).
   */
  private static async extractZip(zipPath: string, targetDir: string): Promise<void> {
    await fs.promises.mkdir(targetDir, { recursive: true });
    const resolvedTarget = path.resolve(targetDir);

    return new Promise<void>((resolve, reject) => {
      yauzl.open(zipPath, { lazyEntries: true }, (err, zipFile) => {
        if (err || !zipFile) {
          reject(err || new Error('Failed to open zip'));
          return;
        }

        zipFile.readEntry();

        zipFile.on('entry', (entry) => {
          const entryPath = path.join(targetDir, entry.fileName);
          const resolvedEntry = path.resolve(entryPath);

          // Path-traversal guard
          if (!resolvedEntry.startsWith(resolvedTarget + path.sep) && resolvedEntry !== resolvedTarget) {
            reject(new Error(`Refusing to extract entry outside target dir: ${entry.fileName}`));
            return;
          }

          if (entry.fileName.endsWith('/')) {
            fs.promises
              .mkdir(entryPath, { recursive: true })
              .then(() => zipFile.readEntry())
              .catch(reject);
            return;
          }

          fs.promises
            .mkdir(path.dirname(entryPath), { recursive: true })
            .then(() => {
              zipFile.openReadStream(entry, (streamErr, readStream) => {
                if (streamErr || !readStream) {
                  reject(streamErr || new Error(`Failed to read entry: ${entry.fileName}`));
                  return;
                }
                const writeStream = fsSync.createWriteStream(entryPath);
                readStream.pipe(writeStream);
                writeStream.on('close', () => zipFile.readEntry());
                writeStream.on('error', reject);
              });
            })
            .catch(reject);
        });

        zipFile.on('end', () => resolve());
        zipFile.on('error', reject);
      });
    });
  }

  /** A missing final directory and a saved previous directory mark an uncommitted swap. */
  private static recoverBeforeRead(config: PackConfig): string | null {
    if (downloads.get(config.packId)?.finished || disablingPacks.has(config.packId)) return null;
    const finalDir = this.getInstallDir(config);
    const previousDir = this.getPreviousInstallDir(config);
    try {
      if (this.hasPreviousInstall(previousDir) && !fsSync.lstatSync(finalDir, { throwIfNoEntry: false })) {
        // Installed-path callers include synchronous library readers. Make one
        // cold recovery attempt here; a download retry uses bounded busy retries.
        fsSync.renameSync(previousDir, finalDir);
      }
      return null;
    } catch (error) {
      return `Could not restore the saved pack at ${previousDir}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  private static hasPreviousInstall(previousDir: string): boolean {
    const saved = fsSync.lstatSync(previousDir, { throwIfNoEntry: false });
    if (saved && !saved.isDirectory()) {
      throw new Error(`Expected a saved pack directory at ${previousDir}`);
    }
    return saved !== undefined;
  }

  private static async prepareInstall(config: PackConfig): Promise<void> {
    const finalDir = this.getInstallDir(config);
    const previousDir = this.getPreviousInstallDir(config);
    if (!this.hasPreviousInstall(previousDir)) return;
    const installed = fsSync.lstatSync(finalDir, { throwIfNoEntry: false });
    if (!installed) {
      await retryOnBusy(() => fs.promises.rename(previousDir, finalDir));
      return;
    }
    // Both directories surviving a restart means promotion finished. Require
    // an installed marker before treating the old copy as safe to discard.
    const marker = installed.isDirectory() ? await this.readMarkerAt(finalDir) : null;
    if (marker?.packId !== config.packId || typeof marker.version !== 'string') {
      throw new Error(`Cannot confirm the installed pack at ${finalDir}. The previous copy is saved at ${previousDir}`);
    }
    await retryOnBusy(() => fs.promises.rm(previousDir, { recursive: true, force: true }));
  }

  private static async promoteInstall(config: PackConfig, stagingDir: string, state: DownloadState): Promise<void> {
    const finalDir = this.getInstallDir(config);
    const previousDir = this.getPreviousInstallDir(config);
    const installed = fsSync.lstatSync(finalDir, { throwIfNoEntry: false });
    if (!installed) {
      await retryOnBusy(() => fs.promises.rename(stagingDir, finalDir));
      return;
    }
    if (!installed.isDirectory() || this.hasPreviousInstall(previousDir)) {
      throw new Error(`Cannot set aside the installed pack at ${finalDir}`);
    }

    state.previousMarker = await this.readMarkerAt(finalDir);
    await retryOnBusy(() => fs.promises.rename(finalDir, previousDir));
    try {
      await retryOnBusy(() => fs.promises.rename(stagingDir, finalDir));
    } catch (error) {
      try {
        await retryOnBusy(() => fs.promises.rename(previousDir, finalDir));
      } catch (restoreError) {
        throw new Error(`Could not install or restore the pack. The previous copy is saved at ${previousDir}: ${String(error)}; ${String(restoreError)}`);
      }
      throw error;
    }

    state.previousMarker = undefined;
    await retryOnBusy(() => fs.promises.rm(previousDir, { recursive: true, force: true })).catch((error) => {
      console.warn(`[PackDownloadService] Installed pack but could not remove its previous copy at ${previousDir}:`, error);
    });
  }

  private static async cleanupStaging(config: PackConfig): Promise<void> {
    const stagingDir = this.getStagingDir(config);
    if (fsSync.existsSync(stagingDir)) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true });
    }
  }

  private static update(
    packId: string,
    status: PackStatus,
    progress: number,
    message: string,
    error?: string
  ): void {
    // Mutate the existing state object in place rather than replacing it.
    // startDownload holds a local reference to the same object and sets
    // bookkeeping fields (tempZipPath, stagingDir) on it; replacing the
    // object would orphan those fields and the error-path cleanup would
    // miss the temp/staging dirs.
    let state = downloads.get(packId);
    if (!state) {
      state = { status: 'idle', progress: 0, message: '' };
      downloads.set(packId, state);
    }
    state.status = status;
    state.progress = progress;
    state.message = message;
    state.error = error;
  }

  private static sendProgress(packId: string, mainWindow: BrowserWindow | null): void {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(PROGRESS_CHANNEL, this.getStatus(packId));
    }
  }
}
