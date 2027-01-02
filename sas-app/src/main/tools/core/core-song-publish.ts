/**
 * The arrangement on the music site, from Desktop: the open project's song, rendered as the song file of an export is, and the
 * account's service. What was published is listed beside the projects, for each account: it is not in the project's file. The
 * rules are shared with Web (shared/sasplay/song-publisher.ts).
 */
import { leftOut, leftOutWords } from '../../../shared/left-out';
import * as fs from 'fs';
import * as path from 'path';
import { net } from 'electron';
import { getConsistentUserDataPath } from '../../../shared/paths';
import { retryOnBusy } from '../../../shared/retry-fs';
import { SongPublisher, type SongPublisherHost } from '../../../shared/sasplay/song-publisher';
import type { PublishedSong, SongPublishRequest } from '../../../shared/types/song-publish.types';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { accountId, accountName, accountOrigin, accountRequest, accountSignedIn } from '../../services/account-request';
import { checkPlayerSong } from '../../services/arranger/player-song-export';
import { startAsyncJob } from '../../services/async-job-helper';
import { coreArrangementTarget } from '../../services/core-arrangement-transport';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { publishedCoreSceneGlyphs } from '../../services/core-scene-glyphs';
import { generationSignal } from '../../services/generations';
import { replaceFile } from '../../services/song-transition-files';
import { trialOffline } from '../../services/trial-offline';
import { songCuts } from '../../../shared/sasplay/transition-book';
import { coreSongTransitions, coreTransitionSong } from './core-song-transitions';

const RATE = 48_000;
/** A large song on a slow line. */
const SEND_MS = 15 * 60_000;
/** How long a cancelled song may take to put its work away before the next one begins all the same. */
const PUT_AWAY_MS = 10_000;
/** The site counts questions, and a long list should not take long. */
const ASKED_AT_ONCE = 4;

const lists = (): string => path.join(getConsistentUserDataPath(), 'published-songs');
const listName = (projectId: string): string => `${encodeURIComponent(projectId)}.json`;
async function listFile(projectId: string): Promise<string | null> {
  const account = await accountId();
  return account && path.join(lists(), encodeURIComponent(account), listName(projectId));
}

/** Another account of this computer has songs of this project on the site. */
async function othersPublished(projectId: string, own: string): Promise<boolean> {
  for (const account of await fs.promises.readdir(lists()).catch(() => [])) {
    if (account === encodeURIComponent(own)) continue;
    const text = await fs.promises.readFile(path.join(lists(), account, listName(projectId)), 'utf8').catch(() => '');
    if (text.includes('"id"')) return true;
  }
  return false;
}

export const coreSongPublishHost: SongPublisherHost = {
  signedIn: accountSignedIn,
  online: () => !trialOffline() && net.isOnline(),
  request: (address, init) => accountRequest(address, init, { what: 'publishing a song', answerMs: SEND_MS }),
  origin: accountOrigin,
  switchedTo: async (projectId) => {
    const own = await accountId();
    return own && await othersPublished(projectId, own) ? accountName() : null;
  },
  list: {
    read: async (projectId) => {
      const file = await listFile(projectId);
      return file && retryOnBusy(() => fs.promises.readFile(file, 'utf8')).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    },
    write: async (projectId, text) => {
      const file = await listFile(projectId);
      if (file) await replaceFile(file, text);
    },
    putAside: async (projectId) => {
      const file = await listFile(projectId);
      if (file) await retryOnBusy(() => fs.promises.rename(file, `${file}.damaged-${Date.now()}`));
    },
  },
  song: async () => {
    const target = coreArrangementTarget();
    if (!target.ok) return { ok: false, error: target.error };
    const t = target.target;
    const { coreMinstrelSongTimeline, renderCoreSongFile } = await import('./core-transport-handlers');
    const read = await coreMinstrelSongTimeline(t);
    if (!read.ok) return { ok: false, error: read.error };
    const { timeline, fullSceneMode, balanceScenes, sceneGains } = read.data;
    const { mutedInCompose, readCoreArrangement } = await import('../../services/core-arrangement-doc');
    const arrRead = await readCoreArrangement();
    const silent = new Set<string>(
      arrRead.ok ? (await import('@signalsandsorcery/arranger-contract')).silentTracks(arrRead.data.doc, arrRead.data.catalog) : [],
    );
    const song = coreTransitionSong(t, timeline, silent);
    const songSeconds = (song.sections[song.sections.length - 1]?.end ?? 0) / RATE;
    const glyphs = (): ReturnType<typeof publishedCoreSceneGlyphs> => publishedCoreSceneGlyphs(t.doc, timeline.sections);
    return { ok: true, data: {
      // The id in the package: its folder may be moved. Copies outside the app share the list, which harms nobody.
      projectId: t.place?.uuid ?? t.projectId, name: getCurrentCoreProject()?.name ?? 'Song',
      ...(arrRead.ok ? { leftOut: leftOut(arrRead.data.doc, arrRead.data.catalog, mutedInCompose(t.doc.project), true) } : {}),
      length: async () => {
        const { count, frames } = await coreSongTransitions.chosen(song);
        return { seconds: songSeconds + frames / RATE, transitions: count };
      },
      glyphs,
      make: async (progress, signal) => {
        const { bridges, inSong, changed } = await coreSongTransitions.bridges(song);
        // Refuses what the player cannot carry before anything is rendered.
        checkPlayerSong(timeline, bridges);
        // The scenes as they are now. A song without its Glyphs is still a song.
        const sceneGlyphs = await glyphs().catch((error: unknown) => {
          console.warn('[publish] the scene Glyphs could not be made', error);
          return undefined;
        });
        const bytes = await renderCoreSongFile(
          t,
          timeline,
          songCuts(song.sections, inSong),
          bridges,
          (message, percent) => progress(percent, message),
          signal,
          { fullSceneMode, balanceScenes, silentTrackIds: silent, sceneGains },
        );
        return { bytes, changed, sceneGlyphs, seconds: songSeconds + inSong.reduce((sum, { frames, times }) => sum + frames * times, 0) / RATE };
      },
    } };
  },
};

/**
 * One song at a time. Cancel, a job that is stopped and a window that is gone all end it, and make room for the next one at
 * once: that one only waits until the engine is free.
 */
class CoreSongPublisher extends SongPublisher {
  private running: { stop: AbortController; signal: AbortSignal; over: Promise<void> } | null = null;

  start = async (request: SongPublishRequest, progress: (percent: number, message: string) => void, outer?: AbortSignal | null): ReturnType<SongPublisher['publish']> => {
    const before = this.running;
    if (before && !before.signal.aborted) return { ok: false, error: 'A song is being published already. Wait for it, or cancel it.', errorCode: 'BUSY' };
    const stop = new AbortController();
    const signal = outer ? AbortSignal.any([stop.signal, outer]) : stop.signal;
    let end!: () => void;
    const own = this.running = { stop, signal, over: new Promise<void>((resolve) => { end = resolve; }) };
    let wait: ReturnType<typeof setTimeout> | undefined;
    try {
      if (before) await Promise.race([before.over, new Promise<void>((resolve) => { wait = setTimeout(resolve, PUT_AWAY_MS); })]);
      return await this.publish(request, progress, signal);
    } finally {
      clearTimeout(wait);
      end();
      if (this.running === own) this.running = null;
    }
  };

  stop = (): void => this.running?.stop.abort();
}
export const coreSongPublisher = new CoreSongPublisher(coreSongPublishHost);

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;
const refused = (action: string, error: string, message: string): OperationResult => ({ success: false, action, error, message });
const who = ({ listed }: PublishedSong): string => (listed === null ? 'Who can hear it was not changed, and is not known here: look on the music site.' : listed ? 'Everybody can find it on the music site.' : 'Only people with the link can listen.');

const publish: Handler = async (params) => {
  const action = 'publish_song';
  const context = await coreSongPublisher.context();
  if (!context.ok) return refused(action, context.errorCode ?? 'song_unreadable', context.error);
  if (!context.data.signedIn) return refused(action, 'SIGNED_OUT', 'Sign in to publish a song.');
  const title = typeof params.title === 'string' && params.title.trim() ? params.title : undefined;
  const listed = typeof params.everybody === 'boolean' ? params.everybody : undefined;
  return startAsyncJob<Record<string, unknown>>(
    { toolName: action, metadata: { title: title ?? context.data.title, ...(listed === undefined ? {} : { everybody: listed }) }, etaSeconds: { min: 10, max: 60 + context.data.seconds }, blockingDownstream: [], resultLabel: 'published song' },
    async (report) => {
      const reply = await coreSongPublisher.start({ title, listed }, (percent, message) => report(Math.round(percent), message), generationSignal());
      if (!reply.ok) return { ok: false, error: reply.error };
      const { song, again } = reply.data;
      return { ok: true, data: { message: [`${again ? 'This song was published before. It keeps its link' : 'Published'}: ${song.link}. ${who(song)}`, ...(reply.userMessage ? [reply.userMessage] : []), ...Object.values(leftOutWords(context.data.leftOut ?? {})).filter(Boolean)].join(' '), changes: { song, again } } };
    },
  );
};

const list: Handler = async () => {
  const action = 'list_published_songs';
  const context = await coreSongPublisher.context();
  if (!context.ok) return refused(action, context.errorCode ?? 'song_unreadable', context.error);
  if (context.data.songsUnread) return refused(action, 'list_unreadable', 'The list of the songs that were published from this project cannot be read just now. The songs are still on the music site.');
  const { songs, signedIn, seconds, transitions } = context.data;
  const states: Record<string, unknown>[] = [];
  // So many in a row without an answer: the line is dead, and nobody waits for the rest.
  let silent = 0;
  const ask = async ([at, song]: [number, PublishedSong]): Promise<void> => {
    const state = silent < ASKED_AT_ONCE ? await coreSongPublisher.state(song.id) : { ok: false as const, error: 'The music site does not answer, so it was not asked about this song.', errorCode: 'CONNECTION' };
    silent = !state.ok && state.errorCode === 'CONNECTION' ? silent + 1 : 0;
    states[at] = { ...song, ...(state.ok ? { state: state.data.state, ...(state.data.why ? { why: state.data.why } : {}) } : { state: null, problem: state.error }) };
  };
  const left = [...songs.entries()];
  // The first ones alone: when none of them is answered, no other question has begun.
  await Promise.all(left.splice(0, ASKED_AT_ONCE).map(ask));
  await Promise.all(Array.from({ length: ASKED_AT_ONCE }, async () => {
    for (let next = left.shift(); next; next = left.shift()) await ask(next);
  }));
  const unasked = states.filter(({ state }) => state === null).length;
  const dead = unasked > 0 && silent >= Math.min(ASKED_AT_ONCE, songs.length);
  const count = songs.length ? `${songs.length === 1 ? 'One song was' : `${songs.length} songs were`} published from this project on this computer.` : 'No song was published from this project on this computer.';
  return { success: true, action, message: dead ? `${count} The music site does not answer, so it is not known whether ${songs.length === 1 ? 'it plays' : 'all of them play'}. Check your connection, then list them again.` : unasked ? `${count} The music site could not be asked about ${unasked === songs.length ? (unasked === 1 ? 'it' : 'them') : `${unasked} of them`} just now.` : count, changes: { songs: states, signedIn, now: { seconds, transitions } } };
};

const takeDown: Handler = async (params) => {
  const action = 'take_down_song';
  const id = typeof params.id === 'string' ? params.id.trim() : '';
  if (!id) return refused(action, 'validation_failed', 'Pass id: the id of a published song, from list_published_songs.');
  const context = await coreSongPublisher.context();
  if (!context.ok) return refused(action, context.errorCode ?? 'song_unreadable', context.error);
  const song = context.data.songs.find((one) => one.id === id);
  // Without the list the site decides: it lets an account take down its own songs only.
  if (!song && !context.data.songsUnread) return refused(action, 'song_not_found', `No song ${id} was published from this project on this computer. See list_published_songs.`);
  const reply = await coreSongPublisher.takeDown(id);
  if (!reply.ok) return refused(action, reply.errorCode ?? 'not_taken_down', reply.error);
  return { success: true, action, message: [`${song ? `“${song.title}”` : 'The song'} is taken down. Its link does not work any more.`, ...(reply.userMessage ? [reply.userMessage] : [])].join(' '), changes: { removed: id } };
};

const updateGlyphs: Handler = async (params) => {
  const action = 'update_song_glyphs';
  const id = typeof params.id === 'string' ? params.id.trim() : '';
  if (!id) return refused(action, 'validation_failed', 'Pass id: the id of a published song, from list_published_songs.');
  const reset = params.reset === true;
  const reply = await coreSongPublisher.updateGlyphs(id, reset);
  if (!reply.ok) return refused(action, reply.errorCode ?? 'not_updated', reply.error);
  const { scenes } = reply.data;
  const shown = reset ? 'The music site shows its own Glyphs for the song again.' : `The song shows the Glyphs of ${scenes === 1 ? 'its scene' : `its ${scenes} scenes`} as they are in the project now.`;
  return { success: true, action, message: `${shown} Its sound and its link stay as they are.`, changes: { id, scenes, reset } };
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_SONG_PUBLISH_TOOL_HANDLERS: Readonly<Record<string, Handler>> = { publish_song: publish, list_published_songs: list, take_down_song: takeDown, update_song_glyphs: updateGlyphs };
