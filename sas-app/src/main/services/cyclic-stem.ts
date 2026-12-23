/**
 * Cyclic steady-state stems + their cold / tail sidecars (S-054, S-069;
 * local-arranger plan §3).
 *
 * S&S plays a scene by looping the composition Edit's transport over clips
 * that span exactly one loop. From the second pass on, bar 1 therefore
 * carries the previous pass's reverb, delay and release tails. A per-layer
 * stem rendered cold from time 0 does not, so tiling it (the arranger, the
 * cloud, Ableton) sounds different at every loop seam.
 *
 * The engine renders the loop with `passes: 'auto'` (S-088): ONE loop of
 * content, played P times back to back, then a tail allowance
 * (`passTailBars`) as time. For a linear chain P = 1 (the fold below is
 * exact, and the render is byte-identical to the old loop + tail request);
 * for anything nonlinear (a compressor or saturator after a reverb, the
 * Sampler's same-note voice cut, automation) P > 1, and the LAST pass is the
 * steady state literally — the previous passes' tails went through the chain
 * together with it, as they do when the transport loops. That ONE render
 * yields three files (N = `passes.loopFrames`):
 *
 *   CYCLIC  P = 1: the render wrapped onto one loop — overlap-add with a
 *           period of one loop, `out[t] = Σ_k render[t + k·N]`, exactly what
 *           the transport's wrap does to the tail of a linear chain (reverb,
 *           delay, EQ, a voice's release): the steady-state pass sample for
 *           sample. P > 1: render[(P−1)·N, P·N), the literal last pass.
 *           Plays every pass after a run's first seam.
 *   COLD    render[0, N): the first pass, with no tail from a pass that
 *           never happened. Plays from a run's start to its first seam, so a
 *           layer's entry has no "ghost" tail.
 *   TAIL    render[P·N, end): what rings after the last pass (the
 *           steady-state decay, earlier passes' tails included) — trimmed at
 *           the point after which it stays ≤ −90 dBFS, faded to zero, capped
 *           at 8 s; none when the layer leaves no tail. Plays when a run ends
 *           on a seam.
 *
 * The three share ONE gain: the wrapped sum can peak above the render's own
 * peak, so a single pure gain brings the CYCLIC file down to the −0.3 dBFS
 * ceiling when needed and is applied to all three (`trimDb`; callers add it to
 * the engine's trim, and one clip gain −appliedTrimDb then fits every file).
 * 24-bit PCM, no normalization, no limiter, no dither (rounding sits at
 * −144 dBFS).
 */
import { createHash } from 'crypto';
import { retryOnBusy } from '../../shared/retry-fs';
import * as fsSync from 'fs';
import * as fs from 'fs/promises';

import { encodePcm, linearToDb } from '../utils/wav-internals';

/**
 * Bump when the fold (or its tail allowance) changes the stem bytes.
 * 2 (S-088): literal passes (`passes: 'auto'`) for nonlinear chains; tails
 * rendered as time down to the floor.
 */
export const CYCLIC_STEM_VERSION = 2;

/** Tail captured past the loop end: tails longer than this are below hearing. */
export const CYCLIC_TAIL_SECONDS = 8;

/** Bit-honest clip-safety ceiling — the same −0.3 dBFS the engine trims to. */
export const CYCLIC_CEILING_DB = -0.3;

/** A TAIL ends where it stays at or below this level for good. */
export const CYCLIC_TAIL_FLOOR_DB = -90;

/** The TAIL file's closing fade to zero. */
export const CYCLIC_TAIL_FADE_SECONDS = 0.01;

/** Whole bars of tail allowance for a bar of `barSeconds` (at least one bar). */
export function cyclicTailBars(barSeconds: number): number {
  if (!Number.isFinite(barSeconds) || barSeconds <= 0) return 1;
  return Math.max(1, Math.ceil(CYCLIC_TAIL_SECONDS / barSeconds - 1e-9));
}

export interface DecodedWav {
  channels: number;
  sampleRate: number;
  frames: number;
  /** Interleaved samples, nominally in [-1, 1]. */
  samples: Float64Array;
}

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

/**
 * Decode a RIFF/WAVE buffer: integer PCM 16/24/32, IEEE float 32/64, plain or
 * WAVE_FORMAT_EXTENSIBLE (the engine's float intermediate may be either).
 */
export function decodeWav(buffer: Buffer): DecodedWav {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('decodeWav: not a RIFF/WAVE file');
  }
  let offset = 12;
  let format = -1;
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  let dataOffset = -1;
  let dataSize = 0;
  while (offset + 8 <= buffer.length) {
    const tag = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (tag === 'fmt ') {
      format = buffer.readUInt16LE(offset + 8);
      channels = buffer.readUInt16LE(offset + 10);
      sampleRate = buffer.readUInt32LE(offset + 12);
      bits = buffer.readUInt16LE(offset + 22);
      if (format === WAVE_FORMAT_EXTENSIBLE && size >= 26) {
        // SubFormat GUID — its first two bytes carry the real format code.
        format = buffer.readUInt16LE(offset + 8 + 24);
      }
    } else if (tag === 'data') {
      dataOffset = offset + 8;
      // A writer that never patched the size (or a streamed file) — take the rest.
      dataSize = Math.min(size, buffer.length - dataOffset);
      break;
    }
    offset += 8 + size + (size % 2);
  }
  if (format < 0) throw new Error("decodeWav: missing 'fmt ' chunk");
  if (dataOffset < 0) throw new Error("decodeWav: missing 'data' chunk");
  if (channels <= 0) throw new Error('decodeWav: zero channels');

  const bytes = bits / 8;
  const count = Math.floor(dataSize / bytes);
  const frames = Math.floor(count / channels);
  const samples = new Float64Array(frames * channels);
  const n = frames * channels;
  const base = dataOffset;

  if (format === WAVE_FORMAT_IEEE_FLOAT && bits === 32) {
    for (let i = 0; i < n; i++) samples[i] = buffer.readFloatLE(base + i * 4);
  } else if (format === WAVE_FORMAT_IEEE_FLOAT && bits === 64) {
    for (let i = 0; i < n; i++) samples[i] = buffer.readDoubleLE(base + i * 8);
  } else if (format === WAVE_FORMAT_PCM && bits === 16) {
    for (let i = 0; i < n; i++) samples[i] = buffer.readInt16LE(base + i * 2) / 0x8000;
  } else if (format === WAVE_FORMAT_PCM && bits === 24) {
    for (let i = 0; i < n; i++) {
      const off = base + i * 3;
      const u = buffer[off] | (buffer[off + 1] << 8) | (buffer[off + 2] << 16);
      samples[i] = (u & 0x800000 ? u - 0x1000000 : u) / 0x800000;
    }
  } else if (format === WAVE_FORMAT_PCM && bits === 32) {
    for (let i = 0; i < n; i++) samples[i] = buffer.readInt32LE(base + i * 4) / 0x80000000;
  } else {
    throw new Error(`decodeWav: unsupported format ${format} at ${bits} bits`);
  }
  return { channels, sampleRate, frames, samples };
}

/**
 * Frames in a WAV file, read from its header alone (`fmt ` block align and
 * the `data` chunk size) — no sample data is read.
 */
export function wavFrameCount(filePath: string): number {
  const fd = fsSync.openSync(filePath, 'r');
  try {
    const head = Buffer.alloc(12);
    fsSync.readSync(fd, head, 0, 12, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(`wavFrameCount: not a RIFF/WAVE file: ${filePath}`);
    }
    const fileSize = fsSync.fstatSync(fd).size;
    let offset = 12;
    let blockAlign = 0;
    const chunk = Buffer.alloc(8);
    while (offset + 8 <= fileSize) {
      fsSync.readSync(fd, chunk, 0, 8, offset);
      const tag = chunk.toString('ascii', 0, 4);
      const size = chunk.readUInt32LE(4);
      if (tag === 'fmt ') {
        const fmt = Buffer.alloc(16);
        fsSync.readSync(fd, fmt, 0, 16, offset + 8);
        blockAlign = fmt.readUInt16LE(12);
      } else if (tag === 'data') {
        if (blockAlign <= 0) throw new Error(`wavFrameCount: data before fmt in ${filePath}`);
        return Math.floor(Math.min(size, fileSize - offset - 8) / blockAlign);
      }
      offset += 8 + size + (size % 2);
    }
    throw new Error(`wavFrameCount: no data chunk in ${filePath}`);
  } finally {
    fsSync.closeSync(fd);
  }
}

/**
 * Wrap interleaved samples onto `loopFrames` frames: every frame past the loop
 * end is added to the frame one (or more) loops earlier. The input must hold
 * at least one whole loop.
 */
export function foldToLoop(samples: Float64Array, channels: number, loopFrames: number): Float64Array {
  const frames = Math.floor(samples.length / channels);
  if (frames < loopFrames) {
    throw new Error(`foldToLoop: render (${frames} frames) is shorter than one loop (${loopFrames} frames)`);
  }
  const out = new Float64Array(loopFrames * channels);
  out.set(samples.subarray(0, loopFrames * channels));
  for (let start = loopFrames; start < frames; start += loopFrames) {
    const end = Math.min(frames, start + loopFrames);
    const offset = start * channels;
    const length = (end - start) * channels;
    for (let i = 0; i < length; i++) out[i] += samples[offset + i];
  }
  return out;
}

/** A plain WAVE_FORMAT_PCM file — readable by every consumer of the stems. */
function encodePcmWav(samples: Float64Array, channels: number, sampleRate: number, bitDepth: number): Buffer {
  const pcm = encodePcm(samples, bitDepth);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(WAVE_FORMAT_PCM, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * (bitDepth / 8), 28);
  header.writeUInt16LE(channels * (bitDepth / 8), 32);
  header.writeUInt16LE(bitDepth, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export interface CyclicStemOptions {
  /** One loop, in seconds (bars × quarter notes per bar × 60 / bpm). */
  loopSeconds: number;
  /** Integer PCM depth of the written stems (16 | 24 | 32). */
  bitDepth: number;
  /** Clip-safety ceiling in dBFS (default −0.3). */
  ceilingDb?: number;
  /**
   * The engine's pass report (`result.passes`, S-088): P passes of N frames.
   * Absent = one pass (the fold), N from `loopSeconds`.
   */
  passes?: { count: number; loopFrames: number };
}

/** Where the three files of one stem go. */
export interface CyclicStemPaths {
  cyclicPath: string;
  coldPath: string;
  tailPath: string;
}

export interface WrittenStemFile {
  path: string;
  sha256: string;
  sizeBytes: number;
  frames: number;
}

export interface CyclicStemResult {
  cyclic: WrittenStemFile;
  cold: WrittenStemFile;
  /** Null when nothing rings past the loop (no file is written). */
  tail: WrittenStemFile | null;
  /** One loop, in frames: the length of CYCLIC and COLD. */
  frames: number;
  sampleRate: number;
  channels: number;
  /** Peak of the wrapped (CYCLIC) signal BEFORE any trim, dBFS (−140 for silence). */
  peakDb: number;
  /** Pure gain applied to all three files to keep CYCLIC under the ceiling (dB ≤ 0). */
  trimDb: number;
}

/**
 * Frames of `tail` (interleaved) to keep: up to the last frame above the
 * floor, capped at `maxFrames`. 0 = nothing rings.
 */
export function tailKeepFrames(tail: Float64Array, channels: number, floorLinear: number, maxFrames: number): number {
  const frames = Math.floor(tail.length / channels);
  for (let f = Math.min(frames, maxFrames) - 1; f >= 0; f--) {
    for (let c = 0; c < channels; c++) {
      if (Math.abs(tail[f * channels + c]) > floorLinear) return f + 1;
    }
  }
  return 0;
}

/** Raised-cosine fade to exactly zero over the last `fadeFrames` frames (in place). */
function fadeOutToZero(samples: Float64Array, channels: number, fadeFrames: number): void {
  const frames = Math.floor(samples.length / channels);
  const n = Math.min(fadeFrames, frames);
  for (let i = 0; i < n; i++) {
    const f = frames - n + i;
    const g = 0.5 * (1 + Math.cos((Math.PI * (i + 1)) / n));
    for (let c = 0; c < channels; c++) samples[f * channels + c] *= g;
  }
}

/** Write a 24-bit (or `bitDepth`) PCM file atomically; report its bytes. */
async function writeStemFile(
  filePath: string,
  samples: Float64Array,
  channels: number,
  sampleRate: number,
  bitDepth: number
): Promise<WrittenStemFile> {
  const bytes = encodePcmWav(samples, channels, sampleRate, bitDepth);
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, bytes);
  await retryOnBusy(() => fs.rename(tmpPath, filePath));
  return {
    path: filePath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
    frames: Math.floor(samples.length / channels),
  };
}

/**
 * Read the engine's (loop + tail) render and write its CYCLIC, COLD and TAIL
 * files (see the header), each atomically (tmp + rename). The input file is
 * left in place; the caller owns it.
 */
export async function writeCyclicStems(
  inputPath: string,
  paths: CyclicStemPaths,
  opts: CyclicStemOptions
): Promise<CyclicStemResult> {
  const decoded = decodeWav(await fs.readFile(inputPath));
  const { channels, sampleRate } = decoded;
  const loopFrames = opts.passes ? opts.passes.loopFrames : Math.round(opts.loopSeconds * sampleRate);
  const passCount = opts.passes ? Math.max(1, Math.floor(opts.passes.count)) : 1;
  if (loopFrames <= 0) throw new Error(`writeCyclicStems: loop length ${opts.loopSeconds}s is empty`);
  if (decoded.frames < loopFrames * passCount) {
    throw new Error(
      passCount === 1
        ? `writeCyclicStems: render (${decoded.frames} frames) is shorter than one loop (${loopFrames} frames)`
        : `writeCyclicStems: render (${decoded.frames} frames) is shorter than ${passCount} loop passes (${loopFrames} frames each)`
    );
  }
  // P = 1: the fold. P > 1: the literal last pass (S-088).
  const cyclic =
    passCount === 1
      ? foldToLoop(decoded.samples, channels, loopFrames)
      : decoded.samples.slice((passCount - 1) * loopFrames * channels, passCount * loopFrames * channels);
  const cold = decoded.samples.slice(0, loopFrames * channels);
  const tailAll = decoded.samples.subarray(passCount * loopFrames * channels);

  let peak = 0;
  for (let i = 0; i < cyclic.length; i++) {
    const a = Math.abs(cyclic[i]);
    if (a > peak) peak = a;
  }
  const ceiling = Math.pow(10, (opts.ceilingDb ?? CYCLIC_CEILING_DB) / 20);
  const gain = peak > ceiling ? ceiling / peak : 1;
  const trimDb = gain < 1 ? 20 * Math.log10(gain) : 0;
  if (gain < 1) {
    for (let i = 0; i < cyclic.length; i++) cyclic[i] *= gain;
    for (let i = 0; i < cold.length; i++) cold[i] *= gain;
  }

  // The tail is measured AFTER the shared gain: "≤ −90 dBFS" is about the
  // bytes that get written.
  const floor = Math.pow(10, CYCLIC_TAIL_FLOOR_DB / 20);
  const scaledTail = Float64Array.from(tailAll, (v: number): number => v * gain);
  const keep = tailKeepFrames(scaledTail, channels, floor, Math.round(CYCLIC_TAIL_SECONDS * sampleRate));
  let tail: WrittenStemFile | null = null;
  if (keep > 0) {
    const kept = scaledTail.slice(0, keep * channels);
    fadeOutToZero(kept, channels, Math.max(1, Math.round(CYCLIC_TAIL_FADE_SECONDS * sampleRate)));
    tail = await writeStemFile(paths.tailPath, kept, channels, sampleRate, opts.bitDepth);
  } else {
    await fs.rm(paths.tailPath, { force: true }); // a stale tail of an earlier render
  }

  return {
    cyclic: await writeStemFile(paths.cyclicPath, cyclic, channels, sampleRate, opts.bitDepth),
    cold: await writeStemFile(paths.coldPath, cold, channels, sampleRate, opts.bitDepth),
    tail,
    frames: loopFrames,
    sampleRate,
    channels,
    peakDb: linearToDb(peak),
    trimDb,
  };
}

/**
 * Re-write engine renders as ONE stem-format file at a pure gain (S-063b edge
 * renders): decoded, concatenated in order (an entry's window, then its own
 * tail), scaled by `gainDb` (the layer stem's own clip-safety trim, so every
 * file of the layer plays at the same level under the track's one clip gain),
 * and encoded as integer PCM at `bitDepth` — the format of the layer's other
 * stem files. Atomic (tmp + rename).
 */
export async function writeScaledStemFile(
  sourcePaths: string | readonly string[],
  targetPath: string,
  gainDb: number,
  bitDepth: number
): Promise<WrittenStemFile> {
  const sources = typeof sourcePaths === 'string' ? [sourcePaths] : sourcePaths;
  if (sources.length === 0) throw new Error('writeScaledStemFile: no source');
  const parts: DecodedWav[] = [];
  for (const source of sources) parts.push(decodeWav(await fs.readFile(source)));
  const { channels, sampleRate } = parts[0];
  for (const part of parts) {
    if (part.channels !== channels || part.sampleRate !== sampleRate) {
      throw new Error(`writeScaledStemFile: ${part.channels} ch @ ${part.sampleRate} Hz vs ${channels} ch @ ${sampleRate} Hz`);
    }
  }
  const gain = 10 ** (gainDb / 20);
  const samples = new Float64Array(parts.reduce((n: number, p: DecodedWav): number => n + p.samples.length, 0));
  let at = 0;
  for (const part of parts) {
    if (gain === 1) samples.set(part.samples, at);
    else for (let i = 0; i < part.samples.length; i++) samples[at + i] = part.samples[i] * gain;
    at += part.samples.length;
  }
  return writeStemFile(targetPath, samples, channels, sampleRate, bitDepth);
}

/**
 * Write interleaved samples as a 32-bit IEEE-float WAV (WAVE_FORMAT_IEEE_FLOAT
 * with a `fact` chunk), atomically (tmp + rename). For renders that must not
 * be re-quantized — the S-063b treatment clips, whose gain and envelope are
 * baked in.
 */
export async function writeFloatWav(filePath: string, samples: Float64Array, channels: number, sampleRate: number): Promise<WrittenStemFile> {
  const data = Buffer.alloc(samples.length * 4);
  for (let i = 0; i < samples.length; i++) data.writeFloatLE(samples[i], i * 4);
  const frames = Math.floor(samples.length / channels);
  const header = Buffer.alloc(58);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(50 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(18, 16);
  header.writeUInt16LE(WAVE_FORMAT_IEEE_FLOAT, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 4, 28);
  header.writeUInt16LE(channels * 4, 32);
  header.writeUInt16LE(32, 34);
  header.writeUInt16LE(0, 36); // cbSize
  header.write('fact', 38, 'ascii');
  header.writeUInt32LE(4, 42);
  header.writeUInt32LE(frames, 46);
  header.write('data', 50, 'ascii');
  header.writeUInt32LE(data.length, 54);
  const bytes = Buffer.concat([header, data]);
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, bytes);
  await retryOnBusy(() => fs.rename(tmpPath, filePath));
  return { path: filePath, sha256: createHash('sha256').update(bytes).digest('hex'), sizeBytes: bytes.length, frames };
}
