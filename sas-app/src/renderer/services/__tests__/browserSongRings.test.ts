/** What a scene's last notes still sound is heard once after every round of the scene: never twice, never missing. */
import { planGeometry, type GeometryRun, type GeometryStems } from '@signalsandsorcery/arranger-contract';
import type { RingingSound } from '../browserFreezeRender';
import { scheduleRun } from '../browserSongMix';

const RATE = 48_000;
const BAR = 4;
type Lane = { stem_ref: string; enter_bar?: number; exit_bar?: number };
const section = (id: string, bars: number, lanes: Lane[] = [{ stem_ref: 'a' }], more: object = {}): object =>
  ({ block_id: id, kind: 'section', length_bars: bars, time_signature: '4/4', lanes, treatments: [], ...more });

function runsOf(bpm: number, blocks: object[], bars = 4): GeometryRun[] {
  const stems = { stem_refs: { a: { bars, time_signature: '4/4' } } } as unknown as GeometryStems;
  const { layers } = planGeometry({ blocks } as unknown as Parameters<typeof planGeometry>[0], stems, { bpm, sampleRate: RATE });
  return layers.flatMap((layer) => layer.runs);
}

/** When each sound begins and ends, in frames of the song, as `scheduleRun` tells the browser. */
function heard(runs: GeometryRun[], from = 0, to = Infinity, across?: number): { loops: number[][]; rings: number[] } {
  const [loops, rings]: [number[][], number[]] = [[], []];
  const gain = { value: 1, setValueAtTime: jest.fn(), linearRampToValueAtTime: jest.fn() };
  for (const run of runs) {
    const sound = { loop: { length: run.loopFrames }, ring: { length: RATE } } as unknown as Required<RingingSound>;
    const frame = (seconds: number): number => Math.round(seconds * RATE);
    const ctx = {
      sampleRate: RATE,
      createGain: () => ({ gain, connect: jest.fn(), disconnect: jest.fn() }),
      createBufferSource: () => {
        const source = {
          buffer: null as unknown, connect: (to: unknown) => to, disconnect: jest.fn(),
          start(at: number, offset = 0) {
            if (source.buffer === sound.ring) rings.push(frame(at));
            else loops.push([frame(at), frame(offset)]);
          },
          stop: jest.fn(),
        };
        return source;
      },
    } as unknown as BaseAudioContext;
    scheduleRun(ctx, sound, {} as AudioNode, run, 0, from, to, [], across);
  }
  return { loops, rings: rings.sort((a, b) => a - b) };
}
const at = (bar: number, bpm: number): number => (bar * BAR * 60 * RATE) / bpm;
/** The bars after which a ring begins, in whole bars; one that lies more than a few frames beside its bar is told as it is. */
const barsOf = (rings: number[], bpm: number): number[] => rings.map((frame) => {
  const bar = Math.round((frame * bpm) / (60 * RATE * BAR));
  return Math.abs(at(bar, bpm) - frame) <= 10 ? bar : frame / at(1, bpm);
});

it('after each round, at the next section, when the same scene comes again, and at the song\'s end, at every tempo', () => {
  const wrong: string[] = [];
  for (let bpm = 60; bpm <= 200; bpm += 0.5) {
    // Sixteen rounds in one section, then the same scene again, twice.
    const rings = barsOf(heard(runsOf(bpm, [section('one', 64), section('two', 4), section('three', 8)])).rings, bpm);
    if (rings.join() !== Array.from({ length: 19 }, (_, i) => 4 * (i + 1)).join()) wrong.push(`${bpm}: ${rings.join()}`);
  }
  expect(wrong).toEqual([]);
});

it('not before a Play from the middle, and not at a border of rounds where Play begins', () => {
  for (const bpm of [97, 120, 133.5]) {
    const runs = runsOf(bpm, [section('one', 64), section('two', 4)]);
    expect(barsOf(heard(runs, Math.round(at(62, bpm))).rings, bpm)).toEqual([64, 68]);
    expect(barsOf(heard(runs, Math.round(at(60, bpm))).rings, bpm)).toEqual([64, 68]);
  }
});

it('once at each end of a loop on the ruler, also when the loop ends with a round of the scene', () => {
  const wrong: string[] = [];
  for (let bpm = 60; bpm <= 200; bpm += 0.5) {
    const runs = runsOf(bpm, [section('one', 64), section('two', 4)]);
    const rings = barsOf(heard(runs, Math.round(at(52, bpm)), Math.round(at(60, bpm))).rings, bpm);
    if (rings.join() !== '56,60') wrong.push(`${bpm}: ${rings.join()}`);
  }
  expect(wrong).toEqual([]);
  // One that ends inside a round has none at its end.
  expect(barsOf(heard(runsOf(120, [section('one', 64)]), at(52, 120), at(58, 120)).rings, 120)).toEqual([56]);
});

it('a repeated bar begins with the sound alone, whatever rang before it, and rolled slices have no ring', () => {
  const loop = { type: 'loop', stem_ref: 'a', bar: 5, params: { bars: 4 } };
  const treated = runsOf(120, [section('one', 12, undefined, { treatments: [loop] })]);
  const repeats = treated.filter((run) => run.kind === 'loop');
  expect(repeats.length).toBeGreaterThan(1);
  for (const run of repeats) {
    const { loops, rings } = heard([run]);
    expect(loops).toEqual([[run.startFrame, run.sourceOffsetFrames]]);
    expect(rings).toEqual([]);
  }
  const roll = runsOf(120, [{ block_id: 'b', kind: 'blend', length_bars: 2, time_signature: '4/4', lanes: [{ stem_ref: 'a', direction: 'hold', fill: 'stutter_roll' }], treatments: [] }]);
  const slices = roll.filter((run) => run.kind === 'fill');
  expect(slices.length).toBeGreaterThan(1);
  expect(heard(slices).rings).toEqual([]);
});

it('one making of the song that takes over from another has the rounds that end after that, and no earlier one', () => {
  const runs = runsOf(120, [section('one', 16), section('two', 4)]);
  const over = (frame: number): number[] => barsOf(heard(runs, frame, Infinity, frame).rings, 120);
  expect(over(at(9, 120))).toEqual([12, 16, 20]);
  // Where a round ends just then, its ring has begun with the other one; a frame before, it has not.
  expect(over(at(8, 120))).toEqual([12, 16, 20]);
  expect(over(at(8, 120) - 1)).toEqual([8, 12, 16, 20]);
});
