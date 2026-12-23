/**
 * Sample Ingestion Service
 *
 * Handles importing samples from directories, MD5 deduplication,
 * and self-healing library synchronization.
 *
 * Features:
 * - GUID-based filenames on disk (original name preserved in DB)
 * - BPM detection via sas-audio-tool (MIR extraction on every file)
 * - MD5 deduplication check before import
 */

import * as fs from 'fs/promises';
import { retryOnBusy } from '../../shared/retry-fs';
import * as fsSync from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { getConsistentUserDataPath, getSamplePacksDir } from '../../shared/paths';
import {
  getSampleLibraryService,
  type CreateSampleParams,
} from './sample-library-service';
import { extractAudioFeatures } from './audio-feature-service';
import { computeSilenceSnap, chopWavToDuration } from './wav-loop-trim';
import { readSasExportMark } from './sas-export-mark';
import { parseLabeledBpm } from '../../shared/audio/loop-bpm-label';
import { guessCategoryFromPath } from './sample-category';
import { isPackSourcePath } from '../../shared/utils/sample-origin';
import type { DbSample, SampleCategory } from '../../shared/types/sample-library.types';

/**
 * `{ origin: 'pack' }` for a file ingested from a pack-owned location
 * (Migration 085), else nothing — the column default 'import' applies and
 * the INSERT stays exactly what it was for user imports.
 */
function packOrigin(sourcePath: string): { origin?: 'pack' } {
  return isPackSourcePath(sourcePath) ? { origin: 'pack' } : {};
}

/**
 * Result of an import operation
 */
export interface ImportResult {
  success: boolean;
  imported: number;
  skipped: number;
  errors: Array<{ file: string; error: string }>;
  samples: DbSample[];
}

/**
 * Callback for reporting per-file import progress
 */
export type ImportProgressCallback = (current: number, total: number, filename: string) => void;

/**
 * How `importSingleFile` resolved a file that produced a sample (S-015):
 * `duplicate` is true when its content (md5) was already in the library and
 * the existing row came back — nothing new was stored.
 */
export interface SampleImportOutcome {
  duplicate: boolean;
}

/**
 * Result of a sync operation
 */
export interface SyncResult {
  success: boolean;
  /** DB rows pruned because their backing file is gone. */
  missing: number;
  /** Disk files under samples/ with no DB row (detected, regardless of reindex). */
  orphaned: number;
  /** Orphan disk files actually re-ingested (subset of `orphaned`). */
  reindexed: number;
  errors: Array<{ id: string; error: string }>;
}

/**
 * Options for syncLibraryWithFilesystem.
 */
export interface SyncOptions {
  /**
   * When true, audio files found on disk with no DB row are re-indexed
   * (MD5 + MIR extraction + insert). When false (the default, used by all
   * automatic triggers), such files are only COUNTED (result.orphaned), never
   * ingested — keeping startup fast and guaranteeing no accidental ingestion.
   */
  reindexOrphanFiles?: boolean;
}

/**
 * Supported audio file extensions
 */
const SUPPORTED_EXTENSIONS = ['.wav', '.mp3', '.aiff', '.flac', '.ogg'];

/**
 * Get the samples storage directory
 */
export function getSamplesDirectory(): string {
  return path.join(getConsistentUserDataPath(), 'samples');
}

/**
 * Get the samples storage directory for a specific category
 */
export function getSamplesCategoryDirectory(category: SampleCategory | 'uncategorized'): string {
  return path.join(getSamplesDirectory(), category);
}

/**
 * Compute MD5 hash of a file using streaming to avoid loading entire file into memory
 */
export async function computeMD5(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = fsSync.createReadStream(filePath);
    stream.on('data', (chunk: string | Buffer) => { hash.update(chunk); });
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', (err: Error) => reject(err));
  });
}

// Category guessing (`guessCategoryFromPath`) lives in the pure
// `sample-category` module — the legacy patterns unchanged, plus the S-010
// whole-word drum/perc vocabulary — so the arranger push can re-guess
// uncategorised samples without importing this service.

/**
 * Check if a file is a supported audio file
 */
function isSupportedAudioFile(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return SUPPORTED_EXTENSIONS.includes(ext);
}

/**
 * Recursively scan a directory for audio files
 */
async function scanDirectory(dirPath: string): Promise<string[]> {
  const files: string[] = [];

  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);

      if (entry.isDirectory()) {
        // Skip hidden directories
        if (!entry.name.startsWith('.')) {
          const subFiles = await scanDirectory(fullPath);
          files.push(...subFiles);
        }
      } else if (entry.isFile() && isSupportedAudioFile(entry.name)) {
        files.push(fullPath);
      }
    }
  } catch (error) {
    console.error(`[SampleIngestionService] Error scanning directory ${dirPath}:`, error);
  }

  return files;
}

/**
 * Get file size in bytes
 */
async function getFileSize(filePath: string): Promise<number> {
  const stats = await fs.stat(filePath);
  return stats.size;
}

/**
 * Sample Ingestion Service
 */
export class SampleIngestionService {
  /**
   * Import samples from a directory
   * - Scans for audio files recursively
   * - Computes MD5 for deduplication
   * - Detects BPM via audio processor (MIR extraction)
   * - Copies files to app's samples directory with GUID filenames
   *
   * Origin (Migration 085): a file ingested from a pack-owned location
   * (shared/utils/sample-origin.ts — the pack installers' staging/mount
   * dirs) is stored as 'pack'; anything else takes the column default
   * 'import'.
   */
  async importFromDirectory(sourcePath: string, onProgress?: ImportProgressCallback): Promise<ImportResult> {
    const result: ImportResult = {
      success: true,
      imported: 0,
      skipped: 0,
      errors: [],
      samples: [],
    };

    console.log('[SampleIngestionService] Starting import from:', sourcePath);

    // Verify source directory exists
    try {
      await fs.access(sourcePath);
    } catch {
      result.success = false;
      result.errors.push({ file: sourcePath, error: 'Directory does not exist' });
      return result;
    }

    // Scan for audio files
    const audioFiles = await scanDirectory(sourcePath);
    console.log(`[SampleIngestionService] Found ${audioFiles.length} audio files`);

    const service = getSampleLibraryService();
    let fileIndex = 0;

    for (const filePath of audioFiles) {
      fileIndex++;
      try {
        // Compute MD5 hash
        const md5Hash = await computeMD5(filePath);

        // Check if already exists
        const existing = service.getSampleByMd5Hash(md5Hash);
        if (existing) {
          console.log(`[SampleIngestionService] Skipping duplicate: ${path.basename(filePath)}`);
          result.skipped++;
          if (onProgress) {
            onProgress(fileIndex, audioFiles.length, path.basename(filePath));
          }
          continue;
        }

        // Detect BPM and duration using audio processor (MIR extraction)
        let bpm: number | undefined;
        let durationSeconds: number | undefined;
        let durationBars: number | undefined;
        console.log(`[SampleIngestionService] Detecting BPM for: ${path.basename(filePath)}`);
        // A tempo LABEL on the path (bpm folder, or a Splice-style `_150_` /
        // `150BPM` filename token) is ground truth; MIR detection is rounded
        // and often an exact half/double-time error. Duration still comes
        // from the analysis.
        const labeledBpm = parseLabeledBpm(filePath);
        // An S&S export states its own tempo, meter and length, and is taken as written (sas-export-mark.ts).
        const sasExport = await readSasExportMark(filePath);
        const analysis = await extractAudioFeatures(filePath);
        if (labeledBpm != null) bpm = labeledBpm;
        if (sasExport?.timing) bpm = sasExport.timing.bpm;
        if (analysis.success && analysis.features) {
          if (bpm == null) bpm = Math.round(analysis.features.bpm);
          durationSeconds = analysis.features.durationSeconds;
          // Calculate duration in bars (assuming 4/4 time signature)
          // Formula: bars = (durationSeconds * bpm) / (beatsPerBar * 60)
          if (bpm && durationSeconds) {
            durationBars = (durationSeconds * bpm) / 240; // 240 = 4 beats * 60 seconds
          }
          console.log(`[SampleIngestionService] Detected BPM: ${bpm}, Duration: ${durationSeconds}s (${durationBars?.toFixed(2)} bars)`);
        } else {
          console.warn(`[SampleIngestionService] BPM detection failed for: ${path.basename(filePath)}`, analysis.error);
        }
        if (sasExport?.timing) durationBars = sasExport.timing.bars;

        const category = guessCategoryFromPath(filePath) ?? 'other';

        // Create destination directory
        const destDir = getSamplesCategoryDirectory(category);
        await fs.mkdir(destDir, { recursive: true });

        // Generate GUID-based storage filename (preserves original name in DB)
        const originalFilename = path.basename(filePath);
        const ext = path.extname(originalFilename);
        const sampleId = uuidv4();
        const storageFilename = `${sampleId}${ext}`;
        const destPath = path.join(destDir, storageFilename);

        // Copy file using storage filename
        await fs.copyFile(filePath, destPath);

        // Loop source-fix: if this is a bar-length loop carrying a silent tail
        // (e.g. an endAllowance reverb tail baked into a rendered/exported
        // loop), trim the app-managed COPY to a whole-bar boundary so it enters
        // the library on-grid. One-shots / sub-bar / odd-length / BPM-less
        // files are left byte-identical (computeSilenceSnap returns null). The
        // user's original (originalPath) is never touched, and we KEEP the
        // source md5 as the row hash so re-importing the same source still
        // dedupes — the trimmed bytes are a derived artifact, not a new
        // identity. An S&S export is never trimmed: its silent last bar is part of the music (#682).
        if (!sasExport && bpm != null && durationSeconds != null && durationSeconds > 0) {
          const barSec = 4 * (60 / bpm);
          if (durationSeconds >= barSec) {
            try {
              const snap = await computeSilenceSnap(destPath, durationSeconds, barSec);
              if (snap.trimToSec != null && snap.snappedBars != null) {
                const trimmedPath = `${destPath}.trim.wav`;
                await chopWavToDuration(destPath, trimmedPath, snap.trimToSec);
                await retryOnBusy(() => fs.rename(trimmedPath, destPath));
                durationSeconds = snap.trimToSec;
                durationBars = snap.snappedBars;
                console.log(
                  `[SampleIngestionService] Trimmed trailing silence on loop ${originalFilename}: ` +
                  `content ends ${snap.contentEndSec.toFixed(2)}s → snapped to ${snap.snappedBars} bar(s) (${snap.trimToSec.toFixed(3)}s)`
                );
              }
            } catch (trimErr) {
              console.warn(`[SampleIngestionService] Loop trim skipped for ${originalFilename}:`, trimErr);
            }
          }
        }

        // Size + DB row. The file is already on disk, so if anything below
        // throws we unlink the copy first — a failed ingest must not leak an
        // orphaned file into the sample library (DB/filesystem stay in sync).
        try {
          // Get file size
          const fileSizeBytes = await getFileSize(destPath);

          // Create sample record (original filename for display, storage filename for disk)
          const params: CreateSampleParams = {
            filename: originalFilename,
            storageFilename,
            filePath: destPath,
            originalPath: filePath,
            fileSizeBytes,
            durationSeconds,
            durationBars,
            bpm: bpm ?? undefined,
            category,
            md5Hash,
            ...packOrigin(filePath),
          };

          const sample = service.createSample(params);
          result.samples.push(sample);
          result.imported++;
        } catch (insertErr) {
          await fs.unlink(destPath).catch(() => {});
          throw insertErr;
        }

        console.log(`[SampleIngestionService] Imported: ${originalFilename}`, {
          storageFilename,
          bpm,
          category,
        });

        if (onProgress) {
          onProgress(fileIndex, audioFiles.length, originalFilename);
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        console.error(`[SampleIngestionService] Error importing ${filePath}:`, errorMessage);
        result.errors.push({ file: filePath, error: errorMessage });

        if (onProgress) {
          onProgress(fileIndex, audioFiles.length, path.basename(filePath));
        }
      }
    }

    console.log('[SampleIngestionService] Import complete:', {
      imported: result.imported,
      skipped: result.skipped,
      errors: result.errors.length,
    });

    return result;
  }

  /**
   * Import a single file with optional metadata.
   *
   * `onResolved` (optional, S-015) reports HOW the file resolved, straight
   * from the branch that decided it: `duplicate: true` when its content
   * (md5) was already in the library and that existing row is returned
   * (nothing stored), `duplicate: false` when this call created the row. It
   * is called only when a sample is returned; the return value is unchanged
   * for every existing caller. Every caller of this method is a user/agent
   * import, so a duplicate also refreshes the row's `imported_at` (D-011).
   */
  async importSingleFile(
    filePath: string,
    metadata?: Partial<Omit<CreateSampleParams, 'filename' | 'filePath' | 'md5Hash' | 'storageFilename'>>,
    onResolved?: (outcome: SampleImportOutcome) => void
  ): Promise<DbSample | null> {
    const service = getSampleLibraryService();

    try {
      // Verify file exists
      await fs.access(filePath);

      // Compute MD5 hash
      const md5Hash = await computeMD5(filePath);

      // Check for duplicate
      const existing = service.getSampleByMd5Hash(md5Hash);
      if (existing) {
        console.log('[SampleIngestionService] File already in library:', existing.id);
        // The user brought it in again: refresh its import time (D-011) so
        // "Recently imported" shows it. Best-effort — never fails the import.
        try {
          service.markReimported(existing.id);
        } catch (stampErr) {
          console.warn('[SampleIngestionService] Could not stamp re-import time:', stampErr);
        }
        onResolved?.({ duplicate: true });
        return existing;
      }

      // Detect BPM and duration using audio processor (MIR extraction) unless provided in metadata
      let bpm: number | undefined = metadata?.bpm;
      // Path tempo label beats MIR (see importFromDirectory); explicit
      // caller metadata beats both.
      // An S&S export states its own tempo, meter and length (sas-export-mark.ts); that beats the label and MIR.
      const sasTiming = (await readSasExportMark(filePath))?.timing;
      if (bpm === undefined) bpm = sasTiming?.bpm ?? parseLabeledBpm(filePath) ?? undefined;
      let durationSeconds: number | undefined = metadata?.durationSeconds;
      let durationBars: number | undefined = metadata?.durationBars ?? sasTiming?.bars;
      if (bpm === undefined || durationSeconds === undefined) {
        console.log(`[SampleIngestionService] Detecting BPM for: ${path.basename(filePath)}`);
        const analysis = await extractAudioFeatures(filePath);
        if (analysis.success && analysis.features) {
          if (bpm === undefined) {
            bpm = Math.round(analysis.features.bpm);
          }
          if (durationSeconds === undefined) {
            durationSeconds = analysis.features.durationSeconds;
          }
          // Calculate duration in bars (assuming 4/4 time signature)
          if (bpm && durationSeconds && durationBars === undefined) {
            durationBars = (durationSeconds * bpm) / 240;
          }
          console.log(`[SampleIngestionService] Detected BPM: ${bpm}, Duration: ${durationSeconds}s (${durationBars?.toFixed(2)} bars)`);
        } else {
          console.warn(`[SampleIngestionService] BPM detection failed for: ${path.basename(filePath)}`, analysis.error);
        }
      }

      const category = metadata?.category ?? guessCategoryFromPath(filePath) ?? 'other';

      // Create destination directory
      const destDir = getSamplesCategoryDirectory(category);
      await fs.mkdir(destDir, { recursive: true });

      // Generate GUID-based storage filename (preserves original name in DB)
      const originalFilename = path.basename(filePath);
      const ext = path.extname(originalFilename);
      const sampleId = uuidv4();
      const storageFilename = `${sampleId}${ext}`;
      const destPath = path.join(destDir, storageFilename);

      // Copy file using storage filename
      await fs.copyFile(filePath, destPath);

      // Get file size
      const fileSizeBytes = await getFileSize(destPath);

      // Create sample record (original filename for display, storage filename for disk)
      const params: CreateSampleParams = {
        filename: originalFilename,
        storageFilename,
        filePath: destPath,
        originalPath: filePath,
        fileSizeBytes,
        durationSeconds,
        durationBars,
        bpm: bpm ?? undefined,
        category,
        md5Hash,
        ...packOrigin(filePath),
        ...metadata,
      };

      const created = service.createSample(params);
      onResolved?.({ duplicate: false });
      return created;
    } catch (error) {
      console.error('[SampleIngestionService] Error importing file:', error);
      return null;
    }
  }

  /**
   * Sync library with filesystem (self-healing).
   *
   * - Prunes DB rows whose backing file is gone (orphaned rows).
   * - Detects disk files under `samples/` with no DB row (orphaned files);
   *   re-indexes them ONLY when `reindexOrphanFiles` is true.
   *
   * Automatic callers (startup, post-pack-install, post-import) pass
   * `reindexOrphanFiles: false` → prune-only: fast, and guaranteed never to
   * ingest non-user content. The manual `sample-library:sync` IPC passes
   * `true` for a full reconcile (including MIR extraction on new files).
   *
   * Stock sample-pack content is never treated as a user clip — packs live
   * under a separate root (`PackDownloadService.getPackParentDir()`), and we
   * also skip any un-relocated pack still sitting under `samples/<cat>/`.
   */
  async syncLibraryWithFilesystem(options: SyncOptions = {}): Promise<SyncResult> {
    const { reindexOrphanFiles = false } = options;
    const result: SyncResult = {
      success: true,
      missing: 0,
      orphaned: 0,
      reindexed: 0,
      errors: [],
    };

    console.log(
      `[SampleIngestionService] Starting library sync (reindexOrphanFiles=${reindexOrphanFiles})...`
    );

    // Safety guard: if the samples root is absent/unreadable, EVERY file_path
    // would falsely read as "missing" and we'd wipe the whole catalog. That's a
    // storage problem, not a catalog problem — refuse to prune. Bounds the blast
    // radius of the prune to "storage is actually present".
    const samplesDir = getSamplesDirectory();
    if (!fsSync.existsSync(samplesDir)) {
      console.warn(
        `[SampleIngestionService] Samples dir missing (${samplesDir}); skipping sync ` +
          `to avoid mass-deleting the catalog.`
      );
      result.success = false;
      return result;
    }

    const service = getSampleLibraryService();
    const allSamples = service.getAllSamples();

    // Track files we know about
    const knownFiles = new Set<string>();
    const knownHashes = new Set<string>();

    // Prune rows whose backing file is gone.
    for (const sample of allSamples) {
      knownHashes.add(sample.md5Hash);

      try {
        await fs.access(sample.filePath);
        knownFiles.add(sample.filePath);
      } catch {
        // File missing - delete the sample record
        console.log(`[SampleIngestionService] Missing file for sample: ${sample.id}`);
        try {
          service.deleteSample(sample.id);
          result.missing++;
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          result.errors.push({ id: sample.id, error: `Failed to delete: ${errorMessage}` });
        }
      }
    }

    // Scan samples dir for files with no DB row. Exclude stock-pack content:
    // packs install to a separate root now, but guard anyway against (a) the
    // window before relocateLegacyInstalls() runs and (b) a pack that failed to
    // relocate and still sits under samples/<category>/.
    const packParent = getSamplePacksDir();
    const packCategoryDirs = this.findPackCategoryDirs(samplesDir);
    const isPackContent = (filePath: string): boolean =>
      filePath.startsWith(packParent + path.sep) ||
      packCategoryDirs.some((dir) => filePath.startsWith(dir + path.sep));

    const filesOnDisk = await scanDirectory(samplesDir);
    for (const filePath of filesOnDisk) {
      if (knownFiles.has(filePath)) continue;
      if (isPackContent(filePath)) continue;

      // A disk file with no DB row.
      result.orphaned++;

      // Prune-only mode: detect (counted above) but do NOT ingest.
      if (!reindexOrphanFiles) continue;

      try {
        const md5Hash = await computeMD5(filePath);
        if (knownHashes.has(md5Hash)) continue; // dedupe — already in library

        // For orphaned files, the filename on disk IS the storage filename
        const storageFilename = path.basename(filePath);
        const category = guessCategoryFromPath(filePath) ?? 'other';
        const fileSizeBytes = await getFileSize(filePath);

        // Detect BPM using audio processor
        let bpm: number | undefined;
        const analysis = await extractAudioFeatures(filePath);
        if (analysis.success && analysis.features) {
          bpm = Math.round(analysis.features.bpm);
        }

        service.createSample({
          filename: storageFilename, // Use storage filename as display name for orphans
          storageFilename,
          filePath,
          fileSizeBytes,
          bpm,
          category,
          md5Hash,
        });

        result.reindexed++;
        knownHashes.add(md5Hash); // avoid re-ingesting a duplicate orphan this run
        console.log(`[SampleIngestionService] Re-indexed orphan file: ${storageFilename}`);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        result.errors.push({ id: filePath, error: errorMessage });
      }
    }

    console.log('[SampleIngestionService] Sync complete:', {
      missing: result.missing,
      orphaned: result.orphaned,
      reindexed: result.reindexed,
      errors: result.errors.length,
    });

    return result;
  }

  /**
   * Immediate-child dirs of `samplesDir` that contain a `_pack-version.json`
   * marker — i.e. an un-relocated stock pack. Files under these are pack
   * content, never user clips, and must not be ingested.
   */
  private findPackCategoryDirs(samplesDir: string): string[] {
    try {
      return fsSync
        .readdirSync(samplesDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(samplesDir, e.name))
        .filter((dir) => fsSync.existsSync(path.join(dir, '_pack-version.json')));
    } catch {
      return [];
    }
  }

  /**
   * Get library statistics
   */
  getLibraryStats(): {
    totalSamples: number;
    totalSizeBytes: number;
    byCategory: Record<string, number>;
    withBpm: number;
    withKey: number;
  } {
    const service = getSampleLibraryService();
    const samples = service.getAllSamples();

    const stats = {
      totalSamples: samples.length,
      totalSizeBytes: 0,
      byCategory: {} as Record<string, number>,
      withBpm: 0,
      withKey: 0,
    };

    for (const sample of samples) {
      if (sample.fileSizeBytes) {
        stats.totalSizeBytes += sample.fileSizeBytes;
      }

      const cat = sample.category ?? 'uncategorized';
      stats.byCategory[cat] = (stats.byCategory[cat] || 0) + 1;

      if (sample.bpm !== null) {
        stats.withBpm++;
      }

      if (sample.keyTonic !== null) {
        stats.withKey++;
      }
    }

    return stats;
  }
}

// Singleton instance
let sampleIngestionService: SampleIngestionService | null = null;

/**
 * Get the singleton SampleIngestionService instance
 */
export function getSampleIngestionService(): SampleIngestionService {
  if (!sampleIngestionService) {
    sampleIngestionService = new SampleIngestionService();
  }
  return sampleIngestionService;
}

/**
 * Reset the singleton (for testing)
 */
export function resetSampleIngestionService(): void {
  sampleIngestionService = null;
}

export default SampleIngestionService;
