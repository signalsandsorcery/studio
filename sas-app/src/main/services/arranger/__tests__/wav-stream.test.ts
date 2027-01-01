/**
 * @jest-environment node
 *
 * Streaming WAV access for exports (S-062): every supported encoding reads
 * back within its quantization step (incl. WAVE_FORMAT_EXTENSIBLE and reads
 * across chunk boundaries); the null test passes on stems that sum to the Mix
 * and fails (with the number) when a stem is off; the −90 dBFS tail finder;
 * in-place truncation keeps a valid file.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { CHUNK_FRAMES, WavReader, lastAudibleFrame, measureWav, nullTest, openWav, toPcm24, truncateWav } from '../wav-stream';
import { writeWavFile } from './arranger-stem-fixtures';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wav-stream-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const SR = 8000;

function sine(frames: number, hz: number, amp: number, channels = 2): Float64Array {
  const out = new Float64Array(frames * channels);
  for (let f = 0; f < frames; f++) for (let c = 0; c < channels; c++) out[f * channels + c] = amp * Math.sin((2 * Math.PI * hz * f) / SR + c);
  return out;
}

function write(name: string, samples: Float64Array, encoding: Parameters<typeof writeWavFile>[4] = 'float32', extensible = false): string {
  const file = path.join(dir, name);
  writeWavFile(file, samples, 2, SR, encoding, extensible);
  return file;
}

describe('reading', () => {
  it.each([[22, 0], [32, 0], [32, 3]])('refuses a header with %i as byte %i, which would be read without end or past it', (at, value) => {
    const file = write('damaged.wav', sine(100, 440, 0.5));
    const bytes = fs.readFileSync(file);
    const fmt = bytes.indexOf('fmt ') - 12;
    bytes.writeUInt16LE(value, fmt + at);
    fs.writeFileSync(file, bytes);
    expect(() => openWav(file)).toThrow('damaged WAV header');
  });

  it.each([
    ['int16', 1 / 32768],
    ['int24', 1 / 8388608],
    ['int32', 1e-7], // read into Float32Array: float32 precision, not the int32 step
    ['float32', 1e-7],
  ] as const)('%s reads back within one quantization step, across chunk boundaries', (encoding, step) => {
    const frames = CHUNK_FRAMES + 123;
    const x = sine(frames, 440, 0.5);
    const file = write(`x-${encoding}.wav`, x, encoding);
    const reader = new WavReader(file);
    try {
      expect(reader.info).toMatchObject({ channels: 2, sampleRate: SR, frames, dataIsLast: true });
      const a = reader.read(CHUNK_FRAMES - 10, 20); // straddles a chunk boundary
      for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - x[(CHUNK_FRAMES - 10) * 2 + i])).toBeLessThanOrEqual(step * 1.01);
      expect(reader.read(frames - 5, 100)).toHaveLength(10); // short at the end
    } finally {
      reader.close();
    }
  });

  it('parses WAVE_FORMAT_EXTENSIBLE (float and PCM subtypes)', () => {
    const x = sine(100, 440, 0.25);
    expect(openWav(write('ext-f.wav', x, 'float32', true))).toMatchObject({ float: true, bitsPerSample: 32, frames: 100 });
    expect(openWav(write('ext-24.wav', x, 'int24', true))).toMatchObject({ float: false, bitsPerSample: 24, frames: 100 });
  });

  it('refuses what exports never read (64-bit float)', () => {
    expect(() => openWav(write('d.wav', sine(10, 440, 0.1), 'float64'))).toThrow(/unsupported float/);
  });
});

describe('null test', () => {
  it('stems that sum to the Mix pass (float) and a 24-bit rounding stays far below −60 dB; the report names the numbers', () => {
    const frames = CHUNK_FRAMES * 2 + 17;
    const a = sine(frames, 220, 0.3);
    const b = sine(frames, 330, 0.2);
    const mix = new Float64Array(a.length);
    for (let i = 0; i < mix.length; i++) mix[i] = a[i] + b[i];
    const mixPath = write('mix.wav', mix);
    const ok = nullTest([write('a.wav', a), write('b.wav', b)], mixPath);
    expect(ok.pass).toBe(true);
    expect(ok.residualPeakDbfs).toBeLessThan(-120);
    expect(ok.mismatches).toEqual([]);

    const q = nullTest([write('a24.wav', a, 'int24'), write('b24.wav', b, 'int24')], mixPath);
    expect(q.pass).toBe(true);
    expect(q.residualPeakDbfs).toBeLessThan(-120);
  });

  it('a wrong stem fails with its residual; a length mismatch is reported', () => {
    const frames = 4000;
    const a = sine(frames, 220, 0.3);
    const mixPath = write('mix.wav', a);
    const louder = new Float64Array(a.length);
    for (let i = 0; i < a.length; i++) louder[i] = a[i] * 1.01; // +0.086 dB
    const bad = nullTest([write('louder.wav', louder)], mixPath);
    expect(bad.pass).toBe(false);
    expect(bad.residualPeakDbfs).toBeCloseTo(20 * Math.log10(0.003), 0);
    expect(bad.residualRelativeDb).toBeCloseTo(-40, 0);

    const short = nullTest([write('short.wav', a.slice(0, 2000 * 2))], mixPath);
    expect(short.mismatches[0]).toMatch(/2000 frames vs the Mix's 4000/);
    expect(short.pass).toBe(false);
  });
});

describe('tail + truncation', () => {
  it('finds the last frame above −90 dBFS and trims the file in place to a valid shorter WAV', () => {
    const frames = 8000;
    const x = new Float64Array(frames * 2);
    for (let f = 0; f < 5000; f++) x[f * 2] = x[f * 2 + 1] = 0.5 * Math.exp(-f / 300); // decays below −90 dBFS long before 5000
    const file = write('tail.wav', x);
    const end = lastAudibleFrame(file, -90);
    const expected = Math.floor(300 * Math.log(0.5 / Math.pow(10, -90 / 20))) + 1;
    expect(Math.abs(end - expected)).toBeLessThanOrEqual(1);

    truncateWav(file, end);
    const info = openWav(file);
    expect(info.frames).toBe(end);
    expect(fs.statSync(file).size).toBe(info.dataOffset + end * info.blockAlign);
    const reader = new WavReader(file);
    try {
      expect(reader.read(0, 1)[0]).toBeCloseTo(0.5, 6);
    } finally {
      reader.close();
    }
    expect(measureWav(file)).toMatchObject({ frames: end, channels: 2, sampleRate: SR });
    expect(measureWav(file).peakDbfs).toBeCloseTo(20 * Math.log10(0.5), 4);
  });

  it('a silent file has no audible frame; truncating to a longer length is a no-op', () => {
    const file = write('silent.wav', new Float64Array(200));
    expect(lastAudibleFrame(file)).toBe(0);
    const before = fs.statSync(file).size;
    truncateWav(file, 500);
    expect(fs.statSync(file).size).toBe(before);
  });
});

describe('toPcm24', () => {
  it('writes every sample again within one step of 24 bits, over more than one part, and cuts what is too loud', async () => {
    const sound = sine(CHUNK_FRAMES + 777, 440, 0.5);
    sound[10] = 1.5; sound[11] = -1.5;
    const file = write('stem.wav', sound, 'float32', true);
    await toPcm24(file);
    expect(openWav(file)).toMatchObject({ bitsPerSample: 24, float: false, channels: 2, sampleRate: SR, frames: CHUNK_FRAMES + 777, dataIsLast: true });
    expect(nullTest([file], write('same.wav', sound.map((v) => Math.max(-1, Math.min(1, v)))), -130)).toMatchObject({ pass: true, mismatches: [] });
    expect(fs.readdirSync(dir).sort()).toEqual(['same.wav', 'stem.wav']);
  });

  it('leaves the file as it was when it is stopped', async () => {
    const file = write('stem.wav', sine(100, 440, 0.5)), before = fs.readFileSync(file);
    await expect(toPcm24(file, AbortSignal.abort())).rejects.toThrow();
    expect([fs.readFileSync(file).equals(before), fs.readdirSync(dir)]).toEqual([true, ['stem.wav']]);
  });
});
