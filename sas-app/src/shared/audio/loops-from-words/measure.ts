/**
 * Whether made sound keeps the tempo, the beat and the chords that were asked for. Every number is measured from the sound
 * itself, and what cannot be measured is said to be so: soft sounds have no attacks, and noise has no notes.
 */
import type { Pace } from '../master';
import { LIMITS } from './limits';
import type { Harmony } from './wish';

export interface Sound { channels: readonly Float32Array[]; rate: number }

/** An attack: where, in seconds, and how strong. */
export interface Hit { at: number; weight: number }

const HOP_SEC = 0.0025;
/** Compared with the loudest of the last 20 ms, a low note's own swing is no attack. */
const BEFORE = 8;
const LEAST_RISE = Math.log(2);
const LEAST_GAP = 0.04;

export async function findHits({ channels, rate }: Sound, pace: Pace): Promise<Hit[]> {
  const hop = Math.max(1, Math.round(rate * HOP_SEC));
  const count = Math.max(0, Math.floor(((channels[0]?.length ?? 0) - 1) / hop));
  // The sound, and its movement from sample to sample, in which a stick or a pluck stands out over a loud bass.
  const powers = [new Float64Array(count), new Float64Array(count)];
  for (const x of channels) {
    for (let n = 0; n < count; n += 1) {
      if (n % 1024 === 0) await pace(n / count);
      let [level, move] = [0, 0];
      for (let i = n * hop; i < (n + 1) * hop; i += 1) {
        level += x[i] * x[i];
        move += (x[i + 1] - x[i]) ** 2;
      }
      powers[0][n] += level;
      powers[1][n] += move;
    }
  }
  const floors = powers.map((power) => (power.reduce((sum, value) => sum + value, 0) / Math.max(1, count)) * 0.01 + 1e-12);
  const hits: Hit[] = [];
  for (let n = 1; n < count; n += 1) {
    const rises = powers.map((power, k) => {
      let before = 0;
      for (let i = Math.max(0, n - BEFORE); i < n; i += 1) before = Math.max(before, power[i]);
      if (Math.log((power[n] + floors[k]) / (before + floors[k])) < LEAST_RISE) return 0;
      let after = power[n];
      for (let i = n; i < Math.min(count, n + BEFORE); i += 1) after = Math.max(after, power[i]);
      return Math.min(3, Math.log((after + floors[k]) / (before + floors[k])));
    });
    const weight = Math.max(...rises);
    const at = ((n + 0.5) * hop) / rate;
    if (weight > 0 && at - (hits.at(-1)?.at ?? -1) >= LEAST_GAP) hits.push({ at, weight });
  }
  return hits;
}

const wrap = (value: number, size: number): number => value - size * Math.round(value / size);

/** How well the attacks agree on a grid of `step` seconds, 0 to 1, and where the grid lies. */
function agreement(hits: readonly Hit[], step: number): { share: number; at: number } {
  let [re, im, all] = [0, 0, 0];
  for (const { at, weight } of hits) {
    const angle = (2 * Math.PI * at) / step;
    re += weight * Math.cos(angle);
    im += weight * Math.sin(angle);
    all += weight;
  }
  return { share: all ? Math.hypot(re, im) / all : 0, at: (Math.atan2(im, re) / (2 * Math.PI)) * step };
}

/**
 * Where the grid lies, near `about`: where most of the attacks are, not their mean. Notes beside the beat, a swing or the end
 * of a note would pull a mean away by more than one can overhear.
 */
function placeOf(hits: readonly Hit[], step: number, about: number): number {
  const near = hits.map(({ at, weight }) => ({ away: wrap(at - about, step), weight })).filter(({ away }) => Math.abs(away) < step / 4).sort((a, b) => a.away - b.away);
  let rest = near.reduce((sum, { weight }) => sum + weight, 0) / 2;
  const middle = near.find(({ weight }) => (rest -= weight) <= 0)?.away;
  if (middle === undefined) return about;
  const [sum, all] = near.reduce(([s, w], { away, weight }) => (Math.abs(away - middle) <= PLAYED_TOGETHER ? [s + away * weight, w + weight] : [s, w]), [0, 0]);
  return about + sum / all;
}
/** Attacks this near to each other are one moment, in seconds. */
const PLAYED_TOGETHER = 0.01;

export interface Beat {
  /** The length of a beat in the sound over the one asked for: above 1 it is slower. */
  ratio: number;
  /** The place of a beat, in seconds, nearest to the start. */
  at: number;
  /** Into how many parts the attacks divide a beat. */
  parts: number;
}

/** From the coarsest: attacks on every beat also lie on a grid of sixteenths, but there a wrong tempo can look right. */
const PARTS = [1, 2, 4, 3];
const SEARCH = 0.1;

/** The beat of the attacks near the one asked for, or null when they do not agree on any. */
export function findBeat(hits: readonly Hit[], beat: number, seconds: number): Beat | null {
  const span = (hits.at(-1)?.at ?? 0) - (hits[0]?.at ?? 0);
  if (hits.length < LIMITS.evidence || span < seconds / 2) return null;
  const least = Math.max(LIMITS.steady, Math.sqrt(LIMITS.evidence / hits.length));
  for (const parts of PARTS) {
    const share = (ratio: number): number => agreement(hits, (beat * ratio) / parts).share;
    const step = (0.05 * beat) / (parts * span);
    const steps = Math.ceil(SEARCH / step);
    const row = Array.from({ length: 2 * steps + 1 }, (_, i) => share(1 + (i - steps) * step));
    const tops = row.flatMap((value, i) => (value >= least && value >= (row[i - 1] ?? 0) && value >= (row[i + 1] ?? 0) ? [{ value, ratio: 1 + (i - steps) * step }] : []));
    if (!tops.length) continue;
    const best = Math.max(...tops.map(({ value }) => value));
    // Several tempos can explain a few attacks. The one that was asked for comes first.
    let { ratio } = tops.filter(({ value }) => value >= 0.9 * best).reduce((a, b) => (Math.abs(b.ratio - 1) < Math.abs(a.ratio - 1) ? b : a));
    for (let size = step / 2; size > step / 1000; size /= 2) ratio = [ratio - size, ratio, ratio + size].reduce((a, b) => (share(b) > share(a) ? b : a), ratio);
    const [length, part] = [beat * ratio, (beat * ratio) / parts];
    const first = placeOf(hits, part, agreement(hits, part).at);
    // Which part is the beat itself? Where most of the weight is, and of equals the one nearest to the start.
    const places = Array.from({ length: parts }, (_, k) => wrap(first + k * part, length)).map((at) => {
      const on = hits.reduce((sum, hit) => sum + (Math.abs(wrap(hit.at - at, length)) < part / 4 ? hit.weight : 0), 0);
      return { at, worth: on * (1 - Math.abs(at) / (2 * length)) };
    });
    return { ratio, parts, at: places.reduce((a, b) => (b.worth > a.worth ? b : a)).at };
  }
  return null;
}

/** How far a loop's attacks lie off its own grid, in ms, or null when it has none to compare. */
export function offBeat(hits: readonly Hit[], beat: number, parts: number): { ms: number; steady: boolean } | null {
  if (hits.length < LIMITS.leastHits) return null;
  const { share, at } = agreement(hits, beat / parts);
  return { ms: placeOf(hits, beat / parts, at) * 1000, steady: share >= LIMITS.steady };
}

/** Where something is first heard, in seconds. A slow swell counts from its beginning. */
export function firstSound({ channels, rate }: Sound): number {
  const most = channels.reduce((peak, x) => x.reduce((a, b) => Math.max(a, Math.abs(b)), peak), 0);
  if (most < 1e-4) return 0;
  const first = Math.min(...channels.map((x) => x.findIndex((value) => Math.abs(value) > most * 0.001)).filter((at) => at >= 0));
  return Number.isFinite(first) ? first / rate : 0;
}

/** Magnitudes of a windowed stretch: a plain radix-2 transform. `turns` are the cosines and sines of half a round. */
function spectrum(re: Float64Array, im: Float64Array, turns: { cos: Float64Array; sin: Float64Array }): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2;
    for (let k = 0; k < half; k += 1) {
      const c = turns.cos[(k * n) / size];
      const s = turns.sin[(k * n) / size];
      for (let i = k; i < n; i += size) {
        const a = re[i + half] * c - im[i + half] * s;
        const b = re[i + half] * s + im[i + half] * c;
        re[i + half] = re[i] - a;
        im[i + half] = im[i] - b;
        re[i] += a;
        im[i] += b;
      }
    }
  }
}

/** How much of each of the twelve notes there is, along the sound. */
export interface Notes { times: Float64Array; rows: Float64Array[] }

/** Four whole octaves, from a quarter tone below E2: each of the twelve notes is in them equally often. */
const LOWEST_HZ = 440 * 2 ** ((39.5 - 69) / 12);
const HIGHEST_HZ = LOWEST_HZ * 16;

export async function findNotes({ channels, rate }: Sound, pace: Pace): Promise<Notes> {
  const size = 2 ** Math.round(Math.log2(rate * 0.17));
  const length = channels[0]?.length ?? 0;
  const count = Math.max(0, Math.floor((length - size) / (size / 2)) + 1);
  const window = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
  const angles = Float64Array.from({ length: size / 2 }, (_, k) => (-2 * Math.PI * k) / size);
  const turns = { cos: angles.map(Math.cos), sin: angles.map(Math.sin) };
  const noteOf = Array.from({ length: size / 2 }, (_, bin) => {
    const hz = (bin * rate) / size;
    return hz < LOWEST_HZ || hz >= HIGHEST_HZ ? -1 : (((Math.round(69 + 12 * Math.log2(hz / 440)) % 12) + 12) % 12);
  });
  const times = new Float64Array(count);
  const rows: Float64Array[] = [];
  for (let n = 0; n < count; n += 1) {
    if (n % 8 === 0) await pace(n / count);
    const from = (n * size) / 2;
    const row = new Float64Array(12);
    // A stereo sound goes through one transform: its two sides are the two halves of a complex number.
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let i = 0; i < size; i += 1) {
      re[i] = channels[0][from + i] * window[i];
      im[i] = channels.length > 1 ? channels[1][from + i] * window[i] : 0;
    }
    spectrum(re, im, turns);
    for (let bin = 1; bin < size / 2; bin += 1) {
      if (noteOf[bin] < 0) continue;
      const other = size - bin;
      // A higher note spans more of the spectrum: divided by its place, noise gives every note the same.
      row[noteOf[bin]] += Math.sqrt((re[bin] ** 2 + im[bin] ** 2 + re[other] ** 2 + im[other] ** 2) / 2) / bin;
    }
    times[n] = (from + size / 2) / rate;
    rows.push(row);
  }
  return { times, rows };
}

function between({ times, rows }: Notes, from: number, to: number): Float64Array {
  const edge = Math.min(0.06, (to - from) * 0.15);
  const sum = new Float64Array(12);
  for (let i = 0; i < times.length; i += 1) {
    if (times[i] < from + edge || times[i] > to - edge) continue;
    for (let note = 0; note < 12; note += 1) sum[note] += rows[i][note];
  }
  return sum;
}

/** How well the notes fit these tones, 0 to 1, when they sound `up` semitones too high. */
function fit(notes: Float64Array, tones: readonly number[], up: number): number {
  let [hit, all] = [0, 0];
  for (let note = 0; note < 12; note += 1) all += notes[note] ** 2;
  for (const tone of tones) hit += notes[(((tone + up) % 12) + 12) % 12];
  return all ? hit / Math.sqrt(all * tones.length) : 0;
}

const TRIADS = Array.from({ length: 12 }, (_, root) => [[root, (root + 4) % 12, (root + 7) % 12], [root, (root + 3) % 12, (root + 7) % 12]]).flat();
const hasNotes = (notes: Float64Array): boolean => {
  const all = Math.sqrt(notes.reduce((sum, value) => sum + value * value, 0));
  return all > 1e-9 && notes.reduce((sum, value) => sum + value, 0) / (all * Math.sqrt(12)) < LIMITS.noNotes;
};

/** By how many semitones the whole can be off, the nearest first. */
const UPS = [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, 6];

export interface HarmonyFit {
  /** The mean fit, 0 to 1. */
  fit: number;
  /** The bars, from 1, in which another chord fits clearly better. */
  wrongBars: number[];
  /** The whole sounds this many semitones too high (below 0: too low). */
  semitones: number;
  /** How many of the stretches had notes to compare. */
  heard: number;
  of: number;
}

/** Compare a loop, or the pass that starts at `at`, with what it should sound like. `quarter` is a quarter note in seconds. */
export function compareHarmony(notes: Notes, harmony: readonly Harmony[], at: number, quarter: number, quartersPerBar: number, keyOnly: boolean): HarmonyFit | null {
  if (!harmony.length) return null;
  const parts = harmony.map((part) => ({ part, sum: between(notes, at + part.fromQn * quarter, at + part.toQn * quarter) })).filter(({ sum }) => hasNotes(sum));
  if (!parts.length) return { fit: 0, wrongBars: [], semitones: 0, heard: 0, of: harmony.length };
  const mean = (up: number): number => parts.reduce((sum, { part, sum: row }) => sum + fit(row, part.tones, up), 0) / parts.length;
  const own = mean(0);
  let semitones = 0;
  for (const up of UPS) if (up && mean(up) > Math.max(own + LIMITS.clearlyBetter, semitones ? mean(semitones) : 0)) semitones = up;
  const wrong = new Set<number>();
  for (const { part, sum } of parts) {
    // A scale has no other chord to be mistaken for: there only the whole can be off.
    if (keyOnly) continue;
    const best = Math.max(...TRIADS.map((tones) => fit(sum, tones, 0)));
    if (best - fit(sum, part.tones, 0) > LIMITS.wrongChord) wrong.add(Math.floor(part.fromQn / quartersPerBar + 1e-6) + 1);
  }
  return { fit: own, wrongBars: [...wrong], semitones, heard: parts.length, of: harmony.length };
}

/** By how many quarter notes the first bar lies later than `at`: where the chords of the whole recording fit best. */
export function firstBar(
  notes: Notes, harmony: readonly Harmony[], at: number, quarter: number, bars: { quarters: number; inLoop: number; slot: number }, seconds: number,
): number {
  if (new Set(harmony.map(({ name }) => name)).size < 2) return 0;
  const length = bars.quarters * bars.inLoop;
  const passes = Math.ceil(seconds / (length * quarter)) + 1;
  const worth = (shift: number, up: number): number => {
    let [sum, count] = [0, 0];
    for (let pass = -1; pass < passes; pass += 1) {
      for (const part of harmony) {
        const from = at + (shift + pass * length + part.fromQn) * quarter;
        const to = from + (part.toQn - part.fromQn) * quarter;
        if (from < 0 || to > seconds) continue;
        const row = between(notes, from, to);
        if (!hasNotes(row)) continue;
        sum += fit(row, part.tones, up);
        count += 1;
      }
    }
    return count ? sum / count : 0;
  };
  const steps = Math.round(bars.quarters / bars.slot);
  // The whole may also be too high or too low. Either is only believed when it fits clearly better.
  const places = Array.from({ length: 2 * steps + 1 }, (_, i) => (i - steps) * bars.slot)
    .map((shift) => ({ shift, worth: Math.max(...UPS.map((up) => worth(shift, up) - (up ? LIMITS.clearlyBetter : 0))) }));
  const here = places[steps].worth;
  const best = places.reduce((a, b) => (b.worth > a.worth ? b : a));
  return best.worth > here + LIMITS.clearlyBetter / 2 ? best.shift : 0;
}
