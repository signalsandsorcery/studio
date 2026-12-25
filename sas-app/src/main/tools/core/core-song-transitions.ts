/**
 * The transitions between the scenes on Desktop: the open project's song, the account's service, and the folder where the made
 * ones are kept. They are not in the project's file: another computer does not have them. The rules are shared with Web
 * (shared/sasplay/transition-book.ts).
 */
import * as fs from 'fs';
import * as path from 'path';
import { silentTracks } from '@signalsandsorcery/arranger-contract';
import { getConsistentUserDataPath } from '../../../shared/paths';
import { retryOnBusy } from '../../../shared/retry-fs';
import { hasDrums, singingOf, type TransitionScene } from '../../../shared/sasplay/scene-pairs';
import { TransitionBook, TransitionHeld, type TransitionHost, type TransitionSong, type TransitionStore } from '../../../shared/sasplay/transition-book';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { GATEWAY_URL } from '../../../shared/types/gateway-client.types';
import type { StempackTimelineInput } from '../../services/arranger/stempack-export';
import { piecesOf } from '../../services/arranger/player-song-export';
import { startAsyncJob } from '../../services/async-job-helper';
import { coreArrangementTarget, type CoreArrangementTarget } from '../../services/core-arrangement-transport';
import { coreSceneCatalog, readCoreArrangement } from '../../services/core-arrangement-doc';
import { coreScenes } from '../../services/core-document';
import { coreMusicalContextFor } from '../../services/core-musical-context';
import { generationSignal } from '../../services/generations';
import { assertOnline } from '../../services/trial-offline';
import { madeAnswer, runTransitionCall, transitionWishes, TRANSITION_TOOLS } from '../lib/song-transition-calls';

/** The service takes up to half a minute for one. */
const ANSWER_MS = 180_000;

/** What the open song is, for its transitions. */
export function coreTransitionSong(t: CoreArrangementTarget, timeline: StempackTimelineInput, silent: ReadonlySet<string> = new Set()): Omit<TransitionSong, 'sound'> {
  const { pieces } = piecesOf(timeline, new Map());
  const played = timeline.sections.filter(({ lengthBars }) => lengthBars > 0);
  const { scenes, tracks } = coreSceneCatalog(t.doc.project);
  return {
    projectId: t.projectId, bpm: timeline.bpm,
    sections: pieces.map(({ start, end, bar }, index) => ({ sceneId: played[index].sceneId ?? '', meter: `${played[index].meter.num}/${played[index].meter.den}`, start, end, bar })),
    scenes: coreScenes(t.doc.project).map(({ scene }): TransitionScene => {
      const own = tracks.filter(({ homeSceneId }) => String(homeSceneId) === scene.id);
      const context = coreMusicalContextFor(scene.id);
      const bar = (scene.meter.num * 4) / scene.meter.den;
      const chords = context?.chordProgression ?? [];
      return {
        id: scene.id, name: scenes.find(({ id }) => String(id) === scene.id)?.name ?? scene.name, layers: own.length, drums: hasDrums(own),
        key: `${context?.key ?? 'C'} ${context?.mode ?? 'major'}`,
        chords: chords.length ? Array.from({ length: scene.lengthBars }, (_, index) => chords.find(({ startQn, endQn }) => startQn <= index * bar && index * bar < endQn)?.symbol ?? '') : [],
        content: JSON.stringify(scene),
        ...singingOf(own.filter(({ id }) => !silent.has(id)).map((track) => ({ ...track, file: !!scene.tracks.find(({ id }) => id === String(track.id))?.audioClips.length }))),
      };
    }),
  };
}

const folder = (): string => path.join(getConsistentUserDataPath(), 'song-transitions');
const listFile = (projectId: string): string => path.join(folder(), `${encodeURIComponent(projectId)}.json`);
const soundFile = (name: string): string => path.join(folder(), `${path.basename(name)}.wav`);
/** Whole or not at all: an app that ends meanwhile leaves the old one. A program that holds the old one for a moment is waited for. */
async function replaceFile(file: string, content: string | Uint8Array): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const fresh = `${file}.new`;
  await fs.promises.writeFile(fresh, content);
  await retryOnBusy(() => fs.promises.rename(fresh, file));
}
const store: TransitionStore = {
  index: (projectId) => fs.promises.readFile(listFile(projectId), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  }),
  keepIndex: (projectId, text) => replaceFile(listFile(projectId), text),
  write: async (name, bytes) => { await replaceFile(soundFile(name), bytes); return 'file'; },
  read: async (name) => {
    const bytes = await retryOnBusy(() => fs.promises.readFile(soundFile(name))).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw Error('This transition is not on this computer any more. Make another one.');
      console.warn('[transitions] a sound cannot be read', error);
      throw new TransitionHeld();
    });
    return new Uint8Array(bytes);
  },
  remove: (name) => retryOnBusy(() => fs.promises.rm(soundFile(name), { force: true })),
};

export const coreTransitionHost: TransitionHost = {
  store,
  // As getValidAuthToken: the sign-in may also come with the environment.
  signedIn: async () => !!process.env.CLERK_AUTH_TOKEN || (await import('../../auth/token-storage')).hasToken(),
  request: async (address, init) => {
    assertOnline('gateway transitions');
    const token = await (await import('../../auth/clerk-oauth')).getValidAuthToken();
    if (!token) return new Response('{}', { status: 401 });
    return fetch(`${process.env.SAS_GATEWAY_URL || GATEWAY_URL}${address}`, {
      ...init, headers: { ...init.headers as Record<string, string>, Authorization: `Bearer ${token}` },
      signal: AbortSignal.any([...(init.signal ? [init.signal] : []), AbortSignal.timeout(ANSWER_MS)]),
    });
  },
  song: async () => {
    const target = coreArrangementTarget();
    if (!target.ok) return { ok: false, error: target.error };
    const { coreSongTimeline, renderCoreSongSound } = await import('./core-transport-handlers');
    const t = target.target;
    const timeline = await coreSongTimeline(t);
    if (!timeline.ok) return { ok: false, error: timeline.error };
    const read = await readCoreArrangement();
    // Silent in the Arranger: not in the song.
    const silent = new Set<string>(read.ok ? silentTracks(read.data.doc, read.data.catalog) : []);
    return { ok: true, data: { ...coreTransitionSong(t, timeline.data, silent), sound: (cuts, say, signal, unsung, around) => renderCoreSongSound(t, timeline.data, [...cuts], say, signal, unsung, around) } };
  },
};
export const coreSongTransitions = new TransitionBook(coreTransitionHost);

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** Making takes minutes: it is a job, and cancel_job stops it. */
const generate: Handler = async (params) => {
  const action = 'generate_transition_options';
  const wanted = await transitionWishes(coreSongTransitions, params);
  if (!('wishes' in wanted)) return wanted;
  const { wishes } = wanted;
  return startAsyncJob<Record<string, unknown>>(
    { toolName: action, metadata: { count: wishes.length }, etaSeconds: { min: 20 * wishes.length, max: 60 + 60 * wishes.length }, blockingDownstream: [], resultLabel: wishes.length === 1 ? 'transition' : `${wishes.length} transitions` },
    async (report) => {
      const signal = generationSignal();
      const stop = (): void => void coreSongTransitions.stop();
      signal?.addEventListener('abort', stop);
      const quiet = coreSongTransitions.onProgress(({ done, of, message }) => report(Math.round((100 * done) / of), of > 1 ? `${done + 1} of ${of}: ${message}` : message));
      try {
        const answer = madeAnswer(await coreSongTransitions.make(wishes));
        return answer.success ? { ok: true, data: { message: answer.message, ...answer.changes } } : { ok: false, error: answer.message ?? 'No transition was made.' };
      } finally {
        quiet();
        signal?.removeEventListener('abort', stop);
      }
    },
  );
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_SONG_TRANSITION_TOOL_HANDLERS: Readonly<Record<string, Handler>> = Object.fromEntries(
  TRANSITION_TOOLS.map(({ name }) => [name, name === 'generate_transition_options' ? generate : (params: Record<string, unknown>) => runTransitionCall(coreSongTransitions, name, params)]),
);
