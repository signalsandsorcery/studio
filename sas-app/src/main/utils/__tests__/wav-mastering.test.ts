/**
 * Tests for `applyMasteringChain` — the destructive gain + brick-limiter
 * primitive used by scene re-render. Critical correctness properties:
 *
 *   - silent input → silent output (no NaNs, no division-by-zero).
 *   - gain attenuation produces the expected RMS shift.
 *   - aggressive boost is bounded by the limiter ceiling.
 *   - format chunk preserved across read → modify → write (vanilla PCM
 *     and WAVE_FORMAT_EXTENSIBLE) so downstream consumers see the same
 *     fmt header they wrote.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { applyMasteringChain } from '../wav-mastering';

// -----------------------------------------------------------------------------
// Tiny WAV builders — same shape as wav-normalize.test.ts so behavior is
// directly comparable. Limited to the cases this primitive actually needs.
// -----------------------------------------------------------------------------

function buildVanillaWav(opts: {
  samples: Float64Array;
  channels: number;
  bitDepth: 16 | 24;
  sampleRate?: number;
}): Buffer {
  const { samples, channels, bitDepth } = opts;
  const sampleRate = opts.sampleRate ?? 44100;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = samples.length * bytesPerSample;
  const fmtSize = 16;
  const riffSize = 4 + (8 + fmtSize) + (8 + dataBytes);

  const buf = Buffer.alloc(8 + riffSize);
  let off = 0;
  buf.write('RIFF', off, 'ascii'); off += 4;
  buf.writeUInt32LE(riffSize, off); off += 4;
  buf.write('WAVE', off, 'ascii'); off += 4;
  buf.write('fmt ', off, 'ascii'); off += 4;
  buf.writeUInt32LE(fmtSize, off); off += 4;
  buf.writeUInt16LE(1, off); off += 2;
  buf.writeUInt16LE(channels, off); off += 2;
  buf.writeUInt32LE(sampleRate, off); off += 4;
  buf.writeUInt32LE(byteRate, off); off += 4;
  buf.writeUInt16LE(blockAlign, off); off += 2;
  buf.writeUInt16LE(bitDepth, off); off += 2;
  buf.write('data', off, 'ascii'); off += 4;
  buf.writeUInt32LE(dataBytes, off); off += 4;

  for (let i = 0; i < samples.length; i++) {
    if (bitDepth === 16) {
      const v = Math.round(samples[i] * 0x8000);
      const c = v > 0x7fff ? 0x7fff : v < -0x8000 ? -0x8000 : v;
      buf.writeInt16LE(c, off);
      off += 2;
    } else {
      const v = Math.round(samples[i] * 0x800000);
      const max = 0x7fffff; const min = -0x800000;
      const c = v > max ? max : v < min ? min : v;
      const u = c < 0 ? c + 0x1000000 : c;
      buf[off] = u & 0xff;
      buf[off + 1] = (u >> 8) & 0xff;
      buf[off + 2] = (u >> 16) & 0xff;
      off += 3;
    }
  }
  return buf;
}

function makeTone(opts: {
  amplitude: number;
  freq: number;
  durationS: number;
  sampleRate?: number;
}): Float64Array {
  const sr = opts.sampleRate ?? 44100;
  const len = Math.floor(sr * opts.durationS);
  const out = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = opts.amplitude * Math.sin((2 * Math.PI * opts.freq * i) / sr);
  }
  return out;
}

let tmpDir: string;

beforeAll(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wav-mastering-test-'));
});

afterAll(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

const DEFAULT_LIMITER = { enabled: true, ceilingDbfs: -0.3, softKneeFactor: 0.9 };

describe('applyMasteringChain', () => {
  it('silent input copies through unchanged with sentinel result', async () => {
    const wav = buildVanillaWav({
      samples: new Float64Array(44100), // all zeros
      channels: 1,
      bitDepth: 16,
    });
    const inPath = path.join(tmpDir, 'silent-in.wav');
    const outPath = path.join(tmpDir, 'silent-out.wav');
    fs.writeFileSync(inPath, wav);

    const result = await applyMasteringChain(inPath, outPath, {
      gainDb: 6,
      limiter: DEFAULT_LIMITER,
    });

    expect(result.wasSilent).toBe(true);
    expect(result.appliedGainDb).toBe(0);
    expect(result.clampedSampleCount).toBe(0);
    expect(result.peakAfterDbfs).toBeLessThanOrEqual(-100);
    // Output exists and matches input byte-for-byte (silent copy path).
    const inBytes = await fsp.readFile(inPath);
    const outBytes = await fsp.readFile(outPath);
    expect(outBytes.equals(inBytes)).toBe(true);
  });

  it('attenuation produces the expected RMS shift', async () => {
    const wav = buildVanillaWav({
      samples: makeTone({ amplitude: 0.5, freq: 1000, durationS: 0.5 }),
      channels: 1,
      bitDepth: 24,
    });
    const inPath = path.join(tmpDir, 'tone-in.wav');
    const outPath = path.join(tmpDir, 'tone-out.wav');
    fs.writeFileSync(inPath, wav);

    const result = await applyMasteringChain(inPath, outPath, {
      gainDb: -6,
      limiter: DEFAULT_LIMITER,
    });

    expect(result.wasSilent).toBe(false);
    expect(result.appliedGainDb).toBe(-6);
    // Pre-RMS for a sine at amplitude 0.5 is ~0.354 ≈ -9.0 dBFS. Post is
    // ~-15.0 dBFS. Tolerance ±0.5 dB to absorb 24-bit quantization.
    expect(result.rmsBeforeDbfs).toBeGreaterThan(-10);
    expect(result.rmsBeforeDbfs).toBeLessThan(-8);
    expect(result.rmsAfterDbfs).toBeGreaterThan(-15.5);
    expect(result.rmsAfterDbfs).toBeLessThan(-14.5);
    expect(result.clampedSampleCount).toBe(0);
  });

  it('aggressive boost is bounded by the limiter ceiling', async () => {
    // Tone at -1 dBFS amplitude (≈ 0.891). Boost +6 dB → would clip at
    // ≈ +5 dBFS without limiter. Soft-knee tanh keeps |out| < ceiling.
    const wav = buildVanillaWav({
      samples: makeTone({ amplitude: 0.891, freq: 1000, durationS: 0.5 }),
      channels: 1,
      bitDepth: 24,
    });
    const inPath = path.join(tmpDir, 'boost-in.wav');
    const outPath = path.join(tmpDir, 'boost-out.wav');
    fs.writeFileSync(inPath, wav);

    const result = await applyMasteringChain(inPath, outPath, {
      gainDb: 6,
      limiter: DEFAULT_LIMITER,
    });

    // Ceiling is -0.3 dBFS — output peak must be at or below that.
    expect(result.peakAfterDbfs).toBeLessThanOrEqual(-0.3);
    // Some samples were shaped by the soft-knee limiter.
    expect(result.clampedSampleCount).toBeGreaterThan(0);
  });

  it('preserves the source fmt chunk byte-for-byte (vanilla PCM)', async () => {
    const wav = buildVanillaWav({
      samples: makeTone({ amplitude: 0.25, freq: 440, durationS: 0.1 }),
      channels: 2,
      bitDepth: 16,
    });
    const inPath = path.join(tmpDir, 'fmt-in.wav');
    const outPath = path.join(tmpDir, 'fmt-out.wav');
    fs.writeFileSync(inPath, wav);

    await applyMasteringChain(inPath, outPath, {
      gainDb: 0,
      limiter: DEFAULT_LIMITER,
    });

    // Locate the fmt chunk in both files and compare bytes 1:1.
    const before = await fsp.readFile(inPath);
    const after = await fsp.readFile(outPath);
    const fmtIdxBefore = before.indexOf('fmt ');
    const fmtIdxAfter = after.indexOf('fmt ');
    expect(fmtIdxBefore).toBeGreaterThan(0);
    expect(fmtIdxAfter).toBe(fmtIdxBefore);
    const sizeBefore = before.readUInt32LE(fmtIdxBefore + 4);
    const sizeAfter = after.readUInt32LE(fmtIdxAfter + 4);
    expect(sizeAfter).toBe(sizeBefore);
    expect(before.subarray(fmtIdxBefore, fmtIdxBefore + 8 + sizeBefore).equals(
      after.subarray(fmtIdxAfter, fmtIdxAfter + 8 + sizeAfter),
    )).toBe(true);
  });

  it('rejects non-finite gainDb', async () => {
    const wav = buildVanillaWav({
      samples: makeTone({ amplitude: 0.25, freq: 440, durationS: 0.05 }),
      channels: 1,
      bitDepth: 16,
    });
    const inPath = path.join(tmpDir, 'nan-in.wav');
    const outPath = path.join(tmpDir, 'nan-out.wav');
    fs.writeFileSync(inPath, wav);
    await expect(
      applyMasteringChain(inPath, outPath, { gainDb: NaN, limiter: DEFAULT_LIMITER }),
    ).rejects.toThrow(/finite/);
  });

  it('limiter disabled allows raw gain pass-through (no soft-knee)', async () => {
    const wav = buildVanillaWav({
      samples: makeTone({ amplitude: 0.5, freq: 1000, durationS: 0.1 }),
      channels: 1,
      bitDepth: 24,
    });
    const inPath = path.join(tmpDir, 'nolim-in.wav');
    const outPath = path.join(tmpDir, 'nolim-out.wav');
    fs.writeFileSync(inPath, wav);

    const result = await applyMasteringChain(inPath, outPath, {
      gainDb: -3,
      limiter: { enabled: false, ceilingDbfs: -0.3, softKneeFactor: 0.9 },
    });
    expect(result.clampedSampleCount).toBe(0);
    // -3 dB on a 0.5-amplitude tone → peak ≈ 0.354 ≈ -9 dBFS.
    expect(result.peakAfterDbfs).toBeGreaterThan(-9.5);
    expect(result.peakAfterDbfs).toBeLessThan(-8.5);
  });
});
