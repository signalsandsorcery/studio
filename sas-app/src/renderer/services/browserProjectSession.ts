import { browserStorageKey } from './browserClerkLoader';
import { currentEditIds, withEditIds } from './browserIds';
import { STORAGE_FULL, storageErrorWords, tellRefusedWrite } from './browserStoredRecords';

export const activeProjectKey = browserStorageKey('sas-browser-active-project');
const revisionKey = browserStorageKey('sas-browser-writer-revision');
/** The project the browser opens next: a page that is still current shows this one. */
export const activeProjectId = (): string => localStorage.getItem(activeProjectKey) || 'browser-default';
const stale = 'This project changed in another tab. Reload Studio before editing.';

// Use the same IndexedDB fence even when only one tab exposes Web Locks.
// No project data is mirrored into this database. A write that cannot
// acquire its fence must never fall through to an uncoordinated mutation.
function exclusive<T>(apply: () => T): Promise<T> {
  if (typeof indexedDB === 'undefined') {
    if (navigator.locks?.request) return navigator.locks.request(revisionKey, apply);
    throw Error('Cannot safely coordinate project storage in this browser.');
  }
  return new Promise<T>((resolve, reject) => {
    let blocked = false;
    const request = indexedDB.open('sas-studio-writers', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('writers');
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(Error('Project storage is busy. Close other Studio tabs.'));
    };
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (blocked) return;
        const tx = db.transaction('writers', 'readwrite');
        tx.onabort = () => reject(tx.error ?? Error('Project storage was interrupted'));
        const ready = tx.objectStore('writers').get(revisionKey);
        ready.onsuccess = () => {
          try { resolve(apply()); } catch (error) { reject(error); }
        };
      } catch (error) {
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

/** A call that was answered with a refusal. */
export function rejected(result: unknown): boolean {
  return result === false || (!!result && typeof result === 'object' &&
    (('success' in result && result.success === false) || ('ok' in result && result.ok === false)));
}

let opened: BrowserProjectSession | null = null;
/** The project this page works on, also when another tab has opened a different one since. */
export const openProjectId = (): string => opened?.id() ?? activeProjectId();
/** Another tab saved or switched the project since this one read it: every edit here is refused until a reload. */
export const changedInAnotherTab = (): boolean => !!opened && !opened.isCurrent();

/** A tab owns the revision it opened, never the last pointer another tab wrote. */
export class BrowserProjectSession {
  private revision = localStorage.getItem(revisionKey);
  private bound = activeProjectId();
  private generation = 0;
  private openingId = crypto.randomUUID();

  /** Runs under the fence before every edit but a drag's own steps: stores what such steps left waiting. */
  beforeEdit?: () => void;

  /** Runs after every edit that was saved, but a drag's own steps. */
  afterEdit?: () => void;

  /** Runs after each of a drag's own steps. */
  afterStep?: () => void;

  /** The storage is full: gives back what is not the song's, and says whether that was anything. */
  makeRoom?: () => boolean;

  id = (): string => this.bound;
  getOpeningId = (): string => this.openingId;

  prepareOpeningFence(): { projectId: string; openingId: string } {
    this.assertCurrent();
    return { projectId: this.bound, openingId: this.openingId };
  }

  assertOpening(fence: { projectId: string; openingId: string }): void {
    this.assertCurrent();
    if (fence.projectId !== this.bound || fence.openingId !== this.openingId) {
      throw Error('STALE_OPENING: Another song was opened in the meantime, so this was not done.');
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-this-alias -- the page has one session, and others ask for it
  constructor() { opened = this; }

  isCurrent(): boolean {
    return this.revision === localStorage.getItem(revisionKey) && this.bound === activeProjectId();
  }

  assertCurrent(): void {
    if (!this.isCurrent()) throw Error(stale);
  }

  // Protect a delayed edit even across A → B → A in the same tab. The
  // caller checks its own inputs under the lock so unrelated local changes
  // (e.g. a fader during a dry render) can proceed.
  prepareWrite() {
    this.assertCurrent();
    const generation = this.generation;
    return <T>(apply: () => T) => this.write(apply, generation);
  }

  // Call only after a successful binding transaction, before notifying listeners.
  adopt(id: string): void {
    ++this.generation;
    this.openingId = crypto.randomUUID();
    this.bound = id;
  }

  /** Every edit comes through here, so here a full or unreadable storage is told to the user. */
  async write<T>(apply: () => T, generation = this.generation, step = false): Promise<T> {
    const ids = currentEditIds(); // those of the call that asks: when its turn comes, others have asked since
    try {
      const run = () => this.apply(() => withEditIds(ids, apply), generation, step);
      const full = (reason: unknown): boolean => storageErrorWords(reason) === STORAGE_FULL && !!this.makeRoom?.();
      const first = await run().catch((error: unknown) => { if (full(error)) return run(); throw error; });
      const result = rejected(first) && full((first as { error?: unknown }).error) ? await run() : first;
      if (rejected(result)) tellRefusedWrite((result as { error?: unknown }).error);
      else if (step) this.afterStep?.();
      else this.afterEdit?.();
      return result;
    } catch (error) {
      const words = storageErrorWords(error);
      tellRefusedWrite(words);
      throw error instanceof Error && error.message === words ? error : new Error(words);
    }
  }

  /** Resolves once every edit made before this call is saved or refused. Storage that cannot be reached holds nobody up. */
  settled = async (): Promise<void> => {
    try { await exclusive(() => undefined); } catch { /* The edit itself has told the musician. */ }
  };

  /** One step of a drag: it leaves the steps before it waiting. */
  writeStep = <T>(apply: () => T): Promise<T> => this.write(apply, this.generation, true);

  /** For a page that is going and cannot wait for the fence. A tab that is behind stores nothing. */
  writeBeforeLeaving(apply: () => void): void {
    if (this.isCurrent()) this.reserve(apply);
  }

  private apply<T>(apply: () => T, generation: number, step: boolean): Promise<T> {
    return exclusive(() => {
      if (generation !== this.generation) throw Error('Another song was opened in the meantime, so this was not done.');
      this.assertCurrent();
      return this.reserve(() => {
        if (!step) this.beforeEdit?.();
        return apply();
      });
    });
  }

  private reserve<T>(apply: () => T): T {
    // Reserve the next revision before changing any project bytes. A page
    // returning to A after A → B → A must still detect that it is stale.
    const previous = this.revision;
    const next = crypto.randomUUID();
    localStorage.setItem(revisionKey, next);
    this.revision = next;
    let accepted = false;
    try {
      const result = apply();
      accepted = !rejected(result);
      return result;
    } finally {
      if (!accepted) {
        if (previous === null) localStorage.removeItem(revisionKey);
        else localStorage.setItem(revisionKey, previous);
        this.revision = previous;
      }
    }
  }
}
