/**
 * @jest-environment node
 *
 * When the page changes the audio graph, Chrome gives a new block the frame number of the block before it, now and then
 * two or three in a row, and the next number is right again. The page's own sound processors keep their place then.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

type Processor = { port: { onmessage: (event: { data: unknown }) => void; postMessage: (data: unknown) => void }; process(input: Float32Array[][], output: Float32Array[][]): boolean };
const scope = globalThis as unknown as { currentFrame?: number };

function made(file: string, options: unknown, heard: (data: unknown) => void): Processor {
  let Made: (new (options: unknown) => Processor) | undefined;
  class Base { port = { onmessage: (): void => {}, postMessage: heard }; }
  const code = readFileSync(join(__dirname, '../../../../public', file), 'utf8');
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', code)(Base, (_: string, c: typeof Made) => { Made = c; }, 48_000);
  return new Made!({ processorOptions: options });
}
afterEach(() => { delete scope.currentFrame; });

/** A fade over the whole of a minute, so each frame has a gain of its own. */
function faded(blocks: number[]): number[] {
  const node = made('bus-shape/worklet.js', {
    shape: { duck: null, motion: null, loopQn: 120, lane: [{ time: 0, place: 1 }, { time: 60, place: 0.2 }] },
    clock: { parts: [{ frame: 0, qn: 0, bpm: 120 }], window: null, lag: 0 },
  }, () => undefined);
  return blocks.map((number) => {
    scope.currentFrame = number * 128;
    const out = [new Float32Array(128), new Float32Array(128)];
    node.process([[new Float32Array(128).fill(1), new Float32Array(128).fill(1)]], [out]);
    return out[0]![127]!;
  });
}

/** The frame each recorded block says that it began on. */
function recorded(blocks: number[]): number[] {
  const frames: number[] = [];
  const node = made('recorder/worklet.js', {}, (data) => { if ((data as { samples?: unknown }).samples) frames.push((data as { frame: number }).frame / 128); });
  for (const number of blocks) {
    scope.currentFrame = number * 128;
    node.process([[new Float32Array(128)]], []);
  }
  return frames;
}

const inOrder = (length: number, from = 0): number[] => Array.from({ length }, (_, i) => from + i);
const last = (gains: number[]): number => gains[gains.length - 1]!;

it('a volume curve goes on evenly over a number that is given twice or three times', () => {
  expect(faded([0, 1, 2, 2, 4, 5, 6, 6, 6, 9, 10])).toEqual(faded(inOrder(11)));
});

it('a take keeps its place when a block of it begins on such a number', () => {
  const lagging = inOrder(32);
  lagging[8] = 7;
  lagging[16] = lagging[17] = 15;
  expect(recorded(lagging)).toEqual(recorded(inOrder(32)));
  expect(recorded(lagging)).toEqual([0, 8, 16]);
});

it('a number that stays different is the time, ahead at once and behind after eight blocks', () => {
  const steady = faded(inOrder(5000));
  expect(last(faded([...inOrder(10), ...inOrder(4000, 1000)]))).toBeCloseTo(steady[4999]!, 5);
  const behind = [...inOrder(100), ...inOrder(1000, 60)];
  expect(last(faded(behind))).toBeCloseTo(steady[1059]!, 5);
  expect(Math.abs(steady[1059]! - steady[1099]!)).toBeGreaterThan(1e-4);
  expect(recorded([...inOrder(16), ...inOrder(24, 100)])).toEqual([0, 8, 100, 108]);
});
