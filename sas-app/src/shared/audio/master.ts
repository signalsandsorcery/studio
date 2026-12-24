/**
 * A mix brought to a loudness under a true-peak ceiling: the desktop audio tool's `master` (sas-native-tools/audio-tool/src/
 * master.rs), step by step, for a page. A gain, then a limiter that looks 5 ms ahead and lets go over 100 ms; the gain is
 * searched until the limited sound has the asked loudness (ITU-R BS.1770-4), and the last pass measures what is written.
 *
 * The one difference is the dither's random numbers: the noise is of the same kind, but not the same bits.
 */
import { BETWEEN, gatedLoudness, kWeighting, loudnessRange, PEAK_REACH as HALF } from './loudness';

/** Called between two short stretches of work with how far it is, 0 to 1. It may wait, and it may throw to stop the work. */
export type Pace = (done: number) => Promise<void> | void;

export interface MasterSettings { targetLufs: number; ceilingDbtp: number; bitDepth: 16 | 24 | 32 }
/** Null: silence, or too short to say. */
export interface MasterSide { lufsI: number | null; lra: number | null; truePeakDbtp: number | null; samplePeakDbfs: number | null; plrDb: number | null }
export interface MasterResult {
  /** The values as the file holds them: at 16 and 24 bits every one is a whole step of the format. */
  channels: Float32Array<ArrayBuffer>[];
  input: MasterSide;
  output: MasterSide;
  gainReduction: { peakDb: number; meanDb: number };
  dither: 'tpdf' | 'none';
  warnings: { code: string; message: string }[];
}

const LOOKAHEAD_SECONDS = 0.005;
const RELEASE_SECONDS = 0.1;
const SEARCH_TOLERANCE_LU = 0.02;
const MOST_TRIES = 10;
const MOST_LOWERINGS = 3;
const MOST_EXTRA_GAIN_DB = 24;
const FIRST_MARGIN_DB = 0.02;
/** The search seldom ends further than this over its first gain. */
const ROOM_DB = 3;
const HEAVY_LIMITING_DB = 6;
const TARGET_MISSED_LU = 0.2;
const SLICE = 1 << 13;

const linear = (db: number): number => 10 ** (db / 20);
const decibels = (x: number): number | null => (x > 0 ? 20 * Math.log10(x) : null);

/** No value between two samples is further from the largest sample around it than this factor; a little more, for the rounding. */
const FURTHEST = 1.001 * Math.max(...BETWEEN.map((taps) => taps.reduce((sum, tap) => sum + Math.abs(tap), 0)));
/** So many frames are looked at together, to see whether they are too quiet for a peak. */
const STRETCH = 32;

/**
 * The highest value at each frame and up to the next one, of all channels. It goes on a little after the end: a sinc rings.
 * Most of a song is too quiet to matter, and the sums are the slow part: a stretch that is surely not over `limit`, nor over
 * the highest value so far, is left at 0.
 */
async function framePeaks(channels: readonly Float32Array[], limit: number, pace: Pace): Promise<{ peaks: Float32Array; most: number }> {
  const length = channels[0].length;
  const peaks = new Float32Array(length + HALF);
  const [a, b, c] = BETWEEN;
  let most = 0;
  for (let at = 0; at < peaks.length; at += SLICE) {
    await pace(at / peaks.length);
    const end = Math.min(peaks.length, at + SLICE);
    for (const x of channels) {
      for (let n = at; n < end; n++) {
        if (n % STRETCH === 0) {
          let largest = 0;
          const until = Math.min(length, n + STRETCH + HALF);
          for (let i = Math.max(0, n - HALF); i < until; i++) largest = Math.max(largest, Math.abs(x[i]));
          if (largest * FURTHEST <= Math.min(limit, most)) {
            n += STRETCH - 1;
            continue;
          }
        }
        let [p, q, r] = [0, 0, 0];
        const last = Math.min(2 * HALF, n + HALF + 1);
        for (let t = Math.max(0, n + HALF + 1 - length); t < last; t++) {
          const v = x[n + HALF - t];
          p += a[t] * v;
          q += b[t] * v;
          r += c[t] * v;
        }
        const peak = Math.max(n < length ? Math.abs(x[n]) : 0, Math.abs(p), Math.abs(q), Math.abs(r));
        if (peak > peaks[n]) peaks[n] = peak;
        if (peak > most) most = peak;
      }
    }
  }
  return { peaks, most };
}

/** The loudness of a sound that arrives frame by frame: one sum of its K-weighted power for every 100 ms. */
class LoudnessMeter {
  private readonly step: number;
  private readonly sums: number[] = [];
  private readonly state: Float64Array;
  private readonly filters: Float64Array;
  private frames = 0;
  private sum = 0;
  private samplePeak = 0;

  constructor(rate: number, channels: number) {
    this.step = Math.round(rate / 10);
    this.state = new Float64Array(4 * channels);
    this.filters = Float64Array.from(kWeighting(rate).flatMap(({ b, a }) => [...b, ...a]));
  }

  add(channels: readonly Float32Array[], from: number, to: number): void {
    const [b0, b1, b2, a1, a2, d0, d1, d2, c1, c2] = this.filters;
    for (let at = from; at < to;) {
      const end = Math.min(to, at + this.step - this.frames);
      for (let c = 0; c < channels.length; c++) {
        const x = channels[c];
        let [z1, z2, z3, z4] = this.state.subarray(4 * c, 4 * c + 4);
        let { sum, samplePeak } = this;
        for (let i = at; i < end; i++) {
          const v = x[i];
          const size = Math.abs(v);
          if (size > samplePeak) samplePeak = size;
          const y = b0 * v + z1;
          z1 = b1 * v - a1 * y + z2;
          z2 = b2 * v - a2 * y;
          const w = d0 * y + z3;
          z3 = d1 * y - c1 * w + z4;
          z4 = d2 * y - c2 * w;
          sum += w * w;
        }
        this.sum = sum;
        this.samplePeak = samplePeak;
        this.state.set([z1, z2, z3, z4], 4 * c);
      }
      this.frames += end - at;
      at = end;
      if (this.frames === this.step) {
        this.sums.push(this.sum);
        this.sum = this.frames = 0;
      }
    }
  }

  private windows(steps: number): number[] {
    return this.sums.slice(steps - 1).map((_, i) => this.sums.slice(i, i + steps).reduce((a, b) => a + b, 0) / (steps * this.step));
  }

  loudness(): number | null { return gatedLoudness(this.windows(4)); }

  side(truePeak: number): MasterSide {
    const lufsI = this.loudness();
    const truePeakDbtp = decibels(Math.max(truePeak, this.samplePeak));
    return {
      lufsI, lra: loudnessRange(this.windows(30)), truePeakDbtp, samplePeakDbfs: decibels(this.samplePeak),
      plrDb: lufsI === null || truePeakDbtp === null ? null : truePeakDbtp - lufsI,
    };
  }
}

interface Limited { minGain: number; sumDb: number }

/**
 * One pass of the limiter. The gain at each frame is the mean, over the look-ahead, of the lowest gain that any frame of the
 * look-ahead needs: no frame goes over the threshold, and the gain moves in a ramp and not in a step.
 */
async function limit(
  input: readonly Float32Array[], peaks: Float32Array, rate: number, gainDb: number, thresholdDb: number,
  take: (block: readonly Float32Array[], at: number, frames: number) => void, pace: Pace,
): Promise<Limited> {
  const [gain, threshold] = [linear(gainDb), linear(thresholdDb)];
  const ahead = Math.max(1, Math.round(LOOKAHEAD_SECONDS * rate));
  const span = ahead + 1;
  const release = Math.exp(-1 / (RELEASE_SECONDS * rate));
  const length = input[0].length;
  const block = input.map(() => new Float32Array(SLICE));
  // A queue of the frames that may still be the lowest, in rising order, in a ring.
  const queueAt = new Float64Array(span + 1);
  const queueGain = new Float64Array(span + 1);
  let [head, size] = [0, 0];
  const lows = new Float64Array(span).fill(1);
  let lowSum = span;
  let now = 1;
  let [minGain, sumDb] = [1, 0];
  let filled = 0;
  for (let p = 0; p < length + ahead; p++) {
    const peak = p < peaks.length ? peaks[p] * gain : 0;
    const needed = peak > threshold ? threshold / peak : 1;
    while (size > 0 && queueGain[(head + size - 1) % (span + 1)] >= needed) size -= 1;
    const tail = (head + size) % (span + 1);
    queueAt[tail] = p;
    queueGain[tail] = needed;
    size += 1;
    while (queueAt[head] + ahead < p) {
      head = (head + 1) % (span + 1);
      size -= 1;
    }
    const low = queueGain[head];
    const slot = p % span;
    lowSum += low - lows[slot];
    lows[slot] = low;
    now = Math.min(lowSum / span, 1 - (1 - now) * release);
    const frame = p - ahead;
    if (frame < 0) continue;
    for (let c = 0; c < input.length; c++) block[c][filled] = Math.fround(input[c][frame] * gain) * now;
    if (now < minGain) minGain = now;
    if (now < 0.99885) sumDb -= 20 * Math.log10(now);
    filled += 1;
    if (filled === SLICE || frame === length - 1) {
      take(block, frame + 1 - filled, filled);
      filled = 0;
      await pace((frame + 1) / length);
    }
  }
  return { minGain, sumDb };
}

/** Even random numbers from 0 to 1, the same ones in every run. */
function randomNumbers(): () => number {
  let state = 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let z = Math.imul(state ^ (state >>> 15), 1 | state);
    z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z;
    return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
  };
}

export async function makeMaster(input: readonly Float32Array[], rate: number, settings: MasterSettings, pace: Pace): Promise<MasterResult> {
  const { targetLufs, ceilingDbtp, bitDepth } = settings;
  const length = input[0].length;
  const before = new LoudnessMeter(rate, input.length);
  for (let at = 0; at < length; at += SLICE) {
    before.add(input, at, Math.min(length, at + SLICE));
    await pace(0);
  }
  const inLoudness = before.loudness();
  if (inLoudness === null) throw Error('There is nothing to master: the song is silent.');

  const firstGain = targetLufs - inLoudness;
  // The peaks that need the limiter at up to this gain, its margin included. Where more is asked for, they are looked for again.
  let upTo = firstGain + ROOM_DB;
  const look = (paced: Pace): ReturnType<typeof framePeaks> => framePeaks(input, linear(ceilingDbtp - upTo), paced);
  let { peaks, most } = await look((done) => pace(done * 0.15));
  const reach = async (asked: number, from: number): Promise<void> => {
    if (asked <= upTo) return;
    upTo = asked + ROOM_DB;
    ({ peaks, most } = await look(() => pace(from)));
  };
  const tries: { gain: number; loudness: number }[] = [];
  let gain = firstGain;
  while (tries.length < MOST_TRIES) {
    const meter = new LoudnessMeter(rate, input.length);
    const from = 0.15 + 0.06 * tries.length;
    await reach(gain + FIRST_MARGIN_DB, from);
    await limit(input, peaks, rate, gain, ceilingDbtp - FIRST_MARGIN_DB, (block, _, frames) => meter.add(block, 0, frames), (done) => pace(from + 0.06 * done));
    const loudness = meter.loudness();
    if (loudness === null) throw Error('There is nothing to master: the limited song is silent.');
    const last = tries.at(-1);
    tries.push({ gain, loudness });
    const missing = targetLufs - loudness;
    if (Math.abs(missing) <= SEARCH_TOLERANCE_LU) break;
    // Where the limiter works hard, a dB of gain brings less than a LU.
    const slope = last && Math.abs(gain - last.gain) > 1e-9 ? (loudness - last.loudness) / (gain - last.gain) : 1;
    const next = gain + missing / (last ? Math.min(1.5, Math.max(0.05, slope)) : 1);
    const kept = Math.min(firstGain + MOST_EXTRA_GAIN_DB, Math.max(firstGain - MOST_EXTRA_GAIN_DB, next));
    if (Math.abs(kept - gain) < 1e-6) break;
    gain = kept;
  }
  const missed = (one: { loudness: number }): number => Math.abs(targetLufs - one.loudness);
  gain = tries.reduce((best, one) => (missed(one) < missed(best) ? one : best)).gain;

  const channels = input.map(() => new Float32Array(length));
  const steps = 2 ** (bitDepth - 1);
  const warnings: MasterResult['warnings'] = [];
  let margin = FIRST_MARGIN_DB;
  for (let lowered = 0; ; lowered++) {
    const meter = new LoudnessMeter(rate, input.length);
    const random = randomNumbers();
    await reach(gain + margin, 0.75);
    const limited = await limit(input, peaks, rate, gain, ceilingDbtp - margin, (block, at, frames) => {
      for (let c = 0; c < channels.length; c++) {
        const [x, y] = [block[c], channels[c]];
        if (bitDepth === 32) y.set(x.subarray(0, frames), at);
        // Two even random numbers together: the noise that hides the rounding.
        else for (let i = 0; i < frames; i++) y[at + i] = Math.min(steps - 1, Math.max(-steps, Math.round(x[i] * steps + random() + random() - 1))) / steps;
      }
      meter.add(channels, at, at + frames);
    }, (done) => pace(0.75 + 0.1 * done));
    const output = meter.side((await framePeaks(channels, Infinity, (done) => pace(0.85 + 0.15 * done))).most);
    const over = (output.truePeakDbtp ?? -Infinity) - ceilingDbtp;
    if (over > 0) {
      if (lowered === MOST_LOWERINGS) throw Error(`The true peak stayed ${over.toFixed(2)} dB over the ceiling of ${ceilingDbtp} dBTP.`);
      margin += over + 0.02;
      continue;
    }
    const peakDb = Math.max(0, -20 * Math.log10(limited.minGain));
    if (lowered > 0) warnings.push({ code: 'TRUE_PEAK_TRIM', message: `The limiter threshold was lowered ${margin.toFixed(2)} dB under the ceiling to hold the true peak` });
    if (peakDb > HEAVY_LIMITING_DB) warnings.push({ code: 'HEAVY_LIMITING', message: `Peak gain reduction ${peakDb.toFixed(1)} dB (over ${HEAVY_LIMITING_DB} dB)` });
    if (output.lufsI !== null && Math.abs(output.lufsI - targetLufs) > TARGET_MISSED_LU) {
      warnings.push({ code: 'TARGET_MISSED', message: `Output ${output.lufsI.toFixed(2)} LUFS, target ${targetLufs} LUFS (the ceiling limits the level)` });
    }
    return {
      channels, input: before.side(most), output, gainReduction: { peakDb, meanDb: limited.sumDb / length },
      dither: bitDepth === 32 ? 'none' : 'tpdf', warnings,
    };
  }
}
