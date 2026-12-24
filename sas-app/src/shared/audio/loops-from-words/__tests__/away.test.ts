/** @jest-environment node */
import { answerHost, harvestAway, type Away, type FromAway } from '../away';
import { planLoops, type LoopPlan } from '../wish';
import { madeWav, plainStretch } from './made-sound';

const CHORDS = ['Am', 'F', 'C', 'G'];
function plan(bpm: number): LoopPlan {
  const planned = planLoops({
    words: 'strings', bars: 4, bpm, meter: '4/4', key: 'A', mode: 'minor', genre: null, around: [], drums: false, voice: false,
    chords: CHORDS.map((symbol, bar) => ({ symbol, startQn: 4 * bar, endQn: 4 * bar + 4 })),
  });
  if (!planned.ok) throw Error(planned.error);
  return planned.plan;
}
/** Both sides in one process; what goes over is copied, as between threads. */
function started() {
  let [hear, open] = [(_message: FromAway): void => undefined, true];
  const answer = answerHost((message) => { if (open) hear(structuredClone(message)); });
  const end = jest.fn(() => { open = false; });
  const away: Away = { post: (message) => answer(structuredClone(message)), hear: (message) => { hear = message; }, end };
  return { start: () => away, end };
}
const audio = (bpm: number): string => Buffer.from(madeWav({ chords: CHORDS, passes: 3, bpm })).toString('base64');

it('cuts away from the host, and has the host stretch', async () => {
  const { start, end } = started();
  const stretch = jest.fn(plainStretch);
  const { loops } = await harvestAway(start, audio(93), plan(92.5), stretch, new AbortController().signal);
  expect(loops.length).toBeGreaterThan(0);
  expect(stretch).toHaveBeenCalled();
  expect(end).toHaveBeenCalledTimes(1);
});

it('a stretch that fails, a sound that is none and a stop all end it with their words', async () => {
  const signal = new AbortController().signal;
  const broken = async (): Promise<Uint8Array> => { throw Error('no audio tool'); };
  await expect(harvestAway(started().start, audio(93), plan(92.5), broken, signal)).rejects.toThrow('no audio tool');
  await expect(harvestAway(started().start, 'AAAA', plan(120), plainStretch, signal)).rejects.toThrow('cannot be read');
  const stop = new AbortController();
  const silent = started();
  const waiting = harvestAway(() => ({ ...silent.start(), post: () => undefined }), '', plan(120), plainStretch, stop.signal);
  stop.abort(Error('stopped'));
  await expect(waiting).rejects.toThrow('stopped');
  expect(silent.end).toHaveBeenCalledTimes(1);
});
