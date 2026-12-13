/**
 * Shared WAV I/O primitives used by post-render audio utilities
 * (`wav-normalize.ts`, `wav-mastering.ts`). Extracted so multiple
 * mastering passes don't have to duplicate the RIFF/PCM read+write code.
 *
 * Scope: integer-PCM RIFF/WAVE files only — 16/24/32-bit, mono or stereo.
 * Floats and exotic formats are rejected. Preserves the source `fmt `
 * chunk verbatim so vanilla PCM vs WAVE_FORMAT_EXTENSIBLE survives a
 * read/modify/write round-trip unchanged.
 */

import * as fs from 'fs/promises';

export interface WavInfo {
  formatChunk: Buffer;
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitDepth: number;
  dataOffset: number;
  dataSize: number;
}

export async function readWavInfo(filePath: string): Promise<{ buffer: Buffer; info: WavInfo }> {
  const buffer = await fs.readFile(filePath);
  if (buffer.length < 44) {
    throw new Error(`WAV file too small: ${filePath}`);
  }
  if (buffer.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error(`Not a RIFF file: ${filePath}`);
  }
  if (buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`Not a WAVE file: ${filePath}`);
  }

  let offset = 12;
  let formatChunk: Buffer | null = null;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitDepth = 0;
  let dataOffset = -1;
  let dataSize = -1;

  while (offset + 8 <= buffer.length) {
    const tag = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (tag === 'fmt ') {
      formatChunk = buffer.subarray(offset, offset + 8 + size);
      audioFormat = buffer.readUInt16LE(offset + 8);
      channels = buffer.readUInt16LE(offset + 10);
      sampleRate = buffer.readUInt32LE(offset + 12);
      bitDepth = buffer.readUInt16LE(offset + 22);
    } else if (tag === 'data') {
      dataOffset = offset + 8;
      dataSize = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }

  if (!formatChunk) throw new Error(`Missing 'fmt ' chunk: ${filePath}`);
  if (dataOffset < 0 || dataSize < 0) throw new Error(`Missing 'data' chunk: ${filePath}`);

  return {
    buffer,
    info: { formatChunk, audioFormat, channels, sampleRate, bitDepth, dataOffset, dataSize },
  };
}

/**
 * Decode PCM bytes to a Float64Array normalized to [-1, 1).
 * Supports 16-bit, 24-bit, and 32-bit integer PCM (little-endian).
 */
export function decodePcm(buffer: Buffer, info: WavInfo): Float64Array {
  const bytesPerSample = info.bitDepth / 8;
  const sampleCount = info.dataSize / bytesPerSample;
  const out = new Float64Array(sampleCount);
  const base = info.dataOffset;

  if (info.bitDepth === 16) {
    const scale = 1 / 0x8000;
    for (let i = 0; i < sampleCount; i++) {
      out[i] = buffer.readInt16LE(base + i * 2) * scale;
    }
  } else if (info.bitDepth === 24) {
    const scale = 1 / 0x800000;
    for (let i = 0; i < sampleCount; i++) {
      const off = base + i * 3;
      const b0 = buffer[off];
      const b1 = buffer[off + 1];
      const b2 = buffer[off + 2];
      const u = b0 | (b1 << 8) | (b2 << 16);
      const signed = u & 0x800000 ? u - 0x1000000 : u;
      out[i] = signed * scale;
    }
  } else if (info.bitDepth === 32) {
    const scale = 1 / 0x80000000;
    for (let i = 0; i < sampleCount; i++) {
      out[i] = buffer.readInt32LE(base + i * 4) * scale;
    }
  } else {
    throw new Error(`Unsupported bit depth: ${info.bitDepth}`);
  }
  return out;
}

/**
 * Encode a Float64Array in [-1, 1] back to little-endian integer PCM.
 * Values outside [-1, 1] are clamped at the integer min/max (belt and
 * suspenders — caller should have applied the ceiling already).
 */
export function encodePcm(samples: Float64Array, bitDepth: number): Buffer {
  const bytesPerSample = bitDepth / 8;
  const out = Buffer.alloc(samples.length * bytesPerSample);

  if (bitDepth === 16) {
    for (let i = 0; i < samples.length; i++) {
      const v = Math.round(samples[i] * 0x8000);
      const clamped = v > 0x7fff ? 0x7fff : v < -0x8000 ? -0x8000 : v;
      out.writeInt16LE(clamped, i * 2);
    }
  } else if (bitDepth === 24) {
    const max24 = 0x7fffff;
    const min24 = -0x800000;
    for (let i = 0; i < samples.length; i++) {
      const v = Math.round(samples[i] * 0x800000);
      const clamped = v > max24 ? max24 : v < min24 ? min24 : v;
      const u = clamped < 0 ? clamped + 0x1000000 : clamped;
      const off = i * 3;
      out[off] = u & 0xff;
      out[off + 1] = (u >> 8) & 0xff;
      out[off + 2] = (u >> 16) & 0xff;
    }
  } else if (bitDepth === 32) {
    for (let i = 0; i < samples.length; i++) {
      const v = Math.round(samples[i] * 0x80000000);
      const clamped = v > 0x7fffffff ? 0x7fffffff : v < -0x80000000 ? -0x80000000 : v;
      out.writeInt32LE(clamped, i * 4);
    }
  } else {
    throw new Error(`Unsupported bit depth: ${bitDepth}`);
  }
  return out;
}

/**
 * Write a RIFF/WAVE file preserving a source fmt chunk.
 */
export async function writeWav(
  outputPath: string,
  formatChunk: Buffer,
  pcm: Buffer,
): Promise<void> {
  const riffSize = 4 /* WAVE */ + formatChunk.length + 8 /* data header */ + pcm.length;
  const header = Buffer.alloc(12 + formatChunk.length + 8);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(riffSize, 4);
  header.write('WAVE', 8, 'ascii');
  formatChunk.copy(header, 12);
  const dataOff = 12 + formatChunk.length;
  header.write('data', dataOff, 'ascii');
  header.writeUInt32LE(pcm.length, dataOff + 4);
  await fs.writeFile(outputPath, Buffer.concat([header, pcm]));
}

export function linearToDb(linear: number): number {
  if (linear <= 0) return -140;
  return 20 * Math.log10(linear);
}
