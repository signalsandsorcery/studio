/**
 * The arrangement on the music site: the song is made as Export makes its streaming master, written as the player's file
 * (shared/sasplay/player-song.ts), and sent. Only who has the link hears it, unless the musician lists it. What was published
 * is kept with the project in this browser; the site itself knows all songs of an account.
 * Between two sections it can have a transition that the account's service makes; the Arranger itself does not play those.
 *
 * The player has no code for alternatives and for transitions a listener asks for, so nothing here writes them.
 */
import type { SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { makeMaster } from '../../shared/audio/master';
import { writePlayerSong, type SongPiece } from '../../shared/sasplay/player-song';
import { bridgeAudition, bridgeBars, bridgeContext, bridgeRequest, chordForService, readBridge, type BridgeContext, type SongBridge, type SongPlace } from '../../shared/sasplay/song-bridge';
import type { ArrangementIpcReply } from '../../shared/types/arrangement-editor.types';
import { MOST_SONG_BYTES, type PublishedSong, type MadeTransition, type PublishedSongState, type SongJoin, type SongPublishing, type SongPublishRequest, type TransitionWish } from '../../shared/types/song-publish.types';
import { toErrorMessage } from '../../shared/utils/error-message';
import { barsToQn, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { PRESET_VALUES } from '../components/arranger/arrangement-export-form';
import type { BrowserProjectState } from './browserProjectPersistence';
import { browserStorageKey } from './browserClerkLoader';
import { stemInputs } from './browserFreezeRender';
import { renderSong } from './browserSongExport';
import { breathe, planSong, type SongPlan } from './browserSongMix';

const RATE = 48_000;
const TITLE_LETTERS = 200;
const STRETCH_MS = 12;
const SONG_ID = /^[0-9A-Za-z]{16}$/;
const CHECK_AGAIN_SECONDS = 15;
/** Hits farther from the beat than this are heard as late or early. */
const MOST_OFF_MS = 20;

const WORDS = {
  signIn: 'Sign in to publish a song.',
  offline: 'The music site cannot be reached, so nothing was published. Check your connection, then try again.',
  lost: 'The connection broke before the music site answered. Publish again: if the song had arrived, you get the same link.',
  tooLarge: (bytes: number, seconds: number) => `This song takes ${(bytes / 1024 ** 2).toFixed(1)} MB, and the music site takes 16 MB. Take away about ${Math.ceil(seconds * (1 - MOST_SONG_BYTES / bytes))} seconds, with fewer or shorter sections, or export the song as a file.`,
  tooLargeThere: 'This song is larger than the music site takes. Use fewer or shorter sections, or export it as a file.',
  daily: 'You have published as many songs as one day allows. Try again tomorrow.',
  songs: 'You have as many published songs as your account can hold. Take one down first.',
  storage: 'Your published songs fill the space of your account. Take one down first.',
  paused: 'Publishing is paused for a while. Songs that are published already still play. Try again later.',
  busy: 'The music site could not check the song just now, so it was not published. Try again in a minute.',
  refused: 'The music site did not accept the song, so it was not published. Please report this.',
  title: 'The music site does not take this title. Choose another one.',
  unclear: 'The music site gave an answer that Studio does not know. Look at your songs on the site before you publish again.',
  noService: 'The transition could not be made just now, and it does not count against your day. Try again in a minute.',
  transitionLost: 'The connection broke before the transition arrived. It may count as one of your day. Try again.',
  transitionsUsed: 'You have made as many transitions as one day allows. Try again tomorrow.',
  transitionRefused: 'The service did not make this transition. Try another kind.',
  aroundChanged: 'The music around a transition has changed since you chose it. Listen to it in the published song.',
  notTakenDown: 'The song was not taken down. Try again in a moment.',
};

/** What a refusal of the site means for the musician. */
export function refusalWords(status: number, error: unknown): string {
  if (status === 401 || status === 403) return WORDS.signIn;
  if (status === 413) return WORDS.tooLargeThere;
  if (error === 'publish_rate_limited') return WORDS.daily;
  if (error === 'song_limit_reached') return WORDS.songs;
  if (error === 'storage_limit_reached') return WORDS.storage;
  if (error === 'publish_unavailable') return WORDS.paused;
  if (error === 'invalid_song_metadata') return WORDS.title;
  if (status === 429 || status >= 500) return WORDS.busy;
  return WORDS.refused;
}

/** What an answer without a transition means. */
export function transitionRefusal(status: number): string {
  if (status === 401 || status === 403) return WORDS.signIn;
  if (status === 429) return WORDS.transitionsUsed;
  return status >= 500 || status === 404 ? WORDS.noService : WORDS.transitionRefused;
}

/** The song's sections as the player's scenes. What rings on after the last one belongs to it. */
export function songPieces(plan: Pick<SongPlan, 'project' | 'lowered' | 'bpm' | 'frames'>, soundFrames: number): SongPiece[] {
  const beat = (60 * RATE) / plan.bpm;
  const { markers } = plan.lowered;
  const starts = markers.map(({ startBeat }, index) => (index ? Math.round(startBeat * beat) : 0));
  return markers.map((marker, index) => {
    const scene = plan.project.scenes[marker.sceneId]?.name ?? '';
    // A section without a name of its own has its scene's name and a number.
    const own = marker.label.startsWith(`${scene} `) && /^\d+$/.test(marker.label.slice(scene.length + 1)) ? scene : marker.label;
    return { name: own, start: starts[index], end: starts[index + 1] ?? soundFrames, bar: barsToQn(1, marker.meter) * beat };
  });
}

const to16Bit = (sound: Float32Array): Int16Array => Int16Array.from(sound, (value) => Math.max(-32768, Math.min(32767, Math.round(value * 32768))));

export interface PublishHost {
  /** The open project's id, its arrangement as it is now, and its name. */
  read(): Promise<ArrangementIpcReply<{ project: BrowserProjectState; catalog: SceneCatalog; bpm: number; name: string }>>;
  signedIn(): Promise<boolean>;
  /** A signed request to the account's service. */
  request(path: string, init: RequestInit): Promise<Response>;
  /** Where the links lead. */
  origin(): string;
}

const storageKey = (projectId: string): string => browserStorageKey(`sas-published-songs:${projectId}`);

function isSong(value: unknown): value is PublishedSong {
  if (typeof value !== 'object' || value === null) return false;
  const { id, title, link, publishedAt } = value as Record<string, unknown>;
  return typeof id === 'string' && SONG_ID.test(id) && typeof title === 'string' && typeof link === 'string' && /^https?:\/\//.test(link) && typeof publishedAt === 'string';
}

function readSongs(projectId: string): PublishedSong[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(storageKey(projectId)) ?? '[]');
    return Array.isArray(kept) ? kept.filter(isSong) : [];
  } catch {
    return [];
  }
}

/** The song is on the site already: a browser that cannot keep the list any more must not hide the link. */
function writeSongs(projectId: string, songs: readonly PublishedSong[]): void {
  try {
    localStorage.setItem(storageKey(projectId), JSON.stringify(songs));
  } catch (error) {
    console.warn('[publish] the list of published songs could not be kept', error);
  }
}

const bodyOf = (response: Response): Promise<Record<string, unknown>> => response.json().then((body: unknown) => (typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}), () => ({}));
const fail = (error: string, errorCode?: string): { ok: false; error: string; errorCode?: string } => ({ ok: false, error, errorCode });

type Read = { project: BrowserProjectState; catalog: SceneCatalog; bpm: number; name: string };
type Sound = [Int16Array, Int16Array];
interface Made extends MadeTransition {
  bridge: SongBridge;
  /** One bar and the tempo it was made for: at another tempo it is off the beat. */
  bar: number;
  /** The two sections it was made for. */
  around: string;
}
interface Place extends SongPlace { id: string; from: string; to: string; meter: string; blocked?: string; first: string; second: string }

/** Every place between two sections, and whether a transition can be made there. */
function placesOf(plan: SongPlan, soundFrames: number): Place[] {
  const pieces = songPieces(plan, soundFrames);
  const { markers } = plan.lowered;
  return pieces.slice(1).map((next, index): Place => {
    const [before, after] = [markers[index], markers[index + 1]];
    const end = Math.min(next.end, plan.frames);
    const at = next.start;
    const { start, bar } = pieces[index];
    const blocked = !Number.isInteger(plan.bpm) || plan.bpm < 60 || plan.bpm > 200 ? 'Transitions need a whole tempo from 60 to 200 BPM.'
      : before.meter !== after.meter ? 'The time signature changes here, so no transition can be made.'
        : at - start < bar - 1 || end - at < bar - 1 ? 'A section here is shorter than a bar.' : undefined;
    return { id: `${before.instanceId}>${after.instanceId}`, from: pieces[index].name, to: next.name, start, at, end, bar, meter: before.meter, blocked, first: before.sceneId, second: after.sceneId };
  });
}

/** All that the two sections are made from. */
const around = ({ project: { scenes }, layers, bpm }: SongPlan, { first, second }: Place): string =>
  JSON.stringify([bpm, scenes[first], scenes[second], layers.filter(({ track }) => track.sceneId === first || track.sceneId === second).map(({ track }) => [track, stemInputs(track)])]);

/** The first section's chords go on through the transition. */
function chordsFor({ scenes }: BrowserProjectState, place: Place, bars: number): { keys: { from: string; to: string }; chords: string[] } {
  const keyOf = (id: string): string => (scenes[id]?.key ? `${scenes[id].key.tonic} ${scenes[id].key.mode}` : 'C major');
  const { chords = [], key } = scenes[place.first] ?? {};
  const beats = tryParseTimeSignature(place.meter)?.slotsPerBar ?? 4;
  const home = `${key?.tonic ?? 'C'}${key?.mode.toLowerCase().startsWith('min') ? 'm' : ''}`;
  return {
    keys: { from: keyOf(place.first), to: keyOf(place.second) },
    chords: Array.from({ length: bars }, (_, bar) => (chords.length ? chordForService(chords[(bar * beats) % chords.length]) : null) ?? home),
  };
}

export class BrowserSongPublish implements SongPublishing {
  /** What was made, by project and place. In the page's memory only. */
  private readonly made = new Map<string, Map<string, { all: Made[]; chosen: string | null }>>();
  /** The last finished song, so that the next transition does not wait for it. */
  private finished: { key: string; channels: Sound } | null = null;
  private count = 0;

  constructor(private readonly host: PublishHost, private readonly render: typeof renderSong = renderSong, private readonly plan: typeof planSong = planSong) {}

  context: SongPublishing['context'] = async () => {
    const read = await this.host.read();
    if (!read.ok) return read;
    const { project, catalog, bpm } = read.data;
    let seconds: number;
    try {
      const plan = this.plan(project, catalog, bpm, RATE);
      const added = placesOf(plan, plan.frames).reduce((sum, place) => sum + (this.chosen(project.projectId, place)?.bridge.channels[0].length ?? 0), 0);
      seconds = (plan.frames + added) / RATE;
    } catch (error) {
      return fail(toErrorMessage(error));
    }
    return { ok: true, data: { title: read.data.name, seconds, signedIn: await this.host.signedIn(), songs: readSongs(project.projectId) } };
  };

  publish: SongPublishing['publish'] = async (request, progress, signal) => {
    try {
      const read = await this.host.read();
      if (!read.ok) return read;
      if (!(await this.host.signedIn())) return fail(WORDS.signIn, 'SIGNED_OUT');
      const { project, catalog, bpm } = read.data;
      const title = [...request.title.trim()].slice(0, TITLE_LETTERS).join('') || 'Untitled song';
      const plan = this.plan(project, catalog, bpm, RATE);
      const { bytes, seconds, changed } = await this.make(plan, progress, signal);
      if (bytes.length > MOST_SONG_BYTES) return fail(WORDS.tooLarge(bytes.length, seconds), 'TOO_LARGE');
      progress(95, 'Sending the song');
      const sent = await this.send(project.projectId, bytes, { ...request, title }, signal);
      return sent.ok && changed && !sent.userMessage ? { ...sent, userMessage: WORDS.aroundChanged } : sent;
    } catch (error) {
      if (signal.aborted) return fail('Publishing was cancelled.', 'CANCELLED');
      return fail(toErrorMessage(error));
    }
  };

  /** The song mixed and as loud as other songs, as 16-bit sound. At each of the `cuts` it begins anew. */
  private async sound(plan: SongPlan, cuts: readonly number[], progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<Sound> {
    const { audio, from, frames } = await this.render(plan, null, signal, (share, message) => progress(60 * share, `Mixing the song: ${message}`), cuts);
    const { targetLufs, ceilingDbtp } = PRESET_VALUES.streaming;
    const mixed = [0, 1].map((c) => audio.getChannelData(c).subarray(from, from + frames));
    const { channels } = await makeMaster(mixed, RATE, { targetLufs, ceilingDbtp, bitDepth: 32 }, this.pace(progress, signal, 60, 75, 'Making it as loud as other songs'));
    return channels.map(to16Bit) as Sound;
  }

  /** Lets the page draw and hears Cancel. */
  private pace(progress: (percent: number, message: string) => void, signal: AbortSignal, from: number, to: number, message: string): (share: number) => Promise<void> {
    let rested = performance.now();
    return async (share) => {
      if (performance.now() - rested < STRETCH_MS) return;
      progress(from + (to - from) * share, message);
      await breathe();
      signal.throwIfAborted();
      rested = performance.now();
    };
  }

  private async make(plan: SongPlan, progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<{ bytes: Uint8Array<ArrayBuffer>; seconds: number; changed: boolean }> {
    const places = placesOf(plan, plan.frames);
    const chosen = places.map((place) => this.chosen(plan.project.projectId, place));
    const changed = chosen.some((one, index) => one && one.around !== around(plan, places[index]));
    // A transition stands where the section before it would ring on: the one after it begins without that.
    const channels = await this.sound(plan, places.flatMap(({ at }, index) => (chosen[index] ? [at] : [])), progress, signal);
    const pieces = songPieces(plan, channels[0].length).map((piece, index) => ({ ...piece, bridge: chosen[index]?.bridge }));
    const { bytes } = await writePlayerSong({ channels, pieces, frames: plan.frames, bpm: plan.bpm }, this.pace(progress, signal, 75, 95, 'Writing the song'));
    signal.throwIfAborted();
    return { bytes, changed, seconds: (plan.frames + chosen.reduce((sum, one) => sum + (one?.bridge.channels[0].length ?? 0), 0)) / RATE };
  }

  /** What was made for this place and still is on its beat. */
  private fitting(projectId: string, { id, bar, blocked }: Place): { all: Made[]; chosen: string | null } {
    const { all = [], chosen = null } = this.made.get(projectId)?.get(id) ?? {};
    const fit = blocked ? [] : all.filter((one) => one.bar === bar);
    return { all: fit, chosen: fit.some((one) => one.id === chosen) ? chosen : null };
  }

  private chosen(projectId: string, place: Place): Made | undefined {
    const { all, chosen } = this.fitting(projectId, place);
    return all.find(({ id }) => id === chosen);
  }

  private keep(projectId: string, join: string, change: (now: { all: Made[]; chosen: string | null }) => { all: Made[]; chosen: string | null }): void {
    const places = this.made.get(projectId) ?? new Map<string, { all: Made[]; chosen: string | null }>();
    places.set(join, change(places.get(join) ?? { all: [], chosen: null }));
    this.made.set(projectId, places);
  }

  private joinsOf({ project, catalog, bpm }: Read): SongJoin[] {
    const plan = this.plan(project, catalog, bpm, RATE);
    return placesOf(plan, plan.frames).map((place) => {
      const { all, chosen } = this.fitting(project.projectId, place);
      const { id, from, to, blocked } = place;
      return { id, from, to, blocked, bars: bridgeBars(place.bar), chosen, made: all.map(({ id: own, type, bars, sound, note }) => ({ id: own, type, bars, sound, note })) };
    });
  }

  joins: SongPublishing['joins'] = async () => {
    const read = await this.host.read();
    if (!read.ok) return read;
    try {
      return { ok: true, data: this.joinsOf(read.data) };
    } catch (error) {
      return fail(toErrorMessage(error));
    }
  };

  chooseTransition: SongPublishing['chooseTransition'] = async (join, made) => {
    const read = await this.host.read();
    if (!read.ok) return read;
    this.keep(read.data.project.projectId, join, (now) => ({ ...now, chosen: made }));
    return this.joins();
  };

  makeTransition: SongPublishing['makeTransition'] = async (wish, progress, signal) => {
    try {
      const read = await this.host.read();
      if (!read.ok) return read;
      if (!(await this.host.signedIn())) return fail(WORDS.signIn, 'SIGNED_OUT');
      if (navigator.onLine === false) return fail('You are offline, so no transition was made.', 'OFFLINE');
      const { project, catalog, bpm } = read.data;
      const plan = this.plan(project, catalog, bpm, RATE);
      const key = JSON.stringify([project, bpm, plan.lowered, plan.layers, plan.parts, plan.layers.map(({ track }) => stemInputs(track))]);
      if (this.finished?.key !== key) {
        this.finished = null;
        const cuts = placesOf(plan, plan.frames).map(({ at }) => at);
        this.finished = { key, channels: await this.sound(plan, cuts, (_, message) => progress(message), signal) };
      }
      const { channels } = this.finished;
      const place = placesOf(plan, channels[0].length).find(({ id }) => id === wish.join);
      if (!place) return fail('These sections do not follow each other any more.');
      if (place.blocked) return fail(place.blocked);
      const context = bridgeContext(channels, place, wish.bars);
      const { contentType, body } = await bridgeRequest(context, { type: wish.type, bpm, meter: place.meter, ...chordsFor(project, place, wish.bars) });
      progress('Waiting for the transition');
      signal.throwIfAborted();
      return await this.ask(project.projectId, place, wish, { contentType, body, context, bpm, around: around(plan, place) }, signal);
    } catch (error) {
      if (signal.aborted) return fail('No transition was made.', 'CANCELLED');
      return fail(toErrorMessage(error));
    }
  };

  private async ask(
    projectId: string, place: Place, { join, type, bars }: TransitionWish,
    { contentType, body, context, bpm, around: sections }: { contentType: string; body: Uint8Array<ArrayBuffer>; context: BridgeContext; bpm: number; around: string }, signal: AbortSignal,
  ): ReturnType<SongPublishing['makeTransition']> {
    let response: Response;
    try {
      response = await this.host.request('/v1/lyria/transitions', { method: 'POST', signal, body, headers: { 'Content-Type': contentType } });
    } catch (error) {
      if (signal.aborted) return fail('You stopped waiting. The transition may still count as one of your day.', 'CANCELLED');
      console.warn('[publish] no transition', error);
      return fail(WORDS.transitionLost, 'CONNECTION');
    }
    const answer = await bodyOf(response);
    if (!response.ok) {
      console.warn('[publish] no transition', response.status, answer.detail);
      return fail(transitionRefusal(response.status));
    }
    const { bridge, quiet, offMs } = await readBridge(answer, context, (60 * RATE) / bpm, new Date());
    const notes = [
      ...(offMs !== null && offMs > MOST_OFF_MS ? [`The hits lie up to ${offMs} ms off the beat. Listen before you use it.`] : []),
      ...(quiet ? ['Much quieter than its sections.'] : []),
    ];
    this.count += 1;
    const id = `transition-${this.count}`;
    const sound = new Blob([bridgeAudition(context, bridge, place.bar)], { type: 'audio/wav' });
    this.keep(projectId, join, ({ all }) => ({
      all: [...all, { id, type, bars, sound, bridge, bar: place.bar, around: sections, note: notes.join(' ') || undefined }],
      chosen: id,
    }));
    const usage = answer.audio_usage_info as { daily_transitions_used?: unknown; daily_transition_limit?: unknown } | undefined;
    const left = Number(usage?.daily_transition_limit) - Number(usage?.daily_transitions_used);
    const joins = await this.joins();
    return joins.ok ? { ok: true, data: { joins: joins.data, made: id, left: Number.isFinite(left) ? Math.max(0, left) : null } } : joins;
  }

  private async send(projectId: string, bytes: Uint8Array<ArrayBuffer>, { title, listed }: SongPublishRequest, signal: AbortSignal): ReturnType<SongPublishing['publish']> {
    if (navigator.onLine === false) return fail(WORDS.offline, 'OFFLINE');
    // A header holds western letters only. Any other title is written right after.
    const plainTitle = /^[\x20-\x7e]*$/.test(title);
    let response: Response;
    try {
      response = await this.host.request('/v1/songs', {
        method: 'POST', signal, body: bytes,
        headers: { 'Content-Type': 'application/vnd.sasplay', 'X-Song-Visibility': listed && plainTitle ? 'public' : 'unlisted', ...(plainTitle ? { 'X-Song-Title': title } : {}) },
      });
    } catch (error) {
      if (signal.aborted) throw error;
      return fail(WORDS.lost, 'CONNECTION');
    }
    const body = await bodyOf(response);
    if (response.status !== 200 && response.status !== 201) {
      console.warn('[publish] refused', response.status, body.error, body.code, body.message);
      return fail(refusalWords(response.status, body.error), typeof body.error === 'string' ? body.error : undefined);
    }
    const { id } = body;
    if (typeof id !== 'string' || !SONG_ID.test(id)) return fail(WORDS.unclear);
    const again = response.status === 200;
    // The same song sent once more keeps what the site has, so its title and who sees it are said again.
    const said = plainTitle && !again || await this.change(id, { title, visibility: listed ? 'public' : 'unlisted' });
    const song: PublishedSong = { id, title, link: `${this.host.origin()}/s/${id}`, publishedAt: new Date().toISOString(), listed };
    writeSongs(projectId, [song, ...readSongs(projectId).filter((one) => one.id !== id)]);
    return { ok: true, data: { song, again }, ...(said ? {} : { userMessage: 'The song is published, but the site did not take its title or who may see it. Change them on the site.' }) };
  }

  private async change(id: string, values: { title: string; visibility: 'public' | 'unlisted' }): Promise<boolean> {
    try {
      return (await this.host.request(`/v1/songs/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) })).ok;
    } catch {
      return false;
    }
  }

  state: SongPublishing['state'] = async (id) => {
    try {
      const response = await this.host.request(`/v1/songs/${encodeURIComponent(id)}`, { method: 'GET' });
      const { error } = await bodyOf(response);
      const states: Record<number, PublishedSongState | undefined> = { 200: 'live', 404: 'gone', 422: 'refused' };
      const state = response.status === 503 && error === 'song_checking' ? 'checking' : states[response.status];
      const asked = Number(response.headers.get('Retry-After'));
      if (!state) return fail(refusalWords(response.status, error));
      return { ok: true, data: { state, retryAfter: asked > 0 ? Math.min(asked, 3600) : CHECK_AGAIN_SECONDS } };
    } catch {
      return fail(WORDS.offline, 'CONNECTION');
    }
  };

  takeDown: SongPublishing['takeDown'] = async (id) => {
    const read = await this.host.read();
    if (!read.ok) return read;
    try {
      const response = await this.host.request(`/v1/songs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (response.status === 401 || response.status === 403) return fail(WORDS.signIn, 'SIGNED_OUT');
      if (!response.ok && response.status !== 404) return fail(WORDS.notTakenDown);
      // Not found: it is gone already. The list is this account's own, so it is nobody else's song.
      const { projectId } = read.data.project;
      writeSongs(projectId, readSongs(projectId).filter((song) => song.id !== id));
      return { ok: true, data: true };
    } catch {
      return fail(WORDS.notTakenDown, 'CONNECTION');
    }
  };
}
