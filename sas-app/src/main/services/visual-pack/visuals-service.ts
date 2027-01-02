/**
 * What the window asks for when an artist gives a song a film: take a film, change the clips, say where the files
 * will stand, take the pictures away again. It ties the store to the pack service and does one thing at a time for
 * a project, so two clicks cannot write one folder at once.
 *
 * The window never names a file of the pack or a fact of a film: those come from what this service made and kept.
 */
import path from 'path';

import {
  checkStoryboard,
  storyboardFromSpans,
  StoryboardError,
  type JoinStyle,
  type FilmSpan,
  type Storyboard,
  type StoryboardClip,
} from '../../../shared/sasplay/song-visuals';
import type { KeptStoryboard, StoryboardStore } from './storyboard-store';
import { readyFilm, scenePictures, sweepPack, type VisualPackTools } from './visual-pack';

export interface ProjectVisuals extends KeptStoryboard {
  /** The folder with the ready files: what the artist puts at the base address. */
  readonly packFolder: string;
  /** The file a damaged record was moved to, when that happened on this read. */
  readonly setAside?: string;
}

/** What the window may change of a clip. The film's facts and every file name stay the service's. */
export type ClipChange = Pick<StoryboardClip, 'film' | 'inMs' | 'outMs' | 'tailHandleMs' | 'overflow' | 'focalPoint'>;

export interface VisualsChange {
  readonly joinStyle: JoinStyle;
  readonly clips: Readonly<Record<string, ClipChange>>;
  readonly baseAddress: string;
}

export type VisualsProgress = (step: { what: 'film' | 'pictures'; done: number; of: number }) => void;

export interface VisualsService {
  read(projectId: string): Promise<ProjectVisuals>;
  /**
   * Makes `source` ready and gives every scene of the song the stretch of it that lies under it. It replaces the storyboard:
   * one film for the whole song. The address and the join stay as they were.
   */
  takeFilm(projectId: string, source: string, scenes: readonly FilmSpan[], options?: { signal?: AbortSignal; onProgress?: VisualsProgress }): Promise<ProjectVisuals>;
  /** Keeps the changed clips, join and address. A clip that moved gets a fresh still and loop. */
  change(projectId: string, change: VisualsChange, options?: { signal?: AbortSignal; onProgress?: VisualsProgress }): Promise<ProjectVisuals>;
  /** Takes the project's pictures away, files and all. */
  forget(projectId: string): Promise<ProjectVisuals>;
}

const samePlace = (a: StoryboardClip, b: ClipChange): boolean =>
  a.film === b.film && a.inMs === b.inMs && a.outMs === b.outMs && a.focalPoint[0] === b.focalPoint[0] && a.focalPoint[1] === b.focalPoint[1];

export function visualsService(deps: { store: StoryboardStore; tools: () => Promise<VisualPackTools> }): VisualsService {
  const { store } = deps;
  const turns = new Map<string, Promise<unknown>>();
  /** One at a time for a project, in the order asked. A failed turn does not stop the next. */
  const inTurn = <T>(projectId: string, work: () => Promise<T>): Promise<T> => {
    const turn = (turns.get(projectId) ?? Promise.resolve()).then(work, work);
    const settled = turn.catch(() => undefined);
    turns.set(projectId, settled);
    void settled.then(() => {
      if (turns.get(projectId) === settled) turns.delete(projectId);
    });
    return turn;
  };

  /** After a run that failed or was stopped: the files it made that no storyboard names go. Never the error's cause. */
  const tidy = async <T>(projectId: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      try {
        await sweepPack(await store.packFolder(projectId), (await store.read(projectId)).storyboard);
      } catch {
        // the next run sweeps
      }
      throw error;
    }
  };

  const shown = async (projectId: string): Promise<ProjectVisuals> => ({ ...(await store.read(projectId)), packFolder: await store.packFolder(projectId) });

  /** Writes the storyboard with a still and a loop for every clip, cutting only those that moved, then sweeps. */
  const keep = async (projectId: string, board: Storyboard, baseAddress: string, before: Storyboard, options: { signal?: AbortSignal; onProgress?: VisualsProgress }): Promise<ProjectVisuals> => {
    checkStoryboard(board);
    const folder = await store.packFolder(projectId);
    const tools = await deps.tools();
    const ids = Object.keys(board.clips);
    const clips: Record<string, StoryboardClip> = {};
    let done = 0;
    for (const sceneId of ids) {
      const clip = board.clips[sceneId];
      const old = Object.prototype.hasOwnProperty.call(before.clips, sceneId) ? before.clips[sceneId] : undefined;
      const sameFilm = old && before.films[old.film]?.sha256 === board.films[clip.film].sha256;
      clips[sceneId] =
        old && sameFilm && old.poster && old.loop && samePlace(old, clip)
          ? { ...clip, poster: old.poster, loop: old.loop }
          : { ...clip, ...(await scenePictures(tools, folder, board.films[clip.film], sceneId, clip, options.signal)) };
      options.onProgress?.({ what: 'pictures', done: (done += 1), of: ids.length });
    }
    const kept = { storyboard: { ...board, clips }, baseAddress };
    await store.write(projectId, kept);
    await sweepPack(folder, kept.storyboard);
    return shown(projectId);
  };

  return {
    read: (projectId) => inTurn(projectId, () => shown(projectId)),

    takeFilm: (projectId, source, scenes, options = {}) =>
      inTurn(projectId, () => tidy(projectId, async () => {
        if (scenes.length === 0) throw new StoryboardError('song', 'it has no parts yet: arrange the song first');
        const before = await store.read(projectId);
        const folder = await store.packFolder(projectId);
        options.onProgress?.({ what: 'film', done: 0, of: 1 });
        const film = await readyFilm(await deps.tools(), source, folder, path.parse(source).name, options.signal);
        options.onProgress?.({ what: 'film', done: 1, of: 1 });
        const board = storyboardFromSpans('film', film, scenes, { joinStyle: before.storyboard.joinStyle });
        return keep(projectId, board, before.baseAddress, before.storyboard, options);
      })),

    change: (projectId, change, options = {}) =>
      inTurn(projectId, () => tidy(projectId, async () => {
        const before = await store.read(projectId);
        const clips: Record<string, StoryboardClip> = {};
        for (const [sceneId, clip] of Object.entries(change.clips)) {
          // only the six things a window may change: anything else it sent is dropped
          const old = Object.prototype.hasOwnProperty.call(before.storyboard.clips, sceneId) ? before.storyboard.clips[sceneId] : undefined;
          clips[sceneId] = {
            film: clip.film, inMs: clip.inMs, outMs: clip.outMs, tailHandleMs: clip.tailHandleMs, overflow: clip.overflow, focalPoint: [clip.focalPoint[0], clip.focalPoint[1]],
            ...(old?.madeFor ? { madeFor: old.madeFor } : {}), // the part of the song a clip belongs to is not the window's to say
          };
        }
        const used = new Set(Object.values(clips).map((clip) => clip.film));
        const films = Object.fromEntries(Object.entries(before.storyboard.films).filter(([name]) => used.has(name)));
        return keep(projectId, { version: 1, joinStyle: change.joinStyle, films, clips }, change.baseAddress, before.storyboard, options);
      })),

    forget: (projectId) =>
      inTurn(projectId, async () => {
        await store.forget(projectId);
        return shown(projectId);
      }),
  };
}
