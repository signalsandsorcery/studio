/**
 * Streaming WAV access for arrangement exports (S-062). A multi-minute 32-bit
 * stem is ~100 MB, so exports never decode whole files: they read frames in
 * chunks from the data chunk.
 *
 *  - `openWav` parses the header (PCM 16/24/32-bit, IEEE float 32, and
 *    WAVE_FORMAT_EXTENSIBLE with either subtype).
 *  - `readFrames` returns interleaved samples in [-1, 1] as Float32Array.
 *  - `nullTest` sums stems frame by frame against the Mix: the residual's peak
 *    in dBFS and its RMS relative to the Mix (plan §8: stems must sum to the
 *    Mix within −60 dB).
 *  - `lastAudibleFrame` finds where the song's tail falls below a floor
 *    (−90 dBFS) and `truncateWav` trims a file to a frame count in place (the
 *    data chunk must be the file's last chunk, as the engine writes it).
 */
import * as fs from 'fs';
import { retryOnBusy } from '../../../shared/retry-fs';

const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

export interface WavInfo {
  path: string;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  float: boolean;
  /** Byte offset of the data chunk's payload. */
  dataOffset: number;
  dataBytes: number;
  /** Byte offset of the data chunk's size field. */
  dataSizeOffset: number;
  frames: number;
  blockAlign: number;
  /** The data chunk is the last chunk of the file (safe to truncate in place). */
  dataIsLast: boolean;
}

export function openWav(path: string): WavInfo {
  const fd = fs.openSync(path, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(12);
    fs.readSync(fd, head, 0, 12, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(`${path}: not a RIFF/WAVE file`);
    }
    let offset = 12;
    let fmt: { format: number; channels: number; sampleRate: number; blockAlign: number; bits: number } | null = null;
    const chunk = Buffer.alloc(8);
    while (offset + 8 <= size) {
      fs.readSync(fd, chunk, 0, 8, offset);
      const id = chunk.toString('ascii', 0, 4);
      const len = chunk.readUInt32LE(4);
      if (id === 'fmt ') {
        const body = Buffer.alloc(Math.min(len, 40));
        fs.readSync(fd, body, 0, body.length, offset + 8);
        let format = body.readUInt16LE(0);
        if (format === WAVE_FORMAT_EXTENSIBLE && body.length >= 26) format = body.readUInt16LE(24); // SubFormat GUID's first 2 bytes
        fmt = {
          format,
          channels: body.readUInt16LE(2),
          sampleRate: body.readUInt32LE(4),
          blockAlign: body.readUInt16LE(12),
          bits: body.readUInt16LE(14),
        };
      } else if (id === 'data') {
        if (!fmt) throw new Error(`${path}: data before fmt`);
        const dataBytes = Math.min(len, size - offset - 8);
        const float = fmt.format === WAVE_FORMAT_IEEE_FLOAT;
        if (!float && fmt.format !== WAVE_FORMAT_PCM) throw new Error(`${path}: unsupported WAV format ${fmt.format}`);
        if (float && fmt.bits !== 32) throw new Error(`${path}: unsupported float WAV (${fmt.bits}-bit)`);
        if (!float && ![16, 24, 32].includes(fmt.bits)) throw new Error(`${path}: unsupported PCM WAV (${fmt.bits}-bit)`);
        if (fmt.channels === 0 || fmt.blockAlign !== (fmt.channels * fmt.bits) / 8) {
          throw new Error(`${path}: damaged WAV header (${fmt.channels} channels in ${fmt.blockAlign} bytes)`);
        }
        const padded = len + (len % 2);
        return {
          path,
          channels: fmt.channels,
          sampleRate: fmt.sampleRate,
          bitsPerSample: fmt.bits,
          float,
          dataOffset: offset + 8,
          dataBytes,
          dataSizeOffset: offset + 4,
          frames: Math.floor(dataBytes / fmt.blockAlign),
          blockAlign: fmt.blockAlign,
          dataIsLast: offset + 8 + padded >= size,
        };
      }
      offset += 8 + len + (len % 2);
    }
    throw new Error(`${path}: no data chunk`);
  } finally {
    fs.closeSync(fd);
  }
}

/** A reusable reader over one WAV (open file descriptor + scratch buffer). */
export class WavReader {
  readonly info: WavInfo;
  private readonly fd: number;
  private scratch: Buffer = Buffer.alloc(0);

  constructor(path: string) {
    this.info = openWav(path);
    this.fd = fs.openSync(path, 'r');
  }

  /** Interleaved samples of `count` frames from `startFrame` (short at the end). */
  read(startFrame: number, count: number): Float32Array {
    const { info } = this;
    const frames = Math.max(0, Math.min(count, info.frames - startFrame));
    const bytes = frames * info.blockAlign;
    if (this.scratch.length < bytes) this.scratch = Buffer.alloc(bytes);
    if (bytes > 0) fs.readSync(this.fd, this.scratch, 0, bytes, info.dataOffset + startFrame * info.blockAlign);
    const out = new Float32Array(frames * info.channels);
    const buf = this.scratch;
    const step = info.bitsPerSample / 8;
    for (let i = 0; i < out.length; i++) {
      const o = i * step;
      if (info.float) out[i] = buf.readFloatLE(o);
      else if (info.bitsPerSample === 16) out[i] = buf.readInt16LE(o) / 32768;
      else if (info.bitsPerSample === 24) out[i] = buf.readIntLE(o, 3) / 8388608;
      else out[i] = buf.readInt32LE(o) / 2147483648;
    }
    return out;
  }

  close(): void {
    fs.closeSync(this.fd);
  }
}

export const CHUNK_FRAMES = 65536;

function db(x: number): number {
  return x > 0 ? 20 * Math.log10(x) : -Infinity;
}

export interface NullTestResult {
  frames: number;
  /** max |Σ stems − Mix| in dBFS. */
  residualPeakDbfs: number;
  /** RMS(Σ stems − Mix) relative to RMS(Mix), dB. */
  residualRelativeDb: number;
  mixPeakDbfs: number;
  /** residualPeakDbfs ≤ thresholdDb. */
  pass: boolean;
  thresholdDb: number;
  /** Frame counts or channel layouts that differ from the Mix (the test still sums the overlap). */
  mismatches: string[];
}

/**
 * Σ stems vs the Mix, streamed. Stems must start at 0 and share the Mix's
 * channel count; a length mismatch is reported (and the missing tail counts
 * as silence).
 */
export function nullTest(stemPaths: readonly string[], mixPath: string, thresholdDb = -60): NullTestResult {
  const mix = new WavReader(mixPath);
  const stems = stemPaths.map((p) => new WavReader(p));
  try {
    const mismatches: string[] = [];
    for (const s of stems) {
      if (s.info.channels !== mix.info.channels) mismatches.push(`${s.info.path}: ${s.info.channels} ch vs the Mix's ${mix.info.channels}`);
      if (s.info.frames !== mix.info.frames) mismatches.push(`${s.info.path}: ${s.info.frames} frames vs the Mix's ${mix.info.frames}`);
      if (s.info.sampleRate !== mix.info.sampleRate) mismatches.push(`${s.info.path}: ${s.info.sampleRate} Hz vs the Mix's ${mix.info.sampleRate}`);
    }
    const ch = mix.info.channels;
    let resPeak = 0;
    let resSq = 0;
    let mixSq = 0;
    let mixPeak = 0;
    for (let start = 0; start < mix.info.frames; start += CHUNK_FRAMES) {
      const m = mix.read(start, CHUNK_FRAMES);
      const sum = new Float64Array(m.length);
      for (const s of stems) {
        if (s.info.channels !== ch) continue;
        const x = s.read(start, CHUNK_FRAMES);
        for (let i = 0; i < x.length && i < sum.length; i++) sum[i] += x[i];
      }
      for (let i = 0; i < m.length; i++) {
        const d = sum[i] - m[i];
        const ad = Math.abs(d);
        if (ad > resPeak) resPeak = ad;
        resSq += d * d;
        mixSq += m[i] * m[i];
        const am = Math.abs(m[i]);
        if (am > mixPeak) mixPeak = am;
      }
    }
    const residualPeakDbfs = db(resPeak);
    const residualRelativeDb = mixSq > 0 ? 10 * Math.log10(resSq / mixSq || Number.MIN_VALUE) : -Infinity;
    return {
      frames: mix.info.frames,
      residualPeakDbfs,
      residualRelativeDb,
      mixPeakDbfs: db(mixPeak),
      pass: residualPeakDbfs <= thresholdDb,
      thresholdDb,
      mismatches,
    };
  } finally {
    mix.close();
    for (const s of stems) s.close();
  }
}

/** The frame count up to (and including) the last frame above `floorDbfs` on any channel; 0 when silent. */
export function lastAudibleFrame(path: string, floorDbfs = -90): number {
  const reader = new WavReader(path);
  try {
    const floor = Math.pow(10, floorDbfs / 20);
    const ch = reader.info.channels;
    let last = -1;
    for (let start = 0; start < reader.info.frames; start += CHUNK_FRAMES) {
      const x = reader.read(start, CHUNK_FRAMES);
      for (let i = x.length - 1; i >= 0; i--) {
        if (Math.abs(x[i]) > floor) {
          last = start + Math.floor(i / ch);
          break;
        }
      }
    }
    return last + 1;
  } finally {
    reader.close();
  }
}

/** Trim a WAV to `frames` in place (header sizes rewritten, file truncated). */
export function truncateWav(path: string, frames: number): void {
  const info = openWav(path);
  if (frames >= info.frames) return;
  if (!info.dataIsLast) throw new Error(`${path}: the data chunk is not last; cannot truncate in place`);
  const dataBytes = frames * info.blockAlign;
  const fd = fs.openSync(path, 'r+');
  try {
    const u32 = Buffer.alloc(4);
    u32.writeUInt32LE(dataBytes, 0);
    fs.writeSync(fd, u32, 0, 4, info.dataSizeOffset);
    const end = info.dataOffset + dataBytes;
    const padded = end + (dataBytes % 2);
    if (padded > end) fs.writeSync(fd, Buffer.alloc(1), 0, 1, end); // RIFF pad byte
    u32.writeUInt32LE(padded - 8, 0);
    fs.writeSync(fd, u32, 0, 4, 4); // RIFF size
    fs.ftruncateSync(fd, padded);
  } finally {
    fs.closeSync(fd);
  }
}

/** Fade the last `frames` of a 32-bit float WAV to silence in place: the last one is 0. */
export function fadeOutWav(path: string, frames: number): void {
  const info = openWav(path);
  if (!info.float) throw new Error(`${path}: only a 32-bit float WAV is faded in place`);
  const length = Math.min(frames, info.frames);
  if (length === 0) return;
  const at = info.dataOffset + (info.frames - length) * info.blockAlign;
  const samples = Buffer.alloc(length * info.blockAlign);
  const fd = fs.openSync(path, 'r+');
  try {
    fs.readSync(fd, samples, 0, samples.length, at);
    for (let i = 0; i < samples.length / 4; i++) {
      const left = length - 1 - Math.floor(i / info.channels);
      samples.writeFloatLE(samples.readFloatLE(i * 4) * (left / length), i * 4);
    }
    fs.writeSync(fd, samples, 0, samples.length, at);
  } finally {
    fs.closeSync(fd);
  }
}

/** Writes a WAV again with 24 bits, in its place once it is whole. What is louder than 0 dBFS is cut there. Other work goes on between its parts. */
export async function toPcm24(path: string, signal?: AbortSignal): Promise<void> {
  const part = `${path}.24`, reader = new WavReader(path);
  try {
    const { channels, sampleRate, frames } = reader.info, dataBytes = frames * channels * 3;
    const head = Buffer.alloc(44);
    head.write('RIFF', 0, 'ascii'); head.writeUInt32LE(36 + dataBytes + (dataBytes % 2), 4); head.write('WAVEfmt ', 8, 'ascii');
    head.writeUInt32LE(16, 16); head.writeUInt16LE(WAVE_FORMAT_PCM, 20); head.writeUInt16LE(channels, 22);
    head.writeUInt32LE(sampleRate, 24); head.writeUInt32LE(sampleRate * channels * 3, 28); head.writeUInt16LE(channels * 3, 32); head.writeUInt16LE(24, 34);
    head.write('data', 36, 'ascii'); head.writeUInt32LE(dataBytes, 40);
    const fd = fs.openSync(part, 'w');
    try {
      fs.writeSync(fd, head);
      for (let start = 0; start < frames; start += CHUNK_FRAMES) {
        signal?.throwIfAborted();
        const samples = reader.read(start, CHUNK_FRAMES), bytes = Buffer.alloc(samples.length * 3);
        for (let i = 0; i < samples.length; i++) bytes.writeIntLE(Math.max(-8388608, Math.min(8388607, Math.round(samples[i] * 8388608))), i * 3, 3);
        fs.writeSync(fd, bytes);
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
      if (dataBytes % 2) fs.writeSync(fd, Buffer.alloc(1));
    } finally {
      fs.closeSync(fd);
    }
  } catch (error: unknown) {
    reader.close();
    fs.rmSync(part, { force: true });
    throw error;
  }
  reader.close();
  await retryOnBusy(() => fs.promises.rename(part, path));
}

/** Peak and RMS of a whole file (dBFS), streamed. */
export function measureWav(path: string): { peakDbfs: number; rmsDbfs: number; frames: number; channels: number; sampleRate: number } {
  const reader = new WavReader(path);
  try {
    let peak = 0;
    let sq = 0;
    let n = 0;
    for (let start = 0; start < reader.info.frames; start += CHUNK_FRAMES) {
      const x = reader.read(start, CHUNK_FRAMES);
      for (let i = 0; i < x.length; i++) {
        const a = Math.abs(x[i]);
        if (a > peak) peak = a;
        sq += x[i] * x[i];
      }
      n += x.length;
    }
    return {
      peakDbfs: db(peak),
      rmsDbfs: n > 0 ? 10 * Math.log10(sq / n || Number.MIN_VALUE) : -Infinity,
      frames: reader.info.frames,
      channels: reader.info.channels,
      sampleRate: reader.info.sampleRate,
    };
  } finally {
    reader.close();
  }
}
