/**
 * Audio Chop Service — beat-aligned chop / stutter / reverse via the C++
 * `sas-audio-tool trim-range` command.
 *
 * Extracts a beat-aligned slice from a WAV and optionally reverses it, tiles it
 * (stutter roll), and applies fades + gain. Originally part of the v1 transition
 * generator (removed in 8c8b2a50 with the rest of the legacy chop/mix pipeline);
 * restored here to drive the loops Transition Designer's stutter / chopped
 * effects (`renderSampleEffect`). The C++ `trim-range` command (and its
 * `--stutter-repeats` / `--reverse` flags) was never removed.
 *
 * Subprocess scaffolding mirrors the other audio-tool wrappers: JSON-per-line
 * stdout parsing, stderr-as-last-resort fallback, never throws for expected
 * subprocess errors (the caller gets `{ success: false, error }`).
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { AudioToolInstallerService } from './audio-tool-installer';

export interface TrimBeatRangeOptions {
  inputPath: string;
  outputPath: string;
  bpm: number;
  /** Beats per bar. Almost always 4 for transition scenes. */
  meter: 4 | 3 | 2 | 6;
  /** Beat offset (0-indexed) from start of input WAV. */
  startBeat: number;
  /** Chop length in beats. */
  durationBeats: number;
  /** Optional linear fade-in over the first N beats of the chop (default 0). */
  fadeInBeats?: number;
  /** Optional linear fade-out over the last N beats of the chop (default 0). */
  fadeOutBeats?: number;
  /** Reverse the chop along the time axis before fades. Default false. */
  reverse?: boolean;
  /**
   * When > 1, tile the chop's first (duration/N) samples N times inside the same
   * duration slot → classic stutter roll. Default 1 (no-op).
   */
  stutterRepeatCount?: number;
  /** Scalar gain (0..1) applied after fades + stutter. Default 1.0 (no-op). */
  volume?: number;
  /** Default 30 s — plenty for a single chop (warm call time is <200 ms). */
  timeoutMs?: number;
}

export interface TrimBeatRangeSuccess {
  success: true;
  outputPath: string;
  samples: number;
  durationSeconds: number;
  sampleRate: number;
  channels: number;
}
export interface TrimBeatRangeFailure {
  success: false;
  error: string;
}
export type TrimBeatRangeResult = TrimBeatRangeSuccess | TrimBeatRangeFailure;

interface TrimRangeResponse {
  type: 'trim-range';
  success: boolean;
  output: string;
  samples: number;
  duration_s: number;
  sample_rate: number;
  channels: number;
  start_sample: number;
}
interface ErrorResponse {
  type: 'error';
  code: string;
  message: string;
  severity: string;
}

function isTrimRangeResponse(obj: unknown): obj is TrimRangeResponse {
  if (typeof obj !== 'object' || obj === null) return false;
  const r = obj as Record<string, unknown>;
  return (
    r.type === 'trim-range' &&
    typeof r.success === 'boolean' &&
    typeof r.output === 'string' &&
    typeof r.samples === 'number' &&
    typeof r.duration_s === 'number' &&
    typeof r.sample_rate === 'number' &&
    typeof r.channels === 'number'
  );
}
function isErrorResponse(obj: unknown): obj is ErrorResponse {
  if (typeof obj !== 'object' || obj === null) return false;
  const r = obj as Record<string, unknown>;
  return r.type === 'error' && typeof r.message === 'string';
}

/**
 * Run the audio-tool `trim-range` CLI. Resolves with a result envelope; never
 * throws for expected subprocess errors — the caller gets `{ success: false }`.
 */
export async function trimBeatRange(opts: TrimBeatRangeOptions): Promise<TrimBeatRangeResult> {
  return new Promise<TrimBeatRangeResult>((resolve) => {
    const binaryPath = AudioToolInstallerService.getBinaryPath();
    if (!fs.existsSync(binaryPath)) {
      resolve({ success: false, error: 'Audio processor binary not found. Please ensure it is installed.' });
      return;
    }
    if (!fs.existsSync(opts.inputPath)) {
      resolve({ success: false, error: `Input file not found: ${opts.inputPath}` });
      return;
    }
    try {
      fs.mkdirSync(path.dirname(opts.outputPath), { recursive: true });
    } catch (err) {
      resolve({
        success: false,
        error: `Failed to create output directory: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    const args = [
      'trim-range',
      '--input', opts.inputPath,
      '--output', opts.outputPath,
      '--bpm', String(opts.bpm),
      '--meter', String(opts.meter),
      '--start-beat', String(opts.startBeat),
      '--duration-beats', String(opts.durationBeats),
    ];
    if (opts.fadeInBeats !== undefined && opts.fadeInBeats > 0) args.push('--fade-in-beats', String(opts.fadeInBeats));
    if (opts.fadeOutBeats !== undefined && opts.fadeOutBeats > 0) args.push('--fade-out-beats', String(opts.fadeOutBeats));
    if (opts.reverse === true) args.push('--reverse');
    if (opts.stutterRepeatCount !== undefined && opts.stutterRepeatCount > 1) {
      args.push('--stutter-repeats', String(opts.stutterRepeatCount));
    }
    if (opts.volume !== undefined && opts.volume !== 1) args.push('--volume', String(opts.volume));

    const proc = spawn(binaryPath, args, { timeout: opts.timeoutMs ?? 30_000 });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        try {
          const lines = stdout.trim().split('\n');
          const lastLine = lines[lines.length - 1];
          const payload: unknown = JSON.parse(lastLine);
          if (isTrimRangeResponse(payload) && payload.success) {
            resolve({
              success: true,
              outputPath: payload.output,
              samples: payload.samples,
              durationSeconds: payload.duration_s,
              sampleRate: payload.sample_rate,
              channels: payload.channels,
            });
            return;
          }
          resolve({ success: false, error: `Unexpected response from audio processor: ${lastLine}` });
        } catch (err) {
          resolve({
            success: false,
            error: `Failed to parse audio processor response: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }
      let errorMessage = code === null && signal
        ? `Audio processor killed by signal ${signal}`
        : `Audio processor exited with code ${code}`;
      if (stderr) {
        try {
          const lines = stderr.trim().split('\n');
          const parsed: unknown = JSON.parse(lines[lines.length - 1]);
          if (isErrorResponse(parsed)) errorMessage = parsed.message;
        } catch {
          errorMessage = stderr.trim() || errorMessage;
        }
      }
      resolve({ success: false, error: errorMessage });
    });
    proc.on('error', (err: Error) => {
      resolve({ success: false, error: `Failed to execute audio processor: ${err.message}` });
    });
  });
}

// ---------------------------------------------------------------------------
// filter-sweep — time-varying RBJ biquad HP/LP across a whole file
// ---------------------------------------------------------------------------

export interface FilterSweepOptions {
  inputPath: string;
  outputPath: string;
  filterType: 'highpass' | 'lowpass';
  /** Cutoff at the start of the file (Hz, > 0). */
  startHz: number;
  /** Cutoff at the end of the file (Hz, > 0). */
  endHz: number;
  /** 'exp' (default — log-frequency, perceptually even) or 'linear' (raw Hz). */
  curve?: 'exp' | 'linear';
  timeoutMs?: number;
}

export interface FilterSweepSuccess {
  success: true;
  outputPath: string;
}
export type FilterSweepResult = FilterSweepSuccess | TrimBeatRangeFailure;

interface FilterSweepResponse {
  type: 'filter-sweep';
  success: boolean;
  output: string;
}

function isFilterSweepResponse(obj: unknown): obj is FilterSweepResponse {
  if (typeof obj !== 'object' || obj === null) return false;
  const r = obj as Record<string, unknown>;
  return r.type === 'filter-sweep' && typeof r.success === 'boolean' && typeof r.output === 'string';
}

/**
 * Run the audio-tool `filter-sweep` CLI: ramp a high/low-pass cutoff from
 * `startHz` to `endHz` across the file — the transition "filter out/in"
 * gesture, rendered offline (per-block coefficient recompute, DF2T state
 * carried across blocks, so the sweep is click-free). Same envelope contract
 * as trimBeatRange: resolves `{ success: false }` on expected errors.
 */
export async function filterSweep(opts: FilterSweepOptions): Promise<FilterSweepResult> {
  return new Promise<FilterSweepResult>((resolve) => {
    const binaryPath = AudioToolInstallerService.getBinaryPath();
    if (!fs.existsSync(binaryPath)) {
      resolve({ success: false, error: 'Audio processor binary not found. Please ensure it is installed.' });
      return;
    }
    if (!fs.existsSync(opts.inputPath)) {
      resolve({ success: false, error: `Input file not found: ${opts.inputPath}` });
      return;
    }
    try {
      fs.mkdirSync(path.dirname(opts.outputPath), { recursive: true });
    } catch (err) {
      resolve({
        success: false,
        error: `Failed to create output directory: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    const args = [
      'filter-sweep',
      '--input', opts.inputPath,
      '--output', opts.outputPath,
      '--type', opts.filterType,
      '--start-hz', String(opts.startHz),
      '--end-hz', String(opts.endHz),
      '--curve', opts.curve === 'linear' ? 'linear' : 'exp',
    ];

    const proc = spawn(binaryPath, args, { timeout: opts.timeoutMs ?? 30_000 });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        try {
          const lines = stdout.trim().split('\n');
          const payload: unknown = JSON.parse(lines[lines.length - 1]);
          if (isFilterSweepResponse(payload) && payload.success) {
            resolve({ success: true, outputPath: payload.output });
            return;
          }
          resolve({ success: false, error: `Unexpected response from audio processor: ${lines[lines.length - 1]}` });
        } catch (err) {
          resolve({
            success: false,
            error: `Failed to parse audio processor response: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }
      let errorMessage = code === null && signal
        ? `Audio processor killed by signal ${signal}`
        : `Audio processor exited with code ${code}`;
      if (stderr) {
        try {
          const lines = stderr.trim().split('\n');
          const parsed: unknown = JSON.parse(lines[lines.length - 1]);
          if (isErrorResponse(parsed)) errorMessage = parsed.message;
        } catch {
          errorMessage = stderr.trim() || errorMessage;
        }
      }
      resolve({ success: false, error: errorMessage });
    });
    proc.on('error', (err: Error) => {
      resolve({ success: false, error: `Failed to execute audio processor: ${err.message}` });
    });
  });
}

// ---------------------------------------------------------------------------
// echo — deterministic feedback delay (transition delay-throw)
// ---------------------------------------------------------------------------

export interface EchoOptions {
  inputPath: string;
  outputPath: string;
  /** Delay time in seconds (callers derive from musical time at the scene BPM). */
  delaySeconds: number;
  /** Feedback 0..0.95 (default 0.45). */
  feedback?: number;
  /** Wet mix 0..1 (default 0.5). */
  mix?: number;
  /** Rendered tail past the input length; 0 keeps the input's exact length. */
  tailSeconds?: number;
  timeoutMs?: number;
}

interface EchoResponse {
  type: 'echo';
  success: boolean;
  output: string;
}

function isEchoResponse(obj: unknown): obj is EchoResponse {
  if (typeof obj !== 'object' || obj === null) return false;
  const r = obj as Record<string, unknown>;
  return r.type === 'echo' && typeof r.success === 'boolean' && typeof r.output === 'string';
}

/** Run the audio-tool `echo` CLI (same envelope contract as trimBeatRange). */
export async function echo(opts: EchoOptions): Promise<FilterSweepResult> {
  return new Promise<FilterSweepResult>((resolve) => {
    const binaryPath = AudioToolInstallerService.getBinaryPath();
    if (!fs.existsSync(binaryPath)) {
      resolve({ success: false, error: 'Audio processor binary not found. Please ensure it is installed.' });
      return;
    }
    if (!fs.existsSync(opts.inputPath)) {
      resolve({ success: false, error: `Input file not found: ${opts.inputPath}` });
      return;
    }
    try {
      fs.mkdirSync(path.dirname(opts.outputPath), { recursive: true });
    } catch (err) {
      resolve({
        success: false,
        error: `Failed to create output directory: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    const args = [
      'echo',
      '--input', opts.inputPath,
      '--output', opts.outputPath,
      '--delay-seconds', String(opts.delaySeconds),
      '--feedback', String(opts.feedback ?? 0.45),
      '--mix', String(opts.mix ?? 0.5),
    ];
    if (opts.tailSeconds !== undefined) {
      args.push('--tail-seconds', String(opts.tailSeconds));
    }

    const proc = spawn(binaryPath, args, { timeout: opts.timeoutMs ?? 30_000 });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        try {
          const lines = stdout.trim().split('\n');
          const payload: unknown = JSON.parse(lines[lines.length - 1]);
          if (isEchoResponse(payload) && payload.success) {
            resolve({ success: true, outputPath: payload.output });
            return;
          }
          resolve({ success: false, error: `Unexpected response from audio processor: ${lines[lines.length - 1]}` });
        } catch (err) {
          resolve({
            success: false,
            error: `Failed to parse audio processor response: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }
      let errorMessage = code === null && signal
        ? `Audio processor killed by signal ${signal}`
        : `Audio processor exited with code ${code}`;
      if (stderr.trim()) {
        try {
          const parsed = JSON.parse(stderr.trim()) as { error?: { message?: string } };
          if (parsed.error?.message) errorMessage = parsed.error.message;
        } catch {
          errorMessage = stderr.trim() || errorMessage;
        }
      }
      resolve({ success: false, error: errorMessage });
    });
    proc.on('error', (err: Error) => {
      resolve({ success: false, error: `Failed to execute audio processor: ${err.message}` });
    });
  });
}

// ---------------------------------------------------------------------------
// tape-stop — deterministic varispeed ramp (DJ tape-stop / tape-start)
// ---------------------------------------------------------------------------

export interface TapeStopOptions {
  inputPath: string;
  outputPath: string;
  /** 'stop' collapses rate 1→0 across the final span; 'start' winds 0→1 at the head. */
  direction: 'stop' | 'start';
  /** Ramp length in seconds (clamped to the file length by the tool). */
  spanSeconds: number;
  /** 'lin' (default) or 'exp' (sharper final drop / slower wind-up). */
  curve?: 'lin' | 'exp';
  timeoutMs?: number;
}

interface TapeStopResponse {
  type: 'tape-stop';
  success: boolean;
  output: string;
}

function isTapeStopResponse(obj: unknown): obj is TapeStopResponse {
  if (typeof obj !== 'object' || obj === null) return false;
  const r = obj as Record<string, unknown>;
  return r.type === 'tape-stop' && typeof r.success === 'boolean' && typeof r.output === 'string';
}

/** Run the audio-tool `tape-stop` CLI (same envelope contract as trimBeatRange). */
export async function tapeStop(opts: TapeStopOptions): Promise<FilterSweepResult> {
  return new Promise<FilterSweepResult>((resolve) => {
    const binaryPath = AudioToolInstallerService.getBinaryPath();
    if (!fs.existsSync(binaryPath)) {
      resolve({ success: false, error: 'Audio processor binary not found. Please ensure it is installed.' });
      return;
    }
    if (!fs.existsSync(opts.inputPath)) {
      resolve({ success: false, error: `Input file not found: ${opts.inputPath}` });
      return;
    }
    try {
      fs.mkdirSync(path.dirname(opts.outputPath), { recursive: true });
    } catch (err) {
      resolve({
        success: false,
        error: `Failed to create output directory: ${err instanceof Error ? err.message : String(err)}`,
      });
      return;
    }

    const args = [
      'tape-stop',
      '--input', opts.inputPath,
      '--output', opts.outputPath,
      '--direction', opts.direction,
      '--span-seconds', String(opts.spanSeconds),
      '--curve', opts.curve === 'exp' ? 'exp' : 'lin',
    ];

    const proc = spawn(binaryPath, args, { timeout: opts.timeoutMs ?? 30_000 });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        try {
          const lines = stdout.trim().split('\n');
          const payload: unknown = JSON.parse(lines[lines.length - 1]);
          if (isTapeStopResponse(payload) && payload.success) {
            resolve({ success: true, outputPath: payload.output });
            return;
          }
          resolve({ success: false, error: `Unexpected response from audio processor: ${lines[lines.length - 1]}` });
        } catch (err) {
          resolve({
            success: false,
            error: `Failed to parse audio processor response: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }
      let errorMessage = code === null && signal
        ? `Audio processor killed by signal ${signal}`
        : `Audio processor exited with code ${code}`;
      if (stderr) {
        try {
          const lines = stderr.trim().split('\n');
          const parsed: unknown = JSON.parse(lines[lines.length - 1]);
          if (isErrorResponse(parsed)) errorMessage = parsed.message;
        } catch {
          errorMessage = stderr.trim() || errorMessage;
        }
      }
      resolve({ success: false, error: errorMessage });
    });
    proc.on('error', (err: Error) => {
      resolve({ success: false, error: `Failed to execute audio processor: ${err.message}` });
    });
  });
}
