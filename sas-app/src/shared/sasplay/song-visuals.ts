/**
 * A song's own pictures: the optional extension `runepact.visual.v1` of a published song.
 *
 * A scene can have a still, a short loop and its part of a film. The films stand outside the song file, at the
 * addresses the song names. No sound depends on any of it: a player that does not know the extension plays the song
 * as before, and a song without pictures is unchanged.
 *
 * This file is the model the app works with (a storyboard), the rules a storyboard must keep, and the objects a
 * published song carries. It reads no file and starts no process, so the main process and the window share it.
 */

export const SONG_VISUALS_EXTENSION = 'runepact.visual.v1';

/** A clip is never shorter than this. */
export const LEAST_CLIP_MS = 100;
export const MOST_FILMS = 16;
export const MOST_ADDRESSES = 4;
export const MOST_ADDRESS_LENGTH = 2048;

export type JoinStyle = 'dissolve' | 'cut';
/** What a clip shorter than its scene does: start again under a short fade, or run a little slower or faster. */
export type ClipOverflow = 'crossfade-loop' | 'fit-rate';

/** One film as the app knows it after it was made ready for players. */
export interface StoryboardFilm {
  /** The file's name in the pack folder. It carries the start of the file's SHA-256, so a changed film has a new name. */
  readonly fileName: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
  readonly durationMs: number;
  /** Time between key frames: a player can jump no finer. */
  readonly gopMs: number;
  readonly mime: 'video/mp4';
  readonly codecs: string;
}

export interface StoryboardPicture {
  readonly fileName: string;
  readonly sha256: string;
}

/** One scene's part of a film. */
export interface StoryboardClip {
  readonly film: string;
  readonly inMs: number;
  readonly outMs: number;
  /** Film after `outMs` that a transition out of the scene may run into. Never shown while the scene repeats. */
  readonly tailHandleMs: number;
  readonly overflow: ClipOverflow;
  /** The point that stays in view when the picture is cropped: x and y from 0 to 1, from the top left. */
  readonly focalPoint: readonly [number, number];
  readonly poster?: StoryboardPicture;
  readonly loop?: StoryboardPicture;
  /**
   * The part of the arrangement this clip was made for, by the app's own name for it. A song is written with the
   * clip only while that part still stands at the clip's place. It is the app's note: a published song does not carry it.
   */
  readonly madeFor?: string;
}

export interface Storyboard {
  readonly version: 1;
  readonly joinStyle: JoinStyle;
  /** The films by the name the clips use. */
  readonly films: Readonly<Record<string, StoryboardFilm>>;
  /** The clips by scene id. A scene without one keeps its drawn glyph. */
  readonly clips: Readonly<Record<string, StoryboardClip>>;
}

export const EMPTY_STORYBOARD: Storyboard = Object.freeze({ version: 1, joinStyle: 'dissolve', films: {}, clips: {} });

/** One scene of the arrangement, in the order it first plays, with the length of one pass. */
export interface SceneSpan {
  readonly sceneId: string;
  readonly lengthMs: number;
}

/** One scene of the published song and the stretch of a film cut to the whole song that lies under it. */
export interface FilmSpan {
  readonly sceneId: string;
  readonly startMs: number;
  readonly lengthMs: number;
  readonly madeFor?: string;
}

export class StoryboardError extends Error {
  constructor(
    /** The scene or film the fault is in, for the place in the window that shows it. */
    readonly where: string,
    message: string
  ) {
    super(`${where}: ${message}`);
    this.name = 'StoryboardError';
  }
}

function whole(value: unknown, least: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= least;
}

function digest(value: unknown): boolean {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

/**
 * Where the files of a pack will stand: an https address, or a path on the server the song comes from. The same rule
 * as the publish check: no other scheme, no name and password, no `..`, no space, backslash or control character.
 */
export function checkedBaseAddress(given: string): string {
  const base = given.trim();
  const fault = (why: string) => new StoryboardError('base address', why);
  if (!base || base.length > MOST_ADDRESS_LENGTH - 200) throw fault('give the address of the folder the pictures will stand in');
  // eslint-disable-next-line no-control-regex
  if (/[\s\\\u0000-\u0020\u007f]/.test(base)) throw fault('it has a space, a backslash or a control character');
  if (base.split('?')[0].split('/').includes('..')) throw fault("it must not climb out of its folder with '..'");
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(base) || base.startsWith('//')) {
    let at: URL;
    try {
      at = new URL(base);
    } catch {
      throw fault('it is not an address');
    }
    if (at.protocol !== 'https:' || !at.hostname || at.username || at.password) throw fault('it must be an https address or a path on the song\'s own server');
    if (at.search || at.hash) throw fault('it must be a folder, without ? or #');
  } else if (base.includes('?') || base.includes('#')) {
    throw fault('it must be a folder, without ? or #');
  }
  return base.replace(/\/+$/, '');
}

/** Throws the first fault of a storyboard: the rules a schema cannot say are here too. */
export function checkStoryboard(board: Storyboard): void {
  if (board.version !== 1) throw new StoryboardError('storyboard', `version ${String(board.version)} is not known`);
  if (board.joinStyle !== 'dissolve' && board.joinStyle !== 'cut') throw new StoryboardError('storyboard', 'the join is a dissolve or a cut');
  const names = Object.keys(board.films);
  if (names.length > MOST_FILMS) throw new StoryboardError('storyboard', `${names.length} films, more than ${MOST_FILMS}`);
  for (const name of names) {
    const film = board.films[name];
    const where = `film ${JSON.stringify(name)}`;
    if (!name) throw new StoryboardError(where, 'a film needs a name');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(film.fileName)) throw new StoryboardError(where, 'its file name may hold letters, digits, dot, dash and underscore');
    if (!digest(film.sha256)) throw new StoryboardError(where, 'its SHA-256 is 64 lower-case hex digits');
    if (!whole(film.bytes, 1) || !whole(film.width, 1) || !whole(film.height, 1) || !whole(film.gopMs, 1)) {
      throw new StoryboardError(where, 'its size, width, height and key frame distance are whole numbers above 0');
    }
    if (!whole(film.durationMs, LEAST_CLIP_MS)) throw new StoryboardError(where, `it is shorter than ${LEAST_CLIP_MS} ms`);
  }
  for (const [sceneId, clip] of Object.entries(board.clips)) {
    const where = `scene ${JSON.stringify(sceneId)}`;
    const film = Object.prototype.hasOwnProperty.call(board.films, clip.film) ? board.films[clip.film] : undefined;
    if (!film) throw new StoryboardError(where, `its film ${JSON.stringify(clip.film)} is not one of the song's films`);
    if (!whole(clip.inMs, 0) || !whole(clip.outMs, 0) || !whole(clip.tailHandleMs, 0)) {
      throw new StoryboardError(where, 'in, out and tail are whole milliseconds, not negative');
    }
    if (clip.outMs < clip.inMs + LEAST_CLIP_MS) throw new StoryboardError(where, `the clip must be at least ${LEAST_CLIP_MS} ms long`);
    if (clip.outMs + clip.tailHandleMs > film.durationMs) {
      throw new StoryboardError(where, `out ${clip.outMs} + tail ${clip.tailHandleMs} is past the film's end at ${film.durationMs} ms`);
    }
    if (clip.overflow !== 'crossfade-loop' && clip.overflow !== 'fit-rate') throw new StoryboardError(where, 'a short clip starts again or changes its rate');
    const [x, y] = clip.focalPoint;
    if (clip.focalPoint.length !== 2 || ![x, y].every((n) => typeof n === 'number' && n >= 0 && n <= 1)) {
      throw new StoryboardError(where, 'the focal point is x and y, each from 0 to 1');
    }
    if (clip.madeFor !== undefined && (typeof clip.madeFor !== 'string' || !clip.madeFor || clip.madeFor.length > 200)) {
      throw new StoryboardError(where, 'the part it was made for is named in 1 to 200 characters');
    }
    for (const picture of [clip.poster, clip.loop]) {
      if (!picture) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(picture.fileName) || !digest(picture.sha256)) {
        throw new StoryboardError(where, 'a picture has a plain file name and a SHA-256 of 64 lower-case hex digits');
      }
    }
  }
}

/**
 * The first storyboard for one film that was cut to the whole song: each scene gets the stretch of film that lies
 * under it. A scene the film ends before gets no clip. The tail is the film that follows the clip, up to `tailMs`, so
 * a transition out of the scene has picture to run into.
 */
export function storyboardFromSpans(
  filmName: string,
  film: StoryboardFilm,
  spans: readonly FilmSpan[],
  options: { tailMs?: number; joinStyle?: JoinStyle } = {}
): Storyboard {
  const tailMs = options.tailMs ?? 2000;
  const clips: Record<string, StoryboardClip> = {};
  for (const span of spans) {
    const where = `scene ${JSON.stringify(span.sceneId)}`;
    if (!whole(span.lengthMs, 1) || !whole(span.startMs, 0)) throw new StoryboardError(where, 'its start and length are whole milliseconds');
    if (Object.prototype.hasOwnProperty.call(clips, span.sceneId)) continue; // a later pass of a scene that has its clip
    const outMs = Math.min(span.startMs + span.lengthMs, film.durationMs);
    if (outMs < span.startMs + LEAST_CLIP_MS) continue;
    clips[span.sceneId] = {
      film: filmName,
      inMs: span.startMs,
      outMs,
      tailHandleMs: Math.max(0, Math.min(tailMs, film.durationMs - outMs)),
      overflow: 'crossfade-loop',
      focalPoint: [0.5, 0.5],
      ...(span.madeFor ? { madeFor: span.madeFor } : {}),
    };
  }
  const board: Storyboard = { version: 1, joinStyle: options.joinStyle ?? 'dissolve', films: { [filmName]: film }, clips };
  checkStoryboard(board);
  return board;
}

/** `storyboardFromSpans` for scenes that follow one another from the start of the film, in the order given. */
export function storyboardAlongArrangement(
  filmName: string,
  film: StoryboardFilm,
  scenes: readonly SceneSpan[],
  options: { tailMs?: number; joinStyle?: JoinStyle } = {}
): Storyboard {
  let at = 0;
  const spans = scenes.map((scene): FilmSpan => {
    if (!whole(scene.lengthMs, 1)) throw new StoryboardError(`scene ${JSON.stringify(scene.sceneId)}`, 'its length is a whole number of milliseconds above 0');
    const span = { sceneId: scene.sceneId, startMs: at, lengthMs: scene.lengthMs };
    at += scene.lengthMs;
    return span;
  });
  return storyboardFromSpans(filmName, film, spans, options);
}

/** The three places a published song carries the extension. */
export interface SongVisualObjects {
  /** The top-level object. */
  readonly song: Record<string, unknown>;
  /** By scene id: the object of that scene. */
  readonly scenes: Readonly<Record<string, Record<string, unknown>>>;
}

/**
 * The objects a published song carries for this storyboard, with every file at `<base address>/<file name>`.
 * Films no clip uses are left out. A storyboard without clips gives null: the song then carries no extension at all.
 */
export function songVisualObjects(board: Storyboard, baseAddress: string): SongVisualObjects | null {
  checkStoryboard(board);
  const base = checkedBaseAddress(baseAddress);
  const used = new Set(Object.values(board.clips).map((clip) => clip.film));
  if (used.size === 0) return null;
  const at = (fileName: string) => `${base}/${fileName}`;
  const stageAssets: Record<string, unknown> = {};
  for (const name of Object.keys(board.films).sort()) {
    if (!used.has(name)) continue;
    const film = board.films[name];
    stageAssets[name] = {
      mime: film.mime,
      codecs: film.codecs,
      width: film.width,
      height: film.height,
      durationMs: film.durationMs,
      gopMs: film.gopMs,
      bytes: film.bytes,
      sha256: film.sha256,
      uris: [at(film.fileName)],
    };
  }
  const scenes: Record<string, Record<string, unknown>> = {};
  for (const sceneId of Object.keys(board.clips).sort()) {
    const clip = board.clips[sceneId];
    scenes[sceneId] = {
      ...(clip.poster ? { posterUri: at(clip.poster.fileName), posterSha256: clip.poster.sha256 } : {}),
      ...(clip.loop ? { nodeLoopUri: at(clip.loop.fileName), nodeLoopSha256: clip.loop.sha256 } : {}),
      focalPoint: [clip.focalPoint[0], clip.focalPoint[1]],
      stage: { asset: clip.film, inMs: clip.inMs, outMs: clip.outMs, tailHandleMs: clip.tailHandleMs, overflow: clip.overflow },
    };
  }
  return { song: { defaultJoinStyle: board.joinStyle, stageAssets }, scenes };
}

/**
 * A published song's manifest with its pictures written in: the song's object at the top, each scene's object at its
 * scene, and the extension's name in `extensionsUsed`. It reads both shapes a song is published in (scenes by id
 * under `song.scenes`, or a list of `nodes` with an `id`).
 *
 * A clip whose scene the song does not have is left out and named in `leftOut` (the arrangement changed after the
 * storyboard was made). When no clip is left, the manifest comes back as it was: a song carries the extension only
 * when it has a picture.
 */
export function withSongVisuals<M extends Record<string, unknown>>(manifest: M, visuals: SongVisualObjects | null | undefined): { manifest: M; leftOut: string[] } {
  if (!visuals) return { manifest, leftOut: [] };
  const own = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);
  const nodes = Array.isArray(manifest.nodes) ? (manifest.nodes as Record<string, unknown>[]) : null;
  const song = manifest.song as { scenes?: Record<string, Record<string, unknown>> } | undefined;
  const byId = !nodes && song && typeof song.scenes === 'object' && song.scenes ? song.scenes : null;
  const has = (sceneId: string) => (nodes ? nodes.some((node) => node.id === sceneId) : Boolean(byId && own(byId, sceneId)));
  const wanted = Object.keys(visuals.scenes);
  const leftOut = wanted.filter((sceneId) => !has(sceneId)).sort();
  const kept = wanted.filter(has);
  if (kept.length === 0) return { manifest, leftOut };

  // only the films that a kept clip uses
  const films = (visuals.song.stageAssets ?? {}) as Record<string, unknown>;
  const used = new Set(kept.map((sceneId) => (visuals.scenes[sceneId].stage as { asset?: string } | undefined)?.asset));
  const stageAssets = Object.fromEntries(Object.entries(films).filter(([name]) => used.has(name)));
  const scene = (sceneId: string, before: Record<string, unknown>) => (kept.includes(sceneId) ? { ...before, [SONG_VISUALS_EXTENSION]: visuals.scenes[sceneId] } : before);
  const listed = Array.isArray(manifest.extensionsUsed) ? (manifest.extensionsUsed as unknown[]) : [];
  const out: Record<string, unknown> = {
    ...manifest,
    extensionsUsed: listed.includes(SONG_VISUALS_EXTENSION) ? listed : [...listed, SONG_VISUALS_EXTENSION],
    [SONG_VISUALS_EXTENSION]: { ...visuals.song, stageAssets },
  };
  if (nodes) out.nodes = nodes.map((node) => scene(String(node.id), node));
  else out.song = { ...song, scenes: Object.fromEntries(Object.entries(byId!).map(([sceneId, before]) => [sceneId, scene(sceneId, before)])) };
  return { manifest: out as M, leftOut };
}
