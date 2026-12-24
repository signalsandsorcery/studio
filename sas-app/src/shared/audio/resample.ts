/**
 * Another sample rate for a finished sound: the desktop audio tool's `convert` (sas-native-tools/audio-tool/src/resample.rs),
 * a Kaiser-windowed sinc that is flat to 0.93 of the lower Nyquist frequency and 140 dB down from there.
 */
import type { Pace } from './master';

const STOPBAND_DB = 140;
const PASS_EDGE = 0.93;
const SLICE = 2048;

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

function besselI0(x: number): number {
  const q = (x * x) / 4;
  let [sum, term] = [1, 1];
  for (let k = 1; term >= sum * 1e-17; k++) sum += term *= q / (k * k);
  return sum;
}

export const RESAMPLER = 'Kaiser-windowed sinc, 140 dB stopband';

export async function resample(channels: readonly Float32Array[], from: number, to: number, pace: Pace): Promise<Float32Array<ArrayBuffer>[]> {
  const g = gcd(from, to);
  const [step, phases] = [from / g, to / g];
  const down = Math.min(1, to / from);
  const cut = ((PASS_EDGE + 1) / 2) * down;
  const halfWidth = (STOPBAND_DB - 7.95) / (14.36 * (1 - PASS_EDGE) * 0.5 * down) / 2;
  const half = Math.ceil(halfWidth) + 1;
  const taps = 2 * half;
  const beta = 0.1102 * (STOPBAND_DB - 8.7);
  const table = new Float64Array(phases * taps);
  for (let row = 0; row < phases; row++) {
    for (let k = 0; k < taps; k++) {
      const x = k - (half - 1) - row / phases;
      const u = x / halfWidth;
      const angle = Math.PI * cut * x;
      const sinc = Math.abs(angle) < 1e-12 ? 1 : Math.sin(angle) / angle;
      table[row * taps + k] = Math.abs(u) < 1 ? (cut * sinc * besselI0(beta * Math.sqrt(1 - u * u))) / besselI0(beta) : 0;
    }
  }
  const length = channels[0].length;
  const frames = Math.floor((length * phases + Math.floor(step / 2)) / step);
  const out = channels.map(() => new Float32Array(frames));
  for (let at = 0; at < frames; at += SLICE) {
    await pace(at / frames);
    const end = Math.min(frames, at + SLICE);
    for (let c = 0; c < channels.length; c++) {
      const [x, y] = [channels[c], out[c]];
      for (let n = at; n < end; n++) {
        const place = n * step;
        const first = Math.floor(place / phases) + 1 - half;
        const row = (place % phases) * taps;
        const last = Math.min(taps, length - first);
        let sum = 0;
        for (let k = Math.max(0, -first); k < last; k++) sum += table[row + k] * x[first + k];
        y[n] = sum;
      }
    }
  }
  return out;
}
