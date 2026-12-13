/**
 * WAV mixer — Phase 4 unit tests.
 *
 * Verifies that mixing N identical-format WAVs produces the arithmetic mean
 * per sample, never clips, preserves the header format chunk, handles
 * mismatched lengths via zero-padding, and supports the bit depths we care
 * about (16-bit from the harness fixtures, 24-bit from SceneRenderer).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { mixWavs } from '../wav-mix';

// -----------------------------------------------------------------------------
// Tiny PCM WAV builders (test-local — we don't want to depend on the harness
// here since it writes stereo sine at specific frequencies and this test needs
// full control over sample values).
// -----------------------------------------------------------------------------

function writeTestWav16(
  filePath: string,
  samplesL: number[],
  samplesR?: number[],
  sampleRate = 44100
): void {
  const channels = samplesR ? 2 : 1;
  const bitsPerSample = 16;
  const bytesPerSample = 2;
  const rightSamples = samplesR ?? [];
  const frames = Math.max(samplesL.length, rightSamples.length);
  const dataBytes = frames * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);                                   // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < frames; i++) {
    const off = 44 + i * channels * bytesPerSample;
    const l = samplesL[i] ?? 0;
    buf.writeInt16LE(clampInt16(l), off);
    if (channels === 2) {
      const r = rightSamples[i] ?? l;
      buf.writeInt16LE(clampInt16(r), off + 2);
    }
  }
  fs.writeFileSync(filePath, buf);
}

function writeTestWav24Mono(filePath: string, samples: number[], sampleRate = 44100): void {
  const bitsPerSample = 24;
  const bytesPerSample = 3;
  const channels = 1;
  const dataBytes = samples.length * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < samples.length; i++) {
    const off = 44 + i * bytesPerSample;
    const v = clampInt24(samples[i]);
    const unsigned = v < 0 ? v + 0x1000000 : v;
    buf[off] = unsigned & 0xff;
    buf[off + 1] = (unsigned >> 8) & 0xff;
    buf[off + 2] = (unsigned >> 16) & 0xff;
  }
  fs.writeFileSync(filePath, buf);
}

function clampInt16(v: number): number {
  return Math.max(-32768, Math.min(32767, Math.round(v)));
}
function clampInt24(v: number): number {
  return Math.max(-8388608, Math.min(8388607, Math.round(v)));
}

function readPcm16Mono(filePath: string): number[] {
  const buf = fs.readFileSync(filePath);
  const dataSize = buf.readUInt32LE(40);       // after "data" tag at offset 36, size at 40
  const out: number[] = [];
  for (let i = 0; i < dataSize; i += 2) {
    out.push(buf.readInt16LE(44 + i));
  }
  return out;
}

function readPcm16Stereo(filePath: string): Array<[number, number]> {
  const buf = fs.readFileSync(filePath);
  const dataSize = buf.readUInt32LE(40);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < dataSize; i += 4) {
    out.push([buf.readInt16LE(44 + i), buf.readInt16LE(44 + i + 2)]);
  }
  return out;
}

function readPcm24Mono(filePath: string): number[] {
  const buf = fs.readFileSync(filePath);
  const dataSize = buf.readUInt32LE(40);
  const out: number[] = [];
  for (let i = 0; i < dataSize; i += 3) {
    const b0 = buf[44 + i];
    const b1 = buf[44 + i + 1];
    const b2 = buf[44 + i + 2];
    const u = b0 | (b1 << 8) | (b2 << 16);
    out.push(u & 0x800000 ? u - 0x1000000 : u);
  }
  return out;
}

// -----------------------------------------------------------------------------

describe('mixWavs — 16-bit stereo averaging', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-wav-mix-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('averages two identical mono signals to themselves', () => {
    const a = path.join(dir, 'a.wav');
    const b = path.join(dir, 'b.wav');
    const out = path.join(dir, 'out.wav');
    writeTestWav16(a, [1000, 2000, -3000, 4000]);
    writeTestWav16(b, [1000, 2000, -3000, 4000]);
    return mixWavs([a, b], out).then(() => {
      expect(readPcm16Mono(out)).toEqual([1000, 2000, -3000, 4000]);
    });
  });

  it('averages N signals sample-by-sample', async () => {
    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      const p = path.join(dir, `in-${i}.wav`);
      writeTestWav16(p, [30000, -30000, 12000, 0]);
      files.push(p);
    }
    // Third input is different: amplifies at sample 2, silent elsewhere.
    writeTestWav16(files[2], [0, 0, 0, 12000]);
    const out = path.join(dir, 'out.wav');
    await mixWavs(files, out);
    // At sample 0: (30000 + 30000 + 0) / 3 = 20000
    // At sample 1: (-30000 + -30000 + 0) / 3 = -20000
    // At sample 2: (12000 + 12000 + 0) / 3 = 8000
    // At sample 3: (0 + 0 + 12000) / 3 = 4000
    expect(readPcm16Mono(out)).toEqual([20000, -20000, 8000, 4000]);
  });

  it('averaging three peak-value inputs never clips (no wrap-around)', async () => {
    const files: string[] = [];
    for (let i = 0; i < 3; i++) {
      const p = path.join(dir, `peak-${i}.wav`);
      writeTestWav16(p, [32767, -32768, 32767, -32768]);
      files.push(p);
    }
    const out = path.join(dir, 'out.wav');
    await mixWavs(files, out);
    const samples = readPcm16Mono(out);
    for (const s of samples) {
      expect(s).toBeGreaterThanOrEqual(-32768);
      expect(s).toBeLessThanOrEqual(32767);
    }
    // Sum is 32767*3 = 98301; /3 rounded = 32767 (capped).
    expect(samples[0]).toBe(32767);
    expect(samples[1]).toBe(-32768);
  });

  it('zero-pads shorter inputs and preserves longest-input duration', async () => {
    const longer = path.join(dir, 'long.wav');
    const shorter = path.join(dir, 'short.wav');
    writeTestWav16(longer, [30000, 30000, 30000, 30000, 30000, 30000]);
    writeTestWav16(shorter, [30000, 30000]);
    const out = path.join(dir, 'out.wav');
    await mixWavs([longer, shorter], out);
    const samples = readPcm16Mono(out);
    expect(samples).toHaveLength(6);
    // Samples 0-1: (30000 + 30000)/2 = 30000.
    // Samples 2-5: (30000 + 0)/2 = 15000.
    expect(samples.slice(0, 2)).toEqual([30000, 30000]);
    expect(samples.slice(2)).toEqual([15000, 15000, 15000, 15000]);
  });

  it('handles stereo frames (both channels averaged independently)', async () => {
    const a = path.join(dir, 'a.wav');
    const b = path.join(dir, 'b.wav');
    const out = path.join(dir, 'out.wav');
    writeTestWav16(a, [10000, 20000], [30000, -10000]);
    writeTestWav16(b, [-10000, 0], [10000, -30000]);
    await mixWavs([a, b], out);
    const frames = readPcm16Stereo(out);
    expect(frames).toEqual([[0, 20000], [10000, -20000]]);
  });
});

describe('mixWavs — 24-bit support', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-wav-mix-24-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('averages 24-bit mono signals and survives the negative boundary', async () => {
    const a = path.join(dir, 'a.wav');
    const b = path.join(dir, 'b.wav');
    const out = path.join(dir, 'out.wav');
    writeTestWav24Mono(a, [8388607, -8388608, 0]);
    writeTestWav24Mono(b, [8388607, -8388608, 0]);
    await mixWavs([a, b], out);
    expect(readPcm24Mono(out)).toEqual([8388607, -8388608, 0]);
  });
});

describe('mixWavs — errors', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-wav-mix-err-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('throws on empty input list', async () => {
    await expect(mixWavs([], path.join(dir, 'out.wav'))).rejects.toThrow(/empty/);
  });

  it('throws when input formats do not match (bit depth mismatch)', async () => {
    const a = path.join(dir, 'a.wav');
    const b = path.join(dir, 'b.wav');
    writeTestWav16(a, [0, 0, 0, 0]);
    writeTestWav24Mono(b, [0, 0, 0, 0]);
    await expect(mixWavs([a, b], path.join(dir, 'out.wav'))).rejects.toThrow(/format mismatch/i);
  });

  it('throws on a malformed RIFF file', async () => {
    const bad = path.join(dir, 'bad.wav');
    fs.writeFileSync(bad, Buffer.from('not a riff file at all, honestly not even close'));
    await expect(mixWavs([bad], path.join(dir, 'out.wav'))).rejects.toThrow();
  });
});

describe('mixWavs — fmt chunk encoding tolerance', () => {
  // Regression: transition renders failed with "WAV format mismatch at
  // input N" because the legacy engine stems use vanilla 16-byte fmt chunks
  // (audioFormat=0x0001) while sas_processor chops (Python soundfile)
  // write WAVE_FORMAT_EXTENSIBLE 40-byte fmt chunks (audioFormat=0xFFFE)
  // for 24-bit PCM. The PCM bytes are identical, so mix must accept
  // the mix instead of bytewise-rejecting.
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-wav-mix-fmt-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('accepts WAVE_FORMAT_EXTENSIBLE alongside vanilla PCM when the PCM layout matches', async () => {
    const vanilla = path.join(dir, 'vanilla.wav');
    const extensible = path.join(dir, 'extensible.wav');
    const out = path.join(dir, 'out.wav');

    // Two frames of 24-bit mono zeros via the existing helper (vanilla fmt).
    writeTestWav24Mono(vanilla, [0, 0]);
    // Same PCM payload, EXTENSIBLE fmt chunk.
    fs.writeFileSync(extensible, buildExtensible24Mono([0, 0]));

    // Should not throw — the underlying PCM bytes are layout-compatible.
    await mixWavs([extensible, vanilla], out);

    // Output exists and starts with RIFF/WAVE.
    const buf = fs.readFileSync(out);
    expect(buf.toString('ascii', 0, 4)).toBe('RIFF');
    expect(buf.toString('ascii', 8, 12)).toBe('WAVE');
  });

  it('still rejects channel-count mismatches even with compatible fmt encodings', async () => {
    const mono = path.join(dir, 'mono.wav');
    const stereo = path.join(dir, 'stereo.wav');
    writeTestWav16(mono, [0, 0]);
    writeTestWav16(stereo, [0, 0], [0, 0]);
    await expect(
      mixWavs([mono, stereo], path.join(dir, 'out.wav'))
    ).rejects.toThrow(/format mismatch/i);
  });
});

/**
 * Build a 24-bit MONO WAV with WAVE_FORMAT_EXTENSIBLE — matches what
 * Python's `soundfile` writes by default for 24-bit PCM (40-byte fmt
 * chunk: 16 PCM core + 2 cbSize + 22 extension).
 */
function buildExtensible24Mono(samples: number[]): Buffer {
  const bitsPerSample = 24;
  const bytesPerSample = 3;
  const channels = 1;
  const sampleRate = 44100;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;

  const PCM_SUBTYPE_GUID = Buffer.from([
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
    0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
  ]);

  const fmtSize = 40;
  const dataSize = samples.length * bytesPerSample;
  const riffSize = 4 + (8 + fmtSize) + (8 + dataSize);
  const buf = Buffer.alloc(8 + riffSize);

  let off = 0;
  buf.write('RIFF', off, 'ascii'); off += 4;
  buf.writeUInt32LE(riffSize, off); off += 4;
  buf.write('WAVE', off, 'ascii'); off += 4;
  buf.write('fmt ', off, 'ascii'); off += 4;
  buf.writeUInt32LE(fmtSize, off); off += 4;
  buf.writeUInt16LE(0xfffe, off); off += 2;          // WAVE_FORMAT_EXTENSIBLE
  buf.writeUInt16LE(channels, off); off += 2;
  buf.writeUInt32LE(sampleRate, off); off += 4;
  buf.writeUInt32LE(byteRate, off); off += 4;
  buf.writeUInt16LE(blockAlign, off); off += 2;
  buf.writeUInt16LE(bitsPerSample, off); off += 2;
  buf.writeUInt16LE(22, off); off += 2;               // cbSize
  buf.writeUInt16LE(bitsPerSample, off); off += 2;   // valid bits per sample
  buf.writeUInt32LE(0x4, off); off += 4;              // dwChannelMask (FC for mono)
  PCM_SUBTYPE_GUID.copy(buf, off); off += 16;
  buf.write('data', off, 'ascii'); off += 4;
  buf.writeUInt32LE(dataSize, off); off += 4;

  for (let i = 0; i < samples.length; i++) {
    const v = clampInt24(samples[i]);
    const u = v < 0 ? v + 0x1000000 : v;
    buf[off] = u & 0xff;
    buf[off + 1] = (u >> 8) & 0xff;
    buf[off + 2] = (u >> 16) & 0xff;
    off += 3;
  }
  return buf;
}
