/**
 * What the window asks for when an artist gives a song a film: take a film, change the clips, say where the files
 * will stand, take the pictures away again. It ties the store to the pack service and does one thing at a time for
 * a project, so two clicks cannot write one folder at once.
 *
 * The window never names a file of the pack or a fact of a film: those come from what this service made and kept.
 */
import { promises as fs } from 'fs';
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
import { filmFrame, readyFilm, scenePictures, sweepPack, type VisualPackTools } from './visual-pack';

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
  /** Makes `source` ready as the clip of one scene alone, from its start. The other scenes keep theirs. */
  takeClip(projectId: string, source: string, scene: FilmSpan, options?: { signal?: AbortSignal; onProgress?: VisualsProgress }): Promise<ProjectVisuals>;
  /** Lays the song's film along the song again, as `takeFilm` did: after the arrangement changed, or to start over. */
  layAlong(projectId: string, scenes: readonly FilmSpan[], options?: { signal?: AbortSignal; onProgress?: VisualsProgress }): Promise<ProjectVisuals>;
  /** The still of a scene's clip, to show it. Null when there is none. */
  still(projectId: string, sceneId: string): Promise<{ mime: 'image/webp' | 'image/jpeg'; bytes: Buffer } | null>;
  /**
   * One whole frame of a ready film of the project at `atMs`, small, to look at while a clip's times or its middle
   * are chosen. Null when the project has no such film or the frame cannot be read. It waits for nothing: a film that
   * is being made ready meanwhile answers null or its old picture.
   */
  frame(projectId: string, film: string, atMs: number): Promise<{ mime: 'image/jpeg'; bytes: Buffer } | null>;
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

    takeClip: (projectId, source, scene, options = {}) =>
      inTurn(projectId, () => tidy(projectId, async () => {
        const before = await store.read(projectId);
        const folder = await store.packFolder(projectId);
        const name = `clip-${scene.sceneId}`;
        options.onProgress?.({ what: 'film', done: 0, of: 1 });
        const film = await readyFilm(await deps.tools(), source, folder, path.parse(source).name, options.signal);
        options.onProgress?.({ what: 'film', done: 1, of: 1 });
        // the same rule as for a whole film, on this one scene: from the film's start, as long as the scene or the film
        const alone = storyboardFromSpans(name, film, [{ ...scene, startMs: 0 }]);
        if (!Object.prototype.hasOwnProperty.call(alone.clips, scene.sceneId)) throw new StoryboardError('film', 'it is too short to be a clip');
        const clips = { ...before.storyboard.clips, [scene.sceneId]: alone.clips[scene.sceneId] };
        const used = new Set(Object.values(clips).map((clip) => clip.film));
        const films = Object.fromEntries(Object.entries({ ...before.storyboard.films, [name]: film }).filter(([key]) => used.has(key)));
        return keep(projectId, { version: 1, joinStyle: before.storyboard.joinStyle, films, clips }, before.baseAddress, before.storyboard, options);
      })),

    layAlong: (projectId, scenes, options = {}) =>
      inTurn(projectId, () => tidy(projectId, async () => {
        const before = await store.read(projectId);
        if (!Object.prototype.hasOwnProperty.call(before.storyboard.films, 'film')) throw new StoryboardError('song', 'it has no film of its own yet: choose one first');
        const board = storyboardFromSpans('film', before.storyboard.films.film, scenes, { joinStyle: before.storyboard.joinStyle });
        return keep(projectId, board, before.baseAddress, before.storyboard, options);
      })),

    still: (projectId, sceneId) =>
      inTurn(projectId, async () => {
        const { storyboard } = await store.read(projectId);
        const poster = Object.prototype.hasOwnProperty.call(storyboard.clips, sceneId) ? storyboard.clips[sceneId].poster : undefined;
        if (!poster) return null;
        try {
          // a name the storyboard's own check let through: one file of the pack folder, never a path
          const bytes = await fs.readFile(path.join(await store.packFolder(projectId), path.basename(poster.fileName)));
          return { mime: poster.fileName.endsWith('.webp') ? ('image/webp' as const) : ('image/jpeg' as const), bytes };
        } catch {
          return null;
        }
      }),

    frame: async (projectId, film, atMs) => {
      try {
        const { storyboard } = await store.read(projectId);
        if (!Object.prototype.hasOwnProperty.call(storyboard.films, film) || !Number.isFinite(atMs)) return null;
        const bytes = await filmFrame(await deps.tools(), await store.packFolder(projectId), storyboard.films[film], atMs);
        return { mime: 'image/jpeg' as const, bytes };
      } catch {
        return null;
      }
    },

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
