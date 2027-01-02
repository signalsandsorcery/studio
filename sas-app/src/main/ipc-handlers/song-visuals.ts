/**
 * The Video tab's calls: give the open song a film, change its clips, say where the files will stand, take the
 * pictures away. Every call answers the whole view, so the window never keeps a second truth.
 *
 * The song's scenes and their places in the film are read here, from the open project: the window sends a film's
 * path and the clips' places, nothing else.
 */
import path from 'path';

import { StoryboardError, type FilmSpan } from '../../shared/sasplay/song-visuals';
import {
  SONG_VISUALS_PROGRESS_CHANNEL,
  type SongVisualsChange,
  type SongVisualsProgress,
  type SongVisualsReply,
  type SongVisualsRow,
  type SongVisualsView,
} from '../../shared/sasplay/song-visuals-view';
import { userIntentHandler } from '../services/user-intent';
import { VisualPackError } from '../services/visual-pack/visual-pack';
import type { ProjectVisuals, VisualsService } from '../services/visual-pack/visuals-service';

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

const refusal = (error: unknown): { ok: false; errorCode: string; error: string } => {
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
      return refusal(error);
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

    still: async (sceneId) => {
      if (typeof sceneId !== 'string') return { ok: false, errorCode: 'INVALID_PARAMS', error: 'Which scene?' };
      const song = await deps.song();
      if (!song.ok) return { ok: false, errorCode: 'NO_SONG', error: song.error };
      try {
        const still = await deps.service.still(song.projectId, sceneId);
        return { ok: true, data: still ? `data:${still.mime};base64,${still.bytes.toString('base64')}` : null };
      } catch (error) {
        return refusal(error);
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
  const { coreArrangementTarget } = await import('../services/core-arrangement-transport');
  const { coreMinstrelSongTimeline, coreSongTimeline } = await import('../tools/core/core-transport-handlers');
  const { filmSpans } = await import('../services/visual-pack/song-spans');
  const target = coreArrangementTarget();
  if (!target.ok) return { ok: false, error: target.error };
  const arranged = await coreSongTimeline(target.target);
  if (!arranged.ok) return { ok: false, error: arranged.error };
  const published = await coreMinstrelSongTimeline(target.target);
  if (!published.ok) return { ok: false, error: published.error };
  const pieces = published.data.timeline.sections.filter(({ lengthBars }) => lengthBars > 0);
  const byPart = new Map(pieces.map((piece) => [piece.instanceId, piece]));
  const parts = filmSpans(arranged.data, published.data.timeline).flatMap((span): SongPart[] => {
    const piece = span.madeFor === undefined ? undefined : byPart.get(span.madeFor);
    return piece && span.madeFor !== undefined ? [{ ...span, madeFor: span.madeFor, name: piece.label, bars: piece.lengthBars }] : [];
  });
  return { ok: true, projectId: target.target.projectId, parts };
}

export function installSongVisualsIpc(given?: SongVisualsDeps): void {
  // electron is asked for here, not at the top, so the calls above can be tested without it
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { BrowserWindow, dialog, ipcMain, shell } = require('electron') as typeof import('electron');
  let made: Promise<SongVisualsCalls> | null = null;
  const calls = (): Promise<SongVisualsCalls> =>
    (made ??= (async () => {
      if (given) return songVisualsCalls(given);
      const { defaultStoryboardStore } = await import('../services/visual-pack/export-visuals');
      const { visualPackTools } = await import('../services/visual-pack/visual-pack');
      const { visualsService } = await import('../services/visual-pack/visuals-service');
      let tools: ReturnType<typeof visualPackTools> | null = null;
      return songVisualsCalls({
        // asked for once; a failure (no ffmpeg in this installation) is asked again the next time
        service: visualsService({ store: await defaultStoryboardStore(), tools: () => (tools ??= visualPackTools().catch((error: unknown) => { tools = null; throw error; })) }),
        song: openSong,
        tell: (progress) => {
          for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.webContents.send(SONG_VISUALS_PROGRESS_CHANNEL, progress);
        },
      });
    })());
  const answer = async <T>(work: (c: SongVisualsCalls) => Promise<SongVisualsReply<T>>): Promise<SongVisualsReply<T>> => {
    try {
      return await work(await calls());
    } catch (error) {
      return refusal(error);
    }
  };

  ipcMain.handle('songVisuals:read', () => answer((c) => c.read()));
  ipcMain.handle('songVisuals:takeFilm', userIntentHandler('songVisuals:takeFilm', (_e, source: unknown, sceneId: unknown) => answer((c) => c.takeFilm(source, sceneId))));
  ipcMain.handle('songVisuals:layAlong', userIntentHandler('songVisuals:layAlong', () => answer((c) => c.layAlong())));
  ipcMain.handle('songVisuals:still', (_e, sceneId: unknown) => answer((c) => c.still(sceneId)));
  ipcMain.handle('songVisuals:change', userIntentHandler('songVisuals:change', (_e, change: unknown) => answer((c) => c.change(change))));
  ipcMain.handle('songVisuals:forget', userIntentHandler('songVisuals:forget', () => answer((c) => c.forget())));
  ipcMain.handle('songVisuals:stop', () => answer((c) => c.stop()));
  ipcMain.handle('songVisuals:chooseFilm', async (): Promise<SongVisualsReply<string | null>> => {
    try {
      const options: Electron.OpenDialogOptions = { title: 'Choose the film of this song', buttonLabel: 'Choose', properties: ['openFile'], filters: [{ name: 'Films', extensions: [...FILM_KINDS] }] };
      const window = BrowserWindow.getFocusedWindow();
      const picked = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      return { ok: true, data: picked.canceled || picked.filePaths.length === 0 ? null : picked.filePaths[0] };
    } catch (error) {
      return refusal(error);
    }
  });
  ipcMain.handle('songVisuals:revealFolder', () =>
    answer(async (c) => {
      const view = await c.read();
      if (!view.ok) return view;
      const problem = await shell.openPath(view.data.packFolder);
      return problem ? { ok: false, errorCode: 'VISUALS_FAILED', error: problem } : { ok: true, data: view.data.packFolder };
    })
  );
}
