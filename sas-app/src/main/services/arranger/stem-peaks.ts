/**
 * Stem waveform peaks for the arranger's lanes (S-101, D-049: fades must be
 * clearly visible — the lanes draw each run's stem through its fades).
 *
 * A layer's CYCLIC stem is exactly one pass of its loop, so its peaks are
 * the whole file: min / max per bucket, channels merged, in [-1, 1], at
 * several resolutions (16 frames per peak for the wave editor's zoom, then
 * ×4 up to 4096) — the arranger-ui `StemPeaks` shape.
 *
 * Cached beside the stem as `<stem>.peaks` (the stem path is content-
 * addressed; the header also pins the WAV's size + mtime, so a re-render at
 * the same path never serves stale peaks), so it goes when its WAV goes
 * (the music-DB-driven stem-cache eviction is retired). Computed on first request, in chunks that
 * yield to the event loop — the main process never blocks on a long stem.
 * Writes nothing but the sidecar (D-045: caches only).
 *
 * S-664: every call takes an optional `sidecarPath`: a core project's stems live inside its package, where the app
 * never writes, so their sidecars go to the machine's cache instead (core-stem-peaks.ts).
 */
import * as fs from 'fs';
import * as path from 'path';

import { CHUNK_FRAMES, WavReader } from './wav-stream';

/** Frames per peak, finest first. */
export const PEAK_LEVELS: readonly number[] = [16, 64, 256, 1024, 4096];

export interface PeakLevelData {
  samplesPerPeak: number;
  min: Float32Array;
  max: Float32Array;
}

export interface StemPeaksData {
  /** Frames in the stem (one loop pass). */
  loopFrames: number;
  sampleRate: number;
  levels: PeakLevelData[];
}

const MAGIC = 'SASPEAK1';
const HEADER_BYTES = 8 + 4 * 3 + 8 + 8; // magic, sampleRate, loopFrames, levelCount, wavBytes, wavMtimeMs

export function peaksPathFor(stemPath: string): string {
  return `${stemPath}.peaks`;
}

/**
 * What the renderer caches a layer's peaks under: the stem file's identity
 * (path + size + mtime — a re-render changes it) and the level set. Null
 * when the file is gone.
 */
export function stemPeaksKey(stemPath: string, fine: boolean): string | null {
  try {
    const stat = fs.statSync(stemPath);
    return `${stemPath}|${stat.size}|${stat.mtimeMs}|${fine ? 16 : 64}`;
  } catch {
    return null;
  }
}

/** Let the event loop run between chunks (setImmediate in Node / Electron main; a timer where there is none). */
const yieldNow = (): Promise<void> =>
  new Promise((resolve) => (typeof setImmediate === 'function' ? setImmediate(resolve) : setTimeout(resolve, 0)));

/** Compute a stem's peaks (streamed; yields between chunks). */
export async function computeStemPeaks(stemPath: string): Promise<StemPeaksData> {
  const reader = new WavReader(stemPath);
  try {
    const { frames, channels, sampleRate } = reader.info;
    const finest = PEAK_LEVELS[0];
    const count = Math.ceil(frames / finest);
    const min = new Float32Array(count).fill(0);
    const max = new Float32Array(count).fill(0);
    const seen = new Uint8Array(count);
    for (let start = 0; start < frames; start += CHUNK_FRAMES) {
      const block = reader.read(start, CHUNK_FRAMES);
      const n = block.length / channels;
      for (let f = 0; f < n; f++) {
        const bucket = Math.floor((start + f) / finest);
        let lo = min[bucket];
        let hi = max[bucket];
        if (!seen[bucket]) {
          lo = Infinity;
          hi = -Infinity;
          seen[bucket] = 1;
        }
        for (let c = 0; c < channels; c++) {
          const v = block[f * channels + c];
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        min[bucket] = lo;
        max[bucket] = hi;
      }
      await yieldNow();
    }
    const levels: PeakLevelData[] = [{ samplesPerPeak: finest, min: clamp(min), max: clamp(max) }];
    for (let i = 1; i < PEAK_LEVELS.length; i++) {
      const prev = levels[i - 1];
      const factor = PEAK_LEVELS[i] / PEAK_LEVELS[i - 1];
      levels.push(mergeLevel(prev, PEAK_LEVELS[i], factor, frames));
    }
    return { loopFrames: frames, sampleRate, levels };
  } finally {
    reader.close();
  }
}

function clamp(values: Float32Array): Float32Array {
  for (let i = 0; i < values.length; i++) values[i] = Math.max(-1, Math.min(1, values[i]));
  return values;
}

/** A coarser level from a finer one (each bucket = `factor` finer buckets). */
function mergeLevel(finer: PeakLevelData, samplesPerPeak: number, factor: number, frames: number): PeakLevelData {
  const count = Math.ceil(frames / samplesPerPeak);
  const min = new Float32Array(count);
  const max = new Float32Array(count);
  for (let b = 0; b < count; b++) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = b * factor; k < Math.min((b + 1) * factor, finer.min.length); k++) {
      if (finer.min[k] < lo) lo = finer.min[k];
      if (finer.max[k] > hi) hi = finer.max[k];
    }
    min[b] = Number.isFinite(lo) ? lo : 0;
    max[b] = Number.isFinite(hi) ? hi : 0;
  }
  return { samplesPerPeak, min, max };
}

/** Write the sidecar (atomic: temp + rename), beside the stem or at `sidecarPath`. */
export function writePeaksSidecar(stemPath: string, data: StemPeaksData, sidecarPath?: string): void {
  const stat = fs.statSync(stemPath);
  const parts: Buffer[] = [];
  const header = Buffer.alloc(HEADER_BYTES);
  header.write(MAGIC, 0, 'ascii');
  header.writeUInt32LE(data.sampleRate, 8);
  header.writeUInt32LE(data.loopFrames, 12);
  header.writeUInt32LE(data.levels.length, 16);
  header.writeDoubleLE(stat.size, 20);
  header.writeDoubleLE(stat.mtimeMs, 28);
  parts.push(header);
  for (const level of data.levels) {
    const head = Buffer.alloc(8);
    head.writeUInt32LE(level.samplesPerPeak, 0);
    head.writeUInt32LE(level.min.length, 4);
    parts.push(head, Buffer.from(level.min.buffer, level.min.byteOffset, level.min.byteLength), Buffer.from(level.max.buffer, level.max.byteOffset, level.max.byteLength));
  }
  const target = sidecarPath ?? peaksPathFor(stemPath);
  if (sidecarPath !== undefined) fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, Buffer.concat(parts));
  fs.renameSync(tmp, target);
}

/** The sidecar's peaks when it matches the stem file (size + mtime), else null. */
export function readPeaksSidecar(stemPath: string, sidecarPath?: string): StemPeaksData | null {
  const target = sidecarPath ?? peaksPathFor(stemPath);
  let buf: Buffer;
  let stat: fs.Stats;
  try {
    buf = fs.readFileSync(target);
    stat = fs.statSync(stemPath);
  } catch {
    return null;
  }
  if (buf.length < HEADER_BYTES || buf.toString('ascii', 0, 8) !== MAGIC) return null;
  if (buf.readDoubleLE(20) !== stat.size || buf.readDoubleLE(28) !== stat.mtimeMs) return null;
  const sampleRate = buf.readUInt32LE(8);
  const loopFrames = buf.readUInt32LE(12);
  const levelCount = buf.readUInt32LE(16);
  const levels: PeakLevelData[] = [];
  let offset = HEADER_BYTES;
  for (let i = 0; i < levelCount; i++) {
    if (offset + 8 > buf.length) return null;
    const samplesPerPeak = buf.readUInt32LE(offset);
    const n = buf.readUInt32LE(offset + 4);
    offset += 8;
    if (offset + n * 8 > buf.length) return null;
    // Copy out (aligned, detached from the file buffer).
    const min = new Float32Array(n);
    const max = new Float32Array(n);
    for (let k = 0; k < n; k++) min[k] = buf.readFloatLE(offset + k * 4);
    offset += n * 4;
    for (let k = 0; k < n; k++) max[k] = buf.readFloatLE(offset + k * 4);
    offset += n * 4;
    levels.push({ samplesPerPeak, min, max });
  }
  return { loopFrames, sampleRate, levels };
}

const inflight = new Map<string, Promise<StemPeaksData | null>>();

/** A stem's peaks: the sidecar (beside it, or at `sidecarPath`), else computed (once, even when asked concurrently) and cached. */
export function stemPeaks(stemPath: string, sidecarPath?: string): Promise<StemPeaksData | null> {
  const cached = readPeaksSidecar(stemPath, sidecarPath);
  if (cached) return Promise.resolve(cached);
  const running = inflight.get(stemPath);
  if (running) return running;
  const work = (async (): Promise<StemPeaksData | null> => {
    try {
      if (!fs.existsSync(stemPath)) return null;
      const data = await computeStemPeaks(stemPath);
      try {
        writePeaksSidecar(stemPath, data, sidecarPath);
      } catch (err) {
        console.warn(`[StemPeaks] could not cache ${stemPath}:`, err);
      }
      return data;
    } catch (err) {
      console.warn(`[StemPeaks] ${stemPath}:`, err);
      return null;
    } finally {
      inflight.delete(stemPath);
    }
  })();
  inflight.set(stemPath, work);
  return work;
}
