import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import {
  normalizeAndLimitWav,
  DEFAULT_TARGET_RMS_DBFS,
  DEFAULT_CEILING_DBFS,
  MAX_AUTO_GAIN_DB,
  SOFT_KNEE_FACTOR,
} from '../wav-normalize';

// -----------------------------------------------------------------------------
// Tiny WAV builders — full control over sample values at 16/24-bit, mono/stereo,
// vanilla or WAVE_FORMAT_EXTENSIBLE.
// -----------------------------------------------------------------------------

function buildVanillaWav(opts: {
  samples: Float64Array;
  channels: number;
  bitDepth: 16 | 24 | 32;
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
  buf.writeUInt16LE(1, off); off += 2;                 // PCM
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
    } else if (bitDepth === 24) {
      const v = Math.round(samples[i] * 0x800000);
      const max = 0x7fffff; const min = -0x800000;
      const c = v > max ? max : v < min ? min : v;
      const u = c < 0 ? c + 0x1000000 : c;
      buf[off] = u & 0xff;
      buf[off + 1] = (u >> 8) & 0xff;
      buf[off + 2] = (u >> 16) & 0xff;
      off += 3;
    } else {
      const v = Math.round(samples[i] * 0x80000000);
      const c = v > 0x7fffffff ? 0x7fffffff : v < -0x80000000 ? -0x80000000 : v;
      buf.writeInt32LE(c, off);
      off += 4;
    }
  }
  return buf;
}

function buildExtensibleWav(opts: {
  samples: Float64Array;
  channels: number;
  bitDepth: 16 | 24 | 32;
  sampleRate?: number;
}): Buffer {
  const { samples, channels, bitDepth } = opts;
  const sampleRate = opts.sampleRate ?? 44100;
  const bytesPerSample = bitDepth / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = samples.length * bytesPerSample;
  const fmtSize = 40;
  const riffSize = 4 + (8 + fmtSize) + (8 + dataBytes);

  const PCM_SUBTYPE_GUID = Buffer.from([
    0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
    0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
  ]);

  const buf = Buffer.alloc(8 + riffSize);
  let off = 0;
  buf.write('RIFF', off, 'ascii'); off += 4;
  buf.writeUInt32LE(riffSize, off); off += 4;
  buf.write('WAVE', off, 'ascii'); off += 4;
  buf.write('fmt ', off, 'ascii'); off += 4;
  buf.writeUInt32LE(fmtSize, off); off += 4;
  buf.writeUInt16LE(0xfffe, off); off += 2;            // WAVE_FORMAT_EXTENSIBLE
  buf.writeUInt16LE(channels, off); off += 2;
  buf.writeUInt32LE(sampleRate, off); off += 4;
  buf.writeUInt32LE(byteRate, off); off += 4;
  buf.writeUInt16LE(blockAlign, off); off += 2;
  buf.writeUInt16LE(bitDepth, off); off += 2;
  buf.writeUInt16LE(22, off); off += 2;                 // cbSize
  buf.writeUInt16LE(bitDepth, off); off += 2;           // valid bits
  buf.writeUInt32LE(channels === 1 ? 0x4 : 0x3, off); off += 4;  // channel mask
  PCM_SUBTYPE_GUID.copy(buf, off); off += 16;
  buf.write('data', off, 'ascii'); off += 4;
  buf.writeUInt32LE(dataBytes, off); off += 4;

  for (let i = 0; i < samples.length; i++) {
    if (bitDepth === 16) {
      const v = Math.round(samples[i] * 0x8000);
      const c = v > 0x7fff ? 0x7fff : v < -0x8000 ? -0x8000 : v;
      buf.writeInt16LE(c, off);
      off += 2;
    } else if (bitDepth === 24) {
      const v = Math.round(samples[i] * 0x800000);
      const max = 0x7fffff; const min = -0x800000;
      const c = v > max ? max : v < min ? min : v;
      const u = c < 0 ? c + 0x1000000 : c;
      buf[off] = u & 0xff;
      buf[off + 1] = (u >> 8) & 0xff;
      buf[off + 2] = (u >> 16) & 0xff;
      off += 3;
    } else {
      const v = Math.round(samples[i] * 0x80000000);
      const c = v > 0x7fffffff ? 0x7fffffff : v < -0x80000000 ? -0x80000000 : v;
      buf.writeInt32LE(c, off);
      off += 4;
    }
  }
  return buf;
}

function readHeader(filePath: string): {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitDepth: number;
} {
  const buf = fs.readFileSync(filePath);
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const tag = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (tag === 'fmt ') {
      return {
        audioFormat: buf.readUInt16LE(offset + 8),
        channels: buf.readUInt16LE(offset + 10),
        sampleRate: buf.readUInt32LE(offset + 12),
        bitDepth: buf.readUInt16LE(offset + 22),
      };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error('No fmt chunk');
}

function decodePcm(filePath: string): { samples: Float64Array; bitDepth: number; channels: number } {
  const buf = fs.readFileSync(filePath);
  let offset = 12;
  let bitDepth = 0;
  let channels = 0;
  let dataOffset = -1;
  let dataSize = -1;
  while (offset + 8 <= buf.length) {
    const tag = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (tag === 'fmt ') {
      channels = buf.readUInt16LE(offset + 10);
      bitDepth = buf.readUInt16LE(offset + 22);
    } else if (tag === 'data') {
      dataOffset = offset + 8;
      dataSize = size;
      break;
    }
    offset += 8 + size + (size % 2);
  }
  const bps = bitDepth / 8;
  const n = dataSize / bps;
  const out = new Float64Array(n);
  if (bitDepth === 16) {
    for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(dataOffset + i * 2) / 0x8000;
  } else if (bitDepth === 24) {
    for (let i = 0; i < n; i++) {
      const off = dataOffset + i * 3;
      const u = buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16);
      const s = u & 0x800000 ? u - 0x1000000 : u;
      out[i] = s / 0x800000;
    }
  } else if (bitDepth === 32) {
    for (let i = 0; i < n; i++) out[i] = buf.readInt32LE(dataOffset + i * 4) / 0x80000000;
  }
  return { samples: out, bitDepth, channels };
}

function measurePeakRmsDb(samples: Float64Array): { peakDb: number; rmsDb: number } {
  let peak = 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
    sumSquares += samples[i] * samples[i];
  }
  const rms = samples.length > 0 ? Math.sqrt(sumSquares / samples.length) : 0;
  return {
    peakDb: peak > 0 ? 20 * Math.log10(peak) : -140,
    rmsDb: rms > 0 ? 20 * Math.log10(rms) : -140,
  };
}

function sineAtRms(rmsDbfs: number, nFrames: number, sampleRate = 44100, freq = 440): Float64Array {
  // For a pure sine, RMS = amplitude / sqrt(2). Solve for amplitude.
  const rmsLinear = Math.pow(10, rmsDbfs / 20);
  const amp = rmsLinear * Math.SQRT2;
  const out = new Float64Array(nFrames);
  for (let i = 0; i < nFrames; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return out;
}

// -----------------------------------------------------------------------------

describe('normalizeAndLimitWav', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'wav-normalize-test-'));
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it('boosts a quiet input toward -14 dBFS RMS', async () => {
    const inputPath = path.join(dir, 'quiet.wav');
    const outputPath = path.join(dir, 'out.wav');

    // Pure sine at -26 dBFS RMS — well below the -14 target, peak is
    // -26 + ~3 dB = -23 dBFS, leaves plenty of headroom.
    const samples = sineAtRms(-26, 44100);
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 16 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath);

    expect(result.wasSilent).toBe(false);
    expect(result.rmsBeforeDbfs).toBeCloseTo(-26, 0);
    // Gain-for-rms dominates here; output should hit the target within ~0.1 dB.
    expect(result.rmsAfterDbfs).toBeCloseTo(DEFAULT_TARGET_RMS_DBFS, 1);
    expect(result.appliedGainDb).toBeGreaterThan(0);
    // Peak should sit safely under ceiling.
    expect(result.peakAfterDbfs).toBeLessThan(DEFAULT_CEILING_DBFS + 0.5);
    expect(result.clampedSampleCount).toBe(0);

    const decoded = decodePcm(outputPath);
    const measured = measurePeakRmsDb(decoded.samples);
    expect(measured.rmsDb).toBeCloseTo(DEFAULT_TARGET_RMS_DBFS, 1);
  });

  it('peak-limits a loud input to -0.3 dBFS instead of boosting RMS above ceiling', async () => {
    const inputPath = path.join(dir, 'loud.wav');
    const outputPath = path.join(dir, 'out.wav');

    // Sine at -3 dBFS peak — RMS is -3 - 3 ≈ -6 dBFS. Boosting to -14
    // dBFS RMS is nonsense (would attenuate 8 dB); clamping the peak
    // to ceiling is the correct behavior.
    const peakDbfs = -3;
    const peakLinear = Math.pow(10, peakDbfs / 20);
    const sampleRate = 44100;
    const samples = new Float64Array(sampleRate);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = peakLinear * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    }
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 16 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath);

    expect(result.peakBeforeDbfs).toBeCloseTo(peakDbfs, 0);
    expect(result.peakAfterDbfs).toBeLessThanOrEqual(DEFAULT_CEILING_DBFS + 0.05);
    // Gain applied is either gain-for-peak (loud input case) or
    // gain-for-rms. Here peak-for-rms = -14 - (-6) = -8 dB cut, peak-for-
    // peak = -0.3 - (-3) = +2.7 dB boost. min() picks the more
    // restrictive = gain-for-rms = -8 dB. So the output is actually
    // quieter than the input — correct: we never allow RMS above target.
    expect(result.rmsAfterDbfs).toBeLessThanOrEqual(DEFAULT_TARGET_RMS_DBFS + 0.5);
  });

  it('handles stereo 24-bit round-trip and preserves the fmt chunk shape', async () => {
    const inputPath = path.join(dir, 'stereo24.wav');
    const outputPath = path.join(dir, 'out.wav');

    // Stereo sine at -20 dBFS RMS in each channel, 1 second.
    const sampleRate = 44100;
    const frames = sampleRate;
    const stereo = new Float64Array(frames * 2);
    const amp = Math.pow(10, -20 / 20) * Math.SQRT2;
    for (let i = 0; i < frames; i++) {
      const s = amp * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
      stereo[i * 2] = s;
      stereo[i * 2 + 1] = s;
    }
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples: stereo, channels: 2, bitDepth: 24, sampleRate }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath);
    expect(result.wasSilent).toBe(false);

    const hdr = readHeader(outputPath);
    expect(hdr.audioFormat).toBe(1);             // PCM preserved
    expect(hdr.channels).toBe(2);
    expect(hdr.sampleRate).toBe(44100);
    expect(hdr.bitDepth).toBe(24);
  });

  it('preserves WAVE_FORMAT_EXTENSIBLE fmt chunk verbatim', async () => {
    const inputPath = path.join(dir, 'extensible.wav');
    const outputPath = path.join(dir, 'out.wav');

    const samples = sineAtRms(-20, 44100);
    fs.writeFileSync(
      inputPath,
      buildExtensibleWav({ samples, channels: 1, bitDepth: 24 }),
    );

    await normalizeAndLimitWav(inputPath, outputPath);

    const hdr = readHeader(outputPath);
    expect(hdr.audioFormat).toBe(0xfffe);         // EXTENSIBLE preserved
    expect(hdr.bitDepth).toBe(24);
  });

  it('copies pure silence unchanged without NaN or crash', async () => {
    const inputPath = path.join(dir, 'silence.wav');
    const outputPath = path.join(dir, 'out.wav');

    const samples = new Float64Array(44100);     // all zeros
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 16 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath);

    expect(result.wasSilent).toBe(true);
    expect(result.appliedGainDb).toBe(0);
    expect(result.clampedSampleCount).toBe(0);
    expect(Number.isFinite(result.peakBeforeDbfs)).toBe(true);
    expect(Number.isFinite(result.rmsBeforeDbfs)).toBe(true);

    // Output exists and decodes to all zeros.
    expect(fs.existsSync(outputPath)).toBe(true);
    const decoded = decodePcm(outputPath);
    const nonZero = Array.from(decoded.samples).some((v) => v !== 0);
    expect(nonZero).toBe(false);
  });

  it('keeps the output peak at or below the ceiling for all supported bit depths', async () => {
    // The clamp is a defensive no-op for well-formed inputs because
    // `gain = min(gainForRms, gainForPeak)` is designed to land the
    // post-gain peak exactly at (or under) the ceiling. Verify that
    // invariant holds across bit depths rather than testing the
    // clamp counter directly.
    for (const bitDepth of [16, 24, 32] as const) {
      const inputPath = path.join(dir, `peak-${bitDepth}.wav`);
      const outputPath = path.join(dir, `out-${bitDepth}.wav`);
      const samples = sineAtRms(-20, 22050);
      fs.writeFileSync(
        inputPath,
        buildVanillaWav({ samples, channels: 1, bitDepth }),
      );
      const result = await normalizeAndLimitWav(inputPath, outputPath);
      expect(result.peakAfterDbfs).toBeLessThanOrEqual(DEFAULT_CEILING_DBFS + 0.05);
    }
  });

  it('supports in-place overwrite (inputPath === outputPath)', async () => {
    const filePath = path.join(dir, 'inplace.wav');

    const samples = sineAtRms(-24, 44100);
    fs.writeFileSync(
      filePath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 24 }),
    );

    const result = await normalizeAndLimitWav(filePath, filePath);

    expect(result.wasSilent).toBe(false);
    expect(result.rmsAfterDbfs).toBeCloseTo(DEFAULT_TARGET_RMS_DBFS, 1);

    // File was rewritten with new content.
    const hdr = readHeader(filePath);
    expect(hdr.bitDepth).toBe(24);
  });

  // --- P99.5 peak behaviour ---------------------------------------------

  it('reaches the RMS target when a single loud transient would otherwise cap the gain', async () => {
    // Regression for the "transition plays quieter than the scene" bug.
    // Setup: a quiet sustained sine (-34 dBFS RMS, ~-31 dBFS peak) with a
    // handful of near-full-scale transient samples sprinkled in. With the
    // old absolute-max peak, gain-for-peak would clamp to ~0 dB and the
    // mix would sit 20 dB below target. With P99.5 the transients sit in
    // the top 0.5% and get clamped, so gain-for-rms can dominate.
    const inputPath = path.join(dir, 'sparse-with-transient.wav');
    const outputPath = path.join(dir, 'out.wav');

    const sampleRate = 44100;
    const samples = sineAtRms(-34, sampleRate);      // ~44100 samples
    // 10 transient samples at ~0.95 (= -0.45 dBFS) — 10/44100 ≈ 0.0227%,
    // well inside the top 0.5% tail.
    for (let i = 0; i < 10; i++) {
      samples[1000 + i * 500] = i % 2 === 0 ? 0.95 : -0.95;
    }
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 16 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath);

    // Before-peak logs the TRUE max (the transient).
    expect(result.peakBeforeDbfs).toBeGreaterThan(-2);
    expect(result.peakBeforeDbfs).toBeLessThan(0);
    // Applied gain is positive and lifts RMS close to target. A couple
    // of dB of slack: the transients clamp, which pulls final RMS down
    // slightly from the ideal target.
    expect(result.appliedGainDb).toBeGreaterThan(10);
    expect(result.rmsAfterDbfs).toBeGreaterThan(DEFAULT_TARGET_RMS_DBFS - 2);
    // The 10 transient samples (+/- either side) enter the soft-knee.
    // The full P99.5 tail (~221 samples) may also dip into the knee
    // because the autoGain pushes the sine crest up there.
    expect(result.clampedSampleCount).toBeGreaterThan(0);
    // Output peak sits just below ceiling — soft-clip asymptotes, never
    // reaches. Guaranteed strictly less than ceiling.
    expect(result.peakAfterDbfs).toBeLessThan(DEFAULT_CEILING_DBFS);
    expect(result.peakAfterDbfs).toBeGreaterThan(DEFAULT_CEILING_DBFS - 2);
  });

  it('caps the automatic gain at MAX_AUTO_GAIN_DB on a near-silent input', async () => {
    // A -40 dBFS RMS sine would want +26 dB to reach target. The cap
    // limits it to +18 dB. This prevents boosting silence noise into
    // audibility.
    const inputPath = path.join(dir, 'very-quiet.wav');
    const outputPath = path.join(dir, 'out.wav');

    const samples = sineAtRms(-40, 44100);
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 24 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath);

    expect(result.appliedGainDb).toBeCloseTo(MAX_AUTO_GAIN_DB, 1);
    // RMS lands MAX_AUTO_GAIN_DB above input RMS — still below target.
    expect(result.rmsAfterDbfs).toBeCloseTo(-40 + MAX_AUTO_GAIN_DB, 1);
    // No clamping — the cap keeps us well below ceiling.
    expect(result.clampedSampleCount).toBe(0);
  });

  // --- postGainDb (manual master-gain trim) -----------------------------

  it('applies a positive postGainDb trim on top of the automatic gain', async () => {
    // Baseline: sine at -20 dBFS RMS → auto gain +6 dB → -14 dBFS.
    // With postGainDb +3 → total +9 dB → -11 dBFS RMS.
    const inputPath = path.join(dir, 'trim-plus3.wav');
    const outputPath = path.join(dir, 'out.wav');

    const samples = sineAtRms(-20, 44100);
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 16 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath, {
      postGainDb: 3,
    });

    // appliedGainDb is the TOTAL gain (auto + trim).
    expect(result.appliedGainDb).toBeCloseTo(6 + 3, 0);
    expect(result.rmsAfterDbfs).toBeCloseTo(DEFAULT_TARGET_RMS_DBFS + 3, 1);
    // Peak still well below ceiling.
    expect(result.peakAfterDbfs).toBeLessThan(DEFAULT_CEILING_DBFS);
  });

  it('applies a negative postGainDb trim (pulls level away from the ceiling)', async () => {
    // Baseline: sine at -20 dBFS RMS → auto gain +6 dB → -14 dBFS.
    // With postGainDb -6 → total 0 dB → -20 dBFS RMS (unchanged).
    const inputPath = path.join(dir, 'trim-minus6.wav');
    const outputPath = path.join(dir, 'out.wav');

    const samples = sineAtRms(-20, 44100);
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 16 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath, {
      postGainDb: -6,
    });

    expect(result.appliedGainDb).toBeCloseTo(0, 0);
    expect(result.rmsAfterDbfs).toBeCloseTo(-20, 1);
    expect(result.clampedSampleCount).toBe(0);
  });

  it('soft-clips overs when postGainDb pushes above the ceiling, output stays strictly below ceiling', async () => {
    // Baseline: sine at -14 dBFS RMS → auto gain 0 dB (already at target).
    // With postGainDb +20 → total +20 dB → peak would land far above
    // ceiling; the tanh soft-knee rounds it off rather than flat-topping.
    const inputPath = path.join(dir, 'over-trim.wav');
    const outputPath = path.join(dir, 'out.wav');

    const samples = sineAtRms(-14, 44100);
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 24 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath, {
      postGainDb: 20,
    });

    // Soft-knee guarantees peak strictly below ceiling (tanh asymptotes).
    // 24-bit quantization can round up by half an LSB — allow a single
    // LSB (~ -144 dBFS) of float→PCM rounding tolerance, well below the
    // audible-difference threshold.
    expect(result.peakAfterDbfs).toBeLessThan(DEFAULT_CEILING_DBFS + 0.001);
    // A large fraction of samples enter the soft-knee region because
    // the entire sine crest is now above threshold.
    expect(result.clampedSampleCount).toBeGreaterThan(1000);
  });

  it('soft-clip rounds peaks smoothly (not flat-top) on moderate overs', async () => {
    // Regression guard for the soft-knee behavior: under a postGainDb
    // boost that pushes peaks just past the knee, the tanh limiter
    // yields a peak that is measurably below ceiling (not flat-topped).
    // This is the audible win over a brick-wall — dynamic range
    // survives instead of hard-clipping to ceiling.
    const inputPath = path.join(dir, 'moderate-over.wav');
    const outputPath = path.join(dir, 'out.wav');

    // Sine already at target RMS (-14 dBFS), peak ≈ -11 dBFS = 0.282
    // linear. autoGain is 0 dB, so the trim alone drives the peak.
    const samples = sineAtRms(-14, 44100);
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 24 }),
    );

    // +11 dB pushes post-gain peak to ~1.001 linear — just past the
    // knee (~0.87). The soft-knee shapes the crest down to ~0.955
    // linear (~-0.4 dBFS), a meaningful ~0.1 dB below ceiling.
    const result = await normalizeAndLimitWav(inputPath, outputPath, {
      postGainDb: 11,
    });

    // Peak strictly below ceiling by a visible margin. Hard clamp
    // would land at exactly DEFAULT_CEILING_DBFS here.
    expect(result.peakAfterDbfs).toBeLessThan(DEFAULT_CEILING_DBFS - 0.05);
    expect(result.peakAfterDbfs).toBeGreaterThan(DEFAULT_CEILING_DBFS - 2);
    // Top third of each sine crest entered the knee region.
    expect(result.clampedSampleCount).toBeGreaterThan(1000);
  });

  it('output is strictly bounded by ceiling even on massive overs', async () => {
    // Invariant: no matter how aggressive the gain, output peak ≤
    // ceiling. On massive overs tanh saturates numerically at 1.0 so
    // the peak converges to ceiling (within float rounding), but
    // never exceeds it. Contrast with a naïve gain: +20 dB on 0.9
    // linear would produce samples at 9.0 without any limiter.
    const inputPath = path.join(dir, 'massive-over.wav');
    const outputPath = path.join(dir, 'out.wav');

    const samples = sineAtRms(-14, 44100);
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 24 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath, {
      postGainDb: 20,
    });

    // Float math + 24-bit round-up can land a single LSB above exact
    // ceiling; 0.001 dB of tolerance is well inside inaudibility.
    expect(result.peakAfterDbfs).toBeLessThanOrEqual(DEFAULT_CEILING_DBFS + 0.001);
    expect(result.clampedSampleCount).toBeGreaterThan(1000);
  });

  it('samples below the soft-knee threshold pass through unchanged', async () => {
    // Transparency check: when autoGain * sample stays below the knee,
    // the limiter must be a no-op (clampedSampleCount === 0). Sine at
    // -20 dBFS RMS gets +6 dB autoGain → peak at -11 dBFS, well below
    // the knee (~-1.2 dBFS for ceiling=-0.3).
    const inputPath = path.join(dir, 'transparent.wav');
    const outputPath = path.join(dir, 'out.wav');

    const samples = sineAtRms(-20, 44100);
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 24 }),
    );

    const result = await normalizeAndLimitWav(inputPath, outputPath);

    expect(result.clampedSampleCount).toBe(0);
    // Sanity: SOFT_KNEE_FACTOR exported for test cross-reference.
    expect(SOFT_KNEE_FACTOR).toBeGreaterThan(0);
    expect(SOFT_KNEE_FACTOR).toBeLessThanOrEqual(1);
  });

  it('postGainDb=0 is indistinguishable from omitting the option', async () => {
    const inputPath = path.join(dir, 'no-trim.wav');
    const outputA = path.join(dir, 'no-trim-out.wav');
    const outputB = path.join(dir, 'zero-trim-out.wav');

    const samples = sineAtRms(-22, 44100);
    fs.writeFileSync(
      inputPath,
      buildVanillaWav({ samples, channels: 1, bitDepth: 16 }),
    );

    const resultA = await normalizeAndLimitWav(inputPath, outputA);
    const resultB = await normalizeAndLimitWav(inputPath, outputB, {
      postGainDb: 0,
    });

    expect(resultA.appliedGainDb).toBeCloseTo(resultB.appliedGainDb, 6);
    expect(resultA.rmsAfterDbfs).toBeCloseTo(resultB.rmsAfterDbfs, 6);
    expect(resultA.peakAfterDbfs).toBeCloseTo(resultB.peakAfterDbfs, 6);
  });
});
