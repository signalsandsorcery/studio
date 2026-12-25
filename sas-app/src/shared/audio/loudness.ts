/** How loud sound is to the ear: ITU-R BS.1770, K-weighted. Channels are full scale at 1. */

export interface Biquad {
  b: readonly [number, number, number];
  a: readonly [number, number];
}

/** The two K-weighting filters for a sample rate: a high shelf, then a high-pass. */
export function kWeighting(rate: number): readonly [Biquad, Biquad] {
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

/** The K-weighted power of each frame, all channels together. */
export function kWeightedPower(channels: readonly ArrayLike<number>[], sampleRate: number): Float64Array {
  const filters = kWeighting(sampleRate);
  const power = new Float64Array(channels[0]?.length ?? 0);
  for (const channel of channels) {
    const x = new Float64Array(channel);
    for (const f of filters) filter(x, f);
    for (let i = 0; i < x.length; i++) power[i] += x[i] * x[i];
  }
  return power;
}

const lufs = (power: number): number => -0.691 + 10 * Math.log10(power);

/** Blocks of 400 ms, a new one every 100 ms. */
const [BLOCK_SEC, STEP_SEC] = [0.4, 0.1];
/** Blocks quieter than this, and then those this far below the rest, are pauses and not loudness. */
const [SILENT_LUFS, BELOW_LU] = [-70, 10];

/** The integrated loudness in LUFS, or null when there is nothing but silence, or less than a block of sound. */
export function integratedLoudness(power: Float64Array, sampleRate: number): number | null {
  const block = Math.round(BLOCK_SEC * sampleRate);
  const step = Math.round(STEP_SEC * sampleRate);
  const blocks: number[] = [];
  for (let from = 0; from + block <= power.length; from += step) {
    let sum = 0;
    for (let i = from; i < from + block; i++) sum += power[i];
    blocks.push(sum / block);
  }
  return gatedLoudness(blocks);
}

const meanOf = (all: readonly number[]): number => all.reduce((sum, x) => sum + x, 0) / all.length;
const heard = (powers: readonly number[]): number[] => powers.filter((x) => x > 0 && lufs(x) > SILENT_LUFS);

/** The integrated loudness of the powers of the 400 ms blocks. */
export function gatedLoudness(powers: readonly number[]): number | null {
  const blocks = heard(powers);
  if (blocks.length === 0) return null;
  const gate = lufs(meanOf(blocks)) - BELOW_LU;
  return lufs(meanOf(blocks.filter((x) => lufs(x) > gate)));
}

/** The loudness range in LU (EBU Tech 3342) of the powers of windows of 3 s, or null when nothing is heard. */
export function loudnessRange(powers: readonly number[]): number | null {
  const windows = heard(powers);
  if (windows.length === 0) return null;
  const gate = lufs(meanOf(windows)) - 20;
  const kept = windows.map(lufs).filter((x) => x > gate).sort((a, b) => a - b);
  const at = (part: number): number => {
    const place = part * (kept.length - 1);
    const low = Math.floor(place);
    return kept[low] + (kept[Math.ceil(place)] - kept[low]) * (place - low);
  };
  return at(0.95) - at(0.1);
}

const HIT_BEFORE_SEC = 0.005;
const HIT_AFTER_SEC = 0.08;

/**
 * How loud the hits at `onsetsSec` are: the median of the loudness from 5 ms before to 80 ms after each one. That stretch
 * holds the attack and the body, so a long tail does not count, and the median ignores a fill or a ghost hit. Null when
 * nothing is heard at any hit.
 */
export function hitLoudness(power: Float64Array, sampleRate: number, onsetsSec: readonly number[]): number | null {
  const levels: number[] = [];
  for (const t of onsetsSec) {
    const from = Math.max(0, Math.round((t - HIT_BEFORE_SEC) * sampleRate));
    const to = Math.min(power.length, Math.round((t + HIT_AFTER_SEC) * sampleRate));
    let sum = 0;
    for (let i = from; i < to; i++) sum += power[i];
    if (to > from && sum > 0) levels.push(lufs(sum / (to - from)));
  }
  if (levels.length === 0) return null;
  levels.sort((a, b) => a - b);
  const mid = levels.length >> 1;
  return levels.length % 2 === 1 ? levels[mid] : (levels[mid - 1] + levels[mid]) / 2;
}

/** The samples on each side that a value between two samples is made of. */
export const PEAK_REACH = 8;
/**
 * The three places between two samples, as the desktop audio tool has them: a Hann-windowed sinc of 16 taps for each,
 * `BETWEEN[p][t]` for sample `n + PEAK_REACH - t`.
 */
export const BETWEEN: readonly Float64Array[] = [1, 2, 3].map((place) => Float64Array.from({ length: 2 * PEAK_REACH }, (_, t) => {
  const x = t - PEAK_REACH + place / 4;
  return (Math.sin(Math.PI * x) / (Math.PI * x)) * (0.5 + 0.5 * Math.cos((Math.PI * x) / PEAK_REACH));
}));

/** No value between two samples is further from the largest sample around it than this factor; a little more, for the rounding. */
export const FURTHEST = 1.001 * Math.max(...BETWEEN.map((taps) => taps.reduce((sum, tap) => sum + Math.abs(tap), 0)));
/** So many samples are looked at together, to see whether they are too quiet for a peak. */
export const STRETCH = 32;

/** The highest level the sound reaches, also between its samples (four times oversampled), in dBTP. Null in silence. */
export function truePeakDb(channels: readonly ArrayLike<number>[]): number | null {
  let peak = 0;
  for (const x of channels) {
    for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  }
  if (peak === 0) return null;
  for (const x of channels) {
    for (let i = 0; i < x.length; i++) {
      if (i % STRETCH === 0) {
        let largest = 0;
        const until = Math.min(x.length, i + STRETCH + PEAK_REACH);
        for (let n = Math.max(0, i - PEAK_REACH); n < until; n++) largest = Math.max(largest, Math.abs(x[n]));
        if (largest * FURTHEST <= peak) {
          i += STRETCH - 1;
          continue;
        }
      }
      for (const taps of BETWEEN) {
        let y = 0;
        for (let t = 0; t < taps.length; t++) y += taps[t] * (x[i + PEAK_REACH - t] ?? 0);
        peak = Math.max(peak, Math.abs(y));
      }
    }
  }
  return 20 * Math.log10(peak);
}
