/** Whose track is made first, on which thread, and what happens when a wait ends or a thread is lost. */
import type { TrackJob, Wanted } from '../browserTrackRender';

jest.mock('../browserGrimoireControl', () => ({ grimoireModule: async () => 'the engine' }));

type Sent = { job: TrackJob; left: Float32Array; right: Float32Array; size: number };
class FakeWorker {
  static made: FakeWorker[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  sent: Sent[] = [];
  ended = false;
  constructor() {
    FakeWorker.made.push(this);
    setTimeout(() => this.onmessage?.({ data: { ready: true } }), 0);
  }
  postMessage(message: Sent | { module: unknown }): void { if ('job' in message) this.sent.push(message); }
  terminate(): void { this.ended = true; }
  /** The oldest track it has is done. */
  answer(result: { heard: number } | { failed: string } = { heard: 1 }): void {
    const { left, right } = this.sent.shift()!;
    this.onmessage?.({ data: { ...result, left, right } });
  }
}

/** The threads have started, and what was asked is with them. */
const settle = async () => {
  for (let n = 0; n < 200 && !FakeWorker.made.length; n += 1) await new Promise((resolve) => { setTimeout(resolve, 10); });
  await new Promise((resolve) => { setTimeout(resolve, 40); });
};
const names = (worker: FakeWorker) => worker.sent.map(({ job }) => job.bpm);

async function load(cores: number) {
  jest.resetModules();
  FakeWorker.made = [];
  Object.assign(globalThis, { Worker: FakeWorker });
  Object.defineProperty(navigator, 'hardwareConcurrency', { value: cores, configurable: true });
  const { makeTrack, besideSound, songHasIts } = await import('../browserTrackRender');
  /** A track is known by its tempo here. */
  const make = (bpm: number, turn?: Wanted['turn'], signal = new AbortController().signal) =>
    makeTrack({ bpm, frames: 2, most: 0 } as TrackJob, (_left, _right, heard) => heard, turn && { turn, signal });
  return { make, besideSound, songHasIts };
}

it('leaves room for the sound that plays: half of what the browser counts, four at most', async () => {
  const { besideSound } = await load(2);
  expect([undefined, 1, 2, 4, 6, 8, 32].map(besideSound)).toEqual([1, 1, 1, 2, 3, 4, 4]);
});

it('Play has every thread before the first sound, and a song that plays has not', async () => {
  const { make } = await load(2);
  for (let n = 1; n <= 6; n += 1) void make(n, 'soon');
  await settle();
  const [one, two] = FakeWorker.made;
  expect([names(one), names(two)]).toEqual([[1, 2], []]);
  void make(10, 'first');
  void make(11, 'first');
  await settle();
  expect(names(two)).toEqual([10, 11]);
});

it('what Play waits for goes before what the song needs next, and that before what is drawn', async () => {
  const { make } = await load(2);
  for (let n = 1; n <= 4; n += 1) void make(n, 'first');
  await settle();
  void make(30);
  void make(20, 'soon');
  void make(10, 'first');
  await settle();
  const [one] = FakeWorker.made;
  const order: number[] = [];
  for (let n = 0; n < 3; n += 1) { one.answer(); await settle(); order.push(names(one).at(-1)!); }
  expect(order).toEqual([10, 20, 30]);
});

it('a file is made behind the song that plays, and leaves it its thread; the lanes do not wait for the file', async () => {
  const { make, songHasIts } = await load(2);
  for (let n = 1; n <= 4; n += 1) void make(n, 'later');
  void make(20, 'soon');
  await settle();
  const [one, two] = FakeWorker.made;
  expect([names(one), names(two)]).toEqual([[1, 2], []]);
  one.answer();
  await settle();
  expect(names(one)).toEqual([2, 20]);
  one.answer();
  one.answer();
  await settle();
  expect(names(one)).toEqual([3, 4]);
  await songHasIts();
});

it('a track that waits is not made when Play ends, and its place is free again', async () => {
  const { make } = await load(2);
  const stop = new AbortController();
  const all = [1, 2, 3].map((n) => make(n, 'soon', stop.signal).then(() => 'made', () => 'ended'));
  await settle();
  const [one] = FakeWorker.made;
  stop.abort();
  one.answer();
  one.answer();
  expect(await Promise.all(all)).toEqual(['ended', 'ended', 'ended']);
  void make(4, 'soon');
  await settle();
  expect(names(one)).toEqual([4]);
});

it('drawing waits until the song has every track that it waits for, made or not', async () => {
  const { make, songHasIts } = await load(2);
  const stop = new AbortController();
  void make(1, 'soon');
  void make(2, 'soon', stop.signal).catch(() => undefined);
  void make(3); // drawn, too: nothing waits for it
  let has = false;
  void songHasIts().then(() => { has = true; });
  await settle();
  const [one] = FakeWorker.made;
  one.answer();
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  expect(has).toBe(false);
  stop.abort();
  one.answer();
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  expect(has).toBe(true);
});

it('a track that the engine cannot make says why, and the next one is made', async () => {
  const { make } = await load(2);
  const [bad, good] = [make(1).catch((error: Error) => error.message), make(2)];
  await settle();
  const [one] = FakeWorker.made;
  one.answer({ failed: 'The track could not be frozen. Try again.' });
  one.answer({ heard: 7 });
  expect(await bad).toBe('The track could not be frozen. Try again.');
  expect(await good).toBe(7);
});

it('when a thread is lost the page makes the tracks, and after a while threads are tried again', async () => {
  const real = setTimeout;
  const later: (() => void)[] = [];
  const timer = jest.spyOn(globalThis, 'setTimeout').mockImplementation(((call: () => void, ms: number) => (ms === 30_000 ? later.push(call) : real(call, ms))) as typeof setTimeout);
  const said = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { make } = await load(2);
  const onThePage = expect(make(1)).rejects.toThrow('could not be loaded'); // which has no engine here
  await settle();
  const [one, two] = FakeWorker.made;
  one.onerror!({ message: 'gone' });
  await onThePage;
  expect([one.ended, two.ended]).toEqual([true, true]);
  await expect(make(2)).rejects.toThrow('could not be loaded');
  expect(FakeWorker.made).toHaveLength(2);
  expect(later).toHaveLength(1);
  later[0]();
  void make(3);
  await settle();
  expect(FakeWorker.made).toHaveLength(4);
  expect(names(FakeWorker.made[2])).toEqual([3]);
  said.mockRestore();
  timer.mockRestore();
});
