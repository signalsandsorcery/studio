/**
 * S-615 / S-620: an audio file's rate and length from its header only (WAV / AIFF / AIFF-C), for stage A's "audio clip
 * loop not carried" check (a v1 clip longer than its file) and to carry a v1 clip's start and length in frames. Reads at most HEADER_BYTES of the cloned copy in the run folder;
 * never the sample data, never a source outside the run. Anything it cannot read for certain is null (the check is
 * then skipped: a report, never a refusal, D-403).
 */
import * as fs from 'fs';

/** How much of a file the header walk may read (fmt/COMM sit before the data, after any JUNK/bext/iXML chunks). */
export const HEADER_BYTES = 1 << 20;

/** IEEE 754 80-bit extended (AIFF's sampleRate), big endian. */
export function extended80(b: Buffer, at: number): number {
  const exp = ((b[at] as number) & 0x7f) * 256 + (b[at + 1] as number);
  const hi = b.readUInt32BE(at + 2);
  const lo = b.readUInt32BE(at + 6);
  if (exp === 0 && hi === 0 && lo === 0) return 0;
  return (hi * 2 ** 32 + lo) * 2 ** (exp - 16383 - 63) * ((b[at] as number) & 0x80 ? -1 : 1);
}

/** A file's clock and length as its header declares them. */
export interface AudioHeader {
  rate: number;
  frames: number;
}

/** Seconds of audio a WAV or AIFF header declares, or null (another format, RF64, a truncated or odd header). */
export function audioSecondsOfHeader(b: Buffer): number | null {
  const h = audioHeaderOf(b);
  return h ? h.frames / h.rate : null;
}

/** The rate and frame count a WAV or AIFF header declares, or null (another format, RF64, a truncated or odd header). */
export function audioHeaderOf(b: Buffer, fileSize: number = Number.POSITIVE_INFINITY): AudioHeader | null {
  if (b.length < 12) return null;
  const tag = b.toString('ascii', 0, 4);
  if (tag === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE') {
    let rate = 0;
    let align = 0;
    for (let i = 12; i + 8 <= b.length; ) {
      const id = b.toString('ascii', i, i + 4);
      const n = b.readUInt32LE(i + 4);
      if (id === 'fmt ' && i + 8 + 16 <= b.length) {
        rate = b.readUInt32LE(i + 12);
        align = b.readUInt16LE(i + 20);
      } else if (id === 'data') {
        // S-615 r3 NIT: a data size past the file's end (a truncated or streaming-written file) counts what is there
        const bytes = Math.max(0, Math.min(n, fileSize - (i + 8)));
        return rate > 0 && align > 0 ? { rate, frames: Math.floor(bytes / align) } : null;
      }
      i += 8 + n + (n & 1);
    }
    return null;
  }
  if (tag === 'FORM' && ['AIFF', 'AIFC'].includes(b.toString('ascii', 8, 12))) {
    for (let i = 12; i + 8 <= b.length; ) {
      const id = b.toString('ascii', i, i + 4);
      const n = b.readUInt32BE(i + 4);
      if (id === 'COMM' && i + 8 + 18 <= b.length) {
        const frames = b.readUInt32BE(i + 10);
        const rate = extended80(b, i + 16);
        return rate > 0 && Number.isFinite(rate) ? { rate, frames } : null;
      }
      i += 8 + n + (n & 1);
    }
  }
  return null;
}

/** The header duration of one file (see audioSecondsOfHeader), or null when it cannot be read. */
export function audioFileSeconds(file: string): number | null {
  const h = audioFileHeader(file);
  return h ? h.frames / h.rate : null;
}

/** The header of one file (see audioHeaderOf), or null when it cannot be read. */
export function audioFileHeader(file: string): AudioHeader | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEADER_BYTES);
    const n = fs.readSync(fd, buf, 0, HEADER_BYTES, 0);
    return audioHeaderOf(buf.subarray(0, n), fs.fstatSync(fd).size);
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
