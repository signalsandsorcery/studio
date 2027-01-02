/**
 * The film tools on a project of the engine: the same calls as the Video tab, one instance, so a tool and the window
 * take turns and read the same storyboard.
 */
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { StoryboardClip } from '../../../shared/sasplay/song-visuals';
import type { SongVisualsClipChange, SongVisualsReply, SongVisualsView } from '../../../shared/sasplay/song-visuals-view';
import { defaultSongVisualsCalls, type SongVisualsCalls } from '../../services/visual-pack/song-visuals-calls';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;
const TAIL_MS = 2000;

/** What a tool answers of the view: the facts, without the file names of stills and loops. */
export function songVisualsSummary(view: SongVisualsView): Record<string, unknown> {
  const { storyboard } = view;
  const film = Object.prototype.hasOwnProperty.call(storyboard.films, 'film') ? storyboard.films.film : null;
  const clips = Object.values(storyboard.clips);
  return {
    film: film ? { fileName: film.fileName, width: film.width, height: film.height, durationMs: film.durationMs, bytes: film.bytes } : null,
    joinStyle: storyboard.joinStyle,
    baseAddress: view.baseAddress,
    packFolder: view.packFolder,
    files: Object.keys(storyboard.films).length + clips.filter(({ poster }) => poster).length + clips.filter(({ loop }) => loop).length,
    scenes: view.rows.map(({ sceneId, name, bars, startMs, lengthMs, clip }) => ({
      sceneId, name, bars, startMs, lengthMs,
      clip: clip ? { film: clip.film, inMs: clip.inMs, outMs: clip.outMs, overflow: clip.overflow, ownClip: clip.film !== 'film' } : null,
    })),
    strayClips: view.strayClips,
    ...(view.note ? { note: view.note } : {}),
  };
}

const answered = (action: string, reply: SongVisualsReply, message: (view: SongVisualsView) => string): OperationResult =>
  reply.ok
    ? { success: true, action, message: message(reply.data), changes: songVisualsSummary(reply.data) }
    : { success: false, action, error: reply.errorCode, message: reply.error };

const where = (view: SongVisualsView): string =>
  view.baseAddress
    ? `Put the files of ${view.packFolder} at ${view.baseAddress} before the song is published.`
    : 'Say with song_visuals_update where the files will stand (baseAddress): until then the song goes out without its pictures.';
const shown = (view: SongVisualsView): number => view.rows.filter(({ clip }) => clip).length;

const asChange = (clip: StoryboardClip): SongVisualsClipChange => ({ film: clip.film, inMs: clip.inMs, outMs: clip.outMs, tailHandleMs: clip.tailHandleMs, overflow: clip.overflow, focalPoint: clip.focalPoint });

/** The handlers over `calls`: the tests give their own. */
export function songVisualsToolHandlers(calls: () => Promise<SongVisualsCalls>): Readonly<Record<string, Handler>> {
  return {
    song_visuals_get: async () =>
      answered('song_visuals_get', await (await calls()).read(), (view) =>
        Object.keys(view.storyboard.films).length === 0 ? 'The song has no film: it shows its glyphs.' : `${shown(view)} of the song's ${view.rows.length} scenes have a clip. ${where(view)}`),

    song_visuals_set_film: async (params) => {
      const action = 'song_visuals_set_film';
      if (typeof params.path !== 'string' || params.path === '') return { success: false, action, error: 'INVALID_PARAMS', message: 'Which film? Give path, the whole path of one video file.' };
      if (params.sceneId !== undefined && typeof params.sceneId !== 'string') return { success: false, action, error: 'INVALID_PARAMS', message: 'sceneId is one of the ids song_visuals_get lists.' };
      return answered(action, await (await calls()).takeFilm(params.path, params.sceneId), (view) =>
        `The film is ready: ${shown(view)} of the song's ${view.rows.length} scenes have a clip. ${where(view)}`);
    },

    song_visuals_update: async (params) => {
      const action = 'song_visuals_update';
      const bad = (message: string): OperationResult => ({ success: false, action, error: 'INVALID_PARAMS', message });
      const { baseAddress, joinStyle, clips, layAlong } = params;
      if (baseAddress !== undefined && typeof baseAddress !== 'string') return bad('baseAddress is an address in words.');
      if (joinStyle !== undefined && joinStyle !== 'dissolve' && joinStyle !== 'cut') return bad('joinStyle is dissolve or cut.');
      if (clips !== undefined && (typeof clips !== 'object' || clips === null || Array.isArray(clips))) return bad('clips is an object: { sceneId: { inMs, outMs, overflow } }.');
      if (layAlong !== undefined && typeof layAlong !== 'boolean') return bad('layAlong is true or false.');
      if (baseAddress === undefined && joinStyle === undefined && clips === undefined && layAlong !== true) return bad('Name what to change: baseAddress, joinStyle, clips or layAlong.');
      const all = await calls();
      let now = layAlong === true ? await all.layAlong() : await all.read();
      if (!now.ok || (baseAddress === undefined && joinStyle === undefined && clips === undefined)) {
        return answered(action, now, (view) => `The film lies along the song again: ${shown(view)} of its ${view.rows.length} scenes have a clip. ${where(view)}`);
      }
      const view = now.data;
      const next: Record<string, SongVisualsClipChange> = {};
      for (const [sceneId, clip] of Object.entries(view.storyboard.clips)) next[sceneId] = asChange(clip);
      for (const [sceneId, wanted] of Object.entries((clips ?? {}) as Record<string, unknown>)) {
        const row = view.rows.find((one) => one.sceneId === sceneId);
        if (!row?.clip) return bad(`Scene ${JSON.stringify(sceneId)} has no clip to change: song_visuals_get lists the scenes and their clips.`);
        const { inMs, outMs, overflow } = (wanted ?? {}) as { inMs?: unknown; outMs?: unknown; overflow?: unknown };
        if ((inMs !== undefined && typeof inMs !== 'number') || (outMs !== undefined && typeof outMs !== 'number')) return bad('inMs and outMs are numbers of milliseconds.');
        if (overflow !== undefined && overflow !== 'crossfade-loop' && overflow !== 'fit-rate') return bad('overflow is crossfade-loop or fit-rate.');
        const filmMs = view.storyboard.films[row.clip.film]?.durationMs ?? 0;
        const end = outMs ?? row.clip.outMs;
        next[sceneId] = {
          ...asChange(row.clip), inMs: inMs ?? row.clip.inMs, outMs: end, overflow: overflow ?? row.clip.overflow,
          // the film that follows the clip, for the way out of the scene: as the Video tab sets it
          tailHandleMs: outMs === undefined ? row.clip.tailHandleMs : Math.max(0, Math.min(TAIL_MS, filmMs - end)),
        };
      }
      now = await all.change({ joinStyle: joinStyle ?? view.storyboard.joinStyle, baseAddress: baseAddress ?? view.baseAddress, clips: next });
      return answered(action, now, (after) => `Kept. ${where(after)}`);
    },

    song_visuals_check_address: async () => {
      const action = 'song_visuals_check_address';
      const all = await calls();
      const [view, found] = [await all.read(), await all.checkAddress()];
      if (!found.ok) return { success: false, action, error: found.errorCode, message: found.error };
      const { ok, words, files, missing, unshared, unreachable } = found.data;
      return { success: true, action, message: words, changes: { ok, baseAddress: view.ok ? view.data.baseAddress : '', files, missing, unshared, unreachable } };
    },

    song_visuals_clear: async () =>
      answered('song_visuals_clear', await (await calls()).forget(), () => 'The song has no pictures now: it shows its glyphs. The film files you gave were not touched.'),
  };
}

export const CORE_SONG_VISUALS_TOOL_HANDLERS = songVisualsToolHandlers(defaultSongVisualsCalls);
