/**
 * The transitions between the scenes on Desktop: the open project's song, the account's service, and the folder where the made
 * ones are kept. They are not in the project's file: another computer does not have them. The rules are shared with Web
 * (shared/sasplay/transition-book.ts).
 */
import { silentTracks } from '@signalsandsorcery/arranger-contract';
import { hasDrums, singingOf, type TransitionScene } from '../../../shared/sasplay/scene-pairs';
import { TransitionBook, type TransitionHost, type TransitionSong } from '../../../shared/sasplay/transition-book';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { StempackTimelineInput } from '../../services/arranger/stempack-export';
import { piecesOf } from '../../services/arranger/player-song-export';
import { accountRequest, accountSignedIn } from '../../services/account-request';
import { startAsyncJob } from '../../services/async-job-helper';
import { coreArrangementTarget, type CoreArrangementTarget } from '../../services/core-arrangement-transport';
import { coreSceneCatalog, readCoreArrangement } from '../../services/core-arrangement-doc';
import { coreScenes } from '../../services/core-document';
import { coreMusicalContextFor } from '../../services/core-musical-context';
import { generationSignal } from '../../services/generations';
import { placeKey, songTransitionFiles } from '../../services/song-transition-files';
import { madeAnswer, runTransitionCall, transitionWishes, TRANSITION_TOOLS } from '../lib/song-transition-calls';

/** The service takes up to half a minute for one. */
const ANSWER_MS = 180_000;

/** What the open song is, for its transitions. */
export function coreTransitionSong(t: CoreArrangementTarget, timeline: StempackTimelineInput, silent: ReadonlySet<string> = new Set()): Omit<TransitionSong, 'sound'> {
  const { pieces } = piecesOf(timeline, new Map());
  const played = timeline.sections.filter(({ lengthBars }) => lengthBars > 0);
  const { scenes, tracks } = coreSceneCatalog(t.doc.project);
  return {
    projectId: t.projectId, place: placeKey(t.place ?? { uuid: t.projectId, folder: '' }), bpm: timeline.bpm,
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

export const coreTransitionHost: TransitionHost = {
  store: songTransitionFiles,
  signedIn: accountSignedIn,
  request: (address, init) => accountRequest(address, init, { what: 'gateway transitions', answerMs: ANSWER_MS }),
  song: async () => {
    const target = coreArrangementTarget();
    if (!target.ok) return { ok: false, error: target.error };
    const { coreMinstrelSongTimeline, renderCoreSongSound } = await import('./core-transport-handlers');
    const t = target.target;
    const plan = await coreMinstrelSongTimeline(t);
    if (!plan.ok) return { ok: false, error: plan.error };
    const { timeline, fullSceneMode, balanceScenes, sceneGains } = plan.data;
    const read = await readCoreArrangement();
    // Silent in the Arranger: not in the song.
    const silent = new Set<string>(read.ok ? silentTracks(read.data.doc, read.data.catalog) : []);
    const state = JSON.stringify([t.doc.project, timeline, fullSceneMode, balanceScenes, [...silent]]);
    return {
      ok: true,
      data: {
        ...coreTransitionSong(t, timeline, silent),
        state,
        sound: (cuts, say, signal, unsung, around) =>
          renderCoreSongSound(t, timeline, [...cuts], say, signal, unsung, around, {
            fullSceneMode,
            balanceScenes,
            silentTrackIds: silent,
            sceneGains,
          }),
      },
    };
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
  const ways = new Set(wishes.map(({ pair }) => pair));
  return startAsyncJob<Record<string, unknown>>(
    { toolName: action, metadata: { count: wishes.length }, etaSeconds: { min: 20 * Math.ceil(wishes.length / 4), max: 60 + 60 * wishes.length }, blockingDownstream: [], resultLabel: wishes.length === 1 ? 'transition' : `${wishes.length} transitions` },
    async (report) => {
      // Others may be made meanwhile, by hand or by another job: this one tells and stops its own.
      const quiet = coreSongTransitions.onProgress(({ pair, done, of, message }) => {
        if (message && ways.has(pair)) report(Math.round((100 * done) / of), of > 1 ? `${done} of ${of} made: ${message}` : message);
      });
      try {
        const answer = madeAnswer(await coreSongTransitions.make(wishes, generationSignal()));
        return answer.success ? { ok: true, data: { message: answer.message, changes: answer.changes } } : { ok: false, error: answer.message ?? 'No transition was made.' };
      } finally {
        quiet();
      }
    },
  );
};

/** Spread into CORE_TOOL_HANDLERS. */
export const CORE_SONG_TRANSITION_TOOL_HANDLERS: Readonly<Record<string, Handler>> = Object.fromEntries(
  TRANSITION_TOOLS.map(({ name }) => [name, name === 'generate_transition_options' ? generate : (params: Record<string, unknown>) => runTransitionCall(coreSongTransitions, name, params)]),
);
