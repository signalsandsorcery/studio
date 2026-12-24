/** @jest-environment node */
import * as fs from 'fs';
import { readSound, writeSound } from '../../../shared/audio/loops-from-words/cut';
import { LoopListening, nextLine, turned, type ListenEngine } from '../loops-listen';

/** Two seconds of four bars: every sample says which bar it is in. */
const RATE = 8000;
const loop = writeSound({ rate: RATE, channels: [Float32Array.from({ length: 2 * RATE }, (_, i) => (1 + Math.floor(i / (RATE / 2))) / 10)] });
const barAt = (wav: Uint8Array, seconds: number): number => Math.round(readSound(wav).channels[0][Math.round(seconds * RATE)] * 10) - 1;

it('finds the next bar line there is time for, and the loop\'s bar that begins there', () => {
  const deck = (phase: number) => ({ isPlaying: true, phase, loopLengthSeconds: 16, loopBars: 8 });
  // 5 s into 8 bars of 2 s: the next line is at 6 s, the scene's bar 3 (from 0), and of a loop of 2 bars the second.
  expect(nextLine(deck(5 / 16), 2)).toEqual({ wait: 1, bar: 1, barSeconds: 2 });
  // 0.1 s before a line there is no time left: it is the one after.
  expect(nextLine(deck(5.9 / 16), 4)!.wait).toBeCloseTo(2.1);
  expect(nextLine(deck(15 / 16), 4)).toEqual({ wait: 1, bar: 0, barSeconds: 2 });
  expect(nextLine({ ...deck(0.5), isPlaying: false }, 4)).toBeNull();
  expect(nextLine(null, 4)).toBeNull();
});

it('turns the loop to begin with that bar, and goes round for a minute', () => {
  const wav = turned(loop, 3, 4);
  expect([0.1, 0.6, 1.1, 1.6, 2.1].map((at) => barAt(wav, at))).toEqual([3, 0, 1, 2, 3]);
  expect(readSound(wav).channels[0].length).toBe(60 * RATE);
});

function setup(playing: boolean) {
  const player = { isPlaying: false, loadedFilePath: '', first: -1 };
  const deck = { isPlaying: playing, phase: 5 / 16, loopLengthSeconds: 16, loopBars: 8 };
  const ok = { ok: true, data: { success: true } };
  const engine = {
    previewStopAndReset: jest.fn(async () => { player.isPlaying = false; return ok; }),
    previewLoadFile: jest.fn(async (file: string) => { player.loadedFilePath = file; player.first = barAt(new Uint8Array(fs.readFileSync(file)), 0.1); return ok; }),
    previewPlay: jest.fn(async () => { player.isPlaying = true; return ok; }),
    previewGetState: async () => ({ ok: true, data: { ...player } }),
    deckGetState: async () => ({ ok: true, data: { state: { ...deck } } }),
  };
  const ended = jest.fn();
  return { player, deck, engine, ended, listening: new LoopListening(async () => engine as unknown as ListenEngine, ended) };
}
const passes = async (check: () => void): Promise<void> => {
  for (let i = 0; ; i += 1) {
    try { check(); return; } catch (error) { if (i > 100) throw error; }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

it('by itself it plays once and says when it is over; its file goes', async () => {
  const { player, engine, ended, listening } = setup(false);
  await listening.start('a', loop, 4);
  expect([player.isPlaying, player.first]).toEqual([true, 0]);
  player.isPlaying = false;
  await passes(() => expect(ended).toHaveBeenCalledWith('a'));
  await passes(() => expect(fs.existsSync(player.loadedFilePath)).toBe(false));
  expect(engine.previewPlay).toHaveBeenCalledTimes(1);
});

it('with the scene it waits for the bar line, and ends when the scene stops', async () => {
  const { player, deck, engine, ended, listening } = setup(true);
  await listening.start('a', loop, 4);
  expect(player.first).toBe(3);
  expect(engine.previewPlay).not.toHaveBeenCalled();
  await passes(() => expect(engine.previewPlay).toHaveBeenCalledTimes(1));
  deck.isPlaying = false;
  await passes(() => expect(ended).toHaveBeenCalledWith('a'));
  expect(player.isPlaying).toBe(false);
});

it('Stop before the bar line: nothing is heard, and nobody is told', async () => {
  const { engine, ended, listening } = setup(true);
  await listening.start('a', loop, 4);
  await listening.stop();
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(engine.previewPlay).not.toHaveBeenCalled();
  expect(ended).not.toHaveBeenCalled();
});

it('another panel\'s sound goes on, and the loop is over', async () => {
  const { player, engine, ended, listening } = setup(false);
  await listening.start('a', loop, 4);
  const stops = engine.previewStopAndReset.mock.calls.length;
  player.loadedFilePath = '/elsewhere/kick.wav';
  await passes(() => expect(ended).toHaveBeenCalledWith('a'));
  expect(player.isPlaying).toBe(true);
  expect(engine.previewStopAndReset).toHaveBeenCalledTimes(stops);
});
