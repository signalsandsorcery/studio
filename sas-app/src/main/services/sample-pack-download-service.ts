/**
 * Sample Pack Download Service
 *
 * Handles downloading sample packs from GCP and importing samples.
 * macOS: DMG format — mounts the disk image and imports samples from the volume.
 * Windows: ZIP twin of the same content — extracts to a temp dir and imports.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { exec } from 'child_process';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { promisify } from 'util';
import { BrowserWindow } from 'electron';
import Store from 'electron-store';
import type {
  SamplePackStatus,
  SamplePackProgress,
  SamplePackMetadata,
  SamplePackInstallInfo,
} from '../../shared/types/sample-pack.types';
import {
  SAMPLE_PACK_ID,
  SAMPLE_PACK_NAME,
  SAMPLE_PACK_DESCRIPTION,
  SAMPLE_PACK_VERSION,
  SAMPLE_PACK_DMG_URL,
  SAMPLE_PACK_ZIP_URL,
  SAMPLE_PACK_SIZE_BYTES,
} from '../../shared/constants/sample-pack';
import { trackSamplePackInstallStarted, trackSamplePackInstall } from './analytics';

const execAsync = promisify(exec);
const store = new Store();

/** Storage key for sample pack installations in electron-store */
const STORE_KEY = 'samplePackInstallations';

/** Current download state */
interface DownloadState {
  status: SamplePackStatus;
  progress: number;
  message: string;
  error?: string;
  abortController?: AbortController;
  dmgPath?: string;
  mountPoint?: string;
}

/** Singleton state for current download operation */
let currentDownload: DownloadState = {
  status: 'idle',
  progress: 0,
  message: '',
};

/** Lock to prevent concurrent startDownload calls from racing */
let downloadLock = false;

/**
 * Sample Pack Download Service
 *
 * Static class following the EnginePresetInstallerService pattern.
 * Manages download, mount, import, and cleanup of sample packs.
 */
export class SamplePackDownloadService {
  /**
   * Get available sample packs
   * Returns metadata for packs that can be downloaded
   */
  public static getAvailablePacks(): SamplePackMetadata[] {
    return [
      {
        id: SAMPLE_PACK_ID,
        name: SAMPLE_PACK_NAME,
        version: SAMPLE_PACK_VERSION,
        // DMG on macOS (mounted), ZIP twin elsewhere (extracted). sizeBytes is
        // the DMG size — a download-progress fallback only; the real size
        // comes from the response Content-Length when the server provides it.
        downloadUrl: process.platform === 'win32' ? SAMPLE_PACK_ZIP_URL : SAMPLE_PACK_DMG_URL,
        sizeBytes: SAMPLE_PACK_SIZE_BYTES,
        description: SAMPLE_PACK_DESCRIPTION,
      },
    ];
  }

  /**
   * Check if a specific pack is already installed
   */
  public static isPackInstalled(packId: string): boolean {
    const installations = this.getInstallations();
    const installation = installations[packId];

    if (!installation) {
      return false;
    }

    // Check if the installed version matches the current version
    const pack = this.getAvailablePacks().find((p) => p.id === packId);
    if (!pack) {
      return false;
    }

    return installation.packVersion === pack.version;
  }

  /**
   * Retroactively mark a pack as installed.
   * Used for reverse self-healing when DB has samples but the flag is missing
   * (e.g., app restarted before saveInstallation() completed).
   * Only works for known pack IDs; unknown packs are silently ignored.
   */
  public static markAsInstalled(packId: string, dbSampleCount: number): void {
    const pack = this.getAvailablePacks().find((p) => p.id === packId);
    if (!pack) {
      console.warn(`[SamplePackDownloadService] markAsInstalled: unknown pack ID "${packId}", ignoring`);
      return;
    }

    this.saveInstallation(packId, pack.version, dbSampleCount);
    console.log(`[SamplePackDownloadService] Reverse self-healing: marked ${packId} v${pack.version} as installed (${dbSampleCount} samples in DB)`);
  }

  /**
   * Clear the installation record for a pack.
   * Used for self-healing when the flag says installed but DB has no samples.
   */
  public static clearInstallation(packId: string): void {
    const installations = this.getInstallations();
    if (installations[packId]) {
      delete installations[packId];
      store.set(STORE_KEY, installations);
      console.log(`[SamplePackDownloadService] Cleared installation record for ${packId}`);
    }
  }

  /**
   * Get installation info for a specific pack
   */
  public static getPackInstallInfo(packId: string): SamplePackInstallInfo | null {
    const installations = this.getInstallations();
    return installations[packId] || null;
  }

  /**
   * Get current download/installation status
   */
  public static getStatus(): SamplePackProgress {
    return {
      status: currentDownload.status,
      progress: currentDownload.progress,
      message: currentDownload.message,
      error: currentDownload.error,
    };
  }

  /**
   * Start downloading and installing a sample pack
   *
   * @param packId - ID of the pack to download
   * @param mainWindow - BrowserWindow to send progress events to
   */
  public static async startDownload(
    packId: string,
    mainWindow: BrowserWindow | null
  ): Promise<{ success: boolean; error?: string; samplesImported?: number }> {
    const pack = this.getAvailablePacks().find((p) => p.id === packId);

    if (!pack) {
      return { success: false, error: `Unknown pack ID: ${packId}` };
    }

    // Mutex: prevent concurrent startDownload calls from racing on the check-then-set
    if (downloadLock) {
      return { success: false, error: 'A download is already in progress' };
    }
    downloadLock = true;

    // Check if already downloading
    if (currentDownload.status === 'downloading' || currentDownload.status === 'mounting' || currentDownload.status === 'importing') {
      downloadLock = false;
      return { success: false, error: 'A download is already in progress' };
    }

    // Check if already installed
    if (this.isPackInstalled(packId)) {
      downloadLock = false;
      return { success: false, error: 'Pack is already installed' };
    }

    // Reset state — safe now because we hold the lock
    currentDownload = {
      status: 'downloading',
      progress: 0,
      message: 'Starting download...',
      abortController: new AbortController(),
    };
    this.sendProgress(mainWindow);
    trackSamplePackInstallStarted(packId);

    try {
      // Step 1: Download archive (DMG on macOS, ZIP on Windows)
      const dmgPath = await this.downloadArchive(pack, mainWindow);
      currentDownload.dmgPath = dmgPath;

      // Step 2: Expose the archive contents as a directory
      // (macOS: mount the DMG; Windows: extract the ZIP to a temp dir)
      let mountPoint: string;
      if (process.platform === 'win32') {
        this.updateStatus('mounting', 70, 'Extracting archive...');
        this.sendProgress(mainWindow);
        mountPoint = await this.extractZip(dmgPath);
      } else {
        this.updateStatus('mounting', 70, 'Mounting disk image...');
        this.sendProgress(mainWindow);
        mountPoint = await this.mountDmg(dmgPath);
      }
      currentDownload.mountPoint = mountPoint;

      // Step 3: Import samples
      this.updateStatus('importing', 80, 'Analyzing audio files...');
      this.sendProgress(mainWindow);
      const importResult = await this.importSamples(mountPoint, mainWindow);

      // Step 4: Cleanup
      this.updateStatus('importing', 95, 'Cleaning up...');
      this.sendProgress(mainWindow);
      await this.cleanup();

      // Step 5: Save installation record
      this.saveInstallation(packId, pack.version, importResult.imported);

      // Complete
      this.updateStatus('complete', 100, `Installed successfully! ${importResult.imported} samples imported.`);
      this.sendProgress(mainWindow);

      downloadLock = false;
      trackSamplePackInstall(packId, true);
      return { success: true, samplesImported: importResult.imported };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      console.error('[SamplePackDownloadService] Download failed:', errorMessage);

      // Cleanup on error
      await this.cleanup();

      this.updateStatus('error', 0, 'Download failed', errorMessage);
      this.sendProgress(mainWindow);

      downloadLock = false;
      trackSamplePackInstall(packId, false, errorMessage);
      return { success: false, error: errorMessage };
    }
  }

  /**
   * Cancel an in-progress download
   */
  public static async cancelDownload(): Promise<void> {
    if (currentDownload.abortController) {
      currentDownload.abortController.abort();
    }

    await this.cleanup();

    this.updateStatus('idle', 0, 'Download cancelled');
  }

  // ============================================
  // Private methods
  // ============================================

  /**
   * Download the archive file with progress tracking
   */
  private static async downloadArchive(
    pack: SamplePackMetadata,
    mainWindow: BrowserWindow | null
  ): Promise<string> {
    const archiveExtension = process.platform === 'win32' ? 'zip' : 'dmg';
    const archiveFilename = `sas-sample-library-v${pack.version}.${archiveExtension}`;
    const archivePath = path.join(os.tmpdir(), archiveFilename);

    console.log(`[SamplePackDownloadService] Downloading ${pack.downloadUrl} to ${archivePath}`);

    // Delete existing file if present
    if (fs.existsSync(archivePath)) {
      fs.unlinkSync(archivePath);
    }

    const response = await fetch(pack.downloadUrl, {
      signal: currentDownload.abortController?.signal,
    });

    if (!response.ok) {
      throw new Error(`HTTP error ${response.status}: ${response.statusText}`);
    }

    const contentLength = response.headers.get('content-length');
    const totalBytes = contentLength ? parseInt(contentLength, 10) : pack.sizeBytes;

    if (!response.body) {
      throw new Error('Response body is null');
    }

    // Stream the download with progress tracking. stream.pipeline handles
    // backpressure, completion, and error/abort propagation — the previous
    // hand-rolled loop attached its 'finish' listener after end(), which
    // could hang forever once all bytes had arrived.
    const writeStream = fs.createWriteStream(archivePath);
    let downloadedBytes = 0;
    const progressTap = new Transform({
      transform: (chunk: Buffer, _encoding, callback) => {
        downloadedBytes += chunk.length;

        // Calculate progress (0-65% for download phase)
        const downloadProgress = Math.round((downloadedBytes / totalBytes) * 65);
        const percentComplete = Math.round((downloadedBytes / totalBytes) * 100);

        this.updateStatus('downloading', downloadProgress, `Downloading... ${percentComplete}%`);
        this.sendProgress(mainWindow);
        callback(null, chunk);
      },
    });

    await pipeline(
      Readable.fromWeb(response.body as unknown as import('stream/web').ReadableStream),
      progressTap,
      writeStream,
      { signal: currentDownload.abortController?.signal }
    );

    console.log(`[SamplePackDownloadService] Downloaded ${downloadedBytes} bytes to ${archivePath}`);
    return archivePath;
  }

  /**
   * Windows: extract the ZIP archive to a fresh temp directory and return it.
   * PowerShell's Expand-Archive ships with every supported Windows version.
   */
  private static async extractZip(zipPath: string): Promise<string> {
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-sample-pack-'));
    console.log(`[SamplePackDownloadService] Extracting ZIP: ${zipPath} -> ${extractDir}`);

    // Paths come from os.tmpdir(), which embeds the username — an apostrophe
    // there (C:\Users\O'Brien\...) would end the PS single-quoted literal, so
    // escape ' as '' (PowerShell's single-quote escape).
    const psQuote = (p: string): string => p.replace(/'/g, "''");
    await execAsync(
      `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ` +
      `"Expand-Archive -LiteralPath '${psQuote(zipPath)}' -DestinationPath '${psQuote(extractDir)}' -Force"`,
      { maxBuffer: 16 * 1024 * 1024 }
    );

    console.log(`[SamplePackDownloadService] Extracted to: ${extractDir}`);
    return extractDir;
  }

  /**
   * Mount a DMG disk image and return the mount point path
   */
  private static async mountDmg(dmgPath: string): Promise<string> {
    console.log(`[SamplePackDownloadService] Mounting DMG: ${dmgPath}`);

    const { stdout } = await execAsync(`hdiutil attach "${dmgPath}" -nobrowse -readonly`);

    // Parse mount point from hdiutil output
    // Format: /dev/diskN\tApple_HFS\t/Volumes/Name
    const lines = stdout.trim().split('\n');
    const lastLine = lines[lines.length - 1];
    const parts = lastLine.split('\t');
    const mountPoint = parts[parts.length - 1].trim();

    if (!mountPoint || !mountPoint.startsWith('/Volumes/')) {
      throw new Error(`Failed to parse mount point from hdiutil output: ${stdout}`);
    }

    console.log(`[SamplePackDownloadService] Mounted at: ${mountPoint}`);
    return mountPoint;
  }

  /**
   * Import samples from the mounted volume
   */
  private static async importSamples(
    mountPoint: string,
    mainWindow: BrowserWindow | null
  ): Promise<{ imported: number; skipped: number; errors: number }> {
    console.log(`[SamplePackDownloadService] Importing samples from: ${mountPoint}`);

    // Dynamic import to avoid circular dependencies
    const { getSampleIngestionService } = await import('./sample-ingestion-service');
    const service = getSampleIngestionService();

    // Pass a progress callback that scales from 80% to 95% during import
    const onProgress = (current: number, total: number, filename: string): void => {
      const importProgress = 80 + Math.round((current / total) * 15);
      this.updateStatus('importing', importProgress, `Importing sample ${current} of ${total}: ${filename}`);
      this.sendProgress(mainWindow);
    };

    const result = await service.importFromDirectory(mountPoint, onProgress);

    console.log(`[SamplePackDownloadService] Import complete:`, {
      imported: result.imported,
      skipped: result.skipped,
      errors: result.errors.length,
    });

    return {
      imported: result.imported,
      skipped: result.skipped,
      errors: result.errors.length,
    };
  }

  /**
   * Cleanup: unmount DMG and delete temp file
   */
  private static async cleanup(): Promise<void> {
    // Release the content dir (macOS: unmount the DMG; Windows: delete the
    // extracted temp directory)
    if (currentDownload.mountPoint) {
      if (process.platform === 'win32') {
        try {
          console.log(`[SamplePackDownloadService] Removing extracted dir: ${currentDownload.mountPoint}`);
          fs.rmSync(currentDownload.mountPoint, { recursive: true, force: true });
        } catch (error) {
          console.warn('[SamplePackDownloadService] Failed to remove extracted dir:', error);
        }
      } else {
        try {
          console.log(`[SamplePackDownloadService] Unmounting DMG: ${currentDownload.mountPoint}`);
          await execAsync(`hdiutil detach "${currentDownload.mountPoint}" -force`);
        } catch (error) {
          console.warn('[SamplePackDownloadService] Failed to unmount DMG:', error);
        }
      }
      currentDownload.mountPoint = undefined;
    }

    // Delete temp DMG file
    if (currentDownload.dmgPath && fs.existsSync(currentDownload.dmgPath)) {
      try {
        console.log(`[SamplePackDownloadService] Deleting temp DMG: ${currentDownload.dmgPath}`);
        fs.unlinkSync(currentDownload.dmgPath);
      } catch (error) {
        console.warn('[SamplePackDownloadService] Failed to delete temp DMG:', error);
      }
      currentDownload.dmgPath = undefined;
    }
  }

  /**
   * Update current status
   */
  private static updateStatus(
    status: SamplePackStatus,
    progress: number,
    message: string,
    error?: string
  ): void {
    currentDownload.status = status;
    currentDownload.progress = progress;
    currentDownload.message = message;
    currentDownload.error = error;
  }

  /**
   * Send progress update to renderer process
   */
  private static sendProgress(mainWindow: BrowserWindow | null): void {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('sample-pack:progress', this.getStatus());
    }
  }

  /**
   * Get all installations from electron-store
   */
  private static getInstallations(): Record<string, SamplePackInstallInfo> {
    return (store.get(STORE_KEY) as Record<string, SamplePackInstallInfo>) || {};
  }

  /**
   * Save installation record to electron-store
   */
  private static saveInstallation(
    packId: string,
    packVersion: string,
    samplesImported: number
  ): void {
    const installations = this.getInstallations();

    installations[packId] = {
      packId,
      packVersion,
      installedAt: new Date().toISOString(),
      samplesImported,
    };

    store.set(STORE_KEY, installations);
    console.log(`[SamplePackDownloadService] Saved installation record for ${packId} v${packVersion}`);
  }
}
