/**
 * The arrangement on the music site, from Desktop: the open project's song, rendered as the song file of an export is, and the
 * account's service. What was published is listed beside the projects, for each account: it is not in the project's file. The
 * rules are shared with Web (shared/sasplay/song-publisher.ts).
 */
import * as fs from 'fs';
import * as path from 'path';
import { net } from 'electron';
import { getConsistentUserDataPath } from '../../../shared/paths';
import { SongPublisher, type SongPublisherHost } from '../../../shared/sasplay/song-publisher';
import type { PublishedSong } from '../../../shared/types/song-publish.types';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { accountId, accountOrigin, accountRequest, accountSignedIn } from '../../services/account-request';
import { checkPlayerSong } from '../../services/arranger/player-song-export';
import { startAsyncJob } from '../../services/async-job-helper';
import { coreArrangementTarget } from '../../services/core-arrangement-transport';
import { getCurrentCoreProject } from '../../services/core-project-state';
import { generationSignal } from '../../services/generations';
import { trialOffline } from '../../services/trial-offline';
import { songCuts } from '../../../shared/sasplay/transition-book';
import { coreSongTransitions, coreTransitionSong, replaceFile } from './core-song-transitions';

const RATE = 48_000;
/** A large song on a slow line. */
const SEND_MS = 15 * 60_000;

async function listFile(projectId: string): Promise<string | null> {
  const account = await accountId();
  return account && path.join(getConsistentUserDataPath(), 'published-songs', encodeURIComponent(account), `${encodeURIComponent(projectId)}.json`);
}

export const coreSongPublishHost: SongPublisherHost = {
  signedIn: accountSignedIn,
  online: () => !trialOffline() && net.isOnline(),
  request: (address, init) => accountRequest(address, init, { what: 'publishing a song', answerMs: SEND_MS }),
  origin: accountOrigin,
  list: {
    read: async (projectId) => {
      const file = await listFile(projectId);
      return file && fs.promises.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    },
    write: async (projectId, text) => {
      const file = await listFile(projectId);
      if (file) await replaceFile(file, text);
    },
  },
  song: async () => {
    const target = coreArrangementTarget();
    if (!target.ok) return { ok: false, error: target.error };
    const t = target.target;
    const { coreSongTimeline, renderCoreSongFile } = await import('./core-transport-handlers');
    const read = await coreSongTimeline(t);
    if (!read.ok) return { ok: false, error: read.error };
    const timeline = read.data;
    const song = coreTransitionSong(t, timeline);
    const songSeconds = (song.sections[song.sections.length - 1]?.end ?? 0) / RATE;
    return { ok: true, data: {
      projectId: t.projectId, name: getCurrentCoreProject()?.name ?? 'Song',
      length: async () => {
        const { count, frames } = await coreSongTransitions.chosen(song);
        return { seconds: songSeconds + frames / RATE, transitions: count };
      },
      make: async (progress, signal) => {
        const { bridges, inSong, changed } = await coreSongTransitions.bridges(song);
        // Refuses what the player cannot carry before anything is rendered.
        checkPlayerSong(timeline, bridges);
        const bytes = await renderCoreSongFile(t, timeline, songCuts(song.sections, inSong), bridges, (message, percent) => progress(percent, message), signal);
        return { bytes, changed, seconds: songSeconds + inSong.reduce((sum, { frames, times }) => sum + frames * times, 0) / RATE };
      },
    } };
  },
};

/** One song at a time: Cancel means the one that is being made. */
class CoreSongPublisher extends SongPublisher {
  private running: AbortController | null = null;

  start = async (request: { title: string; listed: boolean }, progress: (percent: number, message: string) => void, outer?: AbortSignal | null): ReturnType<SongPublisher['publish']> => {
    if (this.running) return { ok: false, error: 'A song is being published already. Wait for it, or cancel it.', errorCode: 'BUSY' };
    const own = this.running = new AbortController();
    try {
      return await this.publish(request, progress, outer ? AbortSignal.any([own.signal, outer]) : own.signal);
    } finally {
      this.running = null;
    }
  };

  stop = (): void => this.running?.abort();
}
export const coreSongPublisher = new CoreSongPublisher(coreSongPublishHost);

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;
const refused = (action: string, error: string, message: string): OperationResult => ({ success: false, action, error, message });
const who = ({ listed }: PublishedSong): string => (listed ? 'Everybody can find it on the music site.' : 'Only people with the link can listen.');

const publish: Handler = async (params) => {
  const action = 'publish_song';
  const context = await coreSongPublisher.context();
  if (!context.ok) return refused(action, context.errorCode ?? 'song_unreadable', context.error);
  if (!context.data.signedIn) return refused(action, 'SIGNED_OUT', 'Sign in to publish a song.');
  const title = typeof params.title === 'string' && params.title.trim() ? params.title : context.data.title;
  const listed = params.everybody === true;
  return startAsyncJob<Record<string, unknown>>(
    { toolName: action, metadata: { title, everybody: listed }, etaSeconds: { min: 10, max: 60 + context.data.seconds }, blockingDownstream: [], resultLabel: 'published song' },
    async (report) => {
      const reply = await coreSongPublisher.start({ title, listed }, (percent, message) => report(Math.round(percent), message), generationSignal());
      if (!reply.ok) return { ok: false, error: reply.error };
      const { song, again } = reply.data;
      return { ok: true, data: { message: [`${again ? 'This song was published before. It keeps its link' : 'Published'}: ${song.link}. ${who(song)}`, ...(reply.userMessage ? [reply.userMessage] : [])].join(' '), song, again } };
    },
  );
};

const list: Handler = async () => {
  const action = 'list_published_songs';
  const context = await coreSongPublisher.context();
  if (!context.ok) return refused(action, context.errorCode ?? 'song_unreadable', context.error);
  const { songs, signedIn, seconds, transitions } = context.data;
  // One after the other: the site counts questions.
  const states: Record<string, unknown>[] = [];
  for (const song of songs) {
    const state = await coreSongPublisher.state(song.id);
    states.push({ ...song, ...(state.ok ? { state: state.data.state } : { state: null, problem: state.error }) });
  }
  return { success: true, action, message: songs.length ? `${songs.length === 1 ? 'One song was' : `${songs.length} songs were`} published from this project on this computer.` : 'No song was published from this project on this computer.', changes: { songs: states, signedIn, now: { seconds, transitions } } };
};

const takeDown: Handler = async (params) => {
  const action = 'take_down_song';
  const id = typeof params.id === 'string' ? params.id.trim() : '';
  if (!id) return refused(action, 'validation_failed', 'Pass id: the id of a published song, from list_published_songs.');
  const context = await coreSongPublisher.context();
  if (!context.ok) return refused(action, context.errorCode ?? 'song_unreadable', context.error);
  const song = context.data.songs.find((one) => one.id === id);
  if (!song) return refused(action, 'song_not_found', `No song ${id} was published from this project on this computer. See list_published_songs.`);
  const reply = await coreSongPublisher.takeDown(id);
  if (!reply.ok) return refused(action, reply.errorCode ?? 'not_taken_down', reply.error);
  return { success: true, action, message: `“${song.title}” is taken down. Its link does not work any more.`, changes: { removed: id } };
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_SONG_PUBLISH_TOOL_HANDLERS: Readonly<Record<string, Handler>> = { publish_song: publish, list_published_songs: list, take_down_song: takeDown };
