/**
 * WAV mixing utility.
 *
 * Averages N same-format WAV files sample-by-sample into a single output WAV.
 * Used by the transition render service (Phase 4) to combine per-lane WAVs
 * into the final mixed transition WAV that gets loaded into loop-b.
 *
 * Format match rules (same as `wav-concat.ts`):
 *   - All inputs must share sample rate, bit depth, channels.
 *   - The `fmt ` chunk of the first input is preserved verbatim in the output.
 *
 * Length handling:
 *   - Shorter inputs are zero-padded to the longest input's length. This keeps
 *     the transition's overall duration deterministic (always = longest lane)
 *     and lets lanes with trailing silence be trimmed without truncating the
 *     whole mix.
 *
 * Clip prevention:
 *   - Each output sample = sum(input samples) / N where N = number of inputs.
 *     This is a true average and never clips. Loudness is preserved if the
 *     caller already normalized each lane (the upstream SceneRenderer RMS
 *     pass takes care of that per stem).
 *
 * Supported PCM formats:
 *   - 16-bit signed little-endian (int16)
 *   - 24-bit signed little-endian (int24)
 *   - 32-bit signed little-endian (int32)
 * Float PCM (WAVE_FORMAT_IEEE_FLOAT) is out of scope for v1 — SceneRenderer
 * writes integer PCM only.
 */

import * as fs from 'fs/promises';

interface WavInfo {
  formatChunk: Buffer;         // raw fmt chunk bytes (header + body) — preserved verbatim
  dataOffset: number;          // byte offset of PCM start within the file
  dataSize: number;            // byte size of PCM block
  sampleRate: number;
  bitDepth: number;
  channels: number;
  audioFormat: number;         // 1 = PCM, 3 = IEEE_FLOAT, 0xfffe = EXTENSIBLE
}

async function readWavInfo(filePath: string): Promise<{ buffer: Buffer; info: WavInfo }> {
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
  let dataOffset = -1;
  let dataSize = -1;
  let audioFormat = 1;
  let channels = 2;
  // Parser-only fallback. Real value is overwritten when the fmt chunk is
  // read (the throw at line 82 prevents this default from leaking through).
  let sampleRate = 44100;
  let bitDepth = 16;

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
    offset += 8 + size + (size % 2);       // word alignment
  }

  if (!formatChunk) throw new Error(`Missing 'fmt ' chunk: ${filePath}`);
  if (dataOffset < 0 || dataSize < 0) throw new Error(`Missing 'data' chunk: ${filePath}`);

  return {
    buffer,
    info: { formatChunk, dataOffset, dataSize, audioFormat, channels, sampleRate, bitDepth },
  };
}

/**
 * Two fmt chunks are PCM-byte-compatible iff channels + sampleRate +
 * bitDepth match and both are PCM-family (vanilla 0x0001 or
 * EXTENSIBLE 0xFFFE — soundfile defaults to EXTENSIBLE for 24-bit).
 * Bytewise fmt-chunk equality would reject the legacy engine's vanilla output
 * mixed with sas_processor's EXTENSIBLE output even though their PCM
 * payloads are identical.
 */
function fmtCompatible(a: WavInfo, b: WavInfo): boolean {
  if (a.channels !== b.channels) return false;
  if (a.sampleRate !== b.sampleRate) return false;
  if (a.bitDepth !== b.bitDepth) return false;
  const aPcmFamily = a.audioFormat === 0x0001 || a.audioFormat === 0xfffe;
  const bPcmFamily = b.audioFormat === 0x0001 || b.audioFormat === 0xfffe;
  if (aPcmFamily && bPcmFamily) return true;
  return a.audioFormat === b.audioFormat;
}

export interface MixWavsOptions {
  /**
   * How to combine overlapping samples:
   *  - `'average'` (DEFAULT) — output = mean of inputs (`sum / N`). Never
   *    clips, but dilutes amplitude when lanes overlap. Legacy behavior;
   *    every existing caller (and any plan with no lane processors) keeps it,
   *    so output stays byte-identical.
   *  - `'sum'` — output = sum of inputs, peak-scaled to fit full-scale ONLY
   *    if the sum would clip. Preserves equal-power crossfade relationships
   *    (lanes carry their own gain envelopes via `lane-gain-envelope`);
   *    downstream `normalizeAndLimitWav` sets final loudness. Used by the
   *    transition renderer when any lane has processors.
   */
  mode?: 'average' | 'sum';
}

/**
 * Mix N WAV files of identical format into a single WAV.
 *
 * @throws if `inputs` is empty, formats mismatch, bit depth is unsupported,
 *         or the computed output would exceed the 4 GiB RIFF data limit.
 */
export async function mixWavs(
  inputs: string[],
  outputPath: string,
  opts?: MixWavsOptions,
): Promise<void> {
  const mode = opts?.mode ?? 'average';
  if (inputs.length === 0) {
    throw new Error('mixWavs: inputs array is empty');
  }

  // Read everything. In-memory is fine for v1 transitions (4 bars × few lanes).
  const loaded = await Promise.all(inputs.map(readWavInfo));
  const first = loaded[0].info;

  for (let i = 1; i < loaded.length; i++) {
    const cur = loaded[i].info;
    if (!fmtCompatible(cur, first)) {
      throw new Error(
        `WAV format mismatch at input ${i} (${inputs[i]}): all inputs must share the same sample rate, bit depth, and channel layout (got ${cur.channels}ch ${cur.sampleRate}Hz ${cur.bitDepth}-bit fmt=0x${cur.audioFormat.toString(16)}, expected ${first.channels}ch ${first.sampleRate}Hz ${first.bitDepth}-bit fmt=0x${first.audioFormat.toString(16)})`
      );
    }
  }

  const bytesPerSampleRaw = first.bitDepth / 8;
  if (bytesPerSampleRaw !== 2 && bytesPerSampleRaw !== 3 && bytesPerSampleRaw !== 4) {
    throw new Error(`Unsupported PCM bit depth: ${first.bitDepth} — only 16/24/32-bit are supported`);
  }
  const bytesPerSample: 2 | 3 | 4 = bytesPerSampleRaw;
  if (first.audioFormat !== 1 && first.audioFormat !== 0xfffe) {
    throw new Error(
      `Unsupported audio format 0x${first.audioFormat.toString(16)} — mixer only handles integer PCM`
    );
  }

  const frameBytes = bytesPerSample * first.channels;
  const longestDataSize = loaded.reduce((max, l) => Math.max(max, l.info.dataSize), 0);
  if (longestDataSize % frameBytes !== 0) {
    throw new Error(
      `Input data size (${longestDataSize}) is not a multiple of frame size (${frameBytes})`
    );
  }
  const totalFrames = longestDataSize / frameBytes;
  const totalSamples = totalFrames * first.channels;

  // 4 GiB RIFF guard.
  const MAX_DATA_SIZE = 0xfffffffe;
  if (longestDataSize > MAX_DATA_SIZE) {
    throw new Error(
      `Mixed WAV would exceed the 4 GiB RIFF size limit (${longestDataSize} bytes)`
    );
  }

  const out = Buffer.alloc(longestDataSize);
  const n = loaded.length;

  // Mix sample by sample. We read into a Float64 accumulator so rounding only
  // happens once per output sample.
  const sampleMin = bytesPerSample === 2 ? -32768 : bytesPerSample === 3 ? -8388608 : -2147483648;
  const sampleMax = bytesPerSample === 2 ? 32767 : bytesPerSample === 3 ? 8388607 : 2147483647;

  if (mode === 'sum') {
    // Sum mode: accumulate the summed signal, then scale to fit full-scale
    // ONLY if the peak would clip. This preserves equal-power crossfade
    // relationships baked into each lane's gain envelope (a true average
    // would halve a 2-lane overlap); the downstream normalize pass sets the
    // final loudness. Two passes so we know the peak before quantizing.
    const acc = new Float64Array(totalSamples);
    let peak = 0;
    for (let s = 0; s < totalSamples; s++) {
      const byteOffset = s * bytesPerSample;
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const dataSize = loaded[i].info.dataSize;
        // Zero-pad past each lane's own length.
        if (byteOffset + bytesPerSample > dataSize) continue;
        sum += readSignedLE(loaded[i].buffer, loaded[i].info.dataOffset + byteOffset, bytesPerSample);
      }
      acc[s] = sum;
      const a = sum < 0 ? -sum : sum;
      if (a > peak) peak = a;
    }
    const scale = peak > sampleMax ? sampleMax / peak : 1;
    for (let s = 0; s < totalSamples; s++) {
      let v = Math.round(acc[s] * scale);
      if (v > sampleMax) v = sampleMax;
      else if (v < sampleMin) v = sampleMin;
      writeSignedLE(out, s * bytesPerSample, bytesPerSample, v);
    }
  } else {
    // Average mode (legacy, byte-identical): output = mean of inputs.
    for (let s = 0; s < totalSamples; s++) {
      const byteOffset = s * bytesPerSample;
      let sum = 0;
      for (let i = 0; i < n; i++) {
        const buf = loaded[i].buffer;
        const dataOff = loaded[i].info.dataOffset;
        const dataSize = loaded[i].info.dataSize;
        // Zero-pad past each lane's own length.
        if (byteOffset + bytesPerSample > dataSize) continue;
        sum += readSignedLE(buf, dataOff + byteOffset, bytesPerSample);
      }
      let avg = Math.round(sum / n);
      if (avg > sampleMax) avg = sampleMax;
      else if (avg < sampleMin) avg = sampleMin;
      writeSignedLE(out, byteOffset, bytesPerSample, avg);
    }
  }

  // Emit.
  const fmtChunk = first.formatChunk;
  const riffSize = 4 /* "WAVE" */ + fmtChunk.length + 8 /* data header */ + longestDataSize;
  const riffHeader = Buffer.alloc(12);
  riffHeader.write('RIFF', 0, 'ascii');
  riffHeader.writeUInt32LE(riffSize, 4);
  riffHeader.write('WAVE', 8, 'ascii');

  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'ascii');
  dataHeader.writeUInt32LE(longestDataSize, 4);

  const handle = await fs.open(outputPath, 'w');
  try {
    await handle.write(riffHeader);
    await handle.write(fmtChunk);
    await handle.write(dataHeader);
    await handle.write(out);
  } finally {
    await handle.close();
  }
}

function readSignedLE(buf: Buffer, offset: number, bytes: 2 | 3 | 4): number {
  if (bytes === 2) return buf.readInt16LE(offset);
  if (bytes === 4) return buf.readInt32LE(offset);
  // 24-bit signed, little-endian — Node's Buffer has no native helper.
  const b0 = buf[offset];
  const b1 = buf[offset + 1];
  const b2 = buf[offset + 2];
  const unsigned = b0 | (b1 << 8) | (b2 << 16);
  return unsigned & 0x800000 ? unsigned - 0x1000000 : unsigned;
}

function writeSignedLE(buf: Buffer, offset: number, bytes: 2 | 3 | 4, value: number): void {
  if (bytes === 2) { buf.writeInt16LE(value, offset); return; }
  if (bytes === 4) { buf.writeInt32LE(value, offset); return; }
  // 24-bit: reinterpret the signed value as its two's-complement unsigned
  // representation, then split into 3 LE bytes.
  const unsigned = value < 0 ? value + 0x1000000 : value;
  buf[offset] = unsigned & 0xff;
  buf[offset + 1] = (unsigned >> 8) & 0xff;
  buf[offset + 2] = (unsigned >> 16) & 0xff;
}

// Useful for tests.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const __internal = { readSignedLE, writeSignedLE };
