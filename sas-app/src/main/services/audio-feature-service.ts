/**
 * Audio Feature Service
 *
 * TypeScript wrappers for the bundled `sas-audio-tool` subcommands that
 * extract audio features. Three layers in the C++ binary today:
 *   - `analyze` → BPM + duration + sample rate + channels (this file's
 *     {@link extractAudioFeatures}).
 *   - `detect-key` → Krumhansl-Schmuckler key + mode + confidence
 *     ({@link detectKey}).
 *   - `loudness` → BS.1770 integrated LUFS + sample peak via libebur128
 *     ({@link measureLoudness}).
 *   - `rhythm` → rf rhythm features of a frozen stem on a known grid, for
 *     the arranger push (S-010, {@link analyzeRhythm}); feature-detected, so
 *     a binary without the subcommand just yields no features.
 *
 * Each is a separate subprocess so the agent can opt into the deeper
 * analyses on demand (default `sas_analyze_audio` returns the cheap
 * BPM-only result; pass `analyses=['bpm','key','loudness']` to fan out).
 *
 * Why not bundle into a single C++ subcommand: keeping subcommands
 * orthogonal makes each one independently testable and lets the agent
 * pay only for what it asks for. Three spawns at ~50-100ms each is
 * comparable to one combined call once you account for parsing overhead.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import { AudioToolInstallerService } from './audio-tool-installer';
import {
  RHYTHM_FEATURE_KEYS,
  isRhythmFeatures,
  type RhythmFeatures,
} from '@signalsandsorcery/arranger-contract';

/**
 * Extracted audio features from analysis
 */
export interface AudioFeatures {
  bpm: number;
  durationSeconds: number;
  sampleRate: number;
  channels: number;
}

/**
 * Result of audio feature extraction
 */
export interface AudioFeatureResult {
  success: boolean;
  features?: AudioFeatures;
  error?: string;
}

/**
 * JSON response from the audio processor --analyze mode
 */
interface AnalysisResponse {
  type: 'analyze';
  success: boolean;
  bpm: number;
  duration_seconds: number;
  sample_rate: number;
  channels: number;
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
 * Type guard for analysis response
 */
function isAnalysisResponse(obj: unknown): obj is AnalysisResponse {
  if (typeof obj !== 'object' || obj === null) {
    return false;
  }
  const response = obj as Record<string, unknown>;
  return (
    response.type === 'analyze' &&
    typeof response.success === 'boolean' &&
    typeof response.bpm === 'number' &&
    typeof response.duration_seconds === 'number' &&
    typeof response.sample_rate === 'number' &&
    typeof response.channels === 'number'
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
 * Extract audio features from a file using the audio processor.
 *
 * @param inputPath - Path to the audio file to analyze
 * @param timeoutMs - Timeout in milliseconds (default: 30000)
 * @returns Promise resolving to the extraction result
 */
export async function extractAudioFeatures(
  inputPath: string,
  timeoutMs: number = 60000
): Promise<AudioFeatureResult> {
  return new Promise((resolve) => {
    const binaryPath = AudioToolInstallerService.getBinaryPath();

    // Check if binary exists
    if (!fs.existsSync(binaryPath)) {
      resolve({
        success: false,
        error: 'Audio processor binary not found. Please ensure it is installed.',
      });
      return;
    }

    // Check if input file exists
    if (!fs.existsSync(inputPath)) {
      resolve({
        success: false,
        error: `Input file not found: ${inputPath}`,
      });
      return;
    }

    console.log(`[AudioFeatureService] Analyzing: ${inputPath}`);

    // Strip env vars that break PyInstaller NumPy bundles
    const cleanEnv = { ...process.env };
    delete cleanEnv.PYTHONPATH;
    delete cleanEnv.PYTHONHOME;
    delete cleanEnv.PYTHONDONTWRITEBYTECODE;

    const proc = spawn(binaryPath, ['analyze', '--input', inputPath], {
      timeout: timeoutMs,
      env: cleanEnv,
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
    });

    proc.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        try {
          // Parse JSON output (may contain multiple lines for streaming output)
          const lines = stdout.trim().split('\n');
          const lastLine = lines[lines.length - 1];
          const result: unknown = JSON.parse(lastLine);

          if (isAnalysisResponse(result)) {
            console.log(`[AudioFeatureService] Detected BPM: ${result.bpm}`);
            resolve({
              success: true,
              features: {
                bpm: result.bpm,
                durationSeconds: result.duration_seconds,
                sampleRate: result.sample_rate,
                channels: result.channels,
              },
            });
          } else {
            resolve({
              success: false,
              error: 'Unexpected response format from audio processor',
            });
          }
        } catch (parseError) {
          const errorMessage = parseError instanceof Error ? parseError.message : String(parseError);
          console.error(`[AudioFeatureService] Failed to parse response: ${errorMessage}`);
          resolve({
            success: false,
            error: `Failed to parse audio processor response: ${errorMessage}`,
          });
        }
      } else {
        // Try to parse error from stderr
        let errorMessage: string;

        if (code === null && signal) {
          // Process was killed by a signal (e.g. SIGTERM from timeout, SIGKILL from OOM)
          errorMessage = `Audio processor killed by signal ${signal}`;
        } else {
          errorMessage = `Audio processor exited with code ${code}`;
        }

        if (stderr) {
          try {
            const lines = stderr.trim().split('\n');
            const lastLine = lines[lines.length - 1];
            const errorResult: unknown = JSON.parse(lastLine);

            if (isErrorResponse(errorResult)) {
              errorMessage = errorResult.message;
            }
          } catch {
            // Not JSON, use stderr as-is
            errorMessage = stderr.trim() || errorMessage;
          }
        }

        console.error(`[AudioFeatureService] Analysis failed: ${errorMessage}`);
        resolve({
          success: false,
          error: errorMessage,
        });
      }
    });

    proc.on('error', (err) => {
      console.error(`[AudioFeatureService] Process error: ${err.message}`);
      resolve({
        success: false,
        error: `Failed to execute audio processor: ${err.message}`,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// detect-key — Krumhansl-Schmuckler key/mode estimation
// ---------------------------------------------------------------------------

export interface KeyEstimate {
  /** Tonic, e.g. "C", "F#". */
  key: string;
  /** "major" | "minor". */
  mode: string;
  /** Combined label for display, e.g. "F# minor". */
  keyLabel: string;
  /**
   * Pearson correlation against the best-matching template, in [-1, 1].
   * Higher = more confident; negative = bad match. Treat values < ~0.4
   * as "unknown" rather than acting on them.
   */
  confidence: number;
}

export interface KeyEstimateResult {
  success: boolean;
  estimate?: KeyEstimate;
  error?: string;
}

/**
 * Run the C++ `detect-key` subcommand and parse its JSON output.
 *
 * Mirrors {@link extractAudioFeatures}'s control flow exactly so all
 * three feature wrappers share the same error envelope and env-var
 * sanitization. If you tweak the spawn behavior of one, mirror in both.
 */
export async function detectKey(
  inputPath: string,
  timeoutMs: number = 60000
): Promise<KeyEstimateResult> {
  return runJsonSubcommand<KeyEstimateResult>(inputPath, 'detect-key', timeoutMs, (parsed) => {
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>).type === 'detect-key'
    ) {
      const obj = parsed as Record<string, unknown>;
      return {
        success: true,
        estimate: {
          key: String(obj.key),
          mode: String(obj.mode),
          keyLabel: String(obj.key_label),
          confidence: Number(obj.confidence),
        },
      };
    }
    return null;
  });
}

// ---------------------------------------------------------------------------
// loudness — BS.1770 integrated LUFS + sample peak
// ---------------------------------------------------------------------------

export interface LoudnessMeasurement {
  /**
   * Integrated LUFS (gated). Standard reference values: streaming
   * platforms target -14 LUFS, broadcast -23 LUFS. May be -Infinity
   * for silent input — caller decides how to surface that.
   */
  lufs: number;
  /** Sample peak in dBFS (highest absolute sample, log scale). */
  peakDb: number;
  /** Sample peak in linear amplitude (0-1 typical, can exceed 1.0 for clipped audio). */
  peakLinear: number;
}

export interface LoudnessResult {
  success: boolean;
  measurement?: LoudnessMeasurement;
  error?: string;
}

export async function measureLoudness(
  inputPath: string,
  timeoutMs: number = 60000
): Promise<LoudnessResult> {
  return runJsonSubcommand<LoudnessResult>(inputPath, 'loudness', timeoutMs, (parsed) => {
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      (parsed as Record<string, unknown>).type === 'loudness'
    ) {
      const obj = parsed as Record<string, unknown>;
      // S-389 follow-up (mgmt): the tool prints a non-finite value (silent input) as JSON null. Read it as the
      // -Infinity this type documents — never `Number(null)` = 0, which made a silent file "0 LUFS" and, at a 0 dB
      // peak, "clipping". JSON-serialised, -Infinity is null again.
      const dbOrSilent = (v: unknown): number => (v === null || v === undefined ? Number.NEGATIVE_INFINITY : Number(v));
      return {
        success: true,
        measurement: {
          lufs: dbOrSilent(obj.lufs),
          peakDb: dbOrSilent(obj.peak_db),
          peakLinear: obj.peak_linear === null || obj.peak_linear === undefined ? 0 : Number(obj.peak_linear),
        },
      };
    }
    return null;
  });
}

/**
 * S-389: the FULL `loudness` reply, null-honest. The tool prints a non-finite value (silent input:
 * integrated LUFS and the peaks are -inf) as JSON `null` (nlohmann), which {@link measureLoudness}'s
 * `Number(null)` reads as 0 — a silent file measuring "0 LUFS". This variant keeps null as null and
 * adds the meters the tool already reports (4x true peak, loudness range). Same spawn seam.
 */
export interface LoudnessDetail {
  /** Integrated LUFS (gated); null = silent / below the gate. */
  lufs: number | null;
  /** Sample peak, dBFS; null = digital silence. */
  peakDb: number | null;
  /** 4x-oversampled true peak, dBTP; null = digital silence. */
  truePeakDbtp: number | null;
  /** Loudness range (EBU Tech 3342), LU; null under 3 s. */
  lra: number | null;
}

export interface LoudnessDetailResult {
  success: boolean;
  measurement?: LoudnessDetail;
  error?: string;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export async function measureLoudnessDetailed(
  inputPath: string,
  timeoutMs: number = 60000
): Promise<LoudnessDetailResult> {
  return runJsonSubcommand<LoudnessDetailResult>(inputPath, 'loudness', timeoutMs, (parsed) => {
    if (typeof parsed !== 'object' || parsed === null) return null;
    const obj = parsed as Record<string, unknown>;
    if (obj.type !== 'loudness') return null;
    return {
      success: true,
      measurement: {
        lufs: finiteOrNull(obj.lufs),
        peakDb: finiteOrNull(obj.peak_db),
        truePeakDbtp: finiteOrNull(obj.true_peak_dbtp),
        lra: finiteOrNull(obj.lra),
      },
    };
  });
}

// ---------------------------------------------------------------------------
// onset — spectral-flux onset detection (transient times in seconds)
// ---------------------------------------------------------------------------

export interface OnsetDetectionOptions {
  /** Median-multiplier threshold for peak gating. Default 1.5. Raise to suppress weak peaks. */
  threshold?: number;
  /** Minimum gap between consecutive onsets in milliseconds. Default 30 ms. */
  minIntervalMs?: number;
}

export interface OnsetDetection {
  /** Onset times in seconds, monotonically increasing. */
  onsets: number[];
  /** Total onset count (== onsets.length, exposed for convenience). */
  count: number;
  durationSeconds: number;
  sampleRate: number;
  channels: number;
  /** Echoes the threshold actually used (default 1.5 unless overridden). */
  threshold: number;
  /** Echoes the min-interval actually used in milliseconds. */
  minIntervalMs: number;
  /**
   * Parallel to `onsets`: each hit's flux peak, when the binary reports one (S-412 adds the field to `onset`;
   * absent from today's binary). `readTrackOnsets` (S-411) reads it in place of its interim peak-level strength.
   */
  strengths?: number[];
}

export interface OnsetResult {
  success: boolean;
  detection?: OnsetDetection;
  error?: string;
}

export async function extractOnsets(
  inputPath: string,
  options: OnsetDetectionOptions = {},
  timeoutMs: number = 60000
): Promise<OnsetResult> {
  const extraArgs: string[] = [];
  if (typeof options.threshold === 'number') {
    extraArgs.push('--threshold', String(options.threshold));
  }
  if (typeof options.minIntervalMs === 'number') {
    extraArgs.push('--min-interval-ms', String(options.minIntervalMs));
  }
  return runJsonSubcommand<OnsetResult>(
    inputPath,
    'onset',
    timeoutMs,
    (parsed) => {
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as Record<string, unknown>).type === 'onset'
      ) {
        const obj = parsed as Record<string, unknown>;
        const rawOnsets = Array.isArray(obj.onsets) ? obj.onsets : [];
        const onsets = rawOnsets.filter((n): n is number => typeof n === 'number');
        // Only a field that lines up with `onsets` one to one is passed on (S-411/S-412).
        const rawStrengths = Array.isArray(obj.strengths) ? obj.strengths : null;
        const strengths =
          rawStrengths &&
          onsets.length === rawOnsets.length &&
          rawStrengths.length === onsets.length &&
          rawStrengths.every((n): n is number => typeof n === 'number' && Number.isFinite(n))
            ? rawStrengths
            : undefined;
        return {
          success: true,
          detection: {
            onsets,
            ...(strengths ? { strengths } : {}),
            count: typeof obj.count === 'number' ? obj.count : onsets.length,
            durationSeconds: Number(obj.duration_seconds),
            sampleRate: Number(obj.sample_rate),
            channels: Number(obj.channels),
            threshold: typeof obj.threshold === 'number' ? obj.threshold : 1.5,
            minIntervalMs:
              typeof obj.min_interval_ms === 'number' ? obj.min_interval_ms : 30,
          },
        };
      }
      return null;
    },
    extraArgs
  );
}

// ---------------------------------------------------------------------------
// rhythm — rf rhythm features on a KNOWN grid (S-010, arranger push)
// ---------------------------------------------------------------------------

/** The grid a frozen stem is measured on: project bpm, the scene's meter and bars. */
export interface RhythmAnalysisGrid {
  bpm: number;
  /** Quarter notes per bar (integer). */
  qnPerBar: number;
  /** The scene's bars — bar 1's downbeat is sample 0 of the frozen stem. */
  bars: number;
}

export interface RhythmAnalysisResult {
  success: boolean;
  /** `sas-audio-tool rhythm` output minus type/success: `v` + the rf keys. */
  features?: RhythmFeatures;
  /**
   * True when the staged sas-audio-tool has no `rhythm` subcommand (it
   * answered with the structured code UNKNOWN_COMMAND — a binary built before
   * S2). Remembered per binary (path + size + mtime): a push probes once, and
   * a restaged binary is probed afresh.
   */
  unsupported?: boolean;
  error?: string;
}

/** Identity of the binary last seen WITHOUT a `rhythm` subcommand. */
let rhythmUnsupportedBinary: string | null = null;

function binaryIdentity(binaryPath: string): string | null {
  try {
    const stat = fs.statSync(binaryPath);
    return `${binaryPath}|${stat.size}|${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

/** Test hook: forget the remembered "no rhythm subcommand" binary. */
export function __resetRhythmSupportForTesting(): void {
  rhythmUnsupportedBinary = null;
}

/**
 * Run `sas-audio-tool rhythm --input <wav> --bpm <n> --qn-per-bar <n>
 * --bars <n>` (spec: sas-arranger/docs/plans/S-010-rf1-reference.py) and
 * return its rf features.
 *
 * Feature-detected: a binary without the subcommand (UNKNOWN_COMMAND), any
 * error envelope (INSUFFICIENT_SIGNAL on silence, …), a timeout, or a reply
 * that is not a complete feature record of a version this desktop knows all
 * resolve `success: false` — the caller then sends no `rhythm`, which is the
 * pre-S-010 manifest byte for byte.
 */
export async function analyzeRhythm(
  inputPath: string,
  grid: RhythmAnalysisGrid,
  timeoutMs: number = 60000
): Promise<RhythmAnalysisResult> {
  const identity = binaryIdentity(AudioToolInstallerService.getBinaryPath());
  if (identity !== null && identity === rhythmUnsupportedBinary) {
    return { success: false, unsupported: true, error: 'sas-audio-tool has no rhythm subcommand' };
  }

  let unknownCommand = false;
  const result = await runJsonSubcommand<RhythmAnalysisResult>(
    inputPath,
    'rhythm',
    timeoutMs,
    (parsed: unknown): RhythmAnalysisResult | null => {
      if (typeof parsed !== 'object' || parsed === null) return null;
      const obj = parsed as Record<string, unknown>;
      if (obj.type !== 'rhythm' || obj.success !== true) return null;
      const features: Record<string, unknown> = { v: obj.v };
      for (const key of RHYTHM_FEATURE_KEYS) features[key] = obj[key];
      return isRhythmFeatures(features) ? { success: true, features } : null;
    },
    [
      '--bpm', String(grid.bpm),
      '--qn-per-bar', String(grid.qnPerBar),
      '--bars', String(grid.bars),
    ],
    (code: string): void => {
      if (code === 'UNKNOWN_COMMAND') unknownCommand = true;
    }
  );

  if (unknownCommand) {
    rhythmUnsupportedBinary = identity;
    return { success: false, unsupported: true, error: result.error };
  }
  return result;
}

// ---------------------------------------------------------------------------
// Internal: shared subcommand runner
// ---------------------------------------------------------------------------

/**
 * Spawn `sas-audio-tool <subcommand> --input <path>` and parse the JSON
 * output via `parser`. Returns a structured result envelope matching the
 * callers above. Centralizes the binary-existence check, env sanitization,
 * timeout handling, and error-line parsing.
 */
function runJsonSubcommand<T extends { success: boolean; error?: string }>(
  inputPath: string,
  subcommand: string,
  timeoutMs: number,
  parser: (parsed: unknown) => T | null,
  extraArgs: string[] = [],
  /** Receives the tool's structured error `code` (e.g. UNKNOWN_COMMAND) on a non-zero exit. */
  onErrorCode?: (code: string) => void
): Promise<T> {
  return new Promise((resolve) => {
    const binaryPath = AudioToolInstallerService.getBinaryPath();

    if (!fs.existsSync(binaryPath)) {
      resolve({ success: false, error: 'Audio processor binary not found. Please ensure it is installed.' } as T);
      return;
    }
    if (!fs.existsSync(inputPath)) {
      resolve({ success: false, error: `Input file not found: ${inputPath}` } as T);
      return;
    }

    const cleanEnv = { ...process.env };
    delete cleanEnv.PYTHONPATH;
    delete cleanEnv.PYTHONHOME;
    delete cleanEnv.PYTHONDONTWRITEBYTECODE;

    const proc = spawn(binaryPath, [subcommand, '--input', inputPath, ...extraArgs], {
      timeout: timeoutMs,
      env: cleanEnv,
    });

    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        try {
          const lines = stdout.trim().split('\n');
          const lastLine = lines[lines.length - 1];
          const parsed: unknown = JSON.parse(lastLine);
          const result = parser(parsed);
          if (result) {
            resolve(result);
          } else {
            resolve({ success: false, error: `Unexpected ${subcommand} response shape` } as T);
          }
        } catch (parseError) {
          resolve({
            success: false,
            error: `Failed to parse ${subcommand} response: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
          } as T);
        }
      } else {
        let errorMessage =
          code === null && signal
            ? `${subcommand} killed by signal ${signal}`
            : `${subcommand} exited with code ${code}`;
        if (stderr) {
          try {
            const lines = stderr.trim().split('\n');
            const lastLine = lines[lines.length - 1];
            const errorResult = JSON.parse(lastLine) as { type?: string; code?: unknown; message?: string };
            if (errorResult.type === 'error' && typeof errorResult.message === 'string') {
              errorMessage = errorResult.message;
            }
            if (errorResult.type === 'error' && typeof errorResult.code === 'string') {
              onErrorCode?.(errorResult.code);
            }
          } catch {
            errorMessage = stderr.trim() || errorMessage;
          }
        }
        resolve({ success: false, error: errorMessage } as T);
      }
    });

    proc.on('error', (err) => {
      resolve({ success: false, error: `Failed to execute ${subcommand}: ${err.message}` } as T);
    });
  });
}
