/**
 * What an export of a song takes from the project's storyboard: the objects the song file carries, or nothing, and
 * in words why pictures were left out. An export never fails because of pictures: the song is the sound, and it is
 * written without them when anything about them is not in order.
 */
import fs from 'fs';
import path from 'path';

import { songVisualObjects, type SongVisualObjects } from '../../../shared/sasplay/song-visuals';
import { storyboardStoreIn, type StoryboardStore } from './storyboard-store';
import { packFiles } from './visual-pack';

export interface ExportVisuals {
  /** For the song writers (`FinishedSong.visuals`); null when the song goes out without pictures. */
  readonly visuals: SongVisualObjects | null;
  /** For the person who exported, in the export's report. Empty for a project that never had pictures. */
  readonly notes: string[];
  /** The pack folder and the files that must stand at the base address; null without pictures. */
  readonly pack: { folder: string; files: string[]; baseAddress: string } | null;
}

const NONE: ExportVisuals = Object.freeze({ visuals: null, notes: [], pack: null });

/** The scene ids the song writers give the pieces of a song: `scene-1` for the first, and so on. */
export function writtenSceneIds(pieces: number): string[] {
  return Array.from({ length: Math.max(0, pieces) }, (_, index) => `scene-${index + 1}`);
}

/**
 * @param pieces the pieces (sections with bars) of the exported song in order, each by the app's name for that part of
 *   the arrangement, or how many there are when the names are not known
 */
export async function visualsForExport(store: StoryboardStore, projectId: string, pieces: number | readonly (string | null | undefined)[]): Promise<ExportVisuals> {
  try {
    const kept = await store.read(projectId);
    const clips = Object.keys(kept.storyboard.clips);
    if (kept.setAside) return { ...NONE, notes: ['The storyboard of this project could not be read and was set aside, so the song was written without its pictures.'] };
    if (clips.length === 0) return NONE;
    if (!kept.baseAddress) {
      return { ...NONE, notes: ['The song was written without its pictures: say where the pictures will stand, then export again.'] };
    }
    const parts = typeof pieces === 'number' ? Array.from({ length: Math.max(0, pieces) }, () => undefined) : pieces;
    const written = new Map(writtenSceneIds(parts.length).map((sceneId, index) => [sceneId, parts[index]]));
    // a clip goes with its scene while the part it was made for still stands there
    const fits = clips.filter((sceneId) => {
      const madeFor = kept.storyboard.clips[sceneId].madeFor;
      return written.has(sceneId) && (madeFor === undefined || written.get(sceneId) == null || written.get(sceneId) === madeFor);
    });
    const notes: string[] = [];
    if (fits.length < clips.length) {
      notes.push(`The arrangement has changed since the storyboard was made: ${clips.length - fits.length} of its ${clips.length} clips belong to no part of the song now and were left out.`);
    }
    if (fits.length === 0) return { ...NONE, notes };
    const board = { ...kept.storyboard, clips: Object.fromEntries(fits.map((sceneId) => [sceneId, kept.storyboard.clips[sceneId]])) };
    const folder = await store.packFolder(projectId);
    const files = packFiles(board);
    const missing = files.filter((name) => !fs.existsSync(path.join(folder, name)));
    if (missing.length > 0) {
      return { ...NONE, notes: [...notes, `The song was written without its pictures: ${missing.length === 1 ? 'a file' : `${missing.length} files`} of the storyboard ${missing.length === 1 ? 'is' : 'are'} missing (${missing[0]}). Make the film ready again.`] };
    }
    const visuals = songVisualObjects(board, kept.baseAddress);
    if (!visuals) return { ...NONE, notes };
    notes.push(`The song names ${files.length} picture files at ${kept.baseAddress}. Put the files of the pictures folder there before you publish the song.`);
    return { visuals, notes, pack: { folder, files, baseAddress: kept.baseAddress } };
  } catch (error) {
    return { ...NONE, notes: [`The song was written without its pictures: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

/** For the export's report when the writer had to leave the pictures out (`PlayerSong.pictures === 'left-out'`). */
const PICTURES_LEFT_OUT =
  'The song was written without its pictures: a published song has 3 to 15 parts of at most two minutes, so this one was divided differently from its arrangement and the clips no longer belong to its parts.';

/**
 * What the export's report says of the pictures, once the song is written: the notes as they are, or, when the writer
 * had to leave the pictures out, that instead of the sentence about where to put the files.
 */
export function exportNotes(taken: ExportVisuals, written: 'written' | 'left-out' | undefined): string[] {
  if (written !== 'left-out') return [...taken.notes];
  return [...taken.notes.filter((note) => !note.startsWith('The song names ')), PICTURES_LEFT_OUT];
}

/** The store of this installation: `<user data>/visuals`. */
export async function defaultStoryboardStore(): Promise<StoryboardStore> {
  const { app } = await import('electron');
  return storyboardStoreIn(path.join(app.getPath('userData'), 'visuals'));
}

/**
 * `visualsForExport` with the store of this installation. Where there is no installation to ask (a test, a script),
 * the song has no pictures: finding the store must not fail an export either.
 */
export async function projectVisualsForExport(projectId: string, pieces: number | readonly (string | null | undefined)[]): Promise<ExportVisuals> {
  let store: StoryboardStore;
  try {
    store = await defaultStoryboardStore();
  } catch {
    return NONE;
  }
  return visualsForExport(store, projectId, pieces);
}
