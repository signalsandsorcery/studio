import { loopEffectProblem, renderLoopEffect, type LoopEffect } from '../loop-effects';
import { buildWav, decodeSamples, encodeSamples, parseWavHeader } from '../loop-wav';

const RATE = 8000;
const FRAMES = RATE * 4; // two bars at 120

function wav(sound: (frame: number) => number, frames = FRAMES): Uint8Array {
  const data = new Float64Array(frames * 2).map((_, i) => sound(i >> 1) * (i % 2 ? -1 : 1));
  const fmt = {
    audioFormat: 3, channels: 2, sampleRate: RATE, byteRate: RATE * 8, blockAlign: 8, bitsPerSample: 32,
    dataStart: 44, dataSize: data.length * 4, fmtChunkSize: 16,
  };
  return buildWav(fmt, encodeSamples(data, fmt));
}
/** The left channel; the right one must be its mirror, so a mixed-up channel is seen. */
function render(source: Uint8Array, spec: Partial<LoopEffect>): Float64Array {
  const out = renderLoopEffect(source, { effect: 'stutter', bars: 2, bpm: 120, ...spec });
  const fmt = parseWavHeader(out);
  const all = decodeSamples(out.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  expect(all).toHaveLength(FRAMES * 2);
  expect(all.every((v, i) => i % 2 === 0 || v === -all[i - 1])).toBe(true);
  return all.filter((_, i) => i % 2 === 0);
}
const level = (data: Float64Array, from: number, to: number): number =>
  Math.sqrt(data.subarray(from, to).reduce((sum, v) => sum + v * v, 0) / (to - from));
const crossings = (data: Float64Array, from: number, to: number): number =>
  data.subarray(from + 1, to).reduce((n, v, i) => n + (v >= 0 !== data[from + i] >= 0 ? 1 : 0), 0);
const ramp = wav(i => i / FRAMES);
const tone = (hz: number) => wav(i => 0.5 * Math.sin((2 * Math.PI * hz * i) / RATE));

it('stutter repeats the first eighth; chopped repeats the first quarter of the loop played backwards', () => {
  const stutter = render(ramp, { effect: 'stutter' });
  const chopped = render(ramp, { effect: 'chopped' });
  for (const i of [0, 1, 3999]) {
    for (let k = 0; k < 8; k++) expect(stutter[k * 4000 + i]).toBeCloseTo(i / FRAMES, 6);
    for (let k = 0; k < 4; k++) expect(chopped[k * 8000 + i]).toBeCloseTo((FRAMES - 1 - i) / FRAMES, 6);
  }
});

it('filter closes from the bottom, or opens when the sweep runs the other way', () => {
  const out = render(tone(150), { effect: 'filter' });
  expect(level(out, 0, 4000)).toBeGreaterThan(0.3);
  expect(level(out, FRAMES - 4000, FRAMES)).toBeLessThan(0.01);
  const opening = render(tone(150), { effect: 'filter', startHz: 2400, endHz: 20 });
  expect(level(opening, 0, 4000)).toBeLessThan(0.01);
  expect(level(opening, FRAMES - 4000, FRAMES)).toBeGreaterThan(0.3);
  const lows = render(tone(2000), { effect: 'filter', filterType: 'lowpass', startHz: 3000, endHz: 100 });
  expect(level(lows, 0, 2000)).toBeGreaterThan(20 * level(lows, FRAMES - 4000, FRAMES));
});

it('tape-stop slows the last bar to a halt; the other way it winds up in the first', () => {
  const stop = render(tone(400), { effect: 'tape-stop' });
  const plain = crossings(stop, 0, 4000);
  expect(plain).toBeGreaterThan(395);
  expect(crossings(stop, 12000, 16000)).toBeCloseTo(plain, -1);
  expect(crossings(stop, 28000, 32000)).toBeLessThan(plain * 0.2);
  const start = render(tone(400), { effect: 'tape-stop', tapeDirection: 'start' });
  expect(crossings(start, 0, 4000)).toBeLessThan(plain * 0.2);
  expect(crossings(start, 20000, 24000)).toBeCloseTo(plain, -1);
});

it('delay adds an echo each dotted eighth and keeps the dry sound', () => {
  const out = render(wav(i => (i === 0 ? 1 : 0)), { effect: 'delay' });
  expect([0, 3000, 6000, 9000].map(i => Number(out[i].toFixed(4)))).toEqual([1, 0.5, 0.225, 0.1013]);
  expect(out.filter(v => v !== 0)).toHaveLength(11);
});

it('fills a short loop with silence', () => {
  const out = render(wav(() => 0.5, 1000), { effect: 'delay', mix: 0 });
  expect([out[999], out[1000]]).toEqual([0.5, 0]);
});

it('says what is wrong with a request', () => {
  const good = { effect: 'delay', bars: 4, bpm: 90 };
  expect(loopEffectProblem(good)).toBeNull();
  for (const [bad, word] of [[null, 'effect'], [{ ...good, effect: 'x' }, 'effect'], [{ ...good, bpm: 0 }, 'bpm'], [{ ...good, repeats: 0 }, 'repeats'],
    [{ ...good, startHz: NaN }, 'startHz'], [{ ...good, feedback: 1 }, 'feedback'], [{ ...good, mix: '1' }, 'mix']] as const) {
    expect(loopEffectProblem(bad)).toContain(word);
  }
});
