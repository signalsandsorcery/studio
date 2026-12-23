/**
 * How loud a kick is: the median over its hits of the K-weighted energy (ITU-R BS.1770) from 5 ms before to 80 ms after
 * each one, in LUFS units. That stretch holds the attack and the body, so a long tail does not count as loudness, and the
 * median ignores a fill or a ghost hit.
 */

import { WavReader } from './arranger/wav-stream';

const BEFORE_SEC = 0.005;
const AFTER_SEC = 0.08;

interface Biquad {
  b: readonly [number, number, number];
  a: readonly [number, number];
}

/** The two K-weighting filters for a sample rate: a high shelf, then a high-pass. */
function kWeighting(rate: number): readonly [Biquad, Biquad] {
  const section = (f0: number, q: number): { k: number; q: number; a0: number; a: readonly [number, number] } => {
    const k = Math.tan((Math.PI * f0) / rate);
    const a0 = 1 + k / q + k * k;
    return { k, q, a0, a: [(2 * (k * k - 1)) / a0, (1 - k / q + k * k) / a0] };
  };
  const s = section(1681.974450955533, 0.7071752369554196);
  const vh = 10 ** (3.999843853973347 / 20);
  const vb = vh ** 0.4996667741545416;
  const shelf: Biquad = {
    b: [(vh + (vb * s.k) / s.q + s.k * s.k) / s.a0, (2 * (s.k * s.k - vh)) / s.a0, (vh - (vb * s.k) / s.q + s.k * s.k) / s.a0],
    a: s.a,
  };
  return [shelf, { b: [1, -2, 1], a: section(38.13547087602444, 0.5003270373238773).a }];
}

function filter(x: Float64Array, f: Biquad): void {
  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    const y = f.b[0] * v + z1;
    z1 = f.b[1] * v - f.a[0] * y + z2;
    z2 = f.b[2] * v - f.a[1] * y;
    x[i] = y;
  }
}

/** The kick's loudness in a WAV file that holds only the kick; null when nothing is heard at any hit. */
export function kickEventLoudness(path: string, onsetsSec: readonly number[]): number | null {
  const reader = new WavReader(path);
  try {
    const { sampleRate, channels, frames } = reader.info;
    const interleaved = reader.read(0, frames);
    const filters = kWeighting(sampleRate);
    const power = new Float64Array(frames);
    for (let c = 0; c < channels; c++) {
      const x = new Float64Array(frames);
      for (let i = 0; i < frames; i++) x[i] = interleaved[i * channels + c];
      for (const f of filters) filter(x, f);
      for (let i = 0; i < frames; i++) power[i] += x[i] * x[i];
    }
    const levels: number[] = [];
    for (const t of onsetsSec) {
      const from = Math.max(0, Math.round((t - BEFORE_SEC) * sampleRate));
      const to = Math.min(frames, Math.round((t + AFTER_SEC) * sampleRate));
      let sum = 0;
      for (let i = from; i < to; i++) sum += power[i];
      if (to > from && sum > 0) levels.push(-0.691 + 10 * Math.log10(sum / (to - from)));
    }
    if (levels.length === 0) return null;
    levels.sort((a, b) => a - b);
    const mid = levels.length >> 1;
    return levels.length % 2 === 1 ? levels[mid] : (levels[mid - 1] + levels[mid]) / 2;
  } finally {
    reader.close();
  }
}
