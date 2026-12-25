/**
 * The arrangement on the music site: the song is made as Export makes its streaming master, written as the player's file
 * (shared/sasplay/player-song.ts), and sent. Only who has the link hears it, unless the musician lists it. What was published
 * is kept with the project in this browser; the site itself knows all songs of an account.
 * On the way from one scene to another it can have a transition that the account's service made (the Transitions tab); the
 * Arranger itself does not play those. The player has no code for alternatives, so nothing here writes them.
 */
import { silentTracks, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { makeMaster } from '../../shared/audio/master';
import { pieceName, writePlayerSong, type SongPiece } from '../../shared/sasplay/player-song';
import { hasDrums, isSinging, singingOf, type TransitionScene } from '../../shared/sasplay/scene-pairs';
import { TransitionBook, type TransitionSong, type TransitionStore } from '../../shared/sasplay/transition-book';
import type { ArrangementIpcReply } from '../../shared/types/arrangement-editor.types';
import { MOST_SONG_BYTES, type PublishedSong, type PublishedSongState, type SongPublishing, type SongPublishRequest } from '../../shared/types/song-publish.types';
import { toErrorMessage } from '../../shared/utils/error-message';
import { barsToQn, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { PRESET_VALUES } from '../components/arranger/arrangement-export-form';
import type { BrowserProjectState } from './browserProjectPersistence';
import { browserStorageKey } from './browserClerkLoader';
import { browserTransitionStore } from './browserTransitionStore';
import { stemInputs } from './browserFreezeRender';
import { renderSong } from './browserSongExport';
import { breathe, planSong, type SongPlan } from './browserSongMix';

const RATE = 48_000;
const TITLE_LETTERS = 200;
const STRETCH_MS = 12;
const SONG_ID = /^[0-9A-Za-z]{16}$/;
const CHECK_AGAIN_SECONDS = 15;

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
  aroundChanged: 'The music around a transition has changed since it was made. Listen to it in the published song.',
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

/** The song's sections as the player's scenes. What rings on after the last one belongs to it. */
export function songPieces(plan: Pick<SongPlan, 'project' | 'lowered' | 'bpm' | 'frames'>, soundFrames: number): SongPiece[] {
  const beat = (60 * RATE) / plan.bpm;
  const { markers } = plan.lowered;
  const starts = markers.map(({ startBeat }, index) => (index ? Math.round(startBeat * beat) : 0));
  return markers.map((marker, index) => {
    return { name: pieceName(marker.label, plan.project.scenes[marker.sceneId]?.name ?? ''), enter: marker.sceneId, leave: marker.sceneId, start: starts[index], end: starts[index + 1] ?? soundFrames, bar: barsToQn(1, marker.meter) * beat };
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

type Sound = [Int16Array, Int16Array];

const named = ({ pluginId, role, name }: SongPlan['layers'][number]['track']): { panelId: string; role?: string | null; name: string } => ({ panelId: pluginId, role, name });
/** These scenes without the tracks that sing. As with one panel alone, what the others duck to stays. */
const withoutSinging = (plan: SongPlan, scenes: ReadonlySet<string>): SongPlan =>
  ({ ...plan, layers: plan.layers.filter(({ track }) => !scenes.has(track.sceneId) || !isSinging(named(track))) });

/** What the song is, for its transitions. */
export function transitionSong(plan: SongPlan, { scenes, tracks }: SceneCatalog): Omit<TransitionSong, 'sound'> {
  const { markers } = plan.lowered;
  // Silent in the Arranger: not in the song.
  const silent = new Set<string>(plan.project.arrangement ? silentTracks(plan.project.arrangement, { tracks }) : []);
  return {
    projectId: plan.project.projectId, bpm: plan.bpm,
    sections: songPieces(plan, plan.frames).map(({ start, end, bar }, index) => ({ sceneId: markers[index].sceneId, meter: markers[index].meter, start, end: Math.min(end, plan.frames), bar })),
    scenes: scenes.map(({ id, name, meter }): TransitionScene => {
      const [scene, own] = [plan.project.scenes[id], tracks.filter(({ homeSceneId }) => homeSceneId === id)];
      // The project has a chord for each beat.
      const beats = tryParseTimeSignature(meter)?.slotsPerBar ?? 4;
      return {
        id, name, layers: own.length, drums: hasDrums(own), key: scene?.key ? `${scene.key.tonic} ${scene.key.mode}` : 'C major',
        chords: (scene?.chords ?? []).filter((_, beat) => beat % beats === 0),
        ...singingOf(plan.layers.filter(({ track }) => track.sceneId === id && !silent.has(track.id)).map(({ track }) => ({ ...named(track), file: track.contentType !== 'midi' }))),
        content: JSON.stringify([scene, plan.layers.filter(({ track }) => track.sceneId === id).map(({ track }) => [track, stemInputs(track)])]),
      };
    }),
  };
}

export class BrowserSongPublish implements SongPublishing {
  /** What the Transitions tab and the agent's tools work with. */
  readonly transitions: TransitionBook;

  constructor(
    private readonly host: PublishHost, private readonly render: typeof renderSong = renderSong, private readonly plan: typeof planSong = planSong,
    store: TransitionStore = browserTransitionStore(),
  ) {
    this.transitions = new TransitionBook({
      signedIn: () => host.signedIn(), store,
      request: (path, init) => host.request(path, init),
      song: async () => {
        const read = await host.read();
        if (!read.ok) return read;
        const { project, catalog, bpm } = read.data;
        const plan = this.plan(project, catalog, bpm, RATE);
        return { ok: true, data: { ...transitionSong(plan, catalog), sound: (cuts, progress, signal, unsung) => this.sound(unsung ? withoutSinging(plan, unsung) : plan, cuts, (_, message) => progress(message), signal) } };
      },
    });
  }

  context: SongPublishing['context'] = async () => {
    const read = await this.host.read();
    if (!read.ok) return read;
    const { project, catalog, bpm } = read.data;
    let seconds: number;
    let transitions: number;
    try {
      const plan = this.plan(project, catalog, bpm, RATE);
      const { count, frames } = await this.transitions.chosen(transitionSong(plan, catalog));
      [seconds, transitions] = [(plan.frames + frames) / RATE, count];
    } catch (error) {
      return fail(toErrorMessage(error));
    }
    return { ok: true, data: { title: read.data.name, seconds, transitions, signedIn: await this.host.signedIn(), songs: readSongs(project.projectId) } };
  };

  publish: SongPublishing['publish'] = async (request, progress, signal) => {
    try {
      const read = await this.host.read();
      if (!read.ok) return read;
      if (!(await this.host.signedIn())) return fail(WORDS.signIn, 'SIGNED_OUT');
      const { project, catalog, bpm } = read.data;
      const title = [...request.title.trim()].slice(0, TITLE_LETTERS).join('') || 'Untitled song';
      const plan = this.plan(project, catalog, bpm, RATE);
      const { bytes, seconds, changed } = await this.make(plan, catalog, progress, signal);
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

  private async make(plan: SongPlan, catalog: SceneCatalog, progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<{ bytes: Uint8Array<ArrayBuffer>; seconds: number; changed: boolean }> {
    const song = transitionSong(plan, catalog);
    const { bridges, inSong, changed } = await this.transitions.bridges(song);
    // A transition stands where the scene before it would ring on: the one after it begins without that.
    const cuts = song.sections.flatMap(({ sceneId, start }, index) => (inSong.some(({ from, to }) => from === song.sections[index - 1]?.sceneId && to === sceneId) ? [start] : []));
    const channels = await this.sound(plan, cuts, progress, signal);
    const { bytes } = await writePlayerSong({ channels, pieces: songPieces(plan, channels[0].length), frames: plan.frames, bpm: plan.bpm, bridges }, this.pace(progress, signal, 75, 95, 'Writing the song'));
    signal.throwIfAborted();
    return { bytes, changed, seconds: (plan.frames + inSong.reduce((sum, { frames, times }) => sum + frames * times, 0)) / RATE };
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
