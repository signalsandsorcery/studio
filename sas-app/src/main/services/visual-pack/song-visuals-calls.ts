/**
 * The calls behind the Video tab and the film tools: give the open song a film, change its clips, say where the
 * files will stand, take the pictures away. Every call answers the whole view, so no caller keeps a second truth.
 *
 * The song's scenes and their places in the film are read here, from the open project: a caller sends a film's path
 * and the clips' places, nothing else.
 */
import path from 'path';

import { StoryboardError, type FilmSpan } from '../../../shared/sasplay/song-visuals';
import {
  SONG_VISUALS_PROGRESS_CHANNEL,
  type SongVisualsAddressCheck,
  type SongVisualsChange,
  type SongVisualsProgress,
  type SongVisualsReply,
  type SongVisualsRow,
  type SongVisualsView,
} from '../../../shared/sasplay/song-visuals-view';
import { checkAddresses } from './address-check';
import { packFiles, VisualPackError } from './visual-pack';
import type { ProjectVisuals, VisualsService } from './visuals-service';

/** One scene of the song as it will be published, with where it lies in a film cut to the song. */
export interface SongPart extends FilmSpan {
  readonly name: string;
  readonly bars: number;
  readonly madeFor: string;
}

export interface SongVisualsDeps {
  service: VisualsService;
  /** The open song's scenes as they will be published, or in words why there are none. */
  song(): Promise<{ ok: true; projectId: string; parts: readonly SongPart[] } | { ok: false; error: string }>;
  tell(progress: SongVisualsProgress): void;
  /** In place of the network, for a test. */
  checkAddresses?: typeof checkAddresses;
}

export const FILM_KINDS = ['mp4', 'mov', 'm4v', 'webm', 'mkv'] as const;

/** The view: the scenes of the song with the clips they have now. */
export function songVisualsView(projectId: string, kept: ProjectVisuals, parts: readonly SongPart[]): SongVisualsView {
  const clips = kept.storyboard.clips;
  const has = (sceneId: string) => Object.prototype.hasOwnProperty.call(clips, sceneId);
  const fits = (part: SongPart) => has(part.sceneId) && (clips[part.sceneId].madeFor === undefined || clips[part.sceneId].madeFor === part.madeFor);
  const rows: SongVisualsRow[] = parts.map((part) => ({
    sceneId: part.sceneId, name: part.name, bars: part.bars, startMs: part.startMs, lengthMs: part.lengthMs, clip: fits(part) ? clips[part.sceneId] : null,
  }));
  const shown = new Set(rows.filter(({ clip }) => clip).map(({ sceneId }) => sceneId));
  return {
    projectId,
    storyboard: kept.storyboard,
    baseAddress: kept.baseAddress,
    packFolder: kept.packFolder,
    rows,
    strayClips: Object.keys(clips).filter((sceneId) => !shown.has(sceneId)),
    ...(kept.setAside ? { note: `The pictures of this song could not be read and were set aside (${path.basename(kept.setAside)}). The song has no pictures now.` } : {}),
  };
}

export const songVisualsRefusal = (error: unknown): { ok: false; errorCode: string; error: string } => {
  if (error instanceof VisualPackError) return { ok: false, errorCode: error.code, error: error.message };
  if (error instanceof StoryboardError) return { ok: false, errorCode: 'STORYBOARD_INVALID', error: error.message };
  return { ok: false, errorCode: 'VISUALS_FAILED', error: error instanceof Error ? error.message : String(error) };
};

export interface SongVisualsCalls {
  read(): Promise<SongVisualsReply>;
  /** The film of the whole song, or with `sceneId` the clip of that scene alone. */
  takeFilm(source: unknown, sceneId?: unknown): Promise<SongVisualsReply>;
  layAlong(): Promise<SongVisualsReply>;
  /** The still of a scene's clip as an address the window can show, or null. */
  still(sceneId: unknown): Promise<SongVisualsReply<string | null>>;
  /** Asks the address the artist gave whether the song's picture files are there and may be shown by the music site. */
  checkAddress(): Promise<SongVisualsReply<SongVisualsAddressCheck>>;
  /** One whole frame of a ready film at a time, as an address the window can show, or null. */
  frame(film: unknown, atMs: unknown): Promise<SongVisualsReply<string | null>>;
  change(change: unknown): Promise<SongVisualsReply>;
  forget(): Promise<SongVisualsReply>;
  /** Stops what is being made for the open song. True when there was something to stop. */
  stop(): Promise<SongVisualsReply<boolean>>;
}

export function songVisualsCalls(deps: SongVisualsDeps): SongVisualsCalls {
  const running = new Map<string, Set<AbortController>>();

  /** One call: the open song, the work, the view. The work can be stopped while it runs. */
  const call = async (work: (projectId: string, parts: readonly SongPart[], signal: AbortSignal) => Promise<ProjectVisuals>): Promise<SongVisualsReply> => {
    const song = await deps.song();
    if (!song.ok) return { ok: false, errorCode: 'NO_SONG', error: song.error };
    const stopper = new AbortController();
    const mine = running.get(song.projectId) ?? new Set<AbortController>();
    running.set(song.projectId, mine.add(stopper));
    try {
      return { ok: true, data: songVisualsView(song.projectId, await work(song.projectId, song.parts, stopper.signal), song.parts) };
    } catch (error) {
      return songVisualsRefusal(error);
    } finally {
      mine.delete(stopper);
      if (mine.size === 0 && running.get(song.projectId) === mine) running.delete(song.projectId);
    }
  };
  const progressOf = (projectId: string) => (step: { what: 'film' | 'pictures'; done: number; of: number }) => deps.tell({ projectId, ...step });

  return {
    read: () => call((projectId) => deps.service.read(projectId)),

    takeFilm: async (source, sceneId) => {
      if (typeof source !== 'string' || !path.isAbsolute(source)) return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Which film? Give the whole path of one file.' };
      if (sceneId === undefined || sceneId === null) {
        return call((projectId, parts, signal) => deps.service.takeFilm(projectId, source, parts, { signal, onProgress: progressOf(projectId) }));
      }
      return call((projectId, parts, signal) => {
        const part = parts.find((one) => one.sceneId === sceneId);
        if (!part) throw new StoryboardError('scene', 'the song has no such scene now');
        return deps.service.takeClip(projectId, source, part, { signal, onProgress: progressOf(projectId) });
      });
    },

    layAlong: () => call((projectId, parts, signal) => deps.service.layAlong(projectId, parts, { signal, onProgress: progressOf(projectId) })),

    checkAddress: async () => {
      const song = await deps.song();
      if (!song.ok) return { ok: false, errorCode: 'NO_SONG', error: song.error };
      try {
        const kept = await deps.service.read(song.projectId);
        const found = await (deps.checkAddresses ?? checkAddresses)(kept.baseAddress, packFiles(kept.storyboard));
        if ('cannot' in found) return { ok: true, data: { ok: false, words: found.cannot, files: 0, missing: [], unshared: [], unreachable: [] } };
        const { words, files, missing, unshared, unreachable } = found;
        return { ok: true, data: { ok: missing.length + unshared.length + unreachable.length === 0, words, files, missing, unshared, unreachable } };
      } catch (error) {
        return songVisualsRefusal(error);
      }
    },

    frame: async (film, atMs) => {
      if (typeof film !== 'string' || typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs < 0) return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Which film, and when in it?' };
      const song = await deps.song();
      if (!song.ok) return { ok: false, errorCode: 'NO_SONG', error: song.error };
      try {
        const frame = await deps.service.frame(song.projectId, film, atMs);
        return { ok: true, data: frame ? `data:${frame.mime};base64,${frame.bytes.toString('base64')}` : null };
      } catch (error) {
        return songVisualsRefusal(error);
      }
    },

    still: async (sceneId) => {
      if (typeof sceneId !== 'string') return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Which scene?' };
      const song = await deps.song();
      if (!song.ok) return { ok: false, errorCode: 'NO_SONG', error: song.error };
      try {
        const still = await deps.service.still(song.projectId, sceneId);
        return { ok: true, data: still ? `data:${still.mime};base64,${still.bytes.toString('base64')}` : null };
      } catch (error) {
        return songVisualsRefusal(error);
      }
    },

    change: async (change) => {
      const sent = change as Partial<SongVisualsChange> | null;
      if (!sent || typeof sent !== 'object' || typeof sent.baseAddress !== 'string' || !sent.clips || typeof sent.clips !== 'object' || (sent.joinStyle !== 'dissolve' && sent.joinStyle !== 'cut')) {
        return { ok: false, errorCode: 'INVALID_PARAMS', error: 'A change names the join, the clips and the address.' };
      }
      return call((projectId, parts, signal) => {
        // a clip is kept for a scene of the song as it is now: one for a scene that is gone is dropped here
        const now = new Set(parts.map(({ sceneId }) => sceneId));
        const clips = Object.fromEntries(Object.entries(sent.clips!).filter(([sceneId]) => now.has(sceneId)));
        return deps.service.change(projectId, { joinStyle: sent.joinStyle!, clips, baseAddress: sent.baseAddress! }, { signal, onProgress: progressOf(projectId) });
      });
    },

    forget: () => call((projectId) => deps.service.forget(projectId)),

    stop: async () => {
      const song = await deps.song();
      if (!song.ok) return { ok: false, errorCode: 'NO_SONG', error: song.error };
      const mine = [...(running.get(song.projectId) ?? [])];
      for (const stopper of mine) stopper.abort();
      return { ok: true, data: mine.length > 0 };
    },
  };
}

/** The open project's song, read from the engine's project. */
async function openSong(): ReturnType<SongVisualsDeps['song']> {
  const { coreArrangementTarget } = await import('../core-arrangement-transport');
  const { coreMinstrelSongTimeline, coreSongTimeline } = await import('../../tools/core/core-transport-handlers');
  const { filmSpans, restingLayers } = await import('./song-spans');
  const { readCoreArrangement } = await import('../core-arrangement-doc');
  const target = coreArrangementTarget();
  if (!target.ok) return { ok: false, error: target.error };
  const arranged = await coreSongTimeline(target.target);
  if (!arranged.ok) return { ok: false, error: arranged.error };
  const published = await coreMinstrelSongTimeline(target.target);
  if (!published.ok) return { ok: false, error: published.error };
  const pieces = published.data.timeline.sections.filter(({ lengthBars }) => lengthBars > 0);
  const byPart = new Map(pieces.map((piece) => [piece.instanceId, piece]));
  const arrangement = await readCoreArrangement();
  const parts = filmSpans(arranged.data, published.data.timeline, restingLayers(arrangement.ok ? arrangement.data.doc : null)).flatMap((span): SongPart[] => {
    const piece = span.madeFor === undefined ? undefined : byPart.get(span.madeFor);
    return piece && span.madeFor !== undefined ? [{ ...span, madeFor: span.madeFor, name: piece.label, bars: piece.lengthBars }] : [];
  });
  return { ok: true, projectId: target.target.projectId, parts };
}

let made: Promise<SongVisualsCalls> | null = null;

/** The calls of this installation, on the open project: one for the window and the tools, so they take turns. */
export function defaultSongVisualsCalls(): Promise<SongVisualsCalls> {
  return (made ??= (async () => {
    const { defaultStoryboardStore } = await import('./export-visuals');
    const { visualPackTools } = await import('./visual-pack');
    const { visualsService } = await import('./visuals-service');
    const { BrowserWindow } = await import('electron');
    let tools: ReturnType<typeof visualPackTools> | null = null;
    return songVisualsCalls({
      // asked for once; a failure (no ffmpeg in this installation) is asked again the next time
      service: visualsService({ store: await defaultStoryboardStore(), tools: () => (tools ??= visualPackTools().catch((error: unknown) => { tools = null; throw error; })) }),
      song: openSong,
      tell: (progress) => {
        for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send(SONG_VISUALS_PROGRESS_CHANNEL, progress);
      },
    });
  })().catch((error: unknown) => {
    made = null;
    throw error;
  }));
}
