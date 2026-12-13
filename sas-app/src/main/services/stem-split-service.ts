/**
 * Stem Split Service
 *
 * Handles audio stem splitting by spawning the sas-stem-splitter binary
 * (Demucs-based). Takes an input audio file and produces separate stem files
 * for vocals, drums, bass, and other.
 */

import { DISK_SPACE_CODE, diskSpaceMessage, isDiskFullText } from '../../shared/disk-space-message';
import { spawn } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { StemSplitterInstallerService } from './stem-splitter-installer';
import { stemSplitterCpuProblemOnce } from './stem-splitter-cpu';
import { splitterPlan, type SplitterPlan } from './stem-splitter-model';

/**
 * #267: the split is stopped when the splitter reports no progress for this long, not after a fixed total time. It
 * reports one step per percent of its 25-85 % separating band, so a slow computer still reports well inside this.
 */
export const STALL_MS = 600_000;
/** #267: the absolute ceiling, against a runaway that keeps reporting (generous: a song can take an hour on Linux). */
export const CEILING_MS = 4 * 60 * 60 * 1000;
/** #267: the expected-time notice is computed once this many separating percent steps have been timed. */
const ETA_AFTER_STEPS = 2;

/** Recognized stem types from Demucs htdemucs model */
export type StemType = 'vocals' | 'drums' | 'bass' | 'other';

/** Information about a single separated stem file */
export interface StemFileInfo {
  stemType: StemType;
  filePath: string; // absolute path to output WAV
}

/** Result of a stem split operation */
export interface StemSplitResult {
  success: boolean;
  stems: StemFileInfo[];
  error?: string;
  /** D-872: the split was refused because this computer does not meet a requirement (`error` says which and why). */
  requirement?: 'cpu' | 'memory';
  /** #579: a stable code when the failure is a known requirement (`DISK_SPACE`: not enough free disk space). */
  errorCode?: string;
}

/**
 * #579 (D-872): the free space a split needs in the temp folder before it starts: four stems written at up to 32-bit
 * float and the device rate are at most ~8x a 16-bit 44.1 kHz input, with a floor for short inputs (a compressed input
 * decodes larger still, so the floor is generous).
 */
export const STEM_SPLIT_MIN_FREE_BYTES = 1024 ** 3;
export const STEM_SPLIT_BYTES_PER_INPUT_BYTE = 12;

/** The free space needed to split a file of `inputBytes`. */
export function stemSplitNeedBytes(inputBytes: number): number {
  return Math.max(STEM_SPLIT_MIN_FREE_BYTES, inputBytes * STEM_SPLIT_BYTES_PER_INPUT_BYTE);
}

/** Free bytes on the volume holding `dir` (statfs), or null when unknown (the split then runs: no false refusal). */
async function statfsFreeBytes(dir: string): Promise<number | null> {
  try {
    const st = await fs.statfs(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}
let freeBytesAt: (dir: string) => Promise<number | null> = statfsFreeBytes;

/** Test seam: the free-space read (null restores statfs). */
export function _setStemSplitFreeBytesForTests(fn: ((dir: string) => Promise<number | null>) | null): void {
  freeBytesAt = fn ?? statfsFreeBytes;
}

/** #579: the refusal when the temp folder's disk cannot hold the stems, or null. */
async function stemSplitDiskProblem(inputAudioPath: string): Promise<StemSplitResult | null> {
  let inputBytes: number;
  try {
    inputBytes = (await fs.stat(inputAudioPath)).size;
  } catch {
    return null; // the missing-input check below answers
  }
  const need = stemSplitNeedBytes(inputBytes);
  const free = await freeBytesAt(os.tmpdir());
  if (free === null || free >= need) return null;
  return { success: false, stems: [], errorCode: DISK_SPACE_CODE, error: diskSpaceMessage('split this audio into stems', need, free) };
}

/** JSON result from the stem splitter binary (stdout) */
interface StemSplitResponse {
  type: 'stem-split';
  success: boolean;
  stems: Record<string, string>;
  model: string;
  stem_names: string[];
}

/** JSON error from the stem splitter binary (stderr) */
interface StemSplitErrorResponse {
  type: 'error';
  code: string;
  message: string;
  severity: string;
}

/** Progress callback for stem splitting */
export type StemSplitProgressCallback = (stage: string, percent: number) => void;

/** Type guard for stem split response */
function isStemSplitResponse(obj: unknown): obj is StemSplitResponse {
  if (typeof obj !== 'object' || obj === null) return false;
  const r = obj as Record<string, unknown>;
  return (
    r.type === 'stem-split' &&
    typeof r.success === 'boolean' &&
    typeof r.stems === 'object' &&
    r.stems !== null
  );
}

/** Type guard for error response */
function isErrorResponse(obj: unknown): obj is StemSplitErrorResponse {
  if (typeof obj !== 'object' || obj === null) return false;
  const r = obj as Record<string, unknown>;
  return r.type === 'error' && typeof r.message === 'string';
}

/** Validate that a stem name is a recognized StemType */
function isValidStemType(name: string): name is StemType {
  return ['vocals', 'drums', 'bass', 'other'].includes(name);
}

/**
 * Split an audio file into stems using the sas-stem-splitter binary.
 *
 * @param inputAudioPath - Absolute path to the input audio file
 * @param onProgress - Optional callback for progress updates
 * @param timeoutMs - The absolute ceiling in milliseconds (default {@link CEILING_MS}). #267: the split is stopped
 *   earlier only when it stalls ({@link STALL_MS} without progress); a flat 15 min killed working splits on Linux,
 *   where the then-bundled htdemucs_ft (4 sequential fine-tuned models) took far longer than on Apple silicon.
 * @returns StemSplitResult with paths to stem files
 */
export async function splitStems(
  inputAudioPath: string,
  onProgress?: StemSplitProgressCallback,
  timeoutMs: number = CEILING_MS
): Promise<StemSplitResult> {
  // Check if stem splitter is available
  if (!StemSplitterInstallerService.isAvailable()) {
    return {
      success: false,
      stems: [],
      error: 'Stem splitter binary not installed. Stem splitting is not available.',
    };
  }

  const diskProblem = await stemSplitDiskProblem(inputAudioPath);
  if (diskProblem) return diskProblem;

  // Verify input file exists
  try {
    await fs.access(inputAudioPath);
  } catch {
    return {
      success: false,
      stems: [],
      error: `Input audio file not found: ${inputAudioPath}`,
    };
  }

  // #267: refuse clearly on a processor the splitter cannot run on (Linux x86-64 needs x86-64-v3).
  const cpuProblem = await stemSplitterCpuProblemOnce();
  if (cpuProblem) {
    return { success: false, stems: [], error: cpuProblem, requirement: 'cpu' };
  }

  // D-871/D-884/D-872: the model and threads for this machine; not even one thread's memory is a clear refusal.
  const plan = splitterPlan();
  if (plan.problem) {
    return { success: false, stems: [], error: plan.problem, requirement: 'memory' };
  }

  const binaryPath = StemSplitterInstallerService.getBinaryPath();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-stems-'));

  // Write the stems at the host device rate so they match the system and don't
  // need a second resample on import (the engine plays loops 1:1 against the
  // device clock, with no resampling). Demucs always runs at 44.1 kHz
  // internally; this only affects the written files. The clip-add chokepoint
  // (`EngineClient.addAudioClip`) backstops this if the rate is ever off.
  //
  // Use the SYNC cached accessor (not the async RPC): by the time the user
  // splits stems the engine rate has been fetched at least once, so the cache
  // is warm. This avoids an engine round-trip (and its socket handle) on every
  // split; a cold cache returns the 48 kHz fallback and the chokepoint corrects
  // any mismatch on import.
  let outputSampleRate = 0;
  try {
    const { getCachedEngineSampleRate } = await import('./engine-sample-rate');
    outputSampleRate = getCachedEngineSampleRate();
  } catch (err) {
    console.warn(
      '[StemSplitService] Could not resolve device sample rate; stems will use the model default rate',
      err
    );
  }

  try {
    console.log(
      `[StemSplitService] Splitting ${inputAudioPath} into stems (output rate: ${outputSampleRate || 'default'})`
    );

    const result = await runStemSplit(
      binaryPath,
      inputAudioPath,
      tempDir,
      onProgress,
      timeoutMs,
      outputSampleRate,
      plan
    );

    if (!result.success || !result.response) {
      await cleanupTempDir(tempDir);
      // #579: the disk filled while the splitter wrote (its own words would name no remedy)
      if (isDiskFullText(result.error)) {
        console.warn(`[StemSplitService] the disk filled during the split: ${String(result.error)}`);
        return { success: false, stems: [], errorCode: DISK_SPACE_CODE, error: diskSpaceMessage('split this audio into stems') };
      }
      return {
        success: false,
        stems: [],
        error: result.error || 'Stem splitting failed',
      };
    }

    // Convert response stems to StemFileInfo array
    const stems: StemFileInfo[] = [];
    for (const [stemName, stemPath] of Object.entries(result.response.stems)) {
      if (isValidStemType(stemName)) {
        stems.push({
          stemType: stemName,
          filePath: stemPath,
        });
      } else {
        console.warn(`[StemSplitService] Ignoring unknown stem type: ${stemName}`);
      }
    }

    console.log(`[StemSplitService] Successfully split into ${stems.length} stems`);

    // NOTE: We do NOT clean up the temp dir here because the stem files
    // are still in it. The caller is responsible for moving the files
    // and cleaning up via cleanupStemTempDir().
    return { success: true, stems };
  } catch (error) {
    await cleanupTempDir(tempDir);
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[StemSplitService] Error:', errorMessage);
    return { success: false, stems: [], error: errorMessage };
  }
}

/**
 * Clean up a temporary directory used for stem splitting.
 * Call this after you've moved or copied the stem files out.
 */
export async function cleanupStemTempDir(tempDir: string): Promise<void> {
  await cleanupTempDir(tempDir);
}

/**
 * Spawn the stem splitter binary.
 */
async function runStemSplit(
  binaryPath: string,
  inputPath: string,
  outputDir: string,
  onProgress: StemSplitProgressCallback | undefined,
  timeoutMs: number,
  outputSampleRate: number = 0,
  plan: SplitterPlan
): Promise<{
  success: boolean;
  response?: StemSplitResponse;
  error?: string;
}> {
  // D-871/D-884: htdemucs across the (macOS: performance) cores, capped by memory, on every platform (stem-splitter-model).
  const modelName = plan.model;
  const modelPath = await StemSplitterInstallerService.getModelPath(modelName);

  return new Promise((resolve) => {
    const splitArgs = [
      'split',
      '--input', inputPath,
      '--output-dir', outputDir,
      '--model', modelName,
      '--model-path', modelPath,
      ...plan.threadArgs,
    ];
    console.log(`[StemSplitService] model ${modelName}, ${plan.threads} thread(s)`);
    // Only pass the flag to binaries that support it (rate > 0). Older staged
    // binaries reject unknown flags; 0 keeps the model-default rate.
    if (outputSampleRate > 0) {
      splitArgs.push('--output-sample-rate', String(outputSampleRate));
    }

    const proc = spawn(binaryPath, splitArgs);

    let stdout = '';
    let stderr = '';

    // #267: a watchdog instead of a flat timeout. Any progress line re-arms the stall timer; the ceiling is absolute.
    let stopped: string | null = null;
    let lastProgress: { stage: string; percent: number } = { stage: 'starting', percent: 0 };
    const stop = (why: string): void => {
      if (stopped !== null) return;
      stopped = why;
      proc.kill('SIGTERM');
      const hard = setTimeout(() => proc.kill('SIGKILL'), 5000);
      hard.unref?.();
    };
    let stall = setTimeout(() => stop('stall'), STALL_MS);
    const ceiling = setTimeout(() => stop('ceiling'), timeoutMs);
    const clearTimers = (): void => {
      clearTimeout(stall);
      clearTimeout(ceiling);
    };
    // #267 (iv): once a few separating steps are timed, tell the user how long is left on this computer.
    let separatingFrom: { at: number; percent: number } | null = null;
    let etaShown = false;
    const onStep = (stage: string, percent: number): void => {
      clearTimeout(stall);
      stall = setTimeout(() => stop('stall'), STALL_MS);
      lastProgress = { stage, percent };
      if (stage !== 'separating' || etaShown) return;
      if (separatingFrom === null) {
        separatingFrom = { at: Date.now(), percent };
        return;
      }
      const steps = percent - separatingFrom.percent;
      if (steps < ETA_AFTER_STEPS) return;
      etaShown = true;
      const msPerStep = (Date.now() - separatingFrom.at) / steps;
      const minutes = Math.max(1, Math.round((msPerStep * Math.max(0, 85 - percent)) / 60_000));
      void notifyEta(minutes, plan);
    };

    proc.stdout.on('data', (data: Buffer) => {
      const chunk = data.toString();
      stdout += chunk;

      // Parse progress events from line-delimited JSON
      const lines = chunk.split('\n').filter((l: string) => l.trim());
      for (const line of lines) {
        try {
          const parsed: unknown = JSON.parse(line);
          if (
            typeof parsed === 'object' &&
            parsed !== null &&
            (parsed as Record<string, unknown>).type === 'progress' &&
            onProgress
          ) {
            const p = parsed as Record<string, unknown>;
            onProgress(
              String(p.stage ?? 'processing'),
              Number(p.percent ?? 0)
            );
          }
          if (
            typeof parsed === 'object' &&
            parsed !== null &&
            (parsed as Record<string, unknown>).type === 'progress'
          ) {
            const p = parsed as Record<string, unknown>;
            onStep(String(p.stage ?? 'processing'), Number(p.percent ?? 0));
          }
        } catch {
          // Not JSON, ignore
        }
      }
    });

    proc.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    proc.on('close', (code: number | null) => {
      clearTimers();
      if (stopped !== null) {
        const where = `${lastProgress.stage} at ${lastProgress.percent}%`;
        resolve({
          success: false,
          error:
            stopped === 'stall'
              ? `Stem splitting stopped: no progress for ${Math.round(STALL_MS / 60_000)} minutes (${where}).`
              : `Stem splitting stopped after ${Math.round(timeoutMs / 60_000)} minutes (${where}).`,
        });
        return;
      }
      if (code === 0) {
        try {
          // Find the stem-split result line (last JSON line in stdout)
          const lines = stdout.trim().split('\n');
          let resultLine: string | null = null;
          for (let i = lines.length - 1; i >= 0; i--) {
            const trimmed = lines[i].trim();
            if (trimmed) {
              resultLine = trimmed;
              break;
            }
          }

          if (!resultLine) {
            resolve({ success: false, error: 'No output from stem splitter' });
            return;
          }

          const result: unknown = JSON.parse(resultLine);

          if (isStemSplitResponse(result)) {
            resolve({ success: true, response: result });
          } else {
            resolve({
              success: false,
              error: 'Unexpected response format from stem splitter',
            });
          }
        } catch (parseError) {
          const msg = parseError instanceof Error ? parseError.message : String(parseError);
          resolve({ success: false, error: `Failed to parse response: ${msg}` });
        }
      } else {
        let errorMessage = `Stem splitter exited with code ${code}`;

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
      clearTimers();
      resolve({
        success: false,
        error: `Failed to execute stem splitter: ${err.message}`,
      });
    });
  });
}

/** #267 (iv): the one expected-time notice of a split (a toast; never fails the split). */
async function notifyEta(minutes: number, plan: SplitterPlan): Promise<void> {
  try {
    const { toast } = await import('../toast-helper');
    // D-872: when memory cut the threads, say so and how to make the next split faster.
    const why = plan.memoryLimited
      ? ` Using ${plan.threads} of ${plan.cores} processor cores because free memory is short; closing other apps makes the next split faster.`
      : '';
    toast.info(
      'Splitting stems',
      `About ${minutes} minute${minutes === 1 ? '' : 's'} left on this computer. You can keep working meanwhile.${why}`,
      15_000
    );
  } catch {
    // No window (headless, tests): the split goes on.
  }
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
