/**
 * @jest-environment node
 *
 * Cyclic steady-state stems (S-054, plan §3): a stem that tiles the way S&S
 * live looping sounds. The composition Edit plays a scene's clips once per
 * loop and the transport wraps, so on every pass after the first, bar 1
 * carries the previous pass's reverb / delay / release tail. A cold render
 * (time 0, empty buffers) doesn't, so a tiled cold stem sounds different at
 * every seam.
 *
 * The engine renders the scene's single-pass clips for one loop plus a tail
 * allowance; `writeCyclicStem` wraps everything past the loop end back onto
 * the loop (overlap-add, period = one loop). For a linear chain that is
 * EXACTLY the second pass of a looping render — proven here against a
 * literal two-pass render of an LTI reverb fixture.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  CYCLIC_CEILING_DB,
  CYCLIC_TAIL_FLOOR_DB,
  CYCLIC_TAIL_SECONDS,
  cyclicTailBars,
  decodeWav,
  foldToLoop,
  writeCyclicStems,
  type CyclicStemPaths,
} from '../cyclic-stem';
import {
  FIXTURE_SAMPLE_RATE,
  energy,
  loopFramesOf,
  toStereo,
  wetRender,
  writeWavFile,
  type WavEncoding,
} from '../arranger/__tests__/arranger-stem-fixtures';

const SR = FIXTURE_SAMPLE_RATE;
const BPM = 120;
const BARS = 2;
const QN_PER_BAR = 4;
const LOOP_FRAMES = loopFramesOf(BARS, QN_PER_BAR, BPM, SR); // 4 s
const LOOP_SECONDS = LOOP_FRAMES / SR;
/** Hits on beat 3 of bar 1 and the LAST beat of bar 2 — the second one's tail
 *  is what must wrap into bar 1. */
const PATTERN = { beats: [2, 7], amplitude: 0.3 };

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyclic-stem-'));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** One pass of content + `tailFrames` of reverb tail, as the engine renders it. */
function singlePassRender(tailFrames: number): Float64Array {
  return toStereo(wetRender(PATTERN, LOOP_FRAMES, 1, LOOP_FRAMES + tailFrames, SR, BPM));
}

/** A literal looping render (content repeated `passes` times), pass `n` cut out. */
function literalPass(passes: number, n: number): Float64Array {
  const all = toStereo(wetRender(PATTERN, LOOP_FRAMES, passes, LOOP_FRAMES * passes, SR, BPM));
  return all.slice((n - 1) * LOOP_FRAMES * 2, n * LOOP_FRAMES * 2);
}

/** The three output paths of one stem, next to `base`. */
function pathsFor(base: string): CyclicStemPaths {
  return { cyclicPath: `${base}.wav`, coldPath: `${base}.cold.wav`, tailPath: `${base}.tail.wav` };
}

function maxAbsDiff(a: Float64Array, b: Float64Array): number {
  expect(a.length).toBe(b.length);
  let m = 0;
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]));
  return m;
}

describe('cyclic steady-state stems', () => {
  it('wraps the reverb tail into bar 1: energy before the first hit is no longer a cold start', async () => {
    const input = path.join(tmpDir, 'render.wav');
    writeWavFile(input, singlePassRender(LOOP_FRAMES), 2, SR, 'float32');
    const out = pathsFor(path.join(tmpDir, 'stem'));
    await writeCyclicStems(input, out, { loopSeconds: LOOP_SECONDS, bitDepth: 24 });

    const stem = decodeWav(fs.readFileSync(out.cyclicPath));
    expect(stem.frames).toBe(LOOP_FRAMES);
    const cold = literalPass(1, 1);

    // Bar 1 up to the first hit (beat 3): a cold start is digital silence;
    // the steady-state stem carries the bar-2 hit's tail from the pass before.
    const firstHit = Math.round(2 * (SR * 60) / BPM);
    expect(energy(cold, 2, 0, firstHit)).toBe(0);
    const wrapped = energy(stem.samples, 2, 0, firstHit);
    expect(wrapped).toBeGreaterThan(1e-8);
    // And it is the SAME tail a looping render produces in pass 2.
    const pass2 = energy(literalPass(2, 2), 2, 0, firstHit);
    expect(Math.abs(wrapped - pass2) / pass2).toBeLessThan(1e-4);
  });

  it('equals the literal second (and steady-state) pass of a looping render, sample for sample', async () => {
    const input = path.join(tmpDir, 'render.wav');
    // Tail allowance of a whole loop — the fixture reverb is below 24-bit
    // resolution long before that, so pass 2 == pass 3 == steady state.
    writeWavFile(input, singlePassRender(LOOP_FRAMES), 2, SR, 'float32');
    const out = pathsFor(path.join(tmpDir, 'stem'));
    await writeCyclicStems(input, out, { loopSeconds: LOOP_SECONDS, bitDepth: 24 });
    const stem = decodeWav(fs.readFileSync(out.cyclicPath)).samples;

    // 24-bit output quantization (½ LSB) plus the fake engine's float32
    // intermediate rounding — i.e. bit-for-bit up to the file formats.
    const tolerance = 1.5 / 0x800000;
    expect(maxAbsDiff(stem, literalPass(2, 2))).toBeLessThanOrEqual(tolerance);
    expect(maxAbsDiff(stem, literalPass(3, 3))).toBeLessThanOrEqual(tolerance);
    // …and is NOT the cold first pass.
    expect(maxAbsDiff(stem, literalPass(1, 1))).toBeGreaterThan(1e-3);
  });

  it('sums every wrapped pass when the tail allowance spans several loops', () => {
    const channels = 1;
    const loop = 4;
    // 1 loop of content + 2.5 loops of tail → out[t] = Σ_k in[t + k·loop].
    const input = Float64Array.from([1, 2, 3, 4, 10, 20, 30, 40, 100, 200]);
    expect(Array.from(foldToLoop(input, channels, loop))).toEqual([111, 222, 33, 44]);
  });

  it('trims (pure gain) when the wrapped sum would exceed the ceiling, and reports it', async () => {
    const input = path.join(tmpDir, 'hot.wav');
    // A render already at the engine's −0.3 dBFS ceiling; its tail wraps on
    // top, so the fold overshoots.
    const ceiling = Math.pow(10, CYCLIC_CEILING_DB / 20);
    const frames = 8;
    const samples = new Float64Array(frames * 2);
    samples[0] = ceiling; samples[1] = ceiling; // frame 0, bar 1
    samples[8] = 0.5; samples[9] = 0.5;         // frame 4 = loop end + 0 → wraps onto frame 0
    writeWavFile(input, samples, 2, 1000, 'float32');
    const out = pathsFor(path.join(tmpDir, 'hot-stem'));
    const res = await writeCyclicStems(input, out, { loopSeconds: 4 / 1000, bitDepth: 24 });

    const peakBefore = ceiling + 0.5;
    expect(res.trimDb).toBeCloseTo(20 * Math.log10(ceiling / peakBefore), 5);
    expect(res.trimDb).toBeLessThan(0);
    const stem = decodeWav(fs.readFileSync(out.cyclicPath));
    expect(Math.abs(stem.samples[0])).toBeLessThanOrEqual(ceiling + 1 / 0x800000);
    expect(res.peakDb).toBeCloseTo(20 * Math.log10(peakBefore), 5);
    // ONE gain for the set: the cold pass is scaled by the same trim, so a
    // single clip gain (−appliedTrimDb) restores every file.
    const cold = decodeWav(fs.readFileSync(out.coldPath));
    expect(cold.samples[0]).toBeCloseTo(ceiling * Math.pow(10, res.trimDb / 20), 6);
  });

  it('reports the written bytes: sha256, size, frames; writes plain 24-bit PCM', async () => {
    const input = path.join(tmpDir, 'render.wav');
    writeWavFile(input, singlePassRender(LOOP_FRAMES), 2, SR, 'float32');
    const out = pathsFor(path.join(tmpDir, 'stem'));
    const res = await writeCyclicStems(input, out, { loopSeconds: LOOP_SECONDS, bitDepth: 24 });
    for (const file of [res.cyclic, res.cold, res.tail]) {
      if (!file) throw new Error('expected a tail');
      const bytes = fs.readFileSync(file.path);
      expect(file.sha256).toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
      expect(file.sizeBytes).toBe(bytes.length);
      expect(bytes.readUInt16LE(20)).toBe(1); // WAVE_FORMAT_PCM
      expect(bytes.readUInt16LE(34)).toBe(24);
      expect(fs.existsSync(`${file.path}.tmp`)).toBe(false);
    }
    expect(res.frames).toBe(LOOP_FRAMES);
    expect(res.cyclic.frames).toBe(LOOP_FRAMES);
    expect(res.cold.frames).toBe(LOOP_FRAMES);
    expect(res.sampleRate).toBe(SR);
    expect(res.channels).toBe(2);
  });

  it('refuses a render shorter than one loop (it cannot contain a whole pass)', async () => {
    const input = path.join(tmpDir, 'short.wav');
    writeWavFile(input, new Float64Array(20), 2, 1000, 'float32');
    await expect(
      writeCyclicStems(input, pathsFor(path.join(tmpDir, 'x')), { loopSeconds: 0.5, bitDepth: 24 })
    ).rejects.toThrow(/shorter than one loop/);
  });

  it('COLD is the first pass exactly: no tail from a pass that never happened', async () => {
    const input = path.join(tmpDir, 'render.wav');
    writeWavFile(input, singlePassRender(LOOP_FRAMES), 2, SR, 'float32');
    const out = pathsFor(path.join(tmpDir, 'stem'));
    await writeCyclicStems(input, out, { loopSeconds: LOOP_SECONDS, bitDepth: 24 });
    const cold = decodeWav(fs.readFileSync(out.coldPath)).samples;
    expect(maxAbsDiff(cold, literalPass(1, 1))).toBeLessThanOrEqual(1.5 / 0x800000);
    const firstHit = Math.round(2 * (SR * 60) / BPM);
    expect(energy(cold, 2, 0, firstHit)).toBe(0);
  });

  it('TAIL is what rings past the loop: trimmed where it stays under −90 dBFS, faded to zero, and COLD + TAIL wrap back to CYCLIC', async () => {
    const input = path.join(tmpDir, 'render.wav');
    const render = singlePassRender(LOOP_FRAMES);
    writeWavFile(input, render, 2, SR, 'float32');
    const out = pathsFor(path.join(tmpDir, 'stem'));
    const res = await writeCyclicStems(input, out, { loopSeconds: LOOP_SECONDS, bitDepth: 24 });
    if (!res.tail) throw new Error('the reverb fixture must leave a tail');
    const tail = decodeWav(fs.readFileSync(out.tailPath));

    // Shorter than the render's tail region (it decays below the floor), capped at 8 s.
    expect(tail.frames).toBe(res.tail.frames);
    expect(tail.frames).toBeGreaterThan(SR * 0.5);
    expect(tail.frames).toBeLessThan(LOOP_FRAMES);
    expect(tail.frames).toBeLessThanOrEqual(CYCLIC_TAIL_SECONDS * SR);
    // Everything the render had past the kept tail is under the floor.
    const floor = Math.pow(10, CYCLIC_TAIL_FLOOR_DB / 20);
    for (let i = (LOOP_FRAMES + tail.frames) * 2; i < render.length; i++) {
      expect(Math.abs(render[i])).toBeLessThanOrEqual(floor);
    }
    // It starts as the render continues past the loop, and ends at zero.
    const tailStart = render.slice(LOOP_FRAMES * 2, LOOP_FRAMES * 2 + 200);
    expect(maxAbsDiff(tail.samples.slice(0, 200), tailStart)).toBeLessThanOrEqual(1.5 / 0x800000);
    expect(tail.samples[tail.samples.length - 1]).toBe(0);
    expect(tail.samples[tail.samples.length - 2]).toBe(0);

    // COLD + TAIL wrapped onto the loop reproduces CYCLIC (to the −90 dB floor).
    const cold = decodeWav(fs.readFileSync(out.coldPath)).samples;
    const cyclic = decodeWav(fs.readFileSync(out.cyclicPath)).samples;
    const rebuilt = Float64Array.from(cold);
    for (let i = 0; i < tail.samples.length; i++) rebuilt[i % rebuilt.length] += tail.samples[i];
    expect(maxAbsDiff(rebuilt, cyclic)).toBeLessThan(floor * 4);
  });

  it('writes no TAIL when nothing rings past the loop (and removes a stale one)', async () => {
    const input = path.join(tmpDir, 'dry.wav');
    const dry = new Float64Array(LOOP_FRAMES * 2 * 2);
    dry[10] = 0.5; dry[11] = 0.5; // a click early in the loop, silence after
    writeWavFile(input, dry, 2, SR, 'float32');
    const out = pathsFor(path.join(tmpDir, 'stem'));
    fs.writeFileSync(out.tailPath, 'stale tail of an earlier render');
    const res = await writeCyclicStems(input, out, { loopSeconds: LOOP_SECONDS, bitDepth: 24 });
    expect(res.tail).toBeNull();
    expect(fs.existsSync(out.tailPath)).toBe(false);
    expect(fs.existsSync(out.coldPath)).toBe(true);
  });

  it.each<[WavEncoding, boolean]>([
    ['int16', false],
    ['int24', false],
    ['int32', false],
    ['float32', false],
    ['float64', false],
    ['float32', true],
    ['int24', true],
  ])('decodes %s (extensible=%s)', (encoding, extensible) => {
    const file = path.join(tmpDir, `${encoding}-${extensible}.wav`);
    const samples = Float64Array.from([0, 0.25, -0.5, 0.125, 0.75, -0.75]);
    writeWavFile(file, samples, 2, 44100, encoding, extensible);
    const decoded = decodeWav(fs.readFileSync(file));
    expect(decoded.channels).toBe(2);
    expect(decoded.sampleRate).toBe(44100);
    expect(decoded.frames).toBe(3);
    const tolerance = encoding === 'int16' ? 1 / 32768 : 1e-6;
    for (let i = 0; i < samples.length; i++) {
      expect(Math.abs(decoded.samples[i] - samples[i])).toBeLessThanOrEqual(tolerance);
    }
  });

  it('sizes the tail allowance from CYCLIC_TAIL_SECONDS, never below one bar', () => {
    // 4/4 @ 120 → 2 s bars → 4 bars cover 8 s.
    expect(cyclicTailBars(2)).toBe(Math.ceil(CYCLIC_TAIL_SECONDS / 2));
    // A very long bar still gets one bar of tail.
    expect(cyclicTailBars(30)).toBe(1);
    // 6/8 @ 174: 3 qn × 60/174 ≈ 1.034 s → 8 bars.
    expect(cyclicTailBars((3 * 60) / 174)).toBe(8);
  });
});
