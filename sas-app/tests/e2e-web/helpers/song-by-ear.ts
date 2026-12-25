/** What a recording says of a song: which of its parts sound, in which order and how long, and whether the sound ever stops between them. */

/** One part as it was heard. */
export interface HeardPart { name: string; seconds: number }

const LOOK = 0.2;
const STEP = 0.05;
/** Under this a sample counts as silence: 60 dB below full. */
const QUIET = 1e-3;

/** How much of one pitch is in a piece of sound (Goertzel, with a Hann window so that a neighbouring pitch does not count). */
function strength(samples: ArrayLike<number>, from: number, length: number, hertz: number, rate: number): number {
  const turn = 2 * Math.cos((2 * Math.PI * hertz) / rate);
  let [last, before] = [0, 0];
  for (let i = 0; i < length; i += 1) {
    const now = samples[from + i]! * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length)) + turn * last - before;
    [before, last] = [last, now];
  }
  return last * last + before * before - turn * last * before;
}

/** The amplitude of a tone of this height among others: 1 is a full one. */
export const howMuch = (samples: ArrayLike<number>, hertz: number, rate: number): number =>
  (4 * Math.sqrt(strength(samples, 0, samples.length, hertz, rate))) / samples.length;

/** The parts in the order they are heard, each known by a pitch of its own. A piece shorter than a quarter of a second is the join itself. */
export function partsHeard(samples: ArrayLike<number>, pitches: Record<string, number>, rate = 48_000): HeardPart[] {
  const [length, step] = [Math.round(LOOK * rate), Math.round(STEP * rate)];
  const runs: { name: string; looks: number }[] = [];
  for (let from = 0; from + length <= samples.length; from += step) {
    let loudest = 0;
    for (let i = from; i < from + length; i += 1) loudest = Math.max(loudest, Math.abs(samples[i]!));
    const name = loudest < QUIET ? 'silence' : Object.entries(pitches)
      .map(([part, hertz]) => [part, strength(samples, from, length, hertz, rate)] as const)
      .reduce((best, one) => (one[1] > best[1] ? one : best))[0];
    if (runs.at(-1)?.name === name) runs.at(-1)!.looks += 1;
    else runs.push({ name, looks: 1 });
  }
  const parts: HeardPart[] = [];
  for (const { name, looks } of runs) {
    if (looks * STEP < 0.25) continue;
    if (parts.at(-1)?.name === name) parts.at(-1)!.seconds += looks * STEP;
    else parts.push({ name, seconds: looks * STEP });
  }
  return parts;
}

/** The longest silence between the first sound and the last one, in milliseconds. */
export function longestHole(samples: ArrayLike<number>, rate = 48_000): number {
  let [last, longest] = [-1, 0];
  for (let i = 0; i < samples.length; i += 1) {
    if (Math.abs(samples[i]!) < QUIET) continue;
    if (last >= 0) longest = Math.max(longest, i - last - 1);
    last = i;
  }
  return (longest * 1000) / rate;
}
