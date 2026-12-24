/** The ear of tests/e2e-web/song-on-the-site.spec.ts: a song that is not what was made must not sound right to it. */
import { describe, expect, it } from '@jest/globals';
import { longestHole, partsHeard } from '../../../../tests/e2e-web/helpers/song-by-ear';

const RATE = 16_000;
const PITCHES = { Low: 82.4, Drop: 110, Rise: 146.8, between: 764 };
/** Parts one after the other, each with the overtones a bass has and a note that begins anew every second. */
const song = (...parts: [name: keyof typeof PITCHES | 'nothing', seconds: number][]): Float32Array => Float32Array.from(parts.flatMap(([name, seconds]) =>
  Array.from({ length: Math.round(seconds * RATE) }, (_, i) => {
    if (name === 'nothing') return 0;
    const level = 0.3 * (0.4 + 0.6 * Math.exp((-5 * (i % RATE)) / RATE));
    const turn = (2 * Math.PI * PITCHES[name] * i) / RATE;
    return level * (Math.cos(turn) + 0.6 * Math.cos(2 * turn) + 0.4 * Math.cos(3 * turn));
  })));
const names = (samples: Float32Array): string[] => partsHeard(samples, PITCHES, RATE).map(({ name }) => name);

describe('the parts of a song by ear', () => {
  it('are named in the order they sound, with their length', () => {
    const parts = partsHeard(song(['Low', 4], ['between', 2], ['Drop', 4], ['Rise', 4]), PITCHES, RATE);
    expect(parts.map(({ name }) => name)).toEqual(['Low', 'between', 'Drop', 'Rise']);
    [4, 2, 4, 4].forEach((seconds, at) => expect(Math.abs(parts[at].seconds - seconds)).toBeLessThan(0.25));
  });
  it('are others when two scenes are exchanged, or when the transition is missing', () => {
    expect(names(song(['Drop', 2], ['between', 2], ['Low', 2]))).toEqual(['Drop', 'between', 'Low']);
    expect(names(song(['Low', 2], ['Drop', 2], ['Rise', 2]))).toEqual(['Low', 'Drop', 'Rise']);
  });
  it('are silence where nothing sounds', () => {
    expect(names(song(['Low', 2], ['nothing', 2], ['Drop', 2]))).toEqual(['Low', 'silence', 'Drop']);
  });
});

describe('a hole in a song', () => {
  it('is found at a join, however short, and silence before and after the song is none', () => {
    expect(longestHole(song(['nothing', 1], ['Low', 1], ['Drop', 1], ['nothing', 1]), RATE)).toBeLessThan(1);
    expect(longestHole(song(['Low', 1], ['nothing', 0.012], ['Drop', 1]), RATE)).toBeCloseTo(12, 0);
  });
});
