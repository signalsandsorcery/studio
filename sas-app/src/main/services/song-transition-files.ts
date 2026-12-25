/**
 * Where a project's transitions are kept on this computer: a list for each project, and the sounds of all in one folder.
 *
 * A list is filed under the id in the package and says which folder it is for. So a moved project finds it. A copy gets a new id
 * from the engine (Save As, or the first open of a folder copied outside the app) and begins with what its original had.
 * Until it has one, two folders share an id: then the second has a list of its own, by its folder. Where the engine is sure that
 * the id is this folder's (it knows a stick again under another letter), that is never asked. A sound goes only when no list has
 * it any more.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { getConsistentUserDataPath } from '../../shared/paths';
import { retryOnBusy } from '../../shared/retry-fs';
import { TransitionHeld, type TransitionStore } from '../../shared/sasplay/transition-book';
import { coreProjectId } from '../../shared/types/project-ref';

/** A project as its list knows it: the id in its package, and its folder. `known`: the engine says that the id is this folder's. */
export interface ProjectPlace { uuid: string; folder: string; known?: boolean }

/** All as one text, for the shared code. An id has no space. */
export const placeKey = ({ uuid, folder, known }: ProjectPlace): string => `${uuid} ${known ? 'known' : ''} ${folder}`;
function placeOf(key: string): ProjectPlace {
  const [uuid, known] = key.split(' ', 2);
  return { uuid, folder: key.slice(uuid.length + known.length + 2), known: known !== '' };
}

const home = (): string => path.join(getConsistentUserDataPath(), 'song-transitions');
const named = (name: string): string => path.join(home(), `${encodeURIComponent(name)}.json`);
const byId = ({ uuid }: ProjectPlace): string => named(uuid);
const byFolder = ({ uuid, folder }: ProjectPlace): string => named(`${uuid}@${crypto.createHash('sha256').update(folder).digest('hex').slice(0, 16)}`);
/** Older versions knew only the folder. */
const older = ({ folder }: ProjectPlace): string => named(coreProjectId(folder));
const soundFile = (name: string): string => path.join(home(), `${path.basename(name)}.wav`);

/** Whole or not at all: an app that ends meanwhile leaves the old one. A program that holds the old one for a moment is waited for. */
export async function replaceFile(file: string, content: string | Uint8Array): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const fresh = `${file}.new`;
  await fs.promises.writeFile(fresh, content);
  await retryOnBusy(() => fs.promises.rename(fresh, file));
}

const read = (file: string): Promise<string | null> => retryOnBusy(() => fs.promises.readFile(file, 'utf8')).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const folderOf = (list: string): string | null => {
  try {
    const { folder } = JSON.parse(list) as { folder?: unknown };
    return typeof folder === 'string' ? folder : null;
  } catch {
    return null;
  }
};
const write = (file: string, list: string, { folder }: ProjectPlace): Promise<void> => replaceFile(file, JSON.stringify({ ...JSON.parse(list) as object, folder }));

/** The project is not in that folder any more. A disk that is away, or a folder that cannot be read, does not say so. */
async function hasLeft(folder: string, uuid: string): Promise<boolean> {
  try {
    return (JSON.parse(await fs.promises.readFile(path.join(folder, 'project.json'), 'utf8')) as { id?: unknown }).id !== uuid;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' && fs.existsSync(path.dirname(folder));
  }
}

/** One after the other: a copy's list is there before anybody asks for it. */
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = last.then(work, work);
  last = mine.catch(() => undefined);
  return mine;
}

async function listOf(place: ProjectPlace): Promise<string | null> {
  const own = await read(byFolder(place));
  if (own !== null) return own;
  const list = await read(byId(place));
  if (list === null) {
    const before = await read(older(place));
    if (before === null) return null;
    await write(byId(place), before, place);
    await fs.promises.rm(older(place), { force: true });
    return before;
  }
  const folder = folderOf(list);
  if (folder !== null && folder !== place.folder && !place.known && !(await hasLeft(folder, place.uuid))) await write(byFolder(place), list, place);
  return list;
}

/** The project in `to` was copied from the one that `from` tells: it begins with the same transitions. */
export const copyTransitions = (from: ProjectPlace, to: ProjectPlace): Promise<void> => inTurn(async () => {
  if (await read(byId(to)) !== null) return;
  const list = await read(byFolder(from)) ?? await read(byId(from)) ?? await read(older(from));
  if (list !== null) await write(byId(to), list, to);
});

/** Does any list have this one? A list that cannot be read may have it. */
async function isKept(id: string): Promise<boolean> {
  for (const file of await fs.promises.readdir(home())) {
    if (file.endsWith('.json') && (await fs.promises.readFile(path.join(home(), file), 'utf8')).includes(JSON.stringify(id))) return true;
  }
  return false;
}

export const songTransitionFiles: TransitionStore = {
  index: (key) => inTurn(() => listOf(placeOf(key))),
  keepIndex: (key, text) => inTurn(async () => {
    const place = placeOf(key);
    await write(fs.existsSync(byFolder(place)) ? byFolder(place) : byId(place), text, place);
  }),
  write: async (name, bytes) => { await replaceFile(soundFile(name), bytes); return 'file'; },
  read: async (name) => {
    const bytes = await retryOnBusy(() => fs.promises.readFile(soundFile(name))).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw Error('This transition is not on this computer any more. Make another one.');
      console.warn('[transitions] a sound cannot be read', error);
      throw new TransitionHeld();
    });
    return new Uint8Array(bytes);
  },
  remove: (name) => inTurn(async () => {
    if (!(await isKept(name.replace(/-heard$/, '')))) await retryOnBusy(() => fs.promises.rm(soundFile(name), { force: true }));
  }),
};
