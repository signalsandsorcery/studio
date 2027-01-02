/**
 * Makes a film ready for players and keeps the result in a pack folder: the stage film, and a still and a short
 * loop for each scene that has a clip. Every file is named after its own content, so a changed film has a new name
 * and a player never shows an old one from its store.
 *
 * Only the ffmpeg that comes with the app runs here (the same pinned binary `ffmpeg-compress.ts` uses), with
 * argument lists and no shell. Nothing is sent anywhere: the folder is what the artist puts on a server.
 */
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  checkStoryboard,
  type Storyboard,
  type StoryboardClip,
  type StoryboardFilm,
  type StoryboardPicture,
} from '../../../shared/sasplay/song-visuals';
import { APP_DISPLAY_NAME } from '../../../shared/constants/app-display-name';
import { DOWNLOAD_URL } from '../../../shared/constants/system-requirements';
import { defaultLocation, FfmpegError, ffmpegPath, resolveFfmpeg } from '../ffmpeg-compress';
import {
  codecsFor,
  encodersArgs,
  factsArgs,
  filmFactsFrom,
  frameArgs,
  h264EncodersFrom,
  loopArgs,
  posterArgs,
  posterKindFrom,
  STAGE_GOP_MS,
  stageArgs,
  type FilmFacts,
  type H264Encoder,
  STAGE_FPS,
} from './film-commands';

export type VisualPackErrorCode = 'FFMPEG_MISSING' | 'NOT_A_FILM' | 'FILM_TOO_LONG' | 'NO_H264_ENCODER' | 'FFMPEG_FAILED' | 'STOPPED';

export class VisualPackError extends Error {
  constructor(
    readonly code: VisualPackErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'VisualPackError';
  }
}

/** A song's film is a music video, not a feature: longer ones are refused before any work is done. */
export const MOST_FILM_MS = 20 * 60 * 1000;
const STAGE_TIMEOUT_MS = 30 * 60 * 1000;
const SMALL_TIMEOUT_MS = 2 * 60 * 1000;

export interface VisualPackTools {
  /** The staged ffmpeg. */
  readonly ffmpeg: string;
  /** The H.264 encoders this ffmpeg has, in the order they are tried. Never empty. */
  readonly encoders: readonly H264Encoder[];
  readonly posterKind: 'webp' | 'jpg';
}

interface Ran {
  readonly code: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

function run(binary: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<Ran> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true, signal }, (error, stdout, stderr) => {
      if (error && (error.name === 'AbortError' || signal?.aborted)) return reject(new VisualPackError('STOPPED', 'Stopped.'));
      const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? ((error as unknown as { code: number }).code) : null) : 0;
      if (error && code === null) return reject(new VisualPackError('FFMPEG_FAILED', `ffmpeg did not finish: ${error.message.split('\n')[0]}`));
      resolve({ code, stderr: String(stderr), stdout: String(stdout) });
    });
  });
}

/** Finds the app's ffmpeg and what it can write. Throws FfmpegError('FFMPEG_MISSING') or NO_H264_ENCODER. */
export async function visualPackTools(binary?: string): Promise<VisualPackTools> {
  let ffmpeg: string;
  try {
    ffmpeg = resolveFfmpeg(binary ?? ffmpegPath(await defaultLocation()));
  } catch (error) {
    if (!(error instanceof FfmpegError)) throw error;
    throw new VisualPackError(
      'FFMPEG_MISSING',
      `A film needs ffmpeg, which comes with ${APP_DISPLAY_NAME}, but it is missing from this installation. Reinstall ${APP_DISPLAY_NAME} from ${DOWNLOAD_URL} to restore it.`
    );
  }
  const listed = await run(ffmpeg, encodersArgs(), SMALL_TIMEOUT_MS);
  const encoders = h264EncodersFrom(listed.stdout);
  if (encoders.length === 0) throw new VisualPackError('NO_H264_ENCODER', 'The ffmpeg that comes with this installation cannot write H.264, so it cannot make a film for players.');
  return { ffmpeg, encoders, posterKind: posterKindFrom(listed.stdout) };
}

/** What ffmpeg says of a file, or NOT_A_FILM in words the artist can act on. */
export async function filmFacts(tools: VisualPackTools, file: string, signal?: AbortSignal): Promise<FilmFacts> {
  const facts = filmFactsFrom((await run(tools.ffmpeg, factsArgs(file), SMALL_TIMEOUT_MS, signal)).stderr);
  if (!facts) throw new VisualPackError('NOT_A_FILM', `${path.basename(file)} is not a film this app can read (no picture, or no length).`);
  if (facts.durationMs > MOST_FILM_MS) {
    throw new VisualPackError('FILM_TOO_LONG', `${path.basename(file)} is ${Math.round(facts.durationMs / 60000)} minutes long; a song's film may be ${MOST_FILM_MS / 60000} minutes.`);
  }
  return facts;
}

/** Removes an unfinished file. Windows keeps the file of a stopped process for a moment longer: it is asked again. */
const discard = (file: string): Promise<void> => fs.promises.rm(file, { force: true, maxRetries: 10, retryDelay: 50 });

async function sha256Of(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const part of fs.createReadStream(file)) hash.update(part as Buffer);
  return hash.digest('hex');
}

/** A plain word for a file name: letters, digits and dashes, never empty. */
export function fileWord(name: string): string {
  const word = name.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 40);
  return word || 'film';
}

/**
 * Runs one command into a temporary file of the pack folder, then gives the file the name `<word>-<first 8 hex of its
 * SHA-256>.<ext>`. A file of that name that is already there is the same bytes and is kept.
 */
async function made(
  tools: VisualPackTools,
  folder: string,
  word: string,
  ext: string,
  args: (output: string, encoder: H264Encoder) => string[],
  timeoutMs: number,
  signal?: AbortSignal
) {
  const temp = path.join(folder, `.making-${process.pid}-${crypto.randomBytes(4).toString('hex')}.${ext}`);
  try {
    // An encoder that is listed may still not work on this computer (a system without its media parts): the next is tried.
    let said = '';
    let done = false;
    for (const encoder of tools.encoders) {
      await discard(temp);
      const ran = await run(tools.ffmpeg, args(temp, encoder), timeoutMs, signal);
      done = ran.code === 0 && fs.existsSync(temp) && fs.statSync(temp).size > 0;
      if (done) break;
      said = ran.stderr.trim().split('\n').slice(-3).join(' ').slice(0, 400);
      if (ext !== 'mp4') break; // a still uses no H.264 encoder: another one changes nothing
    }
    if (!done) throw new VisualPackError('FFMPEG_FAILED', `ffmpeg could not write the ${word} file${said ? `: ${said}` : '.'}`);
    const sha256 = await sha256Of(temp);
    const fileName = `${word}-${sha256.slice(0, 8)}.${ext}`;
    await fs.promises.rename(temp, path.join(folder, fileName));
    return { fileName, sha256, bytes: fs.statSync(path.join(folder, fileName)).size };
  } finally {
    await discard(temp);
  }
}

/**
 * The film made ready for the stage, in `folder`. The source is only read. The facts of the result are measured from
 * the result, never taken from the source.
 */
export async function readyFilm(tools: VisualPackTools, source: string, folder: string, word: string, signal?: AbortSignal): Promise<StoryboardFilm> {
  await filmFacts(tools, source, signal);
  await fs.promises.mkdir(folder, { recursive: true });
  const file = await made(tools, folder, `${fileWord(word)}-stage`, 'mp4', (output, encoder) => stageArgs(source, output, encoder), STAGE_TIMEOUT_MS, signal);
  const facts = await filmFacts(tools, path.join(folder, file.fileName), signal);
  return {
    ...file,
    width: facts.width,
    height: facts.height,
    durationMs: facts.durationMs,
    gopMs: STAGE_GOP_MS,
    mime: 'video/mp4',
    codecs: codecsFor(facts.videoProfile, facts.width, facts.height),
  };
}

/**
 * One frame of a ready film as a JPEG, to look at while a clip's times are chosen. It is written to a file of its own
 * in the system's folder for such files and taken away again: nothing is added to the pack folder.
 */
export async function filmFrame(tools: VisualPackTools, folder: string, film: StoryboardFilm, atMs: number, signal?: AbortSignal): Promise<Buffer> {
  const stage = path.join(folder, path.basename(film.fileName));
  // the last frame of a film starts one frame before its end
  const at = Math.max(0, Math.min(Math.round(atMs), film.durationMs - Math.ceil(1000 / STAGE_FPS)));
  const output = path.join(os.tmpdir(), `film-frame-${crypto.randomBytes(8).toString('hex')}.jpg`);
  try {
    const ran = await run(tools.ffmpeg, frameArgs(stage, output, at), SMALL_TIMEOUT_MS, signal);
    if (ran.code !== 0) throw new VisualPackError('FFMPEG_FAILED', `The frame could not be read: ${ran.stderr.trim().split('\n').pop() ?? ''}`.trim());
    return await fs.promises.readFile(output);
  } finally {
    await fs.promises.rm(output, { force: true });
  }
}

/** The still and the loop of one scene's clip, cut from the ready film in `folder`. */
export async function scenePictures(
  tools: VisualPackTools,
  folder: string,
  film: StoryboardFilm,
  sceneId: string,
  clip: Pick<StoryboardClip, 'inMs' | 'outMs' | 'focalPoint'>,
  signal?: AbortSignal
): Promise<{ poster: StoryboardPicture; loop: StoryboardPicture }> {
  const stage = path.join(folder, film.fileName);
  const word = fileWord(sceneId);
  const poster = await made(tools, folder, `${word}-poster`, tools.posterKind, (output) => posterArgs(stage, output, clip, tools.posterKind), SMALL_TIMEOUT_MS, signal);
  const loop = await made(tools, folder, `${word}-loop`, 'mp4', (output, encoder) => loopArgs(stage, output, clip, encoder), SMALL_TIMEOUT_MS, signal);
  return { poster: { fileName: poster.fileName, sha256: poster.sha256 }, loop: { fileName: loop.fileName, sha256: loop.sha256 } };
}

/** The storyboard with a fresh still and loop for every clip (after a clip moved, its old pictures are wrong). */
export async function withScenePictures(tools: VisualPackTools, folder: string, board: Storyboard, signal?: AbortSignal): Promise<Storyboard> {
  checkStoryboard(board);
  const clips: Record<string, StoryboardClip> = {};
  for (const [sceneId, clip] of Object.entries(board.clips)) {
    clips[sceneId] = { ...clip, ...(await scenePictures(tools, folder, board.films[clip.film], sceneId, clip, signal)) };
  }
  return { ...board, clips };
}

/** The files of the pack folder that the storyboard names: what has to stand at the base address. */
export function packFiles(board: Storyboard): string[] {
  const used = new Set(Object.values(board.clips).map((clip) => clip.film));
  const names = new Set<string>();
  for (const [name, film] of Object.entries(board.films)) if (used.has(name)) names.add(film.fileName);
  for (const clip of Object.values(board.clips)) {
    if (clip.poster) names.add(clip.poster.fileName);
    if (clip.loop) names.add(clip.loop.fileName);
  }
  return [...names].sort();
}

/** Removes from the pack folder what the storyboard no longer names (older films and pictures, and unfinished files). */
export async function sweepPack(folder: string, board: Storyboard): Promise<string[]> {
  const keep = new Set(packFiles(board));
  const gone: string[] = [];
  for (const entry of await fs.promises.readdir(folder, { withFileTypes: true })) {
    if (!entry.isFile() || keep.has(entry.name) || entry.name === 'storyboard.json') continue;
    if (!/\.(mp4|webp|jpg)$/.test(entry.name)) continue; // never a file this service did not make
    await fs.promises.rm(path.join(folder, entry.name), { force: true });
    gone.push(entry.name);
  }
  return gone.sort();
}
