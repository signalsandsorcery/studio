/**
 * D-868 ("Finish, use ffmpeg"): process_audio's `compress` op runs the bundled, pinned ffmpeg's `acompressor`
 * (scripts/ffmpeg-pins.json, staged by scripts/stage-ffmpeg.js into resources/ffmpeg/<arch>/), not sas-audio-tool.
 *
 * The app calls ffmpeg directly (rather than through a `compress` command of the Rust tool) because:
 * - the binary's location is a packaging fact the app already owns (resources/<helper>/<arch>/), while the Rust tool
 *   is copied to userData and would need a new flag or env var to find a sibling it does not ship with;
 * - one process instead of two, and no new tool-contract surface for a command that reads nothing back;
 * - the clean-room Rust tool stays free of any subprocess dependency on a third-party (L)GPL binary.
 *
 * Parameter mapping (AudioProcessingOp `{ tool: 'compress', params?: { threshold?, ratio? } }`, census §3.16). The
 * units are the ones the previous tool accepted: threshold in dBFS, ratio as N:1.
 *
 *   threshold (dBFS, default -20, range [-60, 0]) -> acompressor threshold = 10^(dB/20) (linear; its floor is
 *                                                    0.000976563 = -60.2 dB, its ceiling 1 = 0 dB)
 *   ratio     (N:1,  default 4,   range [1, 20])   -> acompressor ratio (same range)
 *   attack 10 ms, release 100 ms (fixed; acompressor's defaults 20 / 250 ms are slower than a mix-bus "glue" setting)
 *   knee 2.82843 (6 dB soft knee), RMS detection, makeup 1 (unity), mix 1: acompressor's defaults, left implicit.
 *
 * Out-of-range or non-finite values are refused (INVALID_PARAM), never clamped silently. The output is a 32-bit float
 * WAV at the input's rate and channel count, like every other process_audio op.
 */
import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { DOWNLOAD_URL, SYSTEM_REQUIREMENTS_URL } from '../../shared/constants/system-requirements';

export const COMPRESS_DEFAULTS = Object.freeze({ thresholdDb: -20, ratio: 4, attackMs: 10, releaseMs: 100 });
export const THRESHOLD_DB_RANGE = Object.freeze([-60, 0] as const);
export const RATIO_RANGE = Object.freeze([1, 20] as const);

export type FfmpegErrorCode = 'FFMPEG_MISSING' | 'INVALID_PARAM' | 'FFMPEG_FAILED';

/**
 * #579 (D-872): what the user (and the tool's caller, D-499) reads when the bundled ffmpeg is missing: the requirement
 * (ffmpeg, part of the install) and the remedy (reinstall). The path and the developer's fix go to the log only.
 */
export const FFMPEG_MISSING_MESSAGE =
  `Compress needs ffmpeg, which comes with ${APP_DISPLAY_NAME}, but it is missing from this installation. ` +
  `Reinstall ${APP_DISPLAY_NAME} from ${DOWNLOAD_URL} to restore it. System requirements: ${SYSTEM_REQUIREMENTS_URL}`;

export class FfmpegError extends Error {
  constructor(
    readonly code: FfmpegErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'FfmpegError';
  }
}

export interface CompressParams {
  threshold?: number;
  ratio?: number;
}

/** dBFS to a linear amplitude. */
export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

function checked(name: string, value: number | undefined, fallback: number, [lo, hi]: readonly [number, number]): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < lo || value > hi) {
    throw new FfmpegError('INVALID_PARAM', `compress ${name} must be a number in [${lo}, ${hi}], got ${String(value)}`);
  }
  return value;
}

/** The `-af` value for these params: `acompressor=threshold=<linear>:ratio=<r>:attack=<ms>:release=<ms>`. */
export function compressFilter(params: CompressParams = {}): string {
  const thresholdDb = checked('threshold (dBFS)', params.threshold, COMPRESS_DEFAULTS.thresholdDb, THRESHOLD_DB_RANGE);
  const ratio = checked('ratio', params.ratio, COMPRESS_DEFAULTS.ratio, RATIO_RANGE);
  // acompressor's floor is 0.000976563 (2^-10); -60 dB is 0.001, inside it. 9 significant digits keep the mapping exact
  // to well under 0.001 dB.
  const linear = Number(dbToLinear(thresholdDb).toPrecision(9));
  return `acompressor=threshold=${linear}:ratio=${ratio}:attack=${COMPRESS_DEFAULTS.attackMs}:release=${COMPRESS_DEFAULTS.releaseMs}`;
}

/** The full ffmpeg argv (no shell) for one compress step. */
export function compressArgs(input: string, output: string, params: CompressParams = {}): string[] {
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', input, '-af', compressFilter(params), '-c:a', 'pcm_f32le', '-f', 'wav', output];
}

export interface FfmpegLocation {
  isPackaged: boolean;
  resourcesPath: string;
  /** sas-app/ (dev trees and jest). */
  projectRoot: string;
  archDir: string;
  platform: NodeJS.Platform;
}

/** Where the staged binary lives: <resources>/ffmpeg/<arch>/ffmpeg[.exe] (packaged) or sas-app/resources/... (dev). */
export function ffmpegPath(loc: FfmpegLocation): string {
  const base = loc.isPackaged ? loc.resourcesPath : path.join(loc.projectRoot, 'resources');
  return path.join(base, 'ffmpeg', loc.archDir, loc.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
}

/** The default location for this process (Electron main or plain Node under jest). */
export async function defaultLocation(): Promise<FfmpegLocation> {
  const { getNativeBinaryArchDir } = await import('../../shared/paths');
  let isPackaged = false;
  let resourcesPath = '';
  try {
    const electron = await import('electron');
    isPackaged = Boolean(electron.app?.isPackaged);
    resourcesPath = process.resourcesPath ?? '';
  } catch {
    // Not under Electron (scripts, jest): the dev tree.
  }
  return { isPackaged, resourcesPath, projectRoot: path.resolve(__dirname, '..', '..', '..'), archDir: getNativeBinaryArchDir(), platform: process.platform };
}

/** The staged binary, or FFMPEG_MISSING (never a PATH lookup: only the pinned bytes run). */
export function resolveFfmpeg(binary: string): string {
  let ok = false;
  try {
    ok = fs.statSync(binary).isFile();
    if (ok && process.platform !== 'win32') fs.accessSync(binary, fs.constants.X_OK);
  } catch {
    ok = false;
  }
  if (!ok) {
    console.warn(`[ffmpeg] FFMPEG_MISSING: no executable at ${binary} (developers: node scripts/stage-ffmpeg.js)`);
    throw new FfmpegError('FFMPEG_MISSING', FFMPEG_MISSING_MESSAGE);
  }
  return binary;
}

/** Compress `input` into `output` (a 32-bit float WAV). Throws FfmpegError. */
export async function runFfmpegCompress(
  input: string,
  output: string,
  params: CompressParams = {},
  opts: { binary?: string; timeoutMs?: number } = {}
): Promise<void> {
  const args = compressArgs(input, output, params);
  const binary = resolveFfmpeg(opts.binary ?? ffmpegPath(await defaultLocation()));
  await new Promise<void>((resolve, reject) => {
    execFile(binary, args, { timeout: opts.timeoutMs ?? 30_000, maxBuffer: 1024 * 1024 }, (err, _stdout, stderr) => {
      if (err) {
        const detail = String(stderr ?? '').trim().split('\n').slice(-3).join(' ') || err.message;
        reject(new FfmpegError('FFMPEG_FAILED', `ffmpeg compress failed: ${detail}`));
        return;
      }
      resolve();
    });
  });
}
