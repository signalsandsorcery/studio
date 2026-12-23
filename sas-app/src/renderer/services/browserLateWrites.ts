import { browserStorageKey } from './browserClerkLoader';

const prefix = `${browserStorageKey('sas-browser-late-write')}:`;

export interface LateWrite {
  projectId: string;
  pluginId: string;
  sceneId: string | null;
  key: string;
  /** What was saved before: a write is put back only when nobody saved something else since. */
  before: unknown;
  value: unknown;
}

let gone = false;
/** Called once, when Web's own host is installed: before every listener of the page, so a panel that saves in its own `pagehide` finds the mark set. */
export function watchPageLeaving(): void {
  window.addEventListener('pagehide', () => { gone = true; }, true);
  window.addEventListener('pageshow', () => { gone = false; }, true);
}

/** The page is hidden or going: a write that waits for the project's lock may never run. */
export const pageIsLeaving = (): boolean => gone || document.visibilityState === 'hidden';

/** Notes a write at once, without the lock. Call the result when the real write is done. */
export function noteLateWrite(write: LateWrite): () => void {
  const at = prefix + crypto.randomUUID();
  try {
    localStorage.setItem(at, JSON.stringify(write));
  } catch {
    return () => {}; // storage is full: the real write still runs if the page lives long enough
  }
  return () => localStorage.removeItem(at);
}

const notes = (): string[] => Object.keys(localStorage).filter(key => key.startsWith(prefix));

export const hasLateWrites = (): boolean => notes().length > 0;

/** Under the project's lock: puts back what a closed page noted for this project and forgets the notes. */
export function restoreLateWrites(
  projectId: string,
  read: (write: LateWrite) => unknown,
  save: (write: LateWrite) => void,
): void {
  for (const at of notes()) {
    let write: LateWrite;
    try {
      write = JSON.parse(localStorage.getItem(at) ?? '') as LateWrite;
    } catch {
      localStorage.removeItem(at);
      continue;
    }
    if (write.projectId !== projectId) continue;
    if (JSON.stringify(read(write) ?? null) === JSON.stringify(write.before ?? null)) save(write);
    localStorage.removeItem(at);
  }
}
