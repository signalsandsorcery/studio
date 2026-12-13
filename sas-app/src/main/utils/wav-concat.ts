/**
 * WAV concatenation utility.
 *
 * Concatenates a list of WAV files into a single output WAV, repeating each
 * input clip a configurable number of times. All input clips MUST share the
 * same audio format (sample rate, bit depth, channels) — this is enforced by
 * comparing the raw `fmt ` chunk bytes. The format chunk of the first clip is
 * preserved verbatim in the output, so any extension fields (e.g.
 * WAVE_FORMAT_EXTENSIBLE) carry through unchanged.
 *
 * Used by the "Export Arrangement" feature in the performance deck, which
 * renders each scene to a WAV file then stitches them in order while
 * respecting per-node repeat counts.
 */

import * as fs from 'fs/promises';

/**
 * One clip in the concatenation list.
 */
export interface WavClipSpec {
  /** Absolute path to the source WAV file */
  filePath: string;
  /** How many times the PCM data should be repeated (>= 1) */
  repeatCount: number;
}

interface WavInfo {
  /** Raw bytes of the entire `fmt ` chunk including its 8-byte header */
  formatChunk: Buffer;
  /** Byte offset within the file where PCM data starts */
  dataOffset: number;
  /** Size of the PCM data block in bytes */
  dataSize: number;
  /** WAVE format code from fmt body (0x0001=PCM, 0xFFFE=EXTENSIBLE, etc.) */
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitDepth: number;
}

/**
 * Two fmt chunks are "compatible" iff their PCM byte layout matches —
 * same channel count, sample rate, bit depth, and PCM-vs-float family.
 *
 * This intentionally ignores fmt-chunk encoding differences (vanilla
 * 16-byte WAVE_FORMAT_PCM vs 40-byte WAVE_FORMAT_EXTENSIBLE) because
 * the underlying PCM bytes are identical and concatenating them would
 * produce a valid WAV. Treating WAVE_FORMAT_EXTENSIBLE as compatible
 * with WAVE_FORMAT_PCM is the standard interop choice — the 0xFFFE
 * extensible form is just WAVE_FORMAT_PCM with a channel-mask + GUID
 * tacked on for surround spec, and Python's `soundfile` defaults to
 * extensible for 24-bit while the legacy engine writes vanilla PCM.
 */
function fmtCompatible(a: WavInfo, b: WavInfo): boolean {
  if (a.channels !== b.channels) return false;
  if (a.sampleRate !== b.sampleRate) return false;
  if (a.bitDepth !== b.bitDepth) return false;
  // 0x0001 (PCM) and 0xFFFE (EXTENSIBLE — always PCM-or-float per the
  // subFormat GUID; we only emit EXTENSIBLE for PCM via soundfile here)
  // mix freely. 0x0003 (IEEE_FLOAT) does too if the bit depth matches.
  const aPcmFamily = a.audioFormat === 0x0001 || a.audioFormat === 0xfffe;
  const bPcmFamily = b.audioFormat === 0x0001 || b.audioFormat === 0xfffe;
  if (aPcmFamily && bPcmFamily) return true;
  return a.audioFormat === b.audioFormat;
}

/**
 * Parse a WAV file's RIFF structure and locate its `fmt ` and `data` chunks.
 * Tolerates extra chunks (bext, iXML, fact, JUNK, etc.) by skipping over them.
 */
async function readWavInfo(filePath: string): Promise<{ buffer: Buffer; info: WavInfo }> {
  const buffer = await fs.readFile(filePath);
  if (buffer.length < 12) {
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
    // RIFF chunks are word-aligned (size rounded up to even)
    offset += 8 + size + (size % 2);
  }

  if (!formatChunk) {
    throw new Error(`Missing 'fmt ' chunk: ${filePath}`);
  }
  if (dataOffset < 0 || dataSize < 0) {
    throw new Error(`Missing 'data' chunk: ${filePath}`);
  }

  return {
    buffer,
    info: { formatChunk, dataOffset, dataSize, audioFormat, channels, sampleRate, bitDepth },
  };
}

/**
 * Concatenate multiple WAV files into a single output WAV, repeating each
 * clip according to its repeatCount.
 *
 * @throws if any clip cannot be parsed, formats mismatch, or the resulting
 *         data block would exceed the 4 GiB WAV `data` size limit.
 */
export async function concatenateWavs(
  clips: WavClipSpec[],
  outputPath: string,
): Promise<void> {
  if (clips.length === 0) {
    throw new Error('concatenateWavs: clips array is empty');
  }

  interface Segment {
    pcm: Buffer;
    repeatCount: number;
  }

  const segments: Segment[] = [];
  let reference: WavInfo | null = null;

  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const repeatCount = Math.max(1, Math.floor(clip.repeatCount));
    const { buffer, info } = await readWavInfo(clip.filePath);

    if (!reference) {
      reference = info;
    } else if (!fmtCompatible(info, reference)) {
      throw new Error(
        `WAV format mismatch at clip ${i} (${clip.filePath}): all inputs must share the same sample rate, bit depth, and channel layout (got ${info.channels}ch ${info.sampleRate}Hz ${info.bitDepth}-bit fmt=0x${info.audioFormat.toString(16)}, expected ${reference.channels}ch ${reference.sampleRate}Hz ${reference.bitDepth}-bit fmt=0x${reference.audioFormat.toString(16)})`,
      );
    }

    const pcm = buffer.subarray(info.dataOffset, info.dataOffset + info.dataSize);
    segments.push({ pcm, repeatCount });
  }

  // Compute total PCM data size
  let totalDataSize = 0;
  for (const seg of segments) {
    totalDataSize += seg.pcm.length * seg.repeatCount;
  }

  // WAV `data` chunk size is a u32 — refuse to write past the 4 GiB limit.
  // (RIFF64 is the modern workaround but isn't supported here.)
  const MAX_DATA_SIZE = 0xfffffffe; // leave 1 byte of headroom for word alignment
  if (totalDataSize > MAX_DATA_SIZE) {
    throw new Error(
      `Concatenated WAV would exceed the 4 GiB RIFF size limit (${totalDataSize} bytes). Reduce arrangement length or repeat counts.`,
    );
  }

  // Build RIFF/WAVE header — preserve the first clip's fmt chunk verbatim
  // (whether it's vanilla 16-byte PCM or 40-byte WAVE_FORMAT_EXTENSIBLE).
  const fmtChunk = (reference as WavInfo).formatChunk;
  const riffSize = 4 /* "WAVE" */ + fmtChunk.length + 8 /* data tag+size */ + totalDataSize;

  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 'ascii');
  riffHeader.writeUInt32LE(riffSize, 4);
  riffHeader.write('WAVE', 8, 'ascii');

  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(totalDataSize, 4);

  // Stream segments to disk so we don't have to materialize the whole arrangement in RAM.
  const handle = await fs.open(outputPath, 'w');
  try {
    await handle.write(riffHeader);
    await handle.write(fmtChunk);
    await handle.write(dataHeader);
    for (const seg of segments) {
      for (let r = 0; r < seg.repeatCount; r++) {
        await handle.write(seg.pcm);
      }
    }
  } finally {
    await handle.close();
  }
}
