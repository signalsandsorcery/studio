/** Sounds made for the tests: a part that plays chords, as the service would send it back. */
import { chordTones } from '../wish';
import { readSound, writeSound } from '../cut';
import type { Sound } from '../measure';

/** Half of what the service sends, so that the tests take half the time. */
export const RATE = 24_000;

export interface Part {
  /** One name for each bar of one pass. */
  chords: string[];
  passes: number;
  bpm: number;
  /** Attacks for each beat; 0 is a pad without any. */
  hits?: number;
  /** Silence before the first bar, in seconds. */
  late?: number;
  semitones?: number;
  /** Quarter notes in a bar. */
  quarters?: number;
  /** Noise bursts and no notes. */
  drums?: boolean;
  /** Bars of the whole recording, from 0, that play another chord. */
  instead?: Record<number, string>;
}

// Taken once: inside a test every look at Math is slow.
const { sin, exp, min, round, PI } = Math;

function play({ chords, passes, bpm, hits = 1, late = 0, semitones = 0, quarters = 4, drums = false, instead = {} }: Part): Sound {
  const beat = 60 / bpm;
  const bars = chords.length * passes;
  const x = new Float32Array(round((late + bars * quarters * beat) * RATE));
  let seed = 1;
  const noise = (): number => { seed = (seed * 48_271) % 2_147_483_647; return (2 * seed) / 2_147_483_647 - 1; };
  for (let bar = 0; bar < bars; bar += 1) {
    const tones = chordTones(instead[bar] ?? chords[bar % chords.length]) ?? [];
    const steps = hits ? round(quarters * hits) : 1;
    const step = (quarters * beat) / steps;
    for (let n = 0; n < steps; n += 1) {
      const from = round((late + bar * quarters * beat + n * step) * RATE);
      // A pad swells and fades over 0.4 s into the next chord; a pluck starts at once and dies away.
      const frames = round((hits ? min(step, 0.4) : step + 0.4) * RATE);
      for (let i = 0; i < frames && from + i < x.length; i += 1) {
        const t = i / RATE;
        const shape = hits ? min(1, t / 0.002) * exp(-6 * t) : min(1, t / 0.4, (frames - i) / (0.4 * RATE));
        let value = 0;
        if (drums) value = noise() * 1.5;
        else for (const tone of tones) for (let k = 1; k <= 3; k += 1) value += sin(2 * PI * 261.63 * 2 ** ((tone + semitones) / 12) * k * t) / k ** 2;
        x[from + i] += 0.15 * shape * value;
      }
    }
  }
  return { channels: [x, x.map((value) => 0.8 * value)], rate: RATE };
}

/** Each sound is made once; nobody writes into it. */
const known = new Map<string, Sound>();
export function madeSound(what: Part): Sound {
  const key = JSON.stringify(what);
  const sound = known.get(key) ?? play(what);
  known.set(key, sound);
  return sound;
}

export const madeWav = (part: Part): Uint8Array => writeSound(madeSound(part));

/**
 * A plain stand-in for the audio tool's stretch: pieces of 60 ms laid over each other, each where it fits the last one best.
 * Good enough for these sounds, and it is not what is tested here.
 */
export async function plainStretch(wav: Uint8Array, speed: number): Promise<Uint8Array> {
  const { channels, rate } = readSound(wav);
  const [half, reach] = [Math.round(0.03 * rate), Math.round(0.01 * rate)];
  const frames = Math.round(channels[0].length / speed);
  const out = channels.map(() => new Float32Array(frames + 2 * half));
  const at = (x: Float32Array, i: number): number => x[i] ?? 0;
  let place = 0;
  for (let k = 0; k * half < frames; k += 1) {
    const wanted = Math.round(k * half * speed);
    if (k) {
      let [best, most] = [wanted, -Infinity];
      for (let move = -reach; move <= reach; move += 4) {
        let sum = 0;
        for (let i = 0; i < half; i += 8) sum += at(channels[0], place + half + i) * at(channels[0], wanted + move + i);
        if (sum > most) [best, most] = [wanted + move, sum];
      }
      place = best;
    }
    out.forEach((y, c) => {
      for (let i = 0; i < 2 * half; i += 1) {
        const window = !k && i < half ? 1 : 0.5 - 0.5 * Math.cos((Math.PI * i) / half);
        if (k * half + i < y.length) y[k * half + i] += window * at(channels[c], place + i);
      }
    });
  }
  return writeSound({ channels: out.map((y) => y.slice(0, frames)), rate }, 32);
}
