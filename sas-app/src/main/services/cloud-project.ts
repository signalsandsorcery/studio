/**
 * A project that lies in a folder of a cloud service (iCloud Drive, Dropbox, OneDrive) is not worked on in place: the
 * service can change, remove or send away files while they are open. Instead of a refusal alone, the person is offered a
 * copy on this computer, which opens at once. The project in the cloud is only read.
 *
 * The copy is made of bytes, file by file, into new folders: a service marks its files and folders with attributes, and a
 * copy that took those along (as Finder's does) would be taken for a synced one again. Reading a file that is not on this
 * computer yet makes the service fetch it. The copy is verified before it gets its name, so half a project never does.
 */
import * as fs from 'fs';
import * as path from 'path';

import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron';

import { diskSpaceMessage, isDiskFullText } from '../../shared/disk-space-message';
import { coreProjectId, SASPROJECT_EXTENSION, sasprojectFolderName } from '../../shared/types/project-ref';
import type { CoreOpenHooks, CoreOpenResult } from './core-project-session';
import { switchToProjectById, type ProjectSwitchHooks, type ProjectSwitchResult } from './project-switch-service';
import { whileCopyingHere, type CopyProgress, type SavingState } from './save-as-copy';

const fsp = fs.promises;
const PREFIX = '.project-copy-';
const CANCELLED = 'COPY_CANCELLED';
export const CLOUD_SYNCED = 'PROJECT_CLOUD_SYNCED';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

class CopyRefusal extends Error {
  constructor(readonly code: string, text: string) {
    super(text);
  }
}

/** Not part of a project: its lock and cache are the running engine's, the last is Finder's. */
const leftOut = (rel: string): boolean => rel === '.lock' || rel === '.cache' || path.basename(rel) === '.DS_Store';
/** What iCloud Drive leaves in the place of a file that is not on this computer, before macOS 14. */
const isPlaceholder = (name: string): boolean => /^\..+\.icloud$/.test(name);

const notHere = (rel: string): CopyRefusal =>
  new CopyRefusal('CLOUD_FILE_NOT_HERE', `Nothing was copied: "${rel}" is not on this computer yet, and the cloud service did not hand it over. Check the internet connection, or have the service download the project's folder, then try again.`);

interface Found { rel: string; dir: boolean; size: number }

async function listed(root: string, signal: AbortSignal, rel = ''): Promise<Found[]> {
  const out: Found[] = [];
  for (const entry of await fsp.readdir(path.join(root, rel), { withFileTypes: true })) {
    signal.throwIfAborted();
    const under = path.join(rel, entry.name);
    if (leftOut(under)) continue;
    if (isPlaceholder(entry.name)) throw notHere(path.join(rel, entry.name.slice(1, -'.icloud'.length)));
    if (entry.isDirectory()) out.push({ rel: under, dir: true, size: 0 }, ...(await listed(root, signal, under)));
    else if (entry.isFile()) out.push({ rel: under, dir: false, size: (await fsp.stat(path.join(root, under))).size });
    else throw new CopyRefusal('PROJECT_FOLDER', `Nothing was copied: the project holds something that is neither a file nor a folder: ${under}`);
  }
  return out;
}

async function copyBytes(from: string, to: string, signal: AbortSignal, wrote: (bytes: number) => void): Promise<void> {
  const source = await fsp.open(from, 'r').catch((err: unknown) => { throw new SourceError(err); });
  try {
    const target = await fsp.open(to, 'wx');
    try {
      const buffer = Buffer.allocUnsafe(1 << 20);
      for (;;) {
        signal.throwIfAborted();
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null).catch((err: unknown) => { throw new SourceError(err); });
        if (bytesRead === 0) return;
        for (let at = 0; at < bytesRead;) at += (await target.write(buffer, at, bytesRead - at)).bytesWritten;
        wrote(bytesRead);
      }
    } finally {
      await target.close();
    }
  } finally {
    await source.close();
  }
}

/** The project in the cloud could not be read. What failed on this computer's side is another error. */
class SourceError extends Error {
  constructor(cause: unknown) {
    super(messageOf(cause));
  }
}

export type LocalCopyResult = { ok: true; path: string } | { ok: false; errorCode: string; error: string };

export interface LocalCopyOptions {
  /** The free path for a project of that name. */
  place(name: string): string;
  signal: AbortSignal;
  told?: (progress: CopyProgress) => void;
  freeBytes?: (dir: string) => Promise<number | null>;
}

const freeBytesIn = async (dir: string): Promise<number | null> => {
  try {
    const st = await fsp.statfs(dir);
    return st.bavail * st.bsize;
  } catch {
    return null; // not known: no false refusal
  }
};

/** Copy the project at `source` into `folder` under a free name, and check it. `source` is only read. */
export async function copyProjectInto(source: string, folder: string, o: LocalCopyOptions): Promise<LocalCopyResult> {
  let dir: string | null = null;
  let named = false; // from here on the copy stands, and a Cancel comes too late
  const work = (async (): Promise<string> => {
    const files = await listed(source, o.signal).catch((err: unknown) => { throw err instanceof CopyRefusal || o.signal.aborted ? err : new SourceError(err); });
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    await fsp.mkdir(folder, { recursive: true });
    const free = await (o.freeBytes ?? freeBytesIn)(folder);
    if (free !== null && totalBytes > free) throw new CopyRefusal('DISK_FULL', diskSpaceMessage('copy this project', totalBytes, free));
    o.signal.throwIfAborted();
    dir = await fsp.mkdtemp(path.join(folder, PREFIX));
    const staged = path.join(dir, `project.${SASPROJECT_EXTENSION}`);
    await fsp.mkdir(staged);
    let doneBytes = 0;
    o.told?.({ doneBytes, totalBytes });
    for (const { rel, dir: isDir } of files) {
      const to = path.join(staged, rel);
      if (isDir) { await fsp.mkdir(to); continue; }
      await copyBytes(path.join(source, rel), to, o.signal, (bytes) => {
        doneBytes += bytes;
        o.told?.({ doneBytes: Math.min(doneBytes, totalBytes), totalBytes });
      }).catch((err: unknown) => { throw err instanceof SourceError ? notHere(rel) : err; });
    }
    const { verifySasprojectPackage } = await import('./core-package-verify');
    const checked = await verifySasprojectPackage(staged);
    if (!checked.ok || checked.report.opensAt === 'recovery') {
      throw new CopyRefusal('PROJECT_INCOMPLETE', 'Nothing was copied: files that the project needs are missing or damaged in the cloud folder. If the cloud service is still working on it, wait until it is done, then try again.');
    }
    o.signal.throwIfAborted();
    const to = o.place(sasprojectFolderName(source));
    named = true;
    await fsp.rename(staged, to);
    return to;
  })();
  const cleaned = work.catch(() => undefined).then(async () => {
    if (dir) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  });
  // A read that waits for the service cannot be called back: the person who cancels does not wait for it.
  const stopped = new Promise<never>((_, reject) => { o.signal.addEventListener('abort', () => { if (!named) reject(o.signal.reason); }, { once: true }); });
  try {
    const to = await Promise.race([work, stopped]);
    await cleaned;
    return { ok: true, path: to };
  } catch (err) {
    if (o.signal.aborted && !named) return { ok: false, errorCode: CANCELLED, error: 'Nothing was copied: it was cancelled.' };
    await cleaned;
    if (err instanceof CopyRefusal) return { ok: false, errorCode: err.code, error: err.message };
    const text = messageOf(err);
    return isDiskFullText(text)
      ? { ok: false, errorCode: 'DISK_FULL', error: diskSpaceMessage('copy this project') }
      : { ok: false, errorCode: 'COPY_FAILED', error: `The project could not be copied to this computer: ${text}` };
  }
}

/** Copy a cloud project into the folder for new projects and open the copy. What can refuse an open is asked before. */
export async function copyProjectHereAndOpen(source: string, hooks?: CoreOpenHooks, tell: (state: SavingState) => void = () => undefined): Promise<CoreOpenResult & { cancelled?: true }> {
  const session = await import('./core-project-session');
  let made: string | null = null;
  const opened = await session.openPreparedCoreProject(async (folder) => {
    const r = await whileCopyingHere(tell, (signal, told) => copyProjectInto(source, folder, { place: (name) => session.uniquePackagePath(folder, name), signal, told }));
    if (r.ok) made = r.path;
    return r;
  }, hooks);
  if (opened.success) return opened;
  if (opened.errorCode === CANCELLED) return { ...opened, cancelled: true };
  return made ? { ...opened, error: `${opened.error ?? 'It could not be opened.'} The copy is kept: ${made}` } : opened;
}

export interface CloudProjectFacts { savedAt: string | null; localCopies: Array<{ path: string; savedAt: string | null }> }

/** What is known of the project, and its copies on this computer. What cannot be read at once is left out: a question is not held up by a download. */
export async function cloudProjectFacts(source: string, waitMs = 2_000): Promise<CloudProjectFacts> {
  const field = async (file: string, name: string): Promise<string | null> => {
    const doc = JSON.parse(await fsp.readFile(path.join(source, file), 'utf8')) as Record<string, unknown> | null;
    const value = doc?.[name];
    return typeof value === 'string' && value !== '' ? value : null;
  };
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
  const soon = <T>(p: Promise<T>): Promise<T | null> => Promise.race([p.catch(() => null), late]);
  try {
    const [uuid, savedAt] = await Promise.all([soon(field('project.json', 'id')), soon(field('manifest.json', 'savedAt'))]);
    const { localCopiesOf } = await import('./core-project-session');
    return { savedAt, localCopies: (uuid === null ? null : await soon(localCopiesOf(source, uuid))) ?? [] };
  } finally {
    clearTimeout(timer);
  }
}

export interface CloudQuestion { local: { path: string; savedAt: string | null } | null; options: MessageBoxOptions }

const when = (iso: string | null): string => {
  const at = iso === null ? NaN : Date.parse(iso);
  return Number.isFinite(at) ? new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'not known';
};

/** The question. A copy that was made before comes first: the person's work since then is in it. */
export async function cloudQuestion(source: string): Promise<CloudQuestion> {
  const { savedAt, localCopies } = await cloudProjectFacts(source);
  const local = localCopies[0] ?? null;
  const name = sasprojectFolderName(source);
  const why = 'A cloud service can change or remove files while you work on them, so a project is opened from this computer.';
  return local
    ? {
      local,
      options: {
        type: 'question',
        message: `"${name}" is in a cloud-synced folder, and a copy of it is on this computer.`,
        detail: `${why}\n\nCopy on this computer: last saved ${when(local.savedAt)}\n${local.path}\n\nIn the cloud folder: last saved ${when(savedAt)}\n\nCopying again makes another project and changes neither of the two.`,
        buttons: ['Open the Copy on This Computer', 'Copy Again and Open', 'Cancel'],
        defaultId: 0, cancelId: 2, noLink: true,
      },
    }
    : {
      local: null,
      options: {
        type: 'question',
        message: `"${name}" is in a cloud-synced folder. Copy it to this computer and open the copy?`,
        detail: `${why}\n\nYour changes go into the copy. The project in the cloud folder stays as it is.`,
        buttons: ['Copy to Local Projects and Open', 'Cancel'],
        defaultId: 0, cancelId: 1, noLink: true,
      },
    };
}

export type CloudOpenResult = ProjectSwitchResult & { cancelled?: true };

/** Open the project at `source` for a person; where it is refused for its cloud folder, ask, then open a copy from here. */
export async function openForPerson(window: BrowserWindow, source: string, hooks: ProjectSwitchHooks, tell: (state: SavingState) => void): Promise<CloudOpenResult> {
  const first = await switchToProjectById(coreProjectId(source), hooks);
  if (first.success || first.errorCode !== CLOUD_SYNCED) return first;
  tell({ loading: false });
  const { local, options } = await cloudQuestion(source);
  const { response } = await dialog.showMessageBox(window, options);
  if (response === options.cancelId) return { success: false, cancelled: true, errorCode: CLOUD_SYNCED, error: 'Open cancelled' };
  if (local && response === 0) return switchToProjectById(coreProjectId(local.path), hooks);
  const opened = await copyProjectHereAndOpen(source, hooks, tell);
  if (!opened.success) return { success: false, error: opened.cancelled ? 'Open cancelled' : opened.error, errorCode: opened.errorCode, ...(opened.cancelled ? { cancelled: true as const } : {}) };
  return { success: true, kind: 'core', projectId: opened.projectId, projectPath: opened.projectPath, switchedTab: true, readOnly: opened.readOnly, ...(opened.dropped ? { dropped: opened.dropped } : {}) };
}
