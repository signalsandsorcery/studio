/**
 * Time Stretch Service
 *
 * Handles on-demand time-stretching of samples to match a target BPM.
 * Uses the sas-audio-tool binary (Signalsmith Stretch) for stretching,
 * then ingests the result as a proper library sample for reuse.
 */

import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { v4 as uuidv4 } from 'uuid';
import { AudioToolInstallerService } from './audio-tool-installer';
import {
  getSampleLibraryService,
  type CreateSampleParams,
} from './sample-library-service';
import { getSamplesCategoryDirectory, computeMD5 } from './sample-ingestion-service';
import type { DbSample } from '../../shared/types/sample-library.types';
import { assertLibraryIngestAllowed, currentFitScratch, fitLibraryReadsAllowed, keepInScratch } from './sample-fit-scratch';
import { isCoreProjectOpen } from './core-project-state';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/**
 * JSON response from the audio processor --time-stretch mode
 */
interface TimeStretchResponse {
  type: 'time-stretch';
  success: boolean;
  output: string;
  source_bpm: number;
  target_bpm: number;
  rate: number;
  duration_seconds: number;
}

/**
 * JSON error response from the audio processor
 */
interface ErrorResponse {
  type: 'error';
  code: string;
  message: string;
  severity: string;
}

/**
 * Result of a time-stretch-and-ingest operation
 */
export interface TimeStretchResult {
  success: boolean;
  sample?: DbSample;
  error?: string;
}

/**
 * Type guard for time stretch response
 */
function isTimeStretchResponse(obj: unknown): obj is TimeStretchResponse {
  if (typeof obj !== 'object' || obj === null) {
    return false;
  }
  const response = obj as Record<string, unknown>;
  return (
    response.type === 'time-stretch' &&
    typeof response.success === 'boolean' &&
    typeof response.output === 'string' &&
    typeof response.source_bpm === 'number' &&
    typeof response.target_bpm === 'number' &&
    typeof response.rate === 'number' &&
    typeof response.duration_seconds === 'number'
  );
}

/**
 * Type guard for error response
 */
function isErrorResponse(obj: unknown): obj is ErrorResponse {
  if (typeof obj !== 'object' || obj === null) {
    return false;
  }
  const response = obj as Record<string, unknown>;
  return response.type === 'error' && typeof response.message === 'string';
}

/**
 * Build the expected filename for a stretched sample.
 * Used for dedup: if a sample with this filename + target BPM exists, skip re-stretching.
 *
 * `_v2_` token: the stretch is now content-length-driven, so the produced bytes
 * depend on the EFFECTIVE source tempo, not just the target BPM. When a source
 * override is supplied the effective tempo is baked into the key (`_src<bpm*100>`)
 * so dedup never serves bytes stretched at the wrong ratio; the bare `_v2_` also
 * abandons all pre-change `_stretched_<bpm>bpm` caches.
 */
function buildStretchedFilename(
  originalFilename: string,
  targetBpm: number,
  sourceBpmOverride?: number,
): string {
  const ext = path.extname(originalFilename);
  const baseName = path.basename(originalFilename, ext);
  const srcToken = sourceBpmOverride != null ? `_src${Math.round(sourceBpmOverride * 100)}` : '';
  return `${baseName}_stretched_v2_${targetBpm}bpm${srcToken}${ext}`;
}

/**
 * Look up an existing stretched sample by filename and BPM.
 * Returns the DbSample if found, null otherwise.
 */
function findExistingStretchedSample(
  _stretchedFilename: string,
  _targetBpm: number
): DbSample | null {
  // S-871 P3a: a stretch of a project import never reads the library's cache of earlier stretches.
  if (!fitLibraryReadsAllowed()) return null;
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('time-stretch-service: the music DB rows');
}

/** Options for a time-stretch-and-ingest run. */
export interface TimeStretchOptions {
  /**
   * Override the source BPM fed to the stretcher. The content-length fit passes
   * an effective source tempo here so the stretched content lands on the bar
   * grid even when the stored (MIR, integer-rounded) BPM is wrong.
   */
  sourceBpmOverride?: number;
  /** Skip the filename cache lookup and recompute (md5 dedup still applies). */
  forceRecompute?: boolean;
  /** Subprocess timeout (ms). Default 60000. */
  timeoutMs?: number;
}

/**
 * Time-stretch a sample and ingest the result as a new library sample.
 *
 * 1. Check if already stretched (dedup by filename + BPM) unless `forceRecompute`
 * 2. Spawn audio processor to stretch (at `sourceBpmOverride ?? sample.bpm`)
 * 3. Ingest result into sample library
 * 4. Return the new DbSample
 */
export async function timeStretchAndIngest(
  originalSample: DbSample,
  targetBpm: number,
  options: TimeStretchOptions = {}
): Promise<TimeStretchResult> {
  const timeoutMs = options.timeoutMs ?? 60000;
  // Effective source tempo handed to the stretcher: an explicit override
  // (content-length fit) or the sample's stored BPM.
  const sourceBpm = options.sourceBpmOverride ?? originalSample.bpm;

  if (sourceBpm == null) {
    return {
      success: false,
      error: 'Original sample has no BPM - cannot time-stretch',
    };
  }

  // Nothing to do when the (effective) source already equals the target.
  if (Math.abs(sourceBpm - targetBpm) < 1e-6) {
    return {
      success: true,
      sample: originalSample,
    };
  }

  // Check for existing stretched sample (dedup) unless forced.
  const stretchedFilename = buildStretchedFilename(
    originalSample.filename,
    targetBpm,
    options.sourceBpmOverride
  );
  if (!options.forceRecompute) {
    const existing = findExistingStretchedSample(stretchedFilename, targetBpm);
    if (existing) {
      console.log(
        `[TimeStretchService] Found existing stretched sample: ${existing.id} (${stretchedFilename})`
      );
      return { success: true, sample: existing };
    }
  }

  // Spawn the audio processor to time-stretch
  const binaryPath = AudioToolInstallerService.getBinaryPath();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-stretch-'));
  const tempOutputPath = path.join(tempDir, `stretched_${uuidv4()}.wav`);

  try {
    console.log(
      `[TimeStretchService] Stretching ${originalSample.filename}: ${sourceBpm} -> ${targetBpm} BPM`
    );

    const stretchResult = await runTimeStretch(
      binaryPath,
      originalSample.filePath,
      tempOutputPath,
      sourceBpm,
      targetBpm,
      timeoutMs
    );

    if (!stretchResult.success || !stretchResult.response) {
      return {
        success: false,
        error: stretchResult.error || 'Time stretch failed',
      };
    }

    // Ingest the stretched file into the sample library
    const response = stretchResult.response;
    const md5Hash = await computeMD5(tempOutputPath);

    // Check if this exact file already exists by hash
    // S-871 P3a: a stretch of a project import reads no library row (not even one with the same bytes).
    const existingByHash = fitLibraryReadsAllowed() ? getSampleLibraryService().getSampleByMd5Hash(md5Hash) : null;
    if (existingByHash) {
      console.log(
        `[TimeStretchService] Stretched file matches existing sample by hash: ${existingByHash.id}`
      );
      // Clean up temp file
      await cleanupTempDir(tempDir);
      return { success: true, sample: existingByHash };
    }

    // S-577 AMEND (D-452): for a project of the new engine the stretch stays in the caller's scratch directory,
    // never a library row or a file in <userData>/samples (sample-fit-scratch.ts).
    const scratch = currentFitScratch();
    // Defense in depth: on a core project only a scratch scope may get here (never the library below).
    assertLibraryIngestAllowed(isCoreProjectOpen(), `the stretched copy of ${originalSample.filename}`);
    if (scratch) {
      const durationSecondsScratch = response.duration_seconds;
      const kept = await keepInScratch(scratch, tempOutputPath, {
        filename: stretchedFilename,
        filePath: tempOutputPath,
        originalPath: originalSample.filePath,
        durationSeconds: durationSecondsScratch,
        durationBars: (durationSecondsScratch * targetBpm) / 240,
        bpm: targetBpm,
        keyTonic: originalSample.keyTonic ?? undefined,
        keyMode: originalSample.keyMode ?? undefined,
        category: originalSample.category ?? 'other',
        md5Hash,
      });
      await cleanupTempDir(tempDir);
      return { success: true, sample: kept };
    }

    // Copy to library storage
    const category = originalSample.category ?? 'other';
    const destDir = getSamplesCategoryDirectory(category);
    await fs.mkdir(destDir, { recursive: true });

    const storageId = uuidv4();
    const storageFilename = `${storageId}.wav`;
    const destPath = path.join(destDir, storageFilename);
    await fs.copyFile(tempOutputPath, destPath);

    // Calculate duration in bars
    const durationSeconds = response.duration_seconds;
    const durationBars = (durationSeconds * targetBpm) / 240; // 4 beats * 60 seconds

    // Get file size
    const stats = await fs.stat(destPath);

    // Create sample record
    const params: CreateSampleParams = {
      filename: stretchedFilename,
      storageFilename,
      filePath: destPath,
      originalPath: originalSample.filePath,
      fileSizeBytes: stats.size,
      durationSeconds,
      durationBars,
      bpm: targetBpm,
      keyTonic: originalSample.keyTonic ?? undefined,
      keyMode: originalSample.keyMode ?? undefined,
      category,
      md5Hash,
    };

    const newSample = getSampleLibraryService().createSample(params);
    console.log(
      `[TimeStretchService] Ingested stretched sample: ${newSample.id} (${stretchedFilename})`
    );

    // Clean up temp directory
    await cleanupTempDir(tempDir);

    return { success: true, sample: newSample };
  } catch (error) {
    await cleanupTempDir(tempDir);
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[TimeStretchService] Error:', errorMessage);
    return { success: false, error: errorMessage };
  }
}

/**
 * Spawn the audio processor binary in --time-stretch mode: writes `inputPath` to `outputPath` at another tempo and the
 * same pitch.
 */
export function runTimeStretch(
  binaryPath: string,
  inputPath: string,
  outputPath: string,
  sourceBpm: number,
  targetBpm: number,
  timeoutMs: number
): Promise<{
  success: boolean;
  response?: TimeStretchResponse;
  error?: string;
}> {
  return new Promise((resolve) => {
    // Strip env vars that break PyInstaller NumPy bundles
    const cleanEnv = { ...process.env };
    delete cleanEnv.PYTHONPATH;
    delete cleanEnv.PYTHONHOME;
    delete cleanEnv.PYTHONDONTWRITEBYTECODE;

    const proc = spawn(
      binaryPath,
      [
        'time-stretch',
        '--input',
        inputPath,
        '--output',
        outputPath,
        '--source-bpm',
        String(sourceBpm),
        '--target-bpm',
        String(targetBpm),
      ],
      { timeout: timeoutMs, env: cleanEnv }
    );

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });

    proc.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    proc.on('close', (code: number | null) => {
      if (code !== 0) {
        console.error(`[TimeStretchService] Binary exited with code ${code}`);
        console.error(`[TimeStretchService] STDERR: ${stderr}`);
        console.error(`[TimeStretchService] STDOUT: ${stdout}`);
        console.error(`[TimeStretchService] Binary path: ${binaryPath}`);
        console.error(`[TimeStretchService] Input: ${inputPath}`);
      }
      if (code === 0) {
        try {
          const lines = stdout.trim().split('\n');
          const lastLine = lines[lines.length - 1];
          const result: unknown = JSON.parse(lastLine);

          if (isTimeStretchResponse(result)) {
            resolve({ success: true, response: result });
          } else {
            resolve({
              success: false,
              error: 'Unexpected response format from audio processor',
            });
          }
        } catch (parseError) {
          const errorMessage =
            parseError instanceof Error ? parseError.message : String(parseError);
          resolve({
            success: false,
            error: `Failed to parse response: ${errorMessage}`,
          });
        }
      } else {
        let errorMessage = `Audio processor exited with code ${code}`;

        if (stderr) {
          try {
            const lines = stderr.trim().split('\n');
            const lastLine = lines[lines.length - 1];
            const errorResult: unknown = JSON.parse(lastLine);

            if (isErrorResponse(errorResult)) {
              errorMessage = errorResult.message;
            }
          } catch {
            errorMessage = stderr.trim() || errorMessage;
          }
        }

        resolve({ success: false, error: errorMessage });
      }
    });

    proc.on('error', (err: Error) => {
      resolve({
        success: false,
        error: `Failed to execute audio processor: ${err.message}`,
      });
    });
  });
}

/**
 * Clean up a temporary directory, ignoring errors.
 */
async function cleanupTempDir(tempDir: string): Promise<void> {
  try {
    await fs.rm(tempDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
}
