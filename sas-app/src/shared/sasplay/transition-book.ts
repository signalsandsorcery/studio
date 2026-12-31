/**
 * The transitions between the scenes of a project: which ways there are, what was made for each, and which one goes into the
 * song file. The account's service makes them from the song's own sound, up to four bars on each side. The song, the account
 * and the place where they are kept are the host's: Web's page or Desktop.
 */
import type { ArrangementIpcReply } from '../types/arrangement-editor.types';
import type { SceneTransitions, TransitionOption, TransitionPair, TransitionPairList, TransitionProgress, TransitionsMade, TransitionWish } from '../types/song-transitions.types';
import { toErrorMessage } from '../utils/error-message';
import { fits, proposeTransitions, scenePairs, type ScenePair, type TransitionScene, type TransitionSection } from './scene-pairs';
import { bridgeAudition, bridgeContext, bridgeRequest, chordForService, isSilent, readBridge, readStereoWav, sanitizeBridgeProvenance, sha256Hex, stereoWav, TRANSITION_TYPES, type BridgeProvenance, type SongBridge, type TransitionType } from './song-bridge';

const RATE = 48_000;
/** Hits farther from the beat than this are heard as late or early. */
const MOST_OFF_MS = 20;

type Sound = readonly [Int16Array, Int16Array];

export interface TransitionSong {
  projectId: string;
  /** What its list is filed under, when that is not `projectId`. */
  place?: string;
  bpm: number;
  sections: TransitionSection[];
  /** All scenes of the project. */
  scenes: TransitionScene[];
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
  busy: 'Transitions are being made already. Wait for them, or stop them.',
};

/** Did the service refuse what it heard? The wrong form of a request is a 422, too, and that one says so with a code. */
const isContentRefusal = (status: number, answer: unknown): answer is Record<string, unknown> =>
  status === 422 && isObject(answer) && (answer.error === 'content_filter' || typeof answer.detail === 'string' && /content filter/i.test(answer.detail));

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

/** What an answer without a transition means. */
export function transitionRefusal(status: number, answer?: unknown, files: readonly string[] = []): string {
  if (isContentRefusal(status, answer)) return WORDS.heardSinging(files, answer.counted);
  if (status === 401 || status === 403) return WORDS.signIn;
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
type Pairs = Map<string, { chosen: string | null; all: Kept[] }>;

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
      ? [[id, { chosen: typeof value.chosen === 'string' ? value.chosen : null, all: value.all.filter(isKept) }] as const] : [])));
  } catch {
    return new Map();
  }
}

const fail = (error: string, errorCode?: string): { ok: false; error: string; errorCode?: string } => ({ ok: false, error, errorCode });
/** The scene of the two that would be silent without its singing. */
const voiceAlone = ({ from, to }: ScenePair): TransitionScene | undefined => [from, to].find(({ singing }) => singing === 'only');
const filed = ({ place, projectId }: Pick<TransitionSong, 'place' | 'projectId'>): string => place ?? projectId;
const heardName = (id: string): string => `${id}-heard`;

export class TransitionBook implements SceneTransitions {
  private readonly projects = new Map<string, Promise<Pairs>>();
  private left: number | null = null;
  private count = 0;
  private running: AbortController | null = null;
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

  stop = async (): Promise<void> => { this.running?.abort(); };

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
    await this.host.store.keepIndex(projectId, JSON.stringify({ version: 1, pairs: Object.fromEntries(pairs) }));
    for (const listener of this.listeners) listener();
  }

  /** What was made for this way and still is on its beat. */
  private fitting(pairs: Pairs, { id, place, blocked }: ScenePair): { all: Kept[]; chosen: Kept | undefined } {
    const { all = [], chosen = null } = pairs.get(id) ?? {};
    const fit = blocked ? [] : all.filter(({ bar }) => bar === place.bar);
    return { all: fit, chosen: fit.find((one) => one.id === chosen) };
  }

  private async listOf(song: TransitionSong): Promise<TransitionPairList> {
    const pairs = await this.of(filed(song));
    const list = await Promise.all(scenePairs(song.sections, song.scenes, song.bpm).map(async (pair): Promise<TransitionPair> => {
      const { all, chosen } = this.fitting(pairs, pair);
      const now = all.length ? await around(song, pair) : '';
      const alone = voiceAlone(pair);
      const made = all.map(({ id, type, bars, note, around: then }): TransitionOption => ({ id, type, bars, ...(note ? { note } : {}), ...(then === now ? {} : { changed: true as const }) }));
      return { id: pair.id, from: pair.from.name, to: pair.to.name, inSong: pair.inSong, blocked: pair.blocked ?? (alone && WORDS.onlySinging(alone.name)), bars: pair.bars, proposals: proposeTransitions(pair.from, pair.to, pair.bars), made, chosen: chosen?.id ?? null };
    }));
    const notInSong = song.scenes.filter(({ id }) => !song.sections.some(({ sceneId }) => sceneId === id)).map(({ name }) => name);
    return { projectId: song.projectId, pairs: list, notInSong, left: this.left, signedIn: await this.host.signedIn() };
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

  choose = (pair: string, option: string | null): Promise<ArrangementIpcReply<TransitionPairList>> => this.read(async (song) => {
    const pairs = await this.of(filed(song));
    const way = scenePairs(song.sections, song.scenes, song.bpm).find(({ id }) => id === pair);
    if (!way) return fail('The song has no such way from one scene to another.', 'NO_PAIR');
    if (option !== null && !this.fitting(pairs, way).all.some(({ id }) => id === option)) return fail('This transition is not there any more, or it was made for another tempo.', 'NO_OPTION');
    const now = pairs.get(pair);
    if (now && now.chosen !== option) {
      pairs.set(pair, { ...now, chosen: option });
      await this.keep(filed(song), pairs);
    }
    return { ok: true, data: await this.listOf(song) };
  });

  remove = (option: string): Promise<ArrangementIpcReply<TransitionPairList>> => this.read(async (song) => {
    const pairs = await this.of(filed(song));
    const [pair, now] = [...pairs].find(([, { all }]) => all.some(({ id }) => id === option)) ?? [];
    const gone = now?.all.find(({ id }) => id === option);
    if (!pair || !now || !gone) return fail('This transition is not there any more.', 'NO_OPTION');
    pairs.set(pair, { all: now.all.filter((one) => one !== gone), chosen: now.chosen === option ? null : now.chosen });
    await this.keep(filed(song), pairs);
    // Its sound is only space now: a file that cannot be deleted does no harm.
    await Promise.allSettled([this.host.store.remove(gone.id, gone.places[0]), this.host.store.remove(heardName(gone.id), gone.places[1])]);
    return { ok: true, data: await this.listOf(song) };
  });

  sound = (option: string): Promise<ArrangementIpcReply<Uint8Array<ArrayBuffer>>> => this.read(async (song) => {
    const kept = [...(await this.of(filed(song))).values()].flatMap(({ all }) => all).find(({ id }) => id === option);
    return kept ? { ok: true, data: await this.host.store.read(heardName(option), kept.places[1]) } : fail('This transition is not there any more.', 'NO_OPTION');
  });

  /** What goes into the song file: the chosen ones with their sound. `changed`: the music around one of them has changed since. */
  async bridges(song: Omit<TransitionSong, 'sound'>): Promise<{ bridges: Map<string, SongBridge>; inSong: { from: string; to: string; frames: number; times: number }[]; changed: boolean }> {
    const pairs = await this.of(filed(song));
    const bridges = new Map<string, SongBridge>();
    const inSong: { from: string; to: string; frames: number; times: number }[] = [];
    let changed = false;
    for (const pair of scenePairs(song.sections, song.scenes, song.bpm)) {
      const { chosen } = this.fitting(pairs, pair);
      if (!chosen) continue;
      const { provenance, places, id } = chosen;
      const which = `The transition from ${pair.from.name} to ${pair.to.name}`;
      const wav = await this.host.store.read(id, places[0]).catch((error: unknown) => {
        if (error instanceof TransitionHeld) throw new TransitionHeld(which);
        return null;
      });
      if (!wav || await sha256Hex(wav) !== provenance.approvedBridgeSha256) throw Error(`${which} cannot be read any more. Make another one, or choose none.`);
      const bridge = { channels: readStereoWav(wav), provenance: sanitizeBridgeProvenance(provenance) };
      bridges.set(pair.id, bridge);
      if (pair.inSong) inSong.push({ from: pair.from.id, to: pair.to.id, frames: bridge.channels[0].length, times: pair.inSong });
      if (chosen.around !== await around(song, pair)) changed = true;
    }
    return { bridges, inSong, changed };
  }

  /** How many are chosen, and how much longer the song gets by them. Reads no sound. */
  async chosen(song: Omit<TransitionSong, 'sound'>): Promise<{ count: number; frames: number }> {
    const pairs = await this.of(filed(song));
    const all = scenePairs(song.sections, song.scenes, song.bpm).flatMap((pair) => {
      const { chosen } = this.fitting(pairs, pair);
      return chosen ? [pair.inSong * Math.round(chosen.bars * chosen.bar)] : [];
    });
    return { count: all.length, frames: all.reduce((sum, frames) => sum + frames, 0) };
  }

  make = (wishes: readonly TransitionWish[]): Promise<ArrangementIpcReply<TransitionsMade>> => {
    if (this.running) return Promise.resolve(fail(WORDS.busy, 'BUSY'));
    const abort = new AbortController();
    this.running = abort;
    return this.read((song) => this.makeAll(song, wishes, abort.signal)).finally(() => { this.running = null; });
  };

  private async makeAll(song: TransitionSong, wishes: readonly TransitionWish[], signal: AbortSignal): Promise<ArrangementIpcReply<TransitionsMade>> {
    if (!(await this.host.signedIn())) return fail(WORDS.signIn, 'SIGNED_OUT');
    const ways = scenePairs(song.sections, song.scenes, song.bpm);
    // Every wish is checked before the first one is paid for.
    const orders: { way: ScenePair; type: TransitionType; bars: number }[] = [];
    for (const { pair, type, bars } of wishes) {
      const way = ways.find(({ id }) => id === pair);
      if (!way) return fail('The song has no such way from one scene to another.', 'NO_PAIR');
      if (way.blocked) return fail(`${way.from.name} to ${way.to.name}: ${way.blocked}`, 'BLOCKED');
      const [best] = proposeTransitions(way.from, way.to, way.bars);
      const kind = type ?? best.type;
      const usable = way.bars.filter((count) => fits(kind, count));
      const count = bars ?? (usable.includes(2) ? 2 : usable[0]);
      if (!usable.includes(count)) return fail(`${way.from.name} to ${way.to.name}: a transition of this kind can have ${usable.join(' or ') || 'no'} bars here.`, 'BARS');
      const voice = voiceAlone(way);
      if (voice) return fail(`${WORDS.onlySinging(voice.name)} Nothing was sent.`, 'ONLY_SINGING');
      orders.push({ way, type: kind, bars: count });
    }
    if (!orders.length) return fail('Say which transitions to make.', 'NO_WISH');
    const made: { pair: string; option: string }[] = [];
    // Mixed once for all of them. It is not kept for a later call: until then any level may have changed.
    let mix: Promise<Sound> | undefined;
    let unsungMix: Promise<Sound> | undefined;
    const cuts = song.sections.slice(1).map(({ start }) => start);
    const sung = orders.map(({ way: { from, to } }) => [from, to]).filter((pair) => pair.some(({ singing }) => singing)).flat();
    const unsung = new Set(sung.flatMap(({ id, singing }) => (singing ? [id] : [])));
    const around = new Set(sung.map(({ id }) => id));
    for (const { way, type, bars } of orders) {
      const say = (message: string): void => { if (!signal.aborted) for (const watch of this.watchers) watch({ pair: way.id, message, done: made.length, of: orders.length }); };
      const mixes = {
        heard: () => (mix ??= song.sound(cuts, say, signal)),
        unsung: () => (unsungMix ??= song.sound(cuts, say, signal, unsung, around)),
      };
      const reply = await this.makeOne(song, mixes, way, type, bars, say, signal).catch((error: unknown) => (signal.aborted ? fail('No transition was made.', 'CANCELLED') : fail(toErrorMessage(error))));
      if (!reply.ok) return made.length ? { ...reply, error: `${made.length} of ${orders.length} were made. ${reply.error}` } : reply;
      made.push({ pair: way.id, option: reply.data });
    }
    return { ok: true, data: { list: await this.listOf(song), made } };
  }

  private async makeOne(song: TransitionSong, mixes: { heard(): Promise<Sound>; unsung(): Promise<Sound> }, way: ScenePair, type: TransitionType, bars: number, say: (message: string) => void, signal: AbortSignal): Promise<ArrangementIpcReply<string>> {
    const sung = way.from.singing || way.to.singing;
    // What the service hears. All that it could be refused for comes before the request.
    const context = bridgeContext(await (sung ? mixes.unsung() : mixes.heard()), way.place, bars);
    // What the listener hears around it: its level is held against that, and that is what the musician listens to.
    const heard = sung ? bridgeContext(await mixes.heard(), way.place, bars) : context;
    const empty = way.from.singing && isSilent(context, 'before') ? way.from : way.to.singing && isSilent(context, 'after') ? way.to : null;
    if (empty) return fail(`${WORDS.onlySinging(empty.name)} Nothing was sent.`, 'ONLY_SINGING');
    const { contentType, body } = await bridgeRequest(context, {
      type, bpm: song.bpm, meter: way.place.meter, keys: { from: way.from.key, to: way.to.key },
      chords: bridgeChordsForPair(way.from, way.to, bars),
    });
    say('Waiting for the transition');
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await this.host.request('/v1/lyria/transitions', { method: 'POST', signal, body, headers: { 'Content-Type': contentType } });
    } catch (error) {
      if (signal.aborted) return fail(WORDS.stopped, 'CANCELLED');
      console.warn('[transitions] no answer', error);
      return fail(WORDS.lost, 'CONNECTION');
    }
    const answer: unknown = await response.json().catch(() => null);
    if (!response.ok || !isObject(answer)) {
      console.warn('[transitions] none made', response.status);
      if (isContentRefusal(response.status, answer)) {
        // Whether it was counted is the service's to say. Without its word the number is not known until the next answer.
        this.left = leftToday(answer);
        return fail(transitionRefusal(response.status, answer, [...new Set([way.from, way.to].flatMap(({ files = [] }) => files))]), 'CONTENT_REFUSED');
      }
      this.left = leftToday(answer) ?? this.left;
      return fail(transitionRefusal(response.ok ? 502 : response.status, answer), response.status === 429 ? 'DAILY_LIMIT' : undefined);
    }
    this.left = leftToday(answer) ?? this.left;
    const { bridge, quiet, offMs } = await readBridge(answer, heard, (60 * RATE) / song.bpm, new Date(), type);
    const notes = [
      ...(offMs !== null && offMs > MOST_OFF_MS ? [`The hits lie up to ${offMs} ms off the beat. Listen before you use it.`] : []),
      ...(quiet ? ['Much quieter than its scenes.'] : []),
    ];
    this.count += 1;
    const id = `transition-${Date.now().toString(36)}-${this.count}`;
    const { store } = this.host;
    const places: [string, string] = [await store.write(id, stereoWav(bridge.channels)), await store.write(heardName(id), bridgeAudition(heard, bridge, way.place.bar))];
    const pairs = await this.of(filed(song));
    pairs.set(way.id, {
      all: [...pairs.get(way.id)?.all ?? [], { id, type, bars, bar: way.place.bar, around: await around(song, way), note: notes.join(' ') || undefined, provenance: bridge.provenance, places }],
      chosen: id,
    });
    await this.keep(filed(song), pairs);
    return { ok: true, data: id };
  }
}

/** All that the two scenes are made from, as one short text. */
const around = ({ bpm }: Pick<TransitionSong, 'bpm'>, { from, to }: ScenePair): Promise<string> =>
  sha256Hex(new TextEncoder().encode(JSON.stringify([bpm, from.content, to.content])));
