/**
 * Makes the sound of tracks (public/track-render/render.js) on threads of their own, several at once, so that the page goes on
 * drawing. A browser that refuses them makes the tracks on the page's thread, one after the other.
 */
import { grimoireModule } from './browserGrimoireControl';
import type { NormalizedMidiNote } from './browserAudioEngine';
import type { offlineVoice } from './browserGrimoireSampler';
import { TRACK_RENDER } from './browserWorklets';

export interface TrackJob extends Awaited<ReturnType<typeof offlineVoice>> {
  rate: number;
  bpm: number;
  /** Quarter notes in a bar, and in the round that the notes repeat in. */
  bar: number;
  loopBeats: number;
  /** The scene's length. */
  frames: number;
  /** The longest ring after it. */
  most: number;
  notes: readonly NormalizedMidiNote[];
}

type Channel = Float32Array<ArrayBuffer>;
type Room = [Channel, Channel];
/** Two channels with the track's sound in them. They are used again after `take` returns. */
type Take<T> = (left: Channel, right: Channel, heard: number) => T;
type Renderer = { renderTrack(module: WebAssembly.Module, job: TrackJob, left: Channel, right: Channel): number };
type Answer = { ready: true } | { left: Channel; right: Channel; heard?: number; failed?: string; ready?: undefined };

/** Room this long is kept for the next track: 43 seconds at 48 kHz. */
const KEEP_FRAMES = 2 * 1024 * 1024;
const START_MS = 5000;
/** A thread has its next track at hand while the page still takes the last one's sound. */
const AT_ONCE = 2;

/**
 * How many threads work while the song plays. Browsers count two for a core that does two things at once, and with all but one
 * of those the sound that plays breaks up.
 */
export const besideSound = (cores: number | undefined): number => Math.min(4, Math.max(1, Math.floor((cores ?? 2) / 2)));
/** Before the first sound nothing plays that they could disturb. */
const THREADS_AT_LEAST = 2;

/**
 * Whose turn it is. `first`: Play waits for it, and nothing sounds. `soon`: the song that plays needs it next. `later`, and
 * without: it goes into a file, is drawn, or frozen. The song may play meanwhile, and goes before it.
 */
export interface Wanted { turn: 'first' | 'soon' | 'later'; signal: AbortSignal }

const roomFor = (room: Room | null, size: number): Room =>
  room && room[0].length >= size ? room : [new Float32Array(size), new Float32Array(size)];
const keep = (room: Room): Room | null => (room[0].length <= KEEP_FRAMES ? room : null);

class Thread {
  private readonly answers: { resolve(answer: Exclude<Answer, { ready: true }>): void; reject(error: Error): void }[] = [];
  readonly rooms: (Room | null)[] = Array.from({ length: AT_ONCE }, () => null);
  ended = false;

  private constructor(private readonly worker: Worker, readonly number: number) {}

  /** What it is asked and has not answered is refused. */
  end(error: Error): void {
    this.ended = true;
    this.worker.terminate();
    for (const { reject } of this.answers.splice(0)) reject(error);
  }

  static start(module: WebAssembly.Module, address: string, number: number, lost: (error: Error) => void): Promise<Thread> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(address, { type: 'module', name: 'track' });
      const thread = new Thread(worker, number);
      running.add(thread);
      const fail = (error: Error): void => {
        clearTimeout(timer);
        if (!thread.ended) lost(error);
        reject(error);
      };
      const timer = setTimeout(() => fail(Error('the worker did not start')), START_MS);
      worker.onerror = (event) => fail(Error(event.message || 'the worker was refused'));
      worker.onmessage = ({ data }: MessageEvent<Answer>) => {
        if (data.ready) {
          clearTimeout(timer);
          try { worker.postMessage({ module }); } catch (error) { return fail(error as Error); }
          resolve(thread);
        } else thread.answers.shift()?.resolve(data);
      };
    });
  }

  /** Answers come in the order of the questions. */
  ask(job: TrackJob, [left, right]: Room, size: number): Promise<Exclude<Answer, { ready: true }>> {
    return new Promise((resolve, reject) => {
      this.worker.postMessage({ job, left, right, size }, [left.buffer, right.buffer]);
      this.answers.push({ resolve, reject });
    });
  }
}

/** Threads that could not work: from then on the page does it. After a while they are tried again, some times. */
let refused = false;
let triesLeft = 2;
const AGAIN_MS = 30_000;
const running = new Set<Thread>();
let threads: Promise<Thread[]> | null = null;
/** Places on the threads that are free, and the tracks that wait for one. */
const free: Place[] = [];
type Place = { thread: Thread; place: number };
type Turn = Wanted['turn'];
const queue: Record<Turn, ((place: Place | null) => void)[]> = { first: [], soon: [], later: [] };
let beside = 1;
const mayUse = (turn: Turn, { thread }: Place): boolean => turn === 'first' || thread.number < beside;

function takePlace(turn: Turn): Place | undefined {
  const at = free.findIndex((place) => mayUse(turn, place));
  return at < 0 ? undefined : free.splice(at, 1)[0];
}
function givePlace(place: Place): void {
  for (const turn of ['first', 'soon', 'later'] as const) {
    const next = mayUse(turn, place) && queue[turn].shift();
    if (next) return next(place);
  }
  free.push(place);
}

const addressOf = (): string => new URL(TRACK_RENDER, document.baseURI).href;

function giveUp(error: unknown): Thread[] {
  if (refused) return [];
  console.warn('Tracks are made on the page’s own thread:', error);
  refused = true;
  free.length = 0;
  for (const thread of running) thread.end(Error('the threads are given up'));
  running.clear();
  if (triesLeft > 0 && typeof Worker !== 'undefined') {
    setTimeout(() => {
      triesLeft -= 1;
      threads = null;
      refused = false;
    }, AGAIN_MS);
  }
  for (const next of Object.values(queue).flatMap((waiting) => waiting.splice(0))) next(null);
  return [];
}

async function startThreads(): Promise<Thread[]> {
  try {
    if (typeof Worker === 'undefined') throw Error('there are no workers');
    const module = await grimoireModule();
    beside = besideSound(navigator.hardwareConcurrency);
    const made = await Promise.all(Array.from({ length: Math.max(THREADS_AT_LEAST, beside) }, (_, number) => Thread.start(module, addressOf(), number, giveUp)));
    // One of each first, so that every thread has work before any has two.
    for (let place = 0; place < AT_ONCE; place += 1) for (const thread of made) free.push({ thread, place });
    return made;
  } catch (error) {
    return giveUp(error);
  }
}

let own: Room | null = null;
let importing: Promise<Renderer> | null = null;
async function onThePage<T>(job: TrackJob, take: Take<T>): Promise<T> {
  const size = job.frames + job.most;
  importing ??= (import(/* @vite-ignore */ addressOf()) as Promise<Renderer>).catch((error: unknown) => {
    importing = null;
    console.warn('The track renderer was not loaded:', error);
    throw Error('The audio engine could not be loaded. Check your connection, then try again.');
  });
  const [{ renderTrack }, module] = await Promise.all([importing, grimoireModule()]);
  // From here to the end nothing else runs, so all share one place to work in.
  const room = roomFor(own, size);
  own = keep(room);
  const [left, right] = [room[0].subarray(0, size), room[1].subarray(0, size)];
  return take(left, right, renderTrack(module, job, left, right));
}

/** Tracks that the song waits for, now. */
let needed = 0;
const LOOK_MS = 250;
/** Comes when the song waits for no track. What only draws sounds works then: with both at once the sound that plays breaks up. */
export async function songHasIts(): Promise<void> {
  while (needed > 0) await new Promise((resolve) => { setTimeout(resolve, LOOK_MS); });
}

/** Makes one track and gives its sound to `take`. It is not made if `wanted` ends before its turn. */
export async function makeTrack<T>(job: TrackJob, take: Take<T>, wanted?: Wanted): Promise<T> {
  if (!wanted || wanted.turn === 'later') return make(job, take, wanted);
  needed += 1;
  try {
    return await make(job, take, wanted);
  } finally {
    needed -= 1;
  }
}

async function make<T>(job: TrackJob, take: Take<T>, wanted?: Wanted): Promise<T> {
  const { signal, turn = 'later' } = wanted ?? {};
  signal?.throwIfAborted();
  if (!refused) await (threads ??= startThreads());
  const at = refused ? null : takePlace(turn) ?? await new Promise<Place | null>((resolve) => { queue[turn].push(resolve); });
  if (!at) {
    signal?.throwIfAborted();
    return onThePage(job, take);
  }
  const { thread, place } = at;
  try {
    signal?.throwIfAborted();
    const size = job.frames + job.most;
    const room = roomFor(thread.rooms[place], size);
    thread.rooms[place] = null;
    let answer;
    try {
      answer = await thread.ask(job, room, size);
    } catch {
      return await onThePage(job, take); // the thread is gone
    }
    const { left, right, heard, failed } = answer;
    thread.rooms[place] = keep([left, right]);
    signal?.throwIfAborted();
    if (heard === undefined) throw Error(failed);
    return take(left, right, heard);
  } finally {
    if (!thread.ended) givePlace(at);
  }
}
