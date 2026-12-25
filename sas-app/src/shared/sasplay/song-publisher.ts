/**
 * The song on the music site: made by its host (Web's page or Desktop), sent here, asked after, taken down. Only who has the
 * link hears it, unless the musician lists it. What was published from a project is kept beside it by the host: the site
 * itself knows all songs of an account.
 */
import type { ArrangementIpcReply } from '../types/arrangement-editor.types';
import { MOST_SONG_BYTES, type PublishedSong, type PublishedSongState, type SongPublishing, type SongPublishRequest } from '../types/song-publish.types';
import { toErrorMessage } from '../utils/error-message';

const TITLE_LETTERS = 200;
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

/** The open project's song as it is now. */
export interface SongToPublish {
  projectId: string;
  /** The title to begin with. */
  name: string;
  /** How long it plays with its transitions, and how many ways have one. */
  length(): Promise<{ seconds: number; transitions: number }>;
  /** The player's file. `changed`: the music around a transition is not what it was made from. */
  make(progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<{ bytes: Uint8Array<ArrayBuffer>; seconds: number; changed: boolean }>;
}

export interface SongPublisherHost {
  song(): Promise<ArrangementIpcReply<SongToPublish>>;
  signedIn(): Promise<boolean>;
  /** False when it is certain that nothing can be sent. */
  online(): boolean;
  /** A signed request to the account's service. */
  request(path: string, init: RequestInit): Promise<Response>;
  /** Where the links lead when the service does not say it. */
  origin(): string;
  /** Who is signed in, when songs of this project belong to another account ('' without a name). Null: nobody changed it. */
  switchedTo?(projectId: string): Promise<string | null>;
  /** The project's list of published songs, as text. */
  list: { read(projectId: string): Promise<string | null>; write(projectId: string, text: string): Promise<void> };
}

function isSong(value: unknown): value is PublishedSong {
  if (typeof value !== 'object' || value === null) return false;
  const { id, title, link, publishedAt } = value as Record<string, unknown>;
  return typeof id === 'string' && SONG_ID.test(id) && typeof title === 'string' && typeof link === 'string' && /^https?:\/\//.test(link) && typeof publishedAt === 'string';
}

/** The song's page as the service tells it: only a secure address of exactly this song. An older service does not tell one. */
function linkOf(told: unknown, id: string, origin: string): string {
  const page = `/s/${id}`;
  try {
    const url = new URL(String(told));
    if (url.protocol === 'https:' && url.pathname === page) return `${url.origin}${page}`;
  } catch {
    // Not told, or no address.
  }
  return `${origin}${page}`;
}

const bodyOf = (response: Response): Promise<Record<string, unknown>> => response.json().then((body: unknown) => (typeof body === 'object' && body !== null ? body as Record<string, unknown> : {}), () => ({}));
const fail = (error: string, errorCode?: string): { ok: false; error: string; errorCode?: string } => ({ ok: false, error, errorCode });

export class SongPublisher implements SongPublishing {
  constructor(private readonly host: SongPublisherHost) {}

  context: SongPublishing['context'] = async () => {
    const read = await this.host.song();
    if (!read.ok) return read;
    const { projectId, name } = read.data;
    try {
      const { seconds, transitions } = await read.data.length();
      const switchedTo = await this.host.switchedTo?.(projectId) ?? null;
      return { ok: true, data: { title: name, seconds, transitions, signedIn: await this.host.signedIn(), songs: await this.songs(projectId), ...(switchedTo === null ? {} : { switchedTo }) } };
    } catch (error) {
      return fail(toErrorMessage(error));
    }
  };

  publish: SongPublishing['publish'] = async (request, progress, signal) => {
    try {
      const read = await this.host.song();
      if (!read.ok) return read;
      if (!(await this.host.signedIn())) return fail(WORDS.signIn, 'SIGNED_OUT');
      const title = [...request.title.trim()].slice(0, TITLE_LETTERS).join('') || 'Untitled song';
      const { bytes, seconds, changed } = await read.data.make(progress, signal);
      signal.throwIfAborted();
      if (bytes.length > MOST_SONG_BYTES) return fail(WORDS.tooLarge(bytes.length, seconds), 'TOO_LARGE');
      progress(95, 'Sending the song');
      const sent = await this.send(read.data.projectId, bytes, { ...request, title }, signal);
      return sent.ok && changed && !sent.userMessage ? { ...sent, userMessage: WORDS.aroundChanged } : sent;
    } catch (error) {
      if (signal.aborted) return fail('Publishing was cancelled.', 'CANCELLED');
      return fail(toErrorMessage(error));
    }
  };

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
    const read = await this.host.song();
    if (!read.ok) return read;
    try {
      const response = await this.host.request(`/v1/songs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (response.status === 401 || response.status === 403) return fail(WORDS.signIn, 'SIGNED_OUT');
      if (!response.ok && response.status !== 404) return fail(WORDS.notTakenDown);
      // Not found: it is gone already. The list is this account's own, so it is nobody else's song.
      const { projectId } = read.data;
      await this.keep(projectId, (await this.songs(projectId)).filter((song) => song.id !== id));
      return { ok: true, data: true };
    } catch {
      return fail(WORDS.notTakenDown, 'CONNECTION');
    }
  };

  private async songs(projectId: string): Promise<PublishedSong[]> {
    try {
      const kept: unknown = JSON.parse(await this.host.list.read(projectId) ?? '[]');
      return Array.isArray(kept) ? kept.filter(isSong) : [];
    } catch {
      return [];
    }
  }

  /** The song is on the site already: a host that cannot keep the list any more must not hide the link. */
  private async keep(projectId: string, songs: readonly PublishedSong[]): Promise<void> {
    try {
      await this.host.list.write(projectId, JSON.stringify(songs));
    } catch (error) {
      console.warn('[publish] the list of published songs could not be kept', error);
    }
  }

  private async send(projectId: string, bytes: Uint8Array<ArrayBuffer>, { title, listed }: SongPublishRequest, signal: AbortSignal): ReturnType<SongPublishing['publish']> {
    if (!this.host.online()) return fail(WORDS.offline, 'OFFLINE');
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
    const song: PublishedSong = { id, title, link: linkOf(body.pageUrl, id, this.host.origin()), publishedAt: new Date().toISOString(), listed };
    await this.keep(projectId, [song, ...(await this.songs(projectId)).filter((one) => one.id !== id)]);
    return { ok: true, data: { song, again }, ...(said ? {} : { userMessage: 'The song is published, but the site did not take its title or who may see it. Change them on the site.' }) };
  }

  private async change(id: string, values: { title: string; visibility: 'public' | 'unlisted' }): Promise<boolean> {
    try {
      return (await this.host.request(`/v1/songs/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) })).ok;
    } catch {
      return false;
    }
  }
}
