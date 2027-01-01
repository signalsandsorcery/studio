/**
 * Resample-to-device chokepoint helper.
 *
 * The engine's loop player (`SimpleLoopPlayer`) plays audio buffers 1:1 against
 * the device clock with NO resampling — it only logs a drift warning when a
 * file's native rate disagrees with the device (see
 * `sas-audio-engine/src/SimpleLoopPlayer.cpp`). So a clip whose file sample
 * rate differs from the device rate plays at the wrong speed: a 44.1 kHz loop
 * on a 48 kHz device runs ~8.8% fast (wrong tempo) and the audio ends before
 * the musical bar boundary (trailing silence on the loop tail).
 *
 * This helper guarantees a file matches a target (device) sample rate before
 * it is handed to the engine. It is invoked from the
 * `EngineClient.addAudioClip` / `addAudioClipAtSample` chokepoint so EVERY
 * clip-add path is covered — the loops plugin (`createSampleTrack`) and the
 * scene-load handlers add clips through that one boundary.
 *
 * Extracted from `PluginHostImpl.ensureMatchingEngineSampleRate` so the engine
 * boundary is the single source of truth. Behavior is unchanged: WAV-only,
 * resample via the bundled `sas-audio-tool convert`, content-addressed cache,
 * and a fail-safe fallback to the original path on any error.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getConsistentUserDataPath } from '../../shared/paths';
import { extended80 } from './convert/audio-header';
import { readWavChunks } from '../../shared/audio/wav-chunk-reader';

/** Sidecar written next to every cache entry: `<hash>.json`. */
export const RESAMPLED_SIDECAR_EXT = '.json';

/** What a cache entry was made from — lets the startup sweep reason about it. */
export interface ResampledSidecar {
  source: string;
  sourceRate: number;
  targetRate: number;
  createdAt: string;
}

/** Bytes of header we read to find `fmt ` — engine-written WAVs prefix a 52-byte JUNK chunk. */
const HEADER_PROBE_BYTES = 64 * 1024;

/**
 * Sample rate from a WAV's `fmt ` chunk, walking RIFF chunks properly.
 *
 * Why not byte 24: engine-written WAVs (every freeze stem, every engine render)
 * carry a JUNK chunk before `fmt ` for RF64 provisioning, so a fixed-offset
 * probe reads 0 there. Until 2026-08-29 that made the resampler "convert"
 * every already-device-rate freeze stem into a byte-for-byte copy under
 * audio/resampled/ — ~8 MB per track per freeze, never evicted (12.7 GB).
 * Returns undefined when the file is not a readable WAV or has no fmt chunk.
 */
export function readWavSampleRate(filePath: string): number | undefined {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(HEADER_PROBE_BYTES);
    const n = fs.readSync(fd, buf, 0, HEADER_PROBE_BYTES, 0);
    const rate = readWavChunks(buf.subarray(0, n)).sampleRate;
    return typeof rate === 'number' && rate > 0 ? rate : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** More chunks than any sound file has: a damaged one is not read for ever. */
const MAX_AIFF_CHUNKS = 1000;

/**
 * Sample rate from the `COMM` chunk of an AIFF or AIFF-C file. That chunk may stand after the sound, so the walk goes
 * from chunk head to chunk head and never reads the sound. Undefined when the file is none or names no rate.
 */
export function readAiffSampleRate(filePath: string): number | undefined {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(12);
    if (fs.readSync(fd, head, 0, 12, 0) < 12 || head.toString('latin1', 0, 4) !== 'FORM' || !['AIFF', 'AIFC'].includes(head.toString('latin1', 8, 12))) return undefined;
    // A chunk's name and size, and as much of COMM as holds the rate: channels (2), frames (4), bits (2), rate (10).
    const chunk = Buffer.alloc(8 + 18);
    for (let at = 12, i = 0; i < MAX_AIFF_CHUNKS; i++) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, at);
      if (n < 8) return undefined;
      const size = chunk.readUInt32BE(4);
      if (chunk.toString('latin1', 0, 4) === 'COMM') {
        if (n < chunk.length || size < 18) return undefined;
        const rate = extended80(chunk, 16);
        return Number.isFinite(rate) && rate > 0 ? rate : undefined;
      }
      at += 8 + size + (size % 2);
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * The ONE cache-key rule: md5(`${sourcePath}@${targetRate}`), 12 hex chars
 * (the legacy engine fails on very long paths). Shared with the sweep so a legacy
 * entry without a sidecar can still be attributed to its source.
 */
export function resampledCacheHash(sourcePath: string, targetRate: number): string {
  return crypto.createHash('md5').update(`${sourcePath}@${targetRate}`).digest('hex').slice(0, 12);
}

/** Directory holding the resampled cache. */
export function resampledCacheDir(userDataPath: string = getConsistentUserDataPath()): string {
  return path.join(userDataPath, 'audio', 'resampled');
}

/**
 * If `audioPath`'s sample rate differs from `targetSampleRate`, resample it to
 * `targetSampleRate` via `sas-audio-tool` and return the path to the resampled
 * file. Returns the original path when no resampling is needed, the format is
 * not WAV, the target rate is invalid, or resampling fails (fail-safe — a
 * playable original beats a hard failure).
 *
 * @param audioPath absolute path to the source audio file
 * @param targetSampleRate the engine/device sample rate the file must match
 */
export async function ensureFileMatchesSampleRate(
  audioPath: string,
  targetSampleRate: number
): Promise<string> {
  // Invalid / unknown target — can't safely resample, pass through.
  if (!Number.isFinite(targetSampleRate) || targetSampleRate <= 0) {
    return audioPath;
  }

  // WAV-only: the header probe below reads the canonical RIFF layout. Other
  // formats are handed to the engine as-is (matches prior behavior).
  if (path.extname(audioPath).toLowerCase() !== '.wav') {
    return audioPath;
  }

  try {
    const fileSampleRate = readWavSampleRate(audioPath);
    if (fileSampleRate === undefined) {
      // Unreadable / non-canonical header: resampling blindly would only
      // manufacture a copy of unknown provenance (the JUNK-chunk bug). Hand
      // the engine the original — it reads the real header itself.
      console.warn(`[audio-resample] Could not read sample rate of ${audioPath}; using original`);
      return audioPath;
    }
    if (fileSampleRate === targetSampleRate) {
      return audioPath; // Already matches the device rate.
    }

    // Content-addressed cache keyed by source + target rate, so switching
    // devices doesn't collide and repeated adds reuse the resampled file.
    const hash = resampledCacheHash(audioPath, targetSampleRate);
    const resampledDir = resampledCacheDir();
    if (!fs.existsSync(resampledDir)) {
      fs.mkdirSync(resampledDir, { recursive: true });
    }
    const resampledPath = path.join(resampledDir, `${hash}.wav`);

    // Skip if already resampled for this (source, rate) pair.
    if (fs.existsSync(resampledPath)) {
      return resampledPath;
    }

    // Use the bundled sas-audio-tool (ffmpeg is not guaranteed on end-user
    // machines). `convert` preserves duration — it only changes the rate.
    const { AudioToolInstallerService } = await import('./audio-tool-installer');
    const processorBinary = AudioToolInstallerService.getBinaryPath();

    const { execFileSync } = await import('child_process');
    execFileSync(
      processorBinary,
      [
        'convert',
        '--input',
        audioPath,
        '--output',
        resampledPath,
        '--sample-rate',
        String(targetSampleRate),
        // Float32 output (S-009): 44.1→48 kHz SRC of a hot (0 dBFS) loop makes
        // inter-sample overs that a 24-bit write clamps (measured up to +0.94 dB,
        // 11–64 clipped samples per file on Splice drum loops). Common readers read
        // float WAVs natively; the cache entry grows by a third vs 24-bit.
        '--bit-depth',
        '32',
      ],
      { timeout: 30000 }
    );

    // Sidecar: the sweep uses it to drop entries whose source is gone and to
    // recognise same-rate copies — without it a cache file is anonymous.
    const sidecar: ResampledSidecar = {
      source: audioPath,
      sourceRate: fileSampleRate,
      targetRate: targetSampleRate,
      createdAt: new Date().toISOString(),
    };
    try {
      fs.writeFileSync(path.join(resampledDir, `${hash}${RESAMPLED_SIDECAR_EXT}`), JSON.stringify(sidecar));
    } catch {
      // Best-effort — a missing sidecar only costs the sweep an attribution pass.
    }

    return resampledPath;
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[audio-resample] Resampling failed (using original): ${msg}`);
    return audioPath; // Fail-safe: hand the engine the original file.
  }
}
