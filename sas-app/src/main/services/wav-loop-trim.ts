/**
 * WAV loop-trim utilities — shared, dependency-free WAV surgery for the sample
 * pipeline.
 *
 * Provides:
 *   - header parse / duration probe (`parseWavHeader`, `probeWavDurationSec`)
 *   - PCM (8/16/24-bit) + 32-bit-float decode/encode, mono or stereo
 *     (`decodeSamples`, `encodeSamples`)
 *   - truncate-to-duration (`chopWavToDuration`)
 *   - trailing-silence-aware whole-bar snap (`computeSilenceSnap`)
 *
 * These were extracted from `sample-bars-fit-service.ts` so the fit pipeline AND
 * sample ingestion can share ONE tested implementation. The fit service still
 * owns the loop-stitch/crossfade logic; everything generic lives here.
 *
 * WHY `computeSilenceSnap` exists: loops generated/rendered with an
 * `endAllowance` tail (reverb/delay decay) end up a few hundred ms longer than a
 * whole bar — e.g. a 2-bar loop @ 75 BPM (6.4s) shipped as 7.4s with 1.0s of
 * trailing silence. Stretching/looping that raw file repeats it every 2.3125
 * bars instead of 2.0, so the groove drifts off-grid. Snapping the loop back to
 * a whole-bar boundary (trimming the silent tail) keeps every repeat on-grid.
 *
 * WAV format constraints (kept tight on purpose, matching the fit pipeline):
 *   - PCM (8/16/24-bit int) or 32-bit IEEE float.
 *   - Mono or stereo.
 */
import * as fs from 'fs';
import * as fsp from 'fs/promises';

import {
  buildWav,
  decodeSamples,
  encodeSamples as encode,
  measureContent,
  parseWavHeader,
  silenceSnap,
  tileWav,
  windowWav,
  type ChopOptions,
  type ContentMeasurement,
  type SilenceSnapResult,
  type WavFmt,
} from '../../shared/audio/loop-wav';

export { decodeSamples, parseWavHeader };
export { DURATION_EQUALITY_TOLERANCE_SEC } from '../../shared/audio/loop-wav';
export type { ChopOptions, ContentMeasurement, SilenceSnapResult, WavFmt };

const asBuffer = (b: Uint8Array): Buffer => Buffer.from(b.buffer, b.byteOffset, b.byteLength);

export function encodeSamples(samples: Float64Array, fmt: WavFmt): Buffer {
  return asBuffer(encode(samples, fmt));
}

export function buildWavBuffer(fmt: WavFmt, audioBytes: Buffer): Buffer {
  return asBuffer(buildWav(fmt, audioBytes));
}

/**
 * Read just the WAV header (~64KB is plenty for any sane fmt+data layout)
 * and compute duration in seconds. Returns null if the file is not a valid
 * RIFF WAVE PCM/float file.
 */
export function probeWavDurationSec(filePath: string): number | null {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const headerSize = Math.min(stat.size, 64 * 1024);
    const headBuf = Buffer.alloc(headerSize);
    fs.readSync(fd, headBuf, 0, headerSize, 0);
    const fmt = parseWavHeader(headBuf);
    if (!fmt.byteRate || fmt.byteRate <= 0) return null;
    return fmt.dataSize / fmt.byteRate;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Extract the audio between [startSec, endSec) into a new WAV (re-emits a
 * standard 16-byte-fmt PCM/float WAV). Frame-aligned. Used for leading-silence
 * trims and whole-bar windowing of a stretched clip. `chopWavToDuration` is the
 * `startSec = 0` case.
 */
export async function chopWavRange(
  inputPath: string,
  outputPath: string,
  startSec: number,
  endSec: number,
  options: ChopOptions = {},
): Promise<void> {
  const buf = await fsp.readFile(inputPath);
  await fsp.writeFile(outputPath, windowWav(buf, parseWavHeader(buf), startSec, endSec, options));
}

/**
 * Truncate a WAV to the first `durationSec` seconds (re-emits a standard
 * 16-byte-fmt PCM/float WAV). Used to chop-to-length and to snap a loop to a
 * whole-bar boundary.
 */
export async function chopWavToDuration(
  inputPath: string,
  outputPath: string,
  durationSec: number,
): Promise<void> {
  await chopWavRange(inputPath, outputPath, 0, durationSec);
}

/** Copies of a clip back to back, cut at exactly `durationSec` (`tileWav`). */
export async function tileWavToDuration(inputPath: string, outputPath: string, durationSec: number): Promise<void> {
  const buf = await fsp.readFile(inputPath);
  await fsp.writeFile(outputPath, tileWav(buf, parseWavHeader(buf), durationSec));
}

/** `measureContent` of a file; null when it cannot be read as PCM or float audio. */
export async function measureContentLength(filePath: string): Promise<ContentMeasurement | null> {
  const buf = await fsp.readFile(filePath).catch(() => null);
  return buf && measureContent(buf);
}

/** `silenceSnap` of a file; a file that cannot be read is left alone. */
export async function computeSilenceSnap(filePath: string, durationSec: number, barSec: number): Promise<SilenceSnapResult> {
  const buf = await fsp.readFile(filePath).catch(() => null);
  return buf ? silenceSnap(buf, durationSec, barSec) : { trimToSec: null, contentEndSec: durationSec, snappedBars: null };
}
