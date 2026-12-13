/**
 * Regression: the resample-to-device chokepoint.
 *
 * Root cause this guards against: `SimpleLoopPlayer` plays buffers 1:1 against
 * the device clock with no resampling, so a clip whose file sample rate differs
 * from the device rate plays at the wrong speed — a 44.1 kHz loop on a 48 kHz
 * device runs ~8.8% fast (wrong tempo) and ends before the bar boundary
 * (trailing silence). `ensureFileMatchesSampleRate` resamples a file to the
 * device rate before it reaches the engine; `EngineClient.addAudioClip` /
 * `addAudioClipAtSample` MUST call it so no clip-add path can skip it.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Mock the bundled-tool path + the resampled-cache root + the convert spawn so
// the test never needs the real native binary or the user's data dir.
const FAKE_BINARY = '/fake/bin/sas-audio-tool';
let cacheRoot: string;

jest.mock('../audio-tool-installer', () => ({
  AudioToolInstallerService: { getBinaryPath: (): string => FAKE_BINARY },
}));
jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: (): string => cacheRoot,
}));
jest.mock('child_process', () => ({
  execFileSync: jest.fn(),
}));

import { execFileSync } from 'child_process';
import { ensureFileMatchesSampleRate } from '../audio-resample';

const mockExecFileSync = execFileSync as unknown as jest.Mock;

/** JUNK-padded WAV: a 52-byte JUNK chunk BEFORE `fmt ` (every freeze stem / engine render). */
function writeJunkPaddedWav(filePath: string, sampleRate: number): void {
  const junk = Buffer.alloc(8 + 52);
  junk.write('JUNK', 0);
  junk.writeUInt32LE(52, 4);
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0);
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);
  fmt.writeUInt16LE(2, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * 6, 16);
  fmt.writeUInt16LE(6, 20);
  fmt.writeUInt16LE(24, 22);
  const data = Buffer.alloc(8);
  data.write('data', 0);
  data.writeUInt32LE(0, 4);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0);
  riff.writeUInt32LE(4 + junk.length + fmt.length + data.length, 4);
  riff.write('WAVE', 8);
  fs.writeFileSync(filePath, Buffer.concat([riff, junk, fmt, data]));
}

/** Write a minimal 44-byte WAV header with `sampleRate` at byte 24. */
function writeWav(filePath: string, sampleRate: number): void {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(2, 22); // stereo
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * 4, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(0, 40);
  fs.writeFileSync(filePath, h);
}

describe('ensureFileMatchesSampleRate', () => {
  let tmpDir: string;

  // REGRESSION (2026-08-29, 12.7 GB of audio/resampled/): the probe read the
  // rate at byte 24, which is 0 in engine-written WAVs (JUNK chunk before fmt),
  // so every already-device-rate freeze stem was "resampled" into an
  // identical copy on every freeze — and nothing ever evicted the copies.
  it('sees through a JUNK chunk: a device-rate JUNK-padded WAV passes through, no convert, no copy', async () => {
    const input = path.join(tmpDir, 'stem-junk-48.wav');
    writeJunkPaddedWav(input, 48000);

    const result = await ensureFileMatchesSampleRate(input, 48000);

    expect(result).toBe(input);
    expect(mockExecFileSync).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(cacheRoot, 'audio', 'resampled'))).toBe(false);
  });

  it('still resamples a JUNK-padded WAV whose rate really differs', async () => {
    const input = path.join(tmpDir, 'stem-junk-44.wav');
    writeJunkPaddedWav(input, 44100);

    const result = await ensureFileMatchesSampleRate(input, 48000);

    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    expect(result).not.toBe(input);
  });

  it('passes through (never manufactures a copy) when the header is unreadable', async () => {
    const input = path.join(tmpDir, 'garbage.wav');
    fs.writeFileSync(input, Buffer.from('definitely not riff'));

    expect(await ensureFileMatchesSampleRate(input, 48000)).toBe(input);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('writes a provenance sidecar next to every entry it creates', async () => {
    const input = path.join(tmpDir, 'in44-sidecar.wav');
    writeWav(input, 44100);

    const result = await ensureFileMatchesSampleRate(input, 48000);

    const sidecar = JSON.parse(fs.readFileSync(result.slice(0, -4) + '.json', 'utf-8')) as {
      source: string; sourceRate: number; targetRate: number; createdAt: string;
    };
    expect(sidecar).toMatchObject({ source: input, sourceRate: 44100, targetRate: 48000 });
    expect(typeof sidecar.createdAt).toBe('string');
  });

  beforeEach(() => {
    mockExecFileSync.mockReset();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-resample-test-'));
    cacheRoot = tmpDir; // resampled files land under <tmpDir>/audio/resampled
  });

  it('passes the file through unchanged when its rate already matches the device', async () => {
    const input = path.join(tmpDir, 'in48.wav');
    writeWav(input, 48000);

    const result = await ensureFileMatchesSampleRate(input, 48000);

    expect(result).toBe(input);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('resamples to the device rate (via sas-audio-tool convert) when the file rate differs', async () => {
    const input = path.join(tmpDir, 'in44.wav');
    writeWav(input, 44100);

    const result = await ensureFileMatchesSampleRate(input, 48000);

    // Spawned the bundled convert with the DEVICE rate as the target.
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
    const [binary, args] = mockExecFileSync.mock.calls[0] as [string, string[]];
    expect(binary).toBe(FAKE_BINARY);
    expect(args[0]).toBe('convert');
    expect(args).toEqual(expect.arrayContaining(['--input', input, '--sample-rate', '48000']));

    // Returns a path in the resampled cache, not the original.
    expect(result).not.toBe(input);
    expect(result.startsWith(path.join(cacheRoot, 'audio', 'resampled'))).toBe(true);
    expect(result.endsWith('.wav')).toBe(true);
  });

  it('never resamples non-WAV inputs (returns the original path)', async () => {
    const result = await ensureFileMatchesSampleRate('/some/where/loop.mp3', 48000);
    expect(result).toBe('/some/where/loop.mp3');
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('passes through when the target rate is invalid (unknown device rate)', async () => {
    const input = path.join(tmpDir, 'in44b.wav');
    writeWav(input, 44100);

    expect(await ensureFileMatchesSampleRate(input, 0)).toBe(input);
    expect(await ensureFileMatchesSampleRate(input, -1)).toBe(input);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('falls back to the original path when resampling throws (fail-safe)', async () => {
    const input = path.join(tmpDir, 'in44c.wav');
    writeWav(input, 44100);
    mockExecFileSync.mockImplementation(() => {
      throw new Error('convert blew up');
    });

    const result = await ensureFileMatchesSampleRate(input, 48000);
    expect(result).toBe(input);
  });
});

describe('engine chokepoint wiring (source shape)', () => {
  // addAudioClip / resampleToDeviceRate were extracted to the audio methods mixin
  // (god-file split W8).
  const engineSrc = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'audio-engine', 'engine-mixins', 'audio.ts'),
    'utf-8',
  );

  it('addAudioClip resamples to the device rate before the RPC', () => {
    const start = engineSrc.indexOf('async addAudioClip(');
    expect(start).toBeGreaterThan(-1);
    const body = engineSrc.substring(start, start + 400);
    expect(body).toMatch(/resampleToDeviceRate\(/);
  });

  it('addAudioClipAtSample resamples to the device rate before the RPC', () => {
    const start = engineSrc.indexOf('async addAudioClipAtSample(');
    expect(start).toBeGreaterThan(-1);
    const body = engineSrc.substring(start, start + 500);
    expect(body).toMatch(/resampleToDeviceRate\(/);
  });

  it('resampleToDeviceRate delegates to ensureFileMatchesSampleRate', () => {
    const start = engineSrc.indexOf('private async resampleToDeviceRate(');
    expect(start).toBeGreaterThan(-1);
    const body = engineSrc.substring(start, start + 600);
    expect(body).toMatch(/ensureFileMatchesSampleRate\(/);
    expect(body).toMatch(/getEngineSampleRate\(/);
  });
});

describe('preview chokepoint wiring (source shape)', () => {
  // The preview SimpleLoopPlayer also plays 1:1 against the device clock, so the
  // preview-feeding boundary (previewLoadFile) must resample too — otherwise a
  // 44.1 kHz loop auditions ~8.8% fast on a 48 kHz device even though its
  // clip-add counterpart (addAudioClip) is corrected. Mirrors the guards above.
  const perfSrc = fs.readFileSync(
    path.join(
      __dirname,
      '..',
      '..',
      '..',
      'audio-engine',
      'engine-mixins',
      'performance-render.ts',
    ),
    'utf-8',
  );

  it('previewLoadFile resamples to the device rate before the RPC', () => {
    const start = perfSrc.indexOf('async previewLoadFile(');
    expect(start).toBeGreaterThan(-1);
    const body = perfSrc.substring(start, start + 500);
    // Distinct name from audio.ts's resampleToDeviceRate: two private members of
    // the same name across the composed EngineClient hierarchy is a TS
    // extension conflict that collapses the whole engine type.
    expect(body).toMatch(/resamplePreviewToDeviceRate\(/);
  });

  it("performance-render's resamplePreviewToDeviceRate delegates to ensureFileMatchesSampleRate", () => {
    const start = perfSrc.indexOf('private async resamplePreviewToDeviceRate(');
    expect(start).toBeGreaterThan(-1);
    const body = perfSrc.substring(start, start + 600);
    expect(body).toMatch(/ensureFileMatchesSampleRate\(/);
    // Sources the device rate via the audio.getEngineSampleRate RPC (cycle-free),
    // not the engine-sample-rate module (which would re-import the engine).
    expect(body).toMatch(/getEngineSampleRate/);
  });
});
