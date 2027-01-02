/**
 * The song on the music site: made by its host (Web's page or Desktop), sent here, asked after, taken down. Only who has the
 * link hears it, unless the musician lists it. What was published from a project is kept beside it by the host: the site
 * itself knows all songs of an account.
 */
import type { LeftOut } from '../left-out';
import type { ArrangementIpcReply } from '../types/arrangement-editor.types';
import { MOST_SONG_BYTES, MOST_SONG_SECONDS, type PublishedSong, type PublishedSongState, type SongPublishing, type SongPublishRequest } from '../types/song-publish.types';
import { toErrorMessage } from '../utils/error-message';

const TITLE_LETTERS = 200;
const SONG_ID = /^[0-9A-Za-z]{16}$/;
const CHECK_AGAIN_SECONDS = 15;
/** How long the site may take to answer about a song that it has. */
const ANSWER_MS = 5_000;

const MOST_MB = MOST_SONG_BYTES / 1024 ** 2;
const MOST_MINUTES = MOST_SONG_SECONDS / 60;
const formatMinutes = (seconds: number): string => `${Math.floor(Math.round(seconds) / 60)}:${String(Math.round(seconds) % 60).padStart(2, '0')}`;

const WORDS = {
  signIn: 'Sign in to publish a song.',
  offline: 'The music site cannot be reached, so nothing was published. Check your connection, then try again.',
  lost: 'The connection broke before the music site answered. Publish again: if the song had arrived, you get the same link.',
  tooLarge: (bytes: number, seconds: number) => `This song takes ${(bytes / 1024 ** 2).toFixed(1)} MB, and the music site takes ${MOST_MB} MB. Take away about ${Math.ceil(seconds * (1 - MOST_SONG_BYTES / bytes))} seconds, with fewer or shorter sections, or export it as a WAV file.`,
  tooLong: (seconds: number) => `This song is ${formatMinutes(seconds)} long, and the music site takes at most ${MOST_MINUTES} minutes. Use fewer or shorter sections, or export it as a WAV file.`,
  tooLargeThere: `This song is larger than the ${MOST_MB} MB the music site takes. Use fewer or shorter sections, or export it as a WAV file.`,
  tooLongThere: `This song is longer than the ${MOST_MINUTES} minutes the music site takes. Use fewer or shorter sections, or export it as a WAV file.`,
  daily: 'You have published as many songs as one day allows. Try again tomorrow.',
  songs: 'You have as many published songs as your account can hold. Take one down first.',
  storage: 'Your published songs fill the space of your account. Take one down first.',
  paused: 'Publishing is paused for a while. Songs that are published already still play. Try again later.',
  busy: 'The music site could not check the song just now, so it was not published. Try again in a minute.',
  refused: 'The music site did not accept the song, so it was not published. Please report this.',
  refusedFor: 'The music site did not accept the song, so it was not published.',
  title: 'The music site does not take this title. Choose another one.',
  titleSigns: 'The music site takes no title with “<” or “>”. Change the title, then publish again.',
  unclear: 'The music site gave an answer that Lab does not know. Look at your songs on the site before you publish again.',
  aroundChanged: 'The music around a transition has changed since it was made. Listen to it in the published song.',
  notAsked: 'The music site could not be asked about this song just now.',
  notTakenDown: 'The song was not taken down. Try again in a moment.',
  notToldDown: 'The music site did not answer, so it is not known whether the song was taken down. Check your connection, then try again.',
  notThere: 'The music site has no song of yours with this id.',
  notListed: 'It could not be added to the list of your published songs here. Keep its link.',
  stillListed: 'The song is taken down. It could not be taken from the list here just now.',
  glyphsNotMade: 'The Glyphs of the scenes could not be made, so the song keeps the ones it has.',
  glyphsNotTaken: 'The music site did not take the Glyphs, so the song keeps the ones it has. Try again in a moment.',
  glyphsNotTold: 'The music site did not answer, so it is not known whether the Glyphs were updated. Check your connection, then update them again.',
  otherProject: 'This song was not published from this project on this computer, so it does not get the Glyphs of this project.',
  notChanged: 'The song is published, but the site did not take its title or who may see it. Change them on the site.',
};

/** A side of a transition as the song file names it: `scene-3`, or the silence before and after the song. */
const sceneWord = (id: string): string => id.replace(/^scene-(?=\d+$)/, 'scene ');

/** The song was whole here and damaged on its way: sending it again helps. */
const DAMAGED = /^(ARCHIVE_TRUNCATED|(MEMBER|CHUNK|ARCHIVE)_HASH_MISMATCH|ASSET_SHA_MISMATCH)$/;

/** Why the site's check refused the song, for the musician, never with the site's code: that is in the log. Null when it says nothing that helps. `code` and `message` are the site's own. */
export function refusalReason(code: unknown, message: unknown): string | null {
  const name = typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,60}$/.test(code) ? code : '';
  const said = typeof message === 'string' ? message.replace(/[\p{C}\s]+/gu, ' ').trim().replace(/^[A-Z][A-Z0-9_]+: /, '') : '';
  if (/^(UNKNOWN_(REQUIRED_FEATURE|EDITS_VERSION|KIND)|UNSUPPORTED_(FORMAT_VERSION|PROTOCOL_VERSION|REQUIRED_EXTENSION))$/.test(name)) return 'Lab is newer than the music site, which does not know this kind of song file yet. Your song is not at fault. Try again later.';
  if (DAMAGED.test(name)) return 'It arrived damaged. Publish it again.';
  if (name === 'ARCHIVE_TOO_LARGE' || /^the song is \d+ bytes, more than|^archive exceeds /.test(said)) return WORDS.tooLargeThere;
  if (said === 'A published song needs at least three scenes.') return 'It needs at least three scenes. Add one to the arrangement, then publish again.';
  const join = /^(\S+)-to-(\S+): invalid frame count$/.exec(said);
  if (join) {
    const [from, to] = [sceneWord(join[1]), sceneWord(join[2])];
    const which = from === 'silence' ? `intro of ${to}` : to === 'silence' ? `outro of ${from}` : `transition from ${from} to ${to}`;
    return `The ${which} has a length that the music site does not take. Make it again with fewer bars, or take it out of the song.`;
  }
  if (!said) return null;
  const short = [...said].length > 200 ? `${[...said].slice(0, 199).join('')}…` : said.replace(/\.$/, '');
  return `Its reason: “${short}”.`;
}

/** What a refusal of the site means for the musician. */
export function refusalWords(status: number, error: unknown, code?: unknown, message?: unknown): string {
  if (status === 401 || status === 403) return WORDS.signIn;
  if (error === 'song_too_long') return WORDS.tooLongThere;
  if (status === 413 || error === 'song_too_large') return WORDS.tooLargeThere;
  if (error === 'publish_rate_limited') return WORDS.daily;
  if (error === 'song_limit_reached') return WORDS.songs;
  if (error === 'storage_limit_reached') return WORDS.storage;
  if (error === 'publish_unavailable') return WORDS.paused;
  if (error === 'invalid_song_metadata') return WORDS.title;
  if (status === 429 || status >= 500) return WORDS.busy;
  const why = error === 'song_refused' ? refusalReason(code, message) : null;
  // Only a reason in the site's own words is for us to look at.
  return why ? `${WORDS.refusedFor} ${why}${why.startsWith('Its reason') ? ' Please report this.' : ''}` : WORDS.refused;
}

/** The open project's song as it is now. */
export interface SongToPublish {
  projectId: string;
  /** The title to begin with. */
  name: string;
  /** What is not heard in the Arranger, and so not in the song. */
  leftOut?: LeftOut;
  /** How long it plays with its transitions, and how many ways have one. */
  length(): Promise<{ seconds: number; transitions: number }>;
  /** The player's file. `changed`: the music around a transition is not what it was made from. */
  make(progress: (percent: number, message: string) => void, signal: AbortSignal): Promise<{ bytes: Uint8Array<ArrayBuffer>; seconds: number; changed: boolean; sceneGlyphs?: readonly unknown[] }>;
  /** The Glyphs of the scenes that the song plays, as they are now. */
  glyphs(): Promise<readonly unknown[]>;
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
  /** The project's list of published songs, as text. Null: there is none. `putAside` keeps one that is damaged under another name. */
  list: { read(projectId: string): Promise<string | null>; write(projectId: string, text: string): Promise<void>; putAside(projectId: string): Promise<void> };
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

/** The songs in a list. Null: it is damaged. */
function songsIn(text: string): PublishedSong[] | null {
  try {
    const kept: unknown = JSON.parse(text);
    return Array.isArray(kept) ? kept.filter(isSong) : null;
  } catch {
    return null;
  }
}
const together = (...notes: (string | false | undefined)[]): { userMessage?: string } => {
  const said = notes.filter(Boolean).join(' ');
  return said ? { userMessage: said } : {};
};

/** What a server takes as one header. A longer one may be refused, and the song with it. */
const GLYPH_HEADER_LIMIT = 14_000;

/** The site takes no more at once. */
const MOST_GLYPHS = 32;

/** The Glyphs of the scenes as a header, from the first scene on: as many as fit, and how many are left out. */
export function glyphHeader(glyphs: readonly unknown[]): { text: string; left: number } {
  let text = '';
  let taken = 0;
  for (; taken < glyphs.length; taken++) {
    const more = encodeURIComponent(JSON.stringify(glyphs.slice(0, taken + 1)));
    if (more.length > GLYPH_HEADER_LIMIT) break;
    text = more;
  }
  return { text, left: glyphs.length - taken };
}

export class SongPublisher implements SongPublishing {
  /** The list is read, changed and written by one at a time: two songs at once would lose one. */
  private lastChange: Promise<unknown> = Promise.resolve();

  constructor(private readonly host: SongPublisherHost, private readonly answerMs = ANSWER_MS) {}

  context: SongPublishing['context'] = async () => {
    const read = await this.host.song();
    if (!read.ok) return read;
    const { projectId, name, leftOut } = read.data;
    try {
      const { seconds, transitions } = await read.data.length();
      const switchedTo = await this.host.switchedTo?.(projectId) ?? null;
      return { ok: true, data: { title: name, seconds, transitions, signedIn: await this.host.signedIn(), ...(await this.songs(projectId)), ...(switchedTo === null ? {} : { switchedTo }), ...(leftOut ? { leftOut } : {}) } };
    } catch (error) {
      return fail(toErrorMessage(error));
    }
  };

  publish: SongPublishing['publish'] = async (request, progress, signal) => {
    try {
      const read = await this.host.song();
      if (!read.ok) return read;
      // Before minutes of mixing, and once more before it is sent.
      if (!this.host.online()) return fail(WORDS.offline, 'OFFLINE');
      if (!(await this.host.signedIn())) return fail(WORDS.signIn, 'SIGNED_OUT');
      const short = (title: string): string => [...title.replace(/\p{Cc}+/gu, ' ').trim()].slice(0, TITLE_LETTERS).join('') || 'Untitled song';
      const title = request.title === undefined ? undefined : short(request.title);
      if (/[<>]/.test(title ?? short(read.data.name))) return fail(WORDS.titleSigns, 'invalid_song_metadata');
      const { seconds: plannedSeconds } = await read.data.length();
      if (plannedSeconds > MOST_SONG_SECONDS) return fail(WORDS.tooLong(plannedSeconds), 'TOO_LONG');
      const { bytes, seconds, changed, sceneGlyphs } = await read.data.make(progress, signal);
      signal.throwIfAborted();
      if (seconds > MOST_SONG_SECONDS) return fail(WORDS.tooLong(seconds), 'TOO_LONG');
      if (bytes.length > MOST_SONG_BYTES) return fail(WORDS.tooLarge(bytes.length, seconds), 'TOO_LARGE');
      progress(95, 'Sending the song');
      const sent = await this.send(read.data.projectId, bytes, { title, listed: request.listed }, short(read.data.name), signal, sceneGlyphs);
      return sent.ok ? { ...sent, ...together(sent.userMessage, changed && WORDS.aroundChanged) } : sent;
    } catch (error) {
      if (signal.aborted) return fail('Publishing was cancelled.', 'CANCELLED');
      return fail(toErrorMessage(error));
    }
  };

  state: SongPublishing['state'] = async (id) => {
    try {
      const response = await this.ask(id, 'GET');
      const { error, code, message } = await bodyOf(response);
      const states: Record<number, PublishedSongState | undefined> = { 200: 'live', 404: 'gone', 422: 'refused' };
      const state = response.status === 503 && error === 'song_checking' ? 'checking' : states[response.status];
      const asked = Number(response.headers.get('Retry-After'));
      const why = state === 'refused' && error === 'song_refused' ? refusalReason(code, message) : null;
      if (state === 'refused') console.warn('[publish] the site does not play', id, error, code, message);
      if (!state) return response.status === 401 || response.status === 403 ? fail(WORDS.signIn, 'SIGNED_OUT') : fail(WORDS.notAsked);
      return { ok: true, data: { state, retryAfter: asked > 0 ? Math.min(asked, 3600) : CHECK_AGAIN_SECONDS, ...(why ? { why } : {}) } };
    } catch {
      return fail(WORDS.notAsked, 'CONNECTION');
    }
  };

  takeDown: SongPublishing['takeDown'] = async (id) => {
    const read = await this.host.song();
    if (!read.ok) return read;
    try {
      const response = await this.ask(id, 'DELETE');
      if (response.status === 401 || response.status === 403) return fail(WORDS.signIn, 'SIGNED_OUT');
      if (!response.ok && response.status !== 404) return fail(WORDS.notTakenDown);
      const { projectId } = read.data;
      // Not found: a song of the list, which is this account's own, is gone already. Any other id may be a wrong one.
      if (response.status === 404 && !(await this.songs(projectId)).songs.some((song) => song.id === id)) return fail(WORDS.notThere, 'song_not_found');
      const listed = await this.relist(projectId, (songs) => songs.filter((song) => song.id !== id));
      return { ok: true, data: true, ...together(!listed && WORDS.stillListed) };
    } catch {
      return fail(WORDS.notToldDown, 'CONNECTION');
    }
  };

  updateGlyphs: SongPublishing['updateGlyphs'] = async (id, reset = false) => {
    const read = await this.host.song();
    if (!read.ok) return read;
    if (!(await this.host.signedIn())) return fail(WORDS.signIn, 'SIGNED_OUT');
    const { songs, songsUnread } = await this.songs(read.data.projectId);
    if (!reset && !songsUnread && !songs.some((song) => song.id === id)) return fail(WORDS.otherProject, 'song_not_found');
    let sceneGlyphs: readonly unknown[] | null = null;
    if (!reset) {
      const made = await read.data.glyphs().catch((error: unknown) => {
        console.warn('[publish] the Glyphs could not be made', error);
        return [];
      });
      if (!made.length) return fail(WORDS.glyphsNotMade, 'NO_GLYPHS');
      sceneGlyphs = made.slice(0, MOST_GLYPHS);
    }
    try {
      const response = await this.ask(id, 'PATCH', { sceneGlyphs });
      if (response.status === 401) return fail(WORDS.signIn, 'SIGNED_OUT');
      // Another account's song is answered with 403.
      if (response.status === 403 || response.status === 404) return fail(WORDS.notThere, 'song_not_found');
      const { scenes } = await bodyOf(response);
      // A site that does not know Glyphs takes the request and changes nothing: the song it answers with tells.
      const shown = Array.isArray(scenes) && scenes.some((scene: { glyph?: unknown } | null) => scene?.glyph);
      if (!response.ok || (!reset && !shown)) return fail(WORDS.glyphsNotTaken, 'NOT_TAKEN');
      return { ok: true, data: { scenes: sceneGlyphs?.length ?? 0 } };
    } catch {
      return fail(WORDS.glyphsNotTold, 'CONNECTION');
    }
  };

  /** About one song. On a dead line it fails after a few seconds, whatever the host waits for: also the sign-in is asked for there. */
  private ask(id: string, method: 'GET' | 'DELETE' | 'PATCH', values?: object): Promise<Response> {
    const signal = AbortSignal.timeout(this.answerMs);
    const late = new Promise<never>((_, no) => { signal.addEventListener('abort', () => no(signal.reason as Error), { once: true }); });
    return Promise.race([this.host.request(`/v1/songs/${encodeURIComponent(id)}`, { method, signal, ...(values && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) }) }), late]);
  }

  private async songs(projectId: string): Promise<{ songs: PublishedSong[]; songsUnread?: true }> {
    try {
      const text = await this.host.list.read(projectId);
      const songs = text === null ? [] : songsIn(text);
      return songs ? { songs } : { songs: [], songsUnread: true };
    } catch (error) {
      console.warn('[publish] the list of published songs could not be read', error);
      return { songs: [], songsUnread: true };
    }
  }

  /** Changes the list, or leaves it as it is: one that cannot be read is not written, for its links would be gone. */
  private async relist(projectId: string, change: (songs: PublishedSong[]) => PublishedSong[]): Promise<boolean> {
    const mine = this.lastChange.then(async () => {
      const text = await this.host.list.read(projectId);
      const songs = text === null ? [] : songsIn(text);
      if (!songs) await this.host.list.putAside(projectId);
      await this.host.list.write(projectId, JSON.stringify(change(songs ?? [])));
      return true;
    }).catch((error: unknown) => {
      console.warn('[publish] the list of published songs could not be kept', error);
      return false;
    });
    this.lastChange = mine;
    return mine;
  }

  private async send(projectId: string, bytes: Uint8Array<ArrayBuffer>, wish: SongPublishRequest, name: string, signal: AbortSignal, sceneGlyphs?: readonly unknown[]): ReturnType<SongPublishing['publish']> {
    if (!this.host.online()) return fail(WORDS.offline, 'OFFLINE');
    // A header holds western letters only. Any other title is written right after.
    const title = wish.title ?? name;
    const plainTitle = /^[\x20-\x7e]*$/.test(title);
    const { text: glyphText, left } = glyphHeader(Array.isArray(sceneGlyphs) ? sceneGlyphs : []);
    if (left > 0) console.warn(`[publish] the Glyphs of the last ${left} scenes do not fit, so the song goes without them`);
    let response: Response;
    try {
      response = await this.host.request('/v1/songs', {
        method: 'POST', signal, body: bytes,
        headers: {
          'Content-Type': 'application/vnd.sasplay',
          'X-Song-Visibility': wish.listed && plainTitle ? 'public' : 'unlisted',
          ...(plainTitle ? { 'X-Song-Title': title } : {}),
          ...(glyphText ? { 'X-Song-Glyphs': glyphText } : {}),
        },
      });
    } catch (error) {
      if (signal.aborted) throw error;
      return fail(WORDS.lost, 'CONNECTION');
    }
    const body = await bodyOf(response);
    if (response.status !== 200 && response.status !== 201) {
      console.warn('[publish] refused', response.status, body.error, body.code, body.message);
      return fail(refusalWords(response.status, body.error, body.code, body.message), body.error === 'song_refused' && DAMAGED.test(String(body.code)) ? 'DAMAGED' : typeof body.error === 'string' ? body.error : undefined);
    }
    const { id } = body;
    if (typeof id !== 'string' || !SONG_ID.test(id)) return fail(WORDS.unclear);
    const again = response.status === 200;
    const visibility = (listed: boolean): 'public' | 'unlisted' => (listed ? 'public' : 'unlisted');
    let song: PublishedSong = { id, title, link: linkOf(body.pageUrl, id, this.host.origin()), publishedAt: new Date().toISOString(), listed: wish.listed ?? false };
    let taken = true;
    if (again) {
      // The site keeps what it has, so only what was asked for is said again, and the rest is not touched.
      const values = { ...(wish.title === undefined ? {} : { title }), ...(wish.listed === undefined ? {} : { visibility: visibility(wish.listed) }) };
      taken = !Object.keys(values).length || await this.change(id, values);
      const known = (await this.songs(projectId)).songs.find((one) => one.id === id);
      song = { ...song, title: (taken ? wish.title : undefined) ?? known?.title ?? title, listed: (taken ? wish.listed : undefined) ?? known?.listed ?? null };
    } else if (!plainTitle) {
      taken = await this.change(id, { title, visibility: visibility(song.listed === true) });
      if (!taken) song.listed = false;
    }
    const listed = await this.relist(projectId, (songs) => [song, ...songs.filter((one) => one.id !== id)]);
    return { ok: true, data: { song, again }, ...together(!taken && WORDS.notChanged, !listed && WORDS.notListed) };
  }

  private async change(id: string, values: { title?: string; visibility?: 'public' | 'unlisted' }): Promise<boolean> {
    try {
      return (await this.host.request(`/v1/songs/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(values) })).ok;
    } catch {
      return false;
    }
  }
}
