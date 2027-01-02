/**
 * The transitions between the scenes of a project: which ways there are, what was made for each, and which of them go into
 * the song file. The account's service makes them from the song's own sound, up to four bars on each side. The song, the account
 * and the place where they are kept are the host's: Web's page or Desktop.
 */
import type { ArrangementIpcReply } from '../types/arrangement-editor.types';
import type { SceneTransitions, TransitionOption, TransitionPair, TransitionPairList, TransitionProgress, TransitionsMade, TransitionWish } from '../types/song-transitions.types';
import { toErrorMessage } from '../utils/error-message';
import { fits, proposeIntroTransitions, proposeOutroTransitions, proposeTransitions, sceneEnds, scenePairs, type ScenePair, type TransitionScene, type TransitionSection } from './scene-pairs';
import { bridgeAudition, bridgeContext, bridgeRequest, chordForService, isSilent, readBridge, readStereoWav, sanitizeBridgeProvenance, sha256Hex, stereoWav, TRANSITION_TYPES, type BridgeProvenance, type SongBridge, type SongPlace, type TransitionType } from './song-bridge';

const RATE = 48_000;
/** Hits farther from the beat than this are heard as late or early. */
const MOST_OFF_MS = 20;
/** So many are asked for at the same time. */
const MOST_AT_ONCE = 4;

type Sound = readonly [Int16Array, Int16Array];

export interface TransitionSong {
  projectId: string;
  /** What its list is filed under, when that is not `projectId`. */
  place?: string;
  bpm: number;
  sections: TransitionSection[];
  /** All scenes of the project. */
  scenes: TransitionScene[];
  /** All that its sound is made from, as one text: with the same text, one mix does for several calls. Without: each call has its own. */
  state?: string;
  /**
   * The song as loud as in its file, in 16 bits at 48 kHz. At each of the `cuts` it begins anew: nothing before it rings on.
   * The scenes in `unsung` are mixed without their singing; what they had of it is in no effect either. Nobody listens to such a
   * mix but for the scenes in `around`: a host may leave the others out.
   */
  sound(cuts: readonly number[], progress: (message: string) => void, signal: AbortSignal, unsung?: ReadonlySet<string>, around?: ReadonlySet<string>): Promise<Sound>;
}

/** The sound of a transition is there and cannot be read just now: nobody needs to make another one. */
export class TransitionHeld extends Error {
  constructor(which = 'This transition') { super(`${which} cannot be read just now: another program may be using it. Try again in a moment.`); }
}

/** Where the made ones are kept, beside the project: they are not in its file. */
export interface TransitionStore {
  index(projectId: string): Promise<string | null>;
  keepIndex(projectId: string, text: string): Promise<void>;
  /** Answers where it is, for `read` and `remove`. */
  write(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string>;
  read(name: string, place: string): Promise<Uint8Array<ArrayBuffer>>;
  remove(name: string, place: string): Promise<void>;
}

/** Where the song begins anew: a transition stands where the scene before it would ring on, so the one after it begins without that. */
export const songCuts = (sections: readonly Pick<TransitionSection, 'sceneId' | 'start'>[], inSong: readonly { from: string; to: string }[]): number[] =>
  sections.flatMap(({ sceneId, start }, index) => (inSong.some(({ from, to }) => from === sections[index - 1]?.sceneId && to === sceneId) ? [start] : []));

export interface TransitionHost {
  song(): Promise<ArrangementIpcReply<TransitionSong>>;
  signedIn(): Promise<boolean>;
  /** A signed request to the account's service. */
  request(path: string, init: RequestInit): Promise<Response>;
  store: TransitionStore;
}

const WORDS = {
  signIn: 'Sign in to make a transition.',
  noService: 'The transition could not be made just now, and it does not count against your day. Try again in a minute.',
  lost: 'The connection broke before the transition arrived. It may count as one of your day. Try again.',
  used: 'You have made as many transitions as one day allows. Try again tomorrow.',
  refused: 'The service did not make this transition. Try another kind.',
  onlySinging: (scene: string): string => `${scene} has nothing but singing here, and the service that makes transitions does not take singing.`,
  heardSinging: (files: readonly string[], counted: unknown): string => `The service refused this music. It does not take singing, so singing in a sound file or a recording is the likely reason.${
    files.length ? ` Mute ${files.length > 1 ? 'the one that sings' : 'it'} in the Arranger, then try again: ${files.slice(0, 4).join(', ')}.` : ''} This try ${counted === true ? 'counts' : counted === false ? 'does not count' : 'may count'} as one of your day.`,
  stopped: 'You stopped waiting. The transition may still count as one of your day.',
  busy: 'A transition is being made here already. Wait for it, or stop it.',
  tooFast: 'The service has too much to do just now. This one was not made, and it does not count against your day. Try again in a minute.',
};

/** Did the service refuse what it heard? The wrong form of a request is a 422, too, and that one says so with a code. */
const isContentRefusal = (status: number, answer: unknown): answer is Record<string, unknown> =>
  status === 422 && isObject(answer) && (answer.error === 'content_filter' || typeof answer.detail === 'string' && /content filter/i.test(answer.detail));

/** The maker behind the service wants a pause. The day's own limit is a 429, too, and comes with its numbers. */
const isTooFast = (status: number, answer: unknown): boolean =>
  status === 429 && isObject(answer) && typeof answer.detail === 'string' && /rate limit/i.test(answer.detail);

/** How many more the account can have made today, when the answer says so. */
function leftToday(answer: unknown): number | null {
  const usage = [answer, isObject(answer) ? answer.audio_usage_info : null, isObject(answer) ? answer.detail : null].find((one) => isObject(one) && 'daily_transition_limit' in one);
  if (!isObject(usage)) return null;
  const left = Number(usage.daily_transition_limit) - Number(usage.daily_transitions_used);
  return Number.isFinite(left) ? Math.max(0, left) : null;
}

const homeChord = (key: string): string =>
  key.replace(/^(\S+)\s*(min)?.*$/i, (_, tonic: string, minor?: string) => tonic + (minor ? 'm' : ''));

/**
 * Pick the chord symbol for each bar of a transition bridge.
 * When both scenes share a key (or `bars < 2`), loop `from.chords` with `from`'s tonic as fallback.
 * Across key modulations with `bars >= 2`, play `from.chords` for the first half and `to.chords` for the second half.
 */
export function bridgeChordsForPair(
  from: Pick<TransitionScene, 'key' | 'chords'>,
  to: Pick<TransitionScene, 'key' | 'chords'>,
  bars: number,
): string[] {
  const fromHome = homeChord(from.key);
  const toHome = homeChord(to.key);
  const sameKey = from.key.trim().toLowerCase() === to.key.trim().toLowerCase();
  if (sameKey || bars < 2) {
    return Array.from({ length: bars }, (_, bar) => (from.chords.length ? chordForService(from.chords[bar % from.chords.length]) : null) ?? fromHome);
  }
  const split = Math.ceil(bars / 2);
  return Array.from({ length: bars }, (_, bar) => {
    if (bar < split) {
      return (from.chords.length ? chordForService(from.chords[bar % from.chords.length]) : null) ?? fromHome;
    }
    const toIndex = bar - split;
    return (to.chords.length ? chordForService(to.chords[toIndex % to.chords.length]) : null) ?? toHome;
  });
}

/**
 * Extract the normalized bar-by-bar chord symbols heard immediately before and after the silent gap:
 * - `beforeChords`: the final `bars.before` bars played by `from` right up to `place.at`
 * - `afterChords`: the opening `bars.after` bars played by `to` starting at `place.next`
 */
export function bookendChordsForPair(
  from: Pick<TransitionScene, 'key' | 'chords'>,
  to: Pick<TransitionScene, 'key' | 'chords'>,
  bars: { before: number; after: number },
  place?: Pick<SongPlace, 'start' | 'at' | 'next' | 'end' | 'bar'>,
): { beforeChords: string[]; afterChords: string[] } {
  const fromFallback = chordForService(homeChord(from.key)) ?? 'C';
  const toFallback = chordForService(homeChord(to.key)) ?? 'C';
  const fromPlayedBars = place && place.bar > 0
    ? Math.max(bars.before, Math.round((place.at - place.start) / place.bar))
    : Math.max(bars.before, from.chords.length);
  const fromStartBar = Math.max(0, fromPlayedBars - bars.before);
  const beforeChords = Array.from({ length: Math.max(0, bars.before) }, (_, idx) => {
    if (!from.chords.length) return fromFallback;
    const chord = from.chords[(fromStartBar + idx) % from.chords.length] ?? '';
    return chordForService(chord) ?? fromFallback;
  });
  const afterChords = Array.from({ length: Math.max(0, bars.after) }, (_, idx) => {
    if (!to.chords.length) return toFallback;
    const chord = to.chords[idx % to.chords.length] ?? '';
    return chordForService(chord) ?? toFallback;
  });
  return { beforeChords, afterChords };
}

/** What an answer without a transition means. */
export function transitionRefusal(status: number, answer?: unknown, files: readonly string[] = []): string {
  if (isContentRefusal(status, answer)) return WORDS.heardSinging(files, answer.counted);
  if (status === 401 || status === 403) return WORDS.signIn;
  if (isTooFast(status, answer)) return WORDS.tooFast;
  if (status === 429) return WORDS.used;
  return status >= 500 || status === 404 ? WORDS.noService : WORDS.refused;
}

interface Kept {
  id: string;
  type: TransitionType;
  bars: number;
  /** One bar in frames: at another tempo it is off the beat. */
  bar: number;
  /** What its two scenes were made of. */
  around: string;
  note?: string;
  provenance: BridgeProvenance;
  /** Where its sound is, and the one to listen to. */
  places: [string, string];
}
type Pairs = Map<string, { chosen: string[]; all: Kept[] }>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
function isKept(value: unknown): value is Kept {
  if (!isObject(value) || !isObject(value.provenance) || !Array.isArray(value.places)) return false;
  const { id, type, bars, bar, around, places, provenance } = value;
  return typeof id === 'string' && TRANSITION_TYPES.some((one) => one === type) && typeof bars === 'number' && typeof bar === 'number' && typeof around === 'string'
    && places.length === 2 && places.every((place) => typeof place === 'string') && typeof provenance.approvedBridgeSha256 === 'string';
}
/** What was kept. Nothing readable is nothing made. */
function readPairs(text: string | null): Pairs {
  try {
    const { version, pairs } = JSON.parse(text ?? '{}') as { version?: unknown; pairs?: unknown };
    if (version !== 1 || !isObject(pairs)) return new Map();
    return new Map(Object.entries(pairs).flatMap(([id, value]) => (isObject(value) && Array.isArray(value.all)
      ? [[id, { chosen: [value.chosen].flat().filter((one) => typeof one === 'string'), all: value.all.filter(isKept) }] as const] : [])));
  } catch {
    return new Map();
  }
}

type Say = (message: string) => void;
/** One mix of the song, for all that wait for it. */
interface Mix { sound: Promise<Sound>; ears: Set<Say>; abort: AbortController; runs: Set<Run> }
/** The ways that one call makes transitions for, each with what stops it. */
type Run = Map<string, AbortController>;
interface Order { way: ScenePair; type: TransitionType; bars: number; instead?: string }

type Failure = Extract<ArrangementIpcReply<never>, { ok: false }>;

const fail = (error: string, errorCode?: string): Failure => ({ ok: false, error, errorCode });
/** The scene of the two that would be silent without its singing. */
const voiceAlone = ({ from, to, edge }: ScenePair): TransitionScene | undefined => {
  const realScenes = edge === 'intro' ? [to] : edge === 'outro' ? [from] : [from, to];
  return realScenes.find(({ singing }) => singing === 'only');
};
const proposalsOf = (pair: ScenePair) =>
  pair.edge === 'intro'
    ? proposeIntroTransitions(pair.to, pair.bars)
    : pair.edge === 'outro'
      ? proposeOutroTransitions(pair.from, pair.bars)
      : proposeTransitions(pair.from, pair.to, pair.bars);
const allWays = (sections: readonly TransitionSection[], scenes: readonly TransitionScene[], bpm: number): ScenePair[] => [
  ...scenePairs(sections, scenes, bpm),
  ...sceneEnds(sections, scenes, bpm),
];
const filed = ({ place, projectId }: Pick<TransitionSong, 'place' | 'projectId'>): string => place ?? projectId;
const heardName = (id: string): string => `${id}-heard`;

export class TransitionBook implements SceneTransitions {
  private readonly projects = new Map<string, Promise<Pairs>>();
  private left: number | null = null;
  /** The fewest that an answer has named since requests overlap: answers do not come in the order in which they were counted. */
  private least = Infinity;
  private asking = 0;
  private calls = 0;
  private count = 0;
  private readonly making: Run = new Map();
  private readonly mixes = new Map<string, Mix>();
  private mixing: Promise<unknown> = Promise.resolve();
  private changing: Promise<unknown> = Promise.resolve();
  private places = MOST_AT_ONCE;
  private readonly waiting: (() => void)[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly watchers = new Set<(now: TransitionProgress) => void>();

  constructor(private readonly host: TransitionHost) {}

  onChanged = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  onProgress = (watcher: (now: TransitionProgress) => void): (() => void) => {
    this.watchers.add(watcher);
    return () => { this.watchers.delete(watcher); };
  };

  stop = async (pair?: string): Promise<void> => {
    for (const [way, abort] of [...this.making]) if (pair === undefined || way === pair) abort.abort();
  };

  private tell(pair: string, message: string, done: number, of: number): void {
    const now: TransitionProgress = { pair, message, done, of, making: [...this.making.keys()] };
    for (const watch of this.watchers) watch(now);
  }

  /** One after the other: two that are made at the same moment both stay in the list. */
  private change<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.changing.then(work);
    this.changing = mine.catch(() => undefined);
    return mine;
  }

  private heard(left: number | null): void {
    if (left !== null) this.least = Math.min(this.least, left);
    this.left = left === null ? null : this.least;
  }

  /** Waits until fewer than the most are being made. */
  private async inPlace<T>(signal: AbortSignal, say: Say, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.places > 0) this.places -= 1;
    else {
      say('Waiting for its turn');
      await new Promise<void>((resolve, reject) => {
        const begin = (): void => { signal.removeEventListener('abort', leave); resolve(); };
        const leave = (): void => { this.waiting.splice(this.waiting.indexOf(begin), 1); reject(signal.reason as Error); };
        signal.addEventListener('abort', leave, { once: true });
        this.waiting.push(begin);
      });
    }
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.places += 1;
    }
  }

  /** The song's mix: one at a time, and the same one for all that wish for it. It ends early when nobody waits for it any more. */
  private async mix(song: TransitionSong, run: Run, unsung: ReadonlySet<string> | undefined, around: ReadonlySet<string> | undefined, say: Say, signal: AbortSignal): Promise<Sound> {
    signal.throwIfAborted();
    const cuts = song.sections.slice(1).map(({ start }) => start);
    const key = JSON.stringify([filed(song), song.state, cuts, [...unsung ?? []].sort(), [...around ?? []].sort()]);
    let mix = this.mixes.get(key);
    if (!mix) {
      const abort = new AbortController();
      const ears = new Set<Say>();
      const begin = (): Promise<Sound> => {
        abort.signal.throwIfAborted();
        const all: Say = (message) => { for (const ear of ears) ear(message); };
        return unsung ? song.sound(cuts, all, abort.signal, unsung, around) : song.sound(cuts, all, abort.signal);
      };
      const fresh: Mix = { sound: this.mixing.then(begin), ears, abort, runs: new Set() };
      this.mixing = fresh.sound.catch(() => { this.forget(fresh); });
      this.mixes.set(key, fresh);
      mix = fresh;
    }
    const { sound, ears, abort, runs } = mix;
    const mine = mix;
    runs.add(run);
    ears.add(say);
    let leave = (): void => undefined;
    const left = new Promise<never>((_, reject) => {
      leave = () => {
        ears.delete(say);
        if (!ears.size) { this.forget(mine); abort.abort(); }
        reject(signal.reason as Error);
      };
    });
    signal.addEventListener('abort', leave, { once: true });
    try {
      return await Promise.race([sound, left]);
    } finally {
      signal.removeEventListener('abort', leave);
      ears.delete(say);
    }
  }

  private forget(mix: Mix): void {
    for (const [key, one] of this.mixes) if (one === mix) this.mixes.delete(key);
  }

  private of(projectId: string): Promise<Pairs> {
    const known = this.projects.get(projectId);
    if (known) return known;
    // Only the open project's: elsewhere, or under another folder, a list may change meanwhile.
    this.projects.clear();
    const read = this.host.store.index(projectId).then(readPairs);
    this.projects.set(projectId, read);
    read.catch(() => { if (this.projects.get(projectId) === read) this.projects.delete(projectId); });
    return read;
  }

  private async keep(projectId: string, pairs: Pairs): Promise<void> {
    // One that is chosen alone is written as it always was: an older version of the app reads it, too.
    const written = [...pairs].map(([id, { chosen, all }]) => [id, { chosen: chosen.length > 1 ? chosen : chosen[0] ?? null, all }]);
    await this.host.store.keepIndex(projectId, JSON.stringify({ version: 1, pairs: Object.fromEntries(written) }));
    for (const listener of this.listeners) listener();
  }

  /** What was made for this way and still is on its beat. */
  private fitting(pairs: Pairs, { id, place, blocked }: ScenePair): { all: Kept[]; chosen: Kept[] } {
    const { all = [], chosen = [] } = pairs.get(id) ?? {};
    const fit = blocked ? [] : all.filter(({ bar }) => bar === place.bar);
    return { all: fit, chosen: fit.filter((one) => chosen.includes(one.id)) };
  }

  private async listOf(song: TransitionSong): Promise<TransitionPairList> {
    const pairs = await this.of(filed(song));
    const toView = async (pair: ScenePair): Promise<TransitionPair> => {
      const { all, chosen } = this.fitting(pairs, pair);
      const now = all.length ? await around(song, pair) : '';
      const alone = voiceAlone(pair);
      const made = all.map(({ id, type, bars, note, around: then }): TransitionOption => ({ id, type, bars, ...(note ? { note } : {}), ...(then === now ? {} : { changed: true as const }) }));
      return {
        id: pair.id,
        from: pair.from.name,
        to: pair.to.name,
        ...(pair.edge && pair.edge !== 'between' ? { edge: pair.edge } : {}),
        inSong: pair.inSong,
        blocked: pair.blocked ?? (alone && WORDS.onlySinging(alone.name)),
        bars: pair.bars,
        proposals: proposalsOf(pair),
        made,
        chosen: chosen.map(({ id }) => id),
      };
    };
    const [list, ends] = await Promise.all([
      Promise.all(scenePairs(song.sections, song.scenes, song.bpm).map(toView)),
      Promise.all(sceneEnds(song.sections, song.scenes, song.bpm).map(toView)),
    ]);
    const notInSong = song.scenes.filter(({ id }) => !song.sections.some(({ sceneId }) => sceneId === id)).map(({ name }) => name);
    return { projectId: song.projectId, pairs: list, ends, notInSong, left: this.left, signedIn: await this.host.signedIn(), making: [...this.making.keys()] };
  }

  private async read<T>(use: (song: TransitionSong) => Promise<ArrangementIpcReply<T>>): Promise<ArrangementIpcReply<T>> {
    try {
      const song = await this.host.song();
      return song.ok ? await use(song.data) : song;
    } catch (error) {
      return fail(toErrorMessage(error));
    }
  }

  list = (): Promise<ArrangementIpcReply<TransitionPairList>> => this.read(async (song) => ({ ok: true, data: await this.listOf(song) }));

  choose = (pair: string, options: readonly string[]): Promise<ArrangementIpcReply<TransitionPairList>> => this.read(async (song) => {
    const pairs = await this.of(filed(song));
    const way = allWays(song.sections, song.scenes, song.bpm).find(({ id }) => id === pair);
    if (!way) return fail('The song has no such way from one scene to another.', 'NO_PAIR');
    const there = new Set(this.fitting(pairs, way).all.map(({ id }) => id));
    if (!options.every((option) => there.has(option))) return fail('This transition is not there any more, or it was made for another tempo.', 'NO_OPTION');
    await this.change(async () => {
      const all = await this.of(filed(song));
      const now = all.get(pair);
      if (!now) return;
      const chosen = now.all.flatMap(({ id }) => (options.includes(id) ? [id] : []));
      if (chosen.join() === now.chosen.join()) return;
      all.set(pair, { ...now, chosen });
      await this.keep(filed(song), all);
    });
    return { ok: true, data: await this.listOf(song) };
  });

  remove = (option: string): Promise<ArrangementIpcReply<TransitionPairList>> => this.read(async (song) => {
    const gone = await this.change(async () => {
      const pairs = await this.of(filed(song));
      for (const [pair, { all, chosen }] of pairs) {
        const one = all.find(({ id }) => id === option);
        if (!one) continue;
        pairs.set(pair, { all: all.filter((other) => other !== one), chosen: chosen.filter((other) => other !== option) });
        await this.keep(filed(song), pairs);
        return one;
      }
      return null;
    });
    if (!gone) return fail('This transition is not there any more.', 'NO_OPTION');
    // Its sound is only space now: a file that cannot be deleted does no harm.
    await Promise.allSettled([this.host.store.remove(gone.id, gone.places[0]), this.host.store.remove(heardName(gone.id), gone.places[1])]);
    return { ok: true, data: await this.listOf(song) };
  });

  sound = async (option: string): Promise<ArrangementIpcReply<Uint8Array<ArrayBuffer>>> => {
    try {
      for (const pairsPromise of this.projects.values()) {
        const pairs = await pairsPromise.catch(() => null);
        const kept = pairs ? [...pairs.values()].flatMap(({ all }) => all).find(({ id }) => id === option) : undefined;
        if (kept) return { ok: true, data: await this.host.store.read(heardName(option), kept.places[1]) };
      }
    } catch (error) {
      return fail(toErrorMessage(error));
    }
    return this.read(async (song) => {
      const kept = [...(await this.of(filed(song))).values()].flatMap(({ all }) => all).find(({ id }) => id === option);
      return kept ? { ok: true, data: await this.host.store.read(heardName(option), kept.places[1]) } : fail('This transition is not there any more.', 'NO_OPTION');
    });
  };

  /** What goes into the song file: the chosen ones with their sound. `changed`: the music around one of them has changed since. */
  async bridges(song: Omit<TransitionSong, 'sound'>): Promise<{ bridges: Map<string, SongBridge[]>; inSong: { from: string; to: string; frames: number; times: number }[]; changed: boolean }> {
    const pairs = await this.of(filed(song));
    const bridges = new Map<string, SongBridge[]>();
    const inSong: { from: string; to: string; frames: number; times: number }[] = [];
    let changed = false;
    for (const pair of allWays(song.sections, song.scenes, song.bpm)) {
      const all: SongBridge[] = [];
      const which = `The transition from ${pair.from.name} to ${pair.to.name}`;
      for (const { provenance, places, id, around: then } of this.fitting(pairs, pair).chosen) {
        const wav = await this.host.store.read(id, places[0]).catch((error: unknown) => {
          if (error instanceof TransitionHeld) throw new TransitionHeld(which);
          return null;
        });
        if (!wav || await sha256Hex(wav) !== provenance.approvedBridgeSha256) throw Error(`${which} cannot be read any more. Make another one, or choose none.`);
        all.push({ channels: readStereoWav(wav), provenance: sanitizeBridgeProvenance(provenance) });
        if (then !== await around(song, pair)) changed = true;
      }
      if (!all.length) continue;
      bridges.set(pair.id, all);
      if (pair.inSong && (!pair.edge || pair.edge === 'between')) inSong.push({ from: pair.from.id, to: pair.to.id, frames: all[0].channels[0].length, times: pair.inSong });
    }
    return { bridges, inSong, changed };
  }

  /** How many are chosen, and how much longer the song gets by the first of each way. Reads no sound. */
  async chosen(song: Omit<TransitionSong, 'sound'>): Promise<{ count: number; frames: number }> {
    const pairs = await this.of(filed(song));
    const all = allWays(song.sections, song.scenes, song.bpm).flatMap((pair) => {
      const { chosen } = this.fitting(pairs, pair);
      return chosen.length ? [{ count: chosen.length, frames: pair.inSong * Math.round(chosen[0].bars * chosen[0].bar) }] : [];
    });
    return { count: all.reduce((sum, { count }) => sum + count, 0), frames: all.reduce((sum, { frames }) => sum + frames, 0) };
  }

  /** `signal` stops what this call makes, and nothing else. */
  make = (wishes: readonly TransitionWish[], signal?: AbortSignal): Promise<ArrangementIpcReply<TransitionsMade>> => {
    if (wishes.some(({ pair }) => this.making.has(pair))) return Promise.resolve(fail(WORDS.busy, 'BUSY'));
    const run: Run = new Map(wishes.map(({ pair }) => [pair, new AbortController()]));
    const stop = (): void => { for (const abort of run.values()) abort.abort(); };
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    for (const [pair, abort] of run) this.making.set(pair, abort);
    const [first] = run.keys();
    if (first !== undefined) this.tell(first, 'Reading the song', 0, wishes.length);
    this.calls += 1;
    const own = `call ${this.calls}`;
    return this.read((song) => this.makeAll({ ...song, state: song.state ?? own }, wishes, run)).finally(() => {
      signal?.removeEventListener('abort', stop);
      for (const mix of [...this.mixes.values()]) if (mix.runs.delete(run) && !mix.runs.size) this.forget(mix);
      for (const pair of run.keys()) this.ended(run, pair, 0, wishes.length);
    });
  };

  /** Another one can be made for this way. */
  private ended(run: Run, pair: string, done: number, of: number): void {
    if (this.making.get(pair) !== run.get(pair)) return;
    this.making.delete(pair);
    this.tell(pair, '', done, of);
  }

  private async makeAll(song: TransitionSong, wishes: readonly TransitionWish[], run: Run): Promise<ArrangementIpcReply<TransitionsMade>> {
    if (!(await this.host.signedIn())) return fail(WORDS.signIn, 'SIGNED_OUT');
    const ways = allWays(song.sections, song.scenes, song.bpm);
    // Every wish is checked before the first one is paid for.
    const orders: Order[] = [];
    for (const { pair, type, bars, instead } of wishes) {
      const way = ways.find(({ id }) => id === pair);
      if (!way) return fail('The song has no such way from one scene to another.', 'NO_PAIR');
      if (way.blocked) return fail(`${way.from.name} to ${way.to.name}: ${way.blocked}`, 'BLOCKED');
      const [best] = proposalsOf(way);
      const kind = type ?? best.type;
      const usable = way.bars.filter((count) => fits(kind, count));
      const defaultBars = best?.type === kind ? best.bars : (usable.includes(2) ? 2 : usable[0]);
      const count = bars ?? defaultBars;
      if (!usable.includes(count)) return fail(`${way.from.name} to ${way.to.name}: a transition of this kind can have ${usable.join(' or ') || 'no'} bars here.`, 'BARS');
      const voice = voiceAlone(way);
      if (voice) return fail(`${WORDS.onlySinging(voice.name)} Nothing was sent.`, 'ONLY_SINGING');
      orders.push({ way, type: kind, bars: count, instead });
    }
    if (!orders.length) return fail('Say which transitions to make.', 'NO_WISH');
    const realScenesOf = ({ way: { from, to, edge } }: Order): TransitionScene[] =>
      edge === 'intro' ? [to] : edge === 'outro' ? [from] : [from, to];
    const sung = orders.map(realScenesOf).filter((pair) => pair.some(({ singing }) => singing)).flat();
    const unsung = new Set(sung.flatMap(({ id, singing }) => (singing ? [id] : [])));
    const around = new Set(sung.map(({ id }) => id));
    const options = new Map<Order, string>();
    /** Two can be made for one way: it is free again after the last of them. */
    const waited = new Set(orders);
    const failed: Failure[] = [];
    /** What the service refused to hear in these scenes, it would refuse in their other ways too. Any other failure is about all of them. */
    const refusedScenes = new Set<string>();
    let halted: string | undefined;
    const stopped: Failure[] = [];
    await Promise.all(orders.map(async (order) => {
      const { way } = order;
      const { signal } = run.get(way.id)!;
      const say: Say = (message) => { if (!signal.aborted) this.tell(way.id, message, options.size, orders.length); };
      // After one has failed none that would fail as well is paid for. Those that the service works on already are waited for.
      const goOn = (): void => {
        signal.throwIfAborted();
        if (halted !== undefined || realScenesOf(order).some(({ id }) => refusedScenes.has(id))) throw Error(halted ?? failed[0].error);
      };
      const mixes = {
        heard: () => this.mix(song, run, undefined, undefined, say, signal),
        unsung: () => this.mix(song, run, unsung, around, say, signal),
      };
      const reply = await this.inPlace(signal, say, async () => { goOn(); return this.makeOne(song, mixes, order, say, signal, goOn); })
        .catch((error: unknown) => (signal.aborted ? fail('No transition was made.', 'CANCELLED') : fail(toErrorMessage(error))));
      if (reply.ok) options.set(order, reply.data);
      else if (reply.errorCode === 'CANCELLED') stopped.push(reply);
      else if (reply.errorCode === 'CONTENT_REFUSED') {
        for (const { id } of realScenesOf(order)) refusedScenes.add(id);
        failed.push(orders.length > 1 ? { ...reply, error: `${way.from.name} to ${way.to.name}: ${reply.error}` } : reply);
      } else {
        // One that was left out because of a refusal says nothing new.
        if (!failed.some(({ error }) => error === reply.error)) halted ??= reply.error;
        failed.push(reply);
      }
      waited.delete(order);
      if (![...waited].some((other) => other.way.id === way.id)) this.ended(run, way.id, options.size, orders.length);
    }));
    const made = orders.flatMap((order) => (options.has(order) ? [{ pair: order.way.id, option: options.get(order)! }] : []));
    // One that was stopped by itself does not spoil the others.
    const all = [...run.values()].every(({ signal }) => signal.aborted);
    const reply = failed[0] ?? (made.length && !all ? undefined : stopped[0]);
    if (reply) return made.length ? { ...reply, error: `${made.length} of ${orders.length} were made. ${reply.error}` } : reply;
    return { ok: true, data: { list: await this.listOf(song), made } };
  }

  private async makeOne(song: TransitionSong, mixes: { heard(): Promise<Sound>; unsung(): Promise<Sound> }, { way, type, bars, instead }: Order, say: Say, signal: AbortSignal, goOn: () => void): Promise<ArrangementIpcReply<string>> {
    const isIntro = way.edge === 'intro';
    const isOutro = way.edge === 'outro';
    const sung = (!isIntro && way.from.singing) || (!isOutro && way.to.singing);
    // What the service hears. All that it could be refused for comes before the request.
    const context = bridgeContext(await (sung ? mixes.unsung() : mixes.heard()), way.place, bars);
    // What the listener hears around it: its level is held against that, and that is what the musician listens to.
    const heard = sung ? bridgeContext(await mixes.heard(), way.place, bars) : context;
    const empty = (!isIntro && way.from.singing && isSilent(context, 'before'))
      ? way.from
      : (!isOutro && way.to.singing && isSilent(context, 'after'))
        ? way.to
        : null;
    if (empty) return fail(`${WORDS.onlySinging(empty.name)} Nothing was sent.`, 'ONLY_SINGING');
    const { beforeChords, afterChords } = bookendChordsForPair(way.from, way.to, context.bars, way.place);
    const edgeSides = isIntro
      ? ({ from: 'silence', to: 'scene' } as const)
      : isOutro
        ? ({ from: 'scene', to: 'silence' } as const)
        : ({ from: 'scene', to: 'scene' } as const);
    const { contentType, body } = await bridgeRequest(context, {
      type,
      bpm: song.bpm,
      meter: way.place.meter,
      keys: {
        from: isIntro ? null : way.from.key,
        to: isOutro ? null : way.to.key,
      },
      chords: [],
      beforeChords: isIntro ? [] : beforeChords,
      afterChords: isOutro ? [] : afterChords,
      edge: edgeSides,
    });
    goOn();
    say('Waiting for the transition');
    let response: Response;
    if (!this.asking) this.least = Infinity;
    this.asking += 1;
    try {
      response = await this.host.request('/v1/lyria/transitions', { method: 'POST', signal, body, headers: { 'Content-Type': contentType } });
    } catch (error) {
      if (signal.aborted) return fail(WORDS.stopped, 'CANCELLED');
      console.warn('[transitions] no answer', error);
      return fail(WORDS.lost, 'CONNECTION');
    } finally {
      this.asking -= 1;
    }
    const answer: unknown = await response.json().catch(() => null);
    const left = leftToday(answer);
    if (!response.ok || !isObject(answer)) {
      console.warn('[transitions] none made', response.status);
      if (isContentRefusal(response.status, answer)) {
        // Whether it was counted is the service's to say. Without its word the number is not known until the next answer.
        this.heard(left);
        return fail(transitionRefusal(response.status, answer, [...new Set([way.from, way.to].flatMap(({ files = [] }) => files))]), 'CONTENT_REFUSED');
      }
      if (left !== null) this.heard(left);
      return fail(transitionRefusal(response.ok ? 502 : response.status, answer), isTooFast(response.status, answer) ? 'TOO_FAST' : response.status === 429 ? 'DAILY_LIMIT' : undefined);
    }
    if (left !== null) this.heard(left);
    const { bridge, quiet, offMs } = await readBridge(answer, heard, (60 * RATE) / song.bpm, new Date(), type);
    const notes = [
      ...(offMs !== null && offMs > MOST_OFF_MS ? [`The hits lie up to ${offMs} ms off the beat. Listen before you use it.`] : []),
      ...(quiet ? ['Much quieter than its scenes.'] : []),
    ];
    this.count += 1;
    const id = `transition-${Date.now().toString(36)}-${this.count}`;
    const { store } = this.host;
    const places: [string, string] = [await store.write(id, stereoWav(bridge.channels)), await store.write(heardName(id), bridgeAudition(heard, bridge, way.place.bar))];
    const kept: Kept = { id, type, bars, bar: way.place.bar, around: await around(song, way), note: notes.join(' ') || undefined, provenance: bridge.provenance, places };
    await this.change(async () => {
      const pairs = await this.of(filed(song));
      const { all = [], chosen = [] } = pairs.get(way.id) ?? {};
      // A new one goes into the song beside those that are in it: the musician takes out what they do not want.
      pairs.set(way.id, { all: [...all, kept], chosen: [...chosen.filter((one) => one !== instead), id] });
      await this.keep(filed(song), pairs);
    });
    return { ok: true, data: id };
  }
}

/** All that the two scenes are made from, as one short text. */
const around = ({ bpm }: Pick<TransitionSong, 'bpm'>, { from, to }: ScenePair): Promise<string> =>
  sha256Hex(new TextEncoder().encode(JSON.stringify([bpm, from.content, to.content])));
