/**
 * D-868: process_audio's compress op runs the bundled, pinned ffmpeg's acompressor. The mapping and the refusals are
 * pure; the last block runs the staged binary (resources/ffmpeg/<arch>/, `node scripts/stage-ffmpeg.js`) on a loud
 * tone and measures the gain reduction, and skips cleanly when no ffmpeg is staged (CI stages none).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  COMPRESS_DEFAULTS,
  FFMPEG_MISSING_MESSAGE,
  FfmpegError,
  compressArgs,
  compressFilter,
  dbToLinear,
  ffmpegPath,
  resolveFfmpeg,
  runFfmpegCompress,
} from '../ffmpeg-compress';
import { getNativeBinaryArchDir } from '../../../shared/paths';
import { notOnWindows } from '../../../test/helpers/not-on-windows';

const appRoot = path.resolve(__dirname, '..', '..', '..', '..');

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof FfmpegError ? e.code : `not FfmpegError: ${String(e)}`;
  }
  return undefined;
}

describe('ffmpeg compress: parameter mapping', () => {
  it('defaults: -20 dBFS -> linear 0.1, ratio 4, attack 10 ms, release 100 ms', () => {
    expect(COMPRESS_DEFAULTS).toEqual({ thresholdDb: -20, ratio: 4, attackMs: 10, releaseMs: 100 });
    expect(compressFilter()).toBe('acompressor=threshold=0.1:ratio=4:attack=10:release=100');
    expect(compressFilter({})).toBe(compressFilter());
  });

  it('threshold is dBFS mapped to acompressor\'s linear threshold, ratio passes through', () => {
    expect(compressFilter({ threshold: -6, ratio: 2 })).toBe('acompressor=threshold=0.501187234:ratio=2:attack=10:release=100');
    expect(compressFilter({ threshold: 0, ratio: 20 })).toBe('acompressor=threshold=1:ratio=20:attack=10:release=100');
    // -60 dB = 0.001, just above acompressor's floor 0.000976563
    expect(compressFilter({ threshold: -60, ratio: 1 })).toBe('acompressor=threshold=0.001:ratio=1:attack=10:release=100');
    expect(20 * Math.log10(dbToLinear(-37.5))).toBeCloseTo(-37.5, 9);
  });

  it('refuses out-of-range or non-finite values instead of clamping them', () => {
    for (const p of [{ threshold: 0.5 }, { threshold: -61 }, { threshold: Number.NaN }, { ratio: 0.5 }, { ratio: 21 }, { ratio: Infinity }, { threshold: '-20' as unknown as number }]) {
      expect(code(() => compressFilter(p))).toBe('INVALID_PARAM');
    }
  });

  it('argv: no shell, quiet, overwrite, float32 WAV out', () => {
    expect(compressArgs('/in.wav', '/out.wav', { threshold: -20, ratio: 4 })).toEqual([
      '-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', '/in.wav',
      '-af', 'acompressor=threshold=0.1:ratio=4:attack=10:release=100', '-c:a', 'pcm_f32le', '-f', 'wav', '/out.wav',
    ]);
  });
});

describe('ffmpeg compress: the staged binary', () => {
  it('lives at <resources>/ffmpeg/<arch>/ (packaged) or sas-app/resources/ffmpeg/<arch>/ (dev)', () => {
    expect(ffmpegPath({ isPackaged: true, resourcesPath: '/App/Resources', projectRoot: '/src/sas-app', archDir: 'arm64', platform: 'darwin' })).toBe(
      path.join('/App/Resources', 'ffmpeg', 'arm64', 'ffmpeg')
    );
    expect(ffmpegPath({ isPackaged: false, resourcesPath: '', projectRoot: '/src/sas-app', archDir: 'x86_64', platform: 'linux' })).toBe(
      path.join('/src/sas-app', 'resources', 'ffmpeg', 'x86_64', 'ffmpeg')
    );
    expect(ffmpegPath({ isPackaged: true, resourcesPath: 'C:\\R', projectRoot: '', archDir: 'win32-x64', platform: 'win32' }).endsWith('ffmpeg.exe')).toBe(true);
  });

  it('a missing binary is refused with FFMPEG_MISSING (no PATH fallback)', async () => {
    const missing = path.join(os.tmpdir(), `no-ffmpeg-${process.pid}`, 'ffmpeg');
    expect(code(() => resolveFfmpeg(missing))).toBe('FFMPEG_MISSING');
    await expect(runFfmpegCompress('/in.wav', '/out.wav', {}, { binary: missing })).rejects.toMatchObject({ code: 'FFMPEG_MISSING' });
  });

  it('#579 (D-872): the refusal names the requirement and the remedy for a user, no path or developer hint', () => {
    const missing = path.join(os.tmpdir(), `no-ffmpeg-${process.pid}`, 'ffmpeg');
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    let message = '';
    try {
      resolveFfmpeg(missing);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe(FFMPEG_MISSING_MESSAGE);
    expect(message).toMatch(/^Compress needs ffmpeg, which comes with Signals & Sorcery Studio, but it is missing from this installation\. Reinstall/);
    expect(message).toContain('https://signalsandsorcery.com/getting-started/');
    expect(message).toContain('System requirements: https://signalsandsorcery.com/system-requirements/');
    expect(message).not.toContain(missing);
    expect(message).not.toMatch(/stage-ffmpeg|Developers/);
    // the path and the developer's fix are logged
    expect(String(warn.mock.calls[0]?.[0])).toContain(missing);
    warn.mockRestore();
  });

  notOnWindows('it has no execute bit')('a non-executable file is refused too', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-noexec-'));
    try {
      const f = path.join(dir, 'ffmpeg');
      fs.writeFileSync(f, 'x', { mode: 0o644 });
      expect(code(() => resolveFfmpeg(f))).toBe('FFMPEG_MISSING');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bad params are refused before any binary is looked up', async () => {
    await expect(runFfmpegCompress('/in.wav', '/out.wav', { ratio: 50 }, { binary: '/nonexistent/ffmpeg' })).rejects.toMatchObject({ code: 'INVALID_PARAM' });
  });
});

// ---------------------------------------------------------------------------- a real run (skips without a stage)

const staged = ffmpegPath({ isPackaged: false, resourcesPath: '', projectRoot: appRoot, archDir: getNativeBinaryArchDir(), platform: process.platform });
const haveFfmpeg = fs.existsSync(staged);
const itFfmpeg = haveFfmpeg ? it : it.skip;
if (!haveFfmpeg) {
  // eslint-disable-next-line no-console
  console.log(`[ffmpeg-compress.test] no staged ffmpeg at ${staged}: the gain-reduction run is skipped (node scripts/stage-ffmpeg.js)`);
}

const RATE = 48_000;

function writeFloatWav(file: string, channels: Float32Array[]): void {
  const n = channels[0].length;
  const ch = channels.length;
  const data = Buffer.alloc(n * ch * 4);
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) data.writeFloatLE(channels[c][i], (i * ch + c) * 4);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(3, 20);
  h.writeUInt16LE(ch, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * ch * 4, 28);
  h.writeUInt16LE(ch * 4, 32);
  h.writeUInt16LE(32, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

/** Rate, channels and interleaved float samples of a float32 WAV (format 3 or extensible), walking the chunks. */
function readFloatWav(file: string): { rate: number; channels: number; samples: Float32Array } {
  const b = fs.readFileSync(file);
  let off = 12;
  let rate = 0;
  let channels = 0;
  let bits = 0;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      channels = b.readUInt16LE(off + 10);
      rate = b.readUInt32LE(off + 12);
      bits = b.readUInt16LE(off + 22);
    } else if (id === 'data') {
      expect(bits).toBe(32);
      const n = Math.floor(Math.min(size, b.length - off - 8) / 4);
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i++) samples[i] = b.readFloatLE(off + 8 + i * 4);
      return { rate, channels, samples };
    }
    off += 8 + size + (size & 1);
  }
  throw new Error(`no data chunk in ${file}`);
}

function sine(amp: number, secs: number): Float32Array {
  const out = new Float32Array(Math.round(secs * RATE));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * 220 * i) / RATE);
  return out;
}

/** RMS in dBFS of the interleaved samples from `fromS` seconds on (past the attack). */
function rmsDb(samples: Float32Array, channels: number, fromS: number): number {
  let sum = 0;
  let n = 0;
  for (let i = Math.round(fromS * RATE) * channels; i < samples.length; i++, n++) sum += samples[i] * samples[i];
  return 10 * Math.log10(sum / n);
}

describe('ffmpeg compress: a real run on the staged binary', () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffmpeg-compress-'));
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  itFfmpeg('a loud tone is turned down by about (level - threshold) * (1 - 1/ratio); a quiet one is untouched', async () => {
    const loud = sine(0.9, 2);
    const quiet = sine(0.01, 2);
    const loudIn = path.join(dir, 'loud.wav');
    const quietIn = path.join(dir, 'quiet.wav');
    writeFloatWav(loudIn, [loud, loud]);
    writeFloatWav(quietIn, [quiet, quiet]);
    const loudOut = path.join(dir, 'loud-out.wav');
    const quietOut = path.join(dir, 'quiet-out.wav');
    await runFfmpegCompress(loudIn, loudOut, { threshold: -20, ratio: 4 }, { binary: staged });
    await runFfmpegCompress(quietIn, quietOut, { threshold: -20, ratio: 4 }, { binary: staged });

    const li = readFloatWav(loudIn);
    const lo = readFloatWav(loudOut);
    expect(lo.rate).toBe(RATE);
    expect(lo.channels).toBe(2);
    expect(lo.samples.length).toBe(li.samples.length);
    const inDb = rmsDb(li.samples, 2, 0.5); // a 0.9 sine: -3.9 dBFS RMS
    const reduction = inDb - rmsDb(lo.samples, 2, 0.5);
    // Static model at 4:1 over a -20 dB threshold: 12.1 dB if the detector saw the RMS level (-3.9 dBFS), 14.3 dB if it
    // saw the peak (-0.9 dBFS). acompressor's RMS detector smooths x^2 with the 10 / 100 ms ballistics, which lands in
    // between (13.6 dB measured with the pinned 9.1 build). Ratio 2 would give ~8 dB, no compression 0 dB, so the band
    // still pins the mapping.
    const expected = (inDb - -20) * (1 - 1 / 4);
    // eslint-disable-next-line no-console
    console.log(`[ffmpeg-compress.test] loud tone ${inDb.toFixed(2)} dBFS RMS: gain reduction ${reduction.toFixed(2)} dB (expected ~${expected.toFixed(2)})`);
    expect(reduction).toBeGreaterThan(expected - 1);
    expect(reduction).toBeLessThan((-0.92 - -20) * (1 - 1 / 4) + 1);

    const qi = readFloatWav(quietIn);
    const qo = readFloatWav(quietOut);
    expect(Math.abs(rmsDb(qi.samples, 2, 0.5) - rmsDb(qo.samples, 2, 0.5))).toBeLessThan(0.1);
  });

  itFfmpeg('a non-audio input fails as FFMPEG_FAILED with ffmpeg\'s reason', async () => {
    const bad = path.join(dir, 'bad.wav');
    fs.writeFileSync(bad, 'not audio');
    await expect(runFfmpegCompress(bad, path.join(dir, 'bad-out.wav'), {}, { binary: staged })).rejects.toMatchObject({ code: 'FFMPEG_FAILED' });
  });
});
