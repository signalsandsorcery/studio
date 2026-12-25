/** From one scene into another that does not follow it: no louder than the louder of the two, and without a click. */
import { joinOver, peakOf } from '../sasplay/scene-join';

type Stereo = [Int16Array, Int16Array];
const RATE = 48_000;
const make = (frames: number, value: (i: number, c: number) => number): Stereo =>
  [0, 1].map((c) => Int16Array.from({ length: frames }, (_, i) => Math.round(value(i, c)))) as Stereo;
const tone = (level: number, hz: number, phase = 0) => (i: number, c: number): number => level * (c ? 0.8 : 1) * Math.sin((2 * Math.PI * hz * i) / RATE + phase);
let seed = 7;
const noise = (level: number) => (): number => { seed = (seed * 48271) % 2147483647; return level * (2 * (seed / 2147483647) - 1); };

/** As it was made before there was a ceiling. */
const plainSum = (tail: Stereo, head: Stereo, frames: number): Stereo => make(frames, (i, c) =>
  Math.max(-32768, Math.min(32767, Math.round(tail[c][i] * (1 - (i + 1) / frames) + head[c][i] * Math.min(1, (i + 1) / 48)))));
const loudestSum = (tail: Stereo, head: Stereo, frames: number): number =>
  Math.max(...[0, 1].flatMap((c) => Array.from({ length: frames }, (_, i) => Math.abs(tail[c][i] * (1 - (i + 1) / frames) + head[c][i] * Math.min(1, (i + 1) / 48)))));
/** The most frames in a row at the ceiling: a cut wave is flat there. */
const flat = (side: Int16Array, ceiling: number): number => {
  let [most, now] = [0, 0];
  for (const value of side) most = Math.max(most, now = Math.abs(value) >= ceiling ? now + 1 : 0);
  return most;
};
const largestStep = (side: ArrayLike<number>): number => {
  let step = 0;
  for (let i = 1; i < side.length; i += 1) step = Math.max(step, Math.abs(side[i] - side[i - 1]));
  return step;
};
/** One join as it is heard: the scene before it, then the join. The scene has `frames` frames more, which are its tail. */
function heard(before: (i: number, c: number) => number, after: (i: number, c: number) => number, frames: number) {
  const scene = make(2000 + frames, before);
  const tail = scene.map((side) => side.subarray(2000)) as Stereo;
  const head = make(frames, after);
  const ceiling = Math.max(peakOf(scene), peakOf(head));
  const join = joinOver(tail, head, frames, ceiling);
  return { scene, tail, head, ceiling, join, line: join.map((side, c) => [...scene[c].subarray(1900, 2000), ...side]) };
}

const LOUD = 29_000;
const loud: [string, (i: number, c: number) => number, (i: number, c: number) => number][] = [
  ['a bass that goes on in the same bass', tone(LOUD, 55, 1), tone(LOUD, 55, 1 + (2 * Math.PI * 55 * 2000) / RATE)],
  ['a bass and a lead', tone(LOUD, 55, 1), tone(LOUD, 880)],
  ['a lead and a bass that starts at its peak', tone(LOUD, 880), tone(LOUD, 55, Math.PI / 2)],
  ['noise and noise', noise(LOUD), noise(LOUD)],
  ['full scale and full scale', (i) => (i % 300 < 150 ? 32767 : -32768), (i) => (i % 340 < 170 ? 32767 : -32768)],
];

describe.each([480, 700, 3400])('a join of %i frames', (frames) => {
  it.each(loud)('%s: no louder than the louder one, not cut flat, no step that is not in them', (name, before, after) => {
    const { tail, head, scene, ceiling, join, line } = heard(before, after, frames);
    expect(loudestSum(tail, head, frames)).toBeGreaterThan(ceiling + 1); // else there is nothing to see here
    expect(peakOf(join)).toBeLessThanOrEqual(ceiling);
    if (!name.startsWith('full scale')) for (const side of join) expect(flat(side, ceiling)).toBeLessThan(8);
    const faded = plainSum(make(frames, () => 0), head, frames);
    line.forEach((side, c) => expect(largestStep(side)).toBeLessThanOrEqual(largestStep(scene[c]) + largestStep([0, ...faded[c]])));
    // The second scene is as it is: what is left without it is the first one, only quieter, and it begins as loud as it was.
    for (const c of [0, 1]) {
      for (let i = 0; i < frames; i += 1) {
        const rest = join[c][i] - faded[c][i];
        if (Math.abs(rest) > Math.abs(tail[c][i]) + 1 || rest * tail[c][i] < -Math.abs(tail[c][i])) throw Error(`frame ${i}: ${rest} is left of ${tail[c][i]}`);
      }
      expect(Math.abs(join[c][0] - faded[c][0] - tail[c][0])).toBeLessThanOrEqual(Math.abs(tail[c][0]) * 0.05 + 1);
    }
  });

  it('two that stay below the ceiling together are the same bytes as before', () => {
    const quiet = heard(tone(9000, 110), tone(20_000, 330, 0.4), frames);
    // The start of the second scene is not its loudest part.
    const ceiling = 29_500;
    expect(joinOver(quiet.tail, quiet.head, frames, ceiling)).toEqual(plainSum(quiet.tail, quiet.head, frames));
  });

  it('from silence, to silence, and with a side that is silent, nothing is changed', () => {
    const nothing = make(frames, () => 0);
    const { tail, head } = heard(tone(32767, 55, 1), tone(32767, 220, 1), frames);
    expect(joinOver(null, head, frames, 32767)).toEqual(plainSum(nothing, head, frames));
    expect(joinOver(tail, null, frames, 32767)).toEqual(plainSum(tail, nothing, frames));
    expect(joinOver(tail, nothing, frames, peakOf(tail))).toEqual(plainSum(tail, nothing, frames));
    expect(joinOver(nothing, head, frames, peakOf(head))).toEqual(plainSum(nothing, head, frames));
  });
});

it('a tail of a few frames only', () => {
  for (const frames of [1, 2, 20, 60]) {
    const { join, ceiling } = heard(tone(LOUD, 55, 1.4), tone(LOUD, 55, 1.4), frames);
    expect(peakOf(join)).toBeLessThanOrEqual(ceiling);
  }
});
