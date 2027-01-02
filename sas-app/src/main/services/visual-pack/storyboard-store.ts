/**
 * Where a project's storyboard and its ready films are kept: a folder of its own beside the project, never inside it.
 * The project file is not changed by pictures, and a project without this folder is a project without pictures.
 *
 * `StoryboardStore` is the whole surface the rest of the app uses, so another place to keep them (inside the project,
 * say) is another implementation of these four functions.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { checkedBaseAddress, checkStoryboard, EMPTY_STORYBOARD, type Storyboard } from '../../../shared/sasplay/song-visuals';

/** What is kept for one project. */
export interface KeptStoryboard {
  readonly storyboard: Storyboard;
  /** Where the artist says the files of the pack will stand; '' until they have said it. */
  readonly baseAddress: string;
}

export interface StoryboardStore {
  /** The pack folder of a project (made if it is not there): the ready films, stills and loops. */
  packFolder(projectId: string): Promise<string>;
  /** What is kept, or an empty storyboard. `setAside` names the file a damaged record was moved to. */
  read(projectId: string): Promise<KeptStoryboard & { setAside?: string }>;
  /** Replaces what is kept. A storyboard or address that breaks its rules is refused and nothing is written. */
  write(projectId: string, kept: KeptStoryboard): Promise<void>;
  /** Removes the project's pictures altogether. */
  forget(projectId: string): Promise<void>;
}

const RECORD = 'storyboard.json';
const EMPTY: KeptStoryboard = Object.freeze({ storyboard: EMPTY_STORYBOARD, baseAddress: '' });

/** A project's folder name: its id when that is a plain word, else a digest of it. Never a path out of the root. */
export function folderNameOf(projectId: string): string {
  if (typeof projectId !== 'string' || !projectId) throw new Error('a storyboard belongs to a project: the project id is missing');
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(projectId) ? projectId : `p-${crypto.createHash('sha256').update(projectId).digest('hex').slice(0, 32)}`;
}

function kept(value: unknown): KeptStoryboard {
  const record = value as { version?: unknown; baseAddress?: unknown; storyboard?: Storyboard };
  if (!record || typeof record !== 'object' || record.version !== 1 || !record.storyboard) throw new Error('not a storyboard record');
  const board = record.storyboard;
  if (typeof board !== 'object' || typeof board.films !== 'object' || !board.films || typeof board.clips !== 'object' || !board.clips) throw new Error('not a storyboard');
  checkStoryboard(board);
  const baseAddress = typeof record.baseAddress === 'string' && record.baseAddress ? checkedBaseAddress(record.baseAddress) : '';
  return { storyboard: board, baseAddress };
}

/** The store in a folder of the computer: `<root>/<project>/storyboard.json` beside the files it names. */
export function storyboardStoreIn(root: string): StoryboardStore {
  const folderOf = (projectId: string) => path.join(root, folderNameOf(projectId));

  return {
    async packFolder(projectId) {
      const folder = folderOf(projectId);
      await fs.promises.mkdir(folder, { recursive: true });
      return folder;
    },

    async read(projectId) {
      const file = path.join(folderOf(projectId), RECORD);
      let text: string;
      try {
        text = await fs.promises.readFile(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return EMPTY;
        throw error;
      }
      try {
        return kept(JSON.parse(text));
      } catch {
        // A record that cannot be read is kept for a person to look at, never overwritten and never trusted.
        const aside = `storyboard.damaged-${Date.now()}.json`;
        await fs.promises.rename(file, path.join(folderOf(projectId), aside));
        return { ...EMPTY, setAside: aside };
      }
    },

    async write(projectId, given) {
      const checked = kept({ version: 1, baseAddress: given.baseAddress, storyboard: given.storyboard });
      const folder = await this.packFolder(projectId);
      const temp = path.join(folder, `.${RECORD}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
      try {
        await fs.promises.writeFile(temp, `${JSON.stringify({ version: 1, baseAddress: checked.baseAddress, storyboard: checked.storyboard }, null, 2)}\n`, { flag: 'wx' });
        await fs.promises.rename(temp, path.join(folder, RECORD));
      } finally {
        await fs.promises.rm(temp, { force: true });
      }
    },

    async forget(projectId) {
      await fs.promises.rm(folderOf(projectId), { recursive: true, force: true });
    },
  };
}
