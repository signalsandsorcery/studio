/**
 * Files of a project that are missing or damaged in its folder, met by a Save As that makes the copy of what is open
 * (`SAVE_AS_SOUNDS_MISSING`'s `missing`, the answer's `leftOut` and `undoMissing`): what they are for, in words. Pure.
 */
import type { MessageBoxOptions } from 'electron';

/** One use of a lost file: an audio clip has `clip`; a track without it, a sampler or a plugin; `bus`, an effect; `data`, a value; none, a rendered layer. */
export interface LostFile {
  file: string;
  scene?: string;
  track?: string;
  trackId?: string;
  clip?: string;
  bus?: string;
  data?: string;
  of?: string;
}

const FIELDS = ['scene', 'track', 'trackId', 'clip', 'bus', 'data', 'of'] as const;
const PLACES_SHOWN = 6;

export function lostFilesOf(value: unknown): LostFile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const e = entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    if (typeof e.file !== 'string') return [];
    const lost: LostFile = { file: e.file };
    for (const field of FIELDS) {
      const text = e[field];
      if (typeof text === 'string' && text !== '') lost[field] = text;
    }
    return [lost];
  });
}

function placeOf(lost: LostFile): string {
  const scene = lost.scene ? ` in "${lost.scene}"` : '';
  if (lost.track) return `${lost.clip ? 'an audio clip' : 'a sampler sound or plugin setting'} on "${lost.track}"${scene}`;
  if (lost.bus) return `an effect setting on the "${lost.bus}" bus${scene}`;
  return lost.data ? `a panel's saved data ("${lost.data}")` : 'a rendered layer of the arrangement';
}

/** Where they are used, each place once: `an audio clip on "Keys" in "Verse" (2)`. */
export function lostPlaces(lost: readonly LostFile[]): string {
  const counts = new Map<string, number>();
  for (const one of lost) counts.set(placeOf(one), (counts.get(placeOf(one)) ?? 0) + 1);
  const all = [...counts].map(([place, n]) => (n > 1 ? `${place} (${n})` : place));
  const more = all.length - PLACES_SHOWN;
  return [...all.slice(0, PLACES_SHOWN), ...(more > 0 ? [`and ${more} more`] : [])].join(', ');
}

/** `2 files that this song needs are` */
function lostCount(lost: readonly LostFile[]): string {
  const files = new Set(lost.map((one) => one.file)).size;
  return files === 1 ? '1 file that this song needs is' : `${files} files that this song needs are`;
}

export function lostFilesMessage(lost: readonly LostFile[]): string {
  return lost.length === 0
    ? "Nothing was saved: files that this song needs are missing or damaged in the project's folder."
    : `Nothing was saved: ${lostCount(lost)} missing or damaged in the project's folder: ${lostPlaces(lost)}.`;
}

/** The window's question; the first button is the yes. */
export function saveWithoutQuestion(lost: readonly LostFile[]): MessageBoxOptions {
  const them = new Set(lost.map((one) => one.file)).size === 1 ? 'it' : 'them';
  return {
    type: 'warning',
    message: `${lostCount(lost)} missing or damaged. Save without ${them}?`,
    detail: `Used by: ${lostPlaces(lost)}.\n\nIn the new project the audio clips are gone, a sampler has fewer sounds, a plugin starts with its own settings, and a rendered layer can be rendered again. To keep everything, cancel, put the files back into the project's folder and use Save As… again. The old project stays as it is.`,
    buttons: [`Save without ${them}`, 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

/** What a copy that was made of the open song has to say, or null for an ordinary one. */
export function copyMadeOfOpenSong(saved: { fromSession?: true; leftOut?: readonly LostFile[]; undoMissing?: readonly string[] }): string | null {
  const said: string[] = [];
  if (saved.fromSession) said.push("The files in the old project's folder were changed or damaged, so the new project was made of the song as it is open here. The old project stays as it is.");
  if (saved.leftOut?.length) said.push(`Left out, because the files are gone: ${lostPlaces(saved.leftOut)}.`);
  const undo = saved.undoMissing?.length ?? 0;
  if (undo > 0) said.push(`${undo === 1 ? 'A file' : `${undo} files`} that only older steps need ${undo === 1 ? 'is' : 'are'} gone: Undo goes back to the first step that needs ${undo === 1 ? 'it' : 'one'}, and no further.`);
  return said.length > 0 ? said.join(' ') : null;
}
