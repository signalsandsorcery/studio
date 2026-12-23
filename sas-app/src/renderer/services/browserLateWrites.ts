/**
 * The last changes of a page that is being left. An edit waits for the project's lock, and a page that is closed or
 * loaded again is gone before the lock answers. So an edit that still waits then is noted, without the lock and without
 * touching the song, and the next page puts it into the song under the lock.
 */
import { browserStorageKey } from './browserClerkLoader';

const prefix = `${browserStorageKey('sas-browser-late-write')}:`;

/** An edit of one thing: a panel's saved value, a track's notes or fader, a scene's name. */
export interface LateWrite {
  projectId: string;
  pluginId: string;
  sceneId: string | null;
  method: string;
  args: unknown[];
}

interface Note extends LateWrite {
  at: number;
  /** What was saved before: a write is put back only when nobody saved something else since. */
  before: unknown;
}

let gone = false;
const waiting = new Set<{ noteNow(): void }>();
const noteAll = (): void => { for (const one of [...waiting]) one.noteNow(); };

/** Called once, when Web's own host is installed: before every listener of the page, so a panel that saves in its own `pagehide` finds the mark set. */
export function watchPageLeaving(): void {
  window.addEventListener('pagehide', () => { gone = true; noteAll(); }, true);
  window.addEventListener('pageshow', () => { gone = false; }, true);
  document.addEventListener('visibilitychange', () => { if (pageIsLeaving()) noteAll(); }, true);
}

/** The page is hidden or going: a write that waits for the project's lock may never run. */
export const pageIsLeaving = (): boolean => gone || document.visibilityState === 'hidden';

/** `setSceneData(scene, key, value)` is about one key; every other late write is about its first argument. */
const targetOf = (w: LateWrite): string =>
  JSON.stringify([w.projectId, w.pluginId, w.sceneId, w.method === 'clearMidi' ? 'writeMidiClip' : w.method, w.args[0], w.method === 'setSceneData' ? w.args[1] : null]);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

let count = 0;
const noted = new Map<string, Note>();
const keep = (key: string, note: Note): void => {
  try {
    localStorage.setItem(key, JSON.stringify(note));
    noted.set(key, note);
  } catch { /* storage is full: the real write still runs if the page lives long enough */ }
};

/** Holds a write until it is done. If the page is left first, the write is noted. Call the result when it is done or refused. */
export function holdLateWrite(write: LateWrite, read: (write: LateWrite) => unknown): () => void {
  let key: string | null = null;
  const one = {
    noteNow: (): void => {
      if (key) return;
      key = prefix + crypto.randomUUID();
      count += 1;
      keep(key, { ...write, at: Date.now() * 1000 + (count % 1000), before: read(write) });
    },
  };
  waiting.add(one);
  if (pageIsLeaving()) one.noteNow();
  return () => {
    waiting.delete(one);
    if (!key) return;
    localStorage.removeItem(key);
    noted.delete(key);
    // A later write of the same thing now follows this one.
    for (const [other, note] of noted) if (targetOf(note) === targetOf(write)) keep(other, { ...note, before: read(note) });
  };
}

const notes = (): string[] => Object.keys(localStorage).filter(key => key.startsWith(prefix));

export const hasLateWrites = (): boolean => notes().length > 0;

function parse(at: string): Note | null {
  try {
    const raw = JSON.parse(localStorage.getItem(at) ?? '') as Partial<Note> & { key?: string; value?: unknown };
    // A page of an earlier version noted saved values only.
    if (!raw.method && typeof raw.key === 'string') return { ...raw, at: 0, method: 'setSceneData', args: [raw.sceneId, raw.key, raw.value] } as Note;
    return typeof raw.method === 'string' && Array.isArray(raw.args) ? (raw as Note) : null;
  } catch {
    return null;
  }
}

/** Under the project's lock: puts back what a closed page noted for this project and forgets the notes. */
export function restoreLateWrites(projectId: string, read: (write: LateWrite) => unknown, save: (write: LateWrite) => void): void {
  const last = new Map<string, { before: unknown; write: Note; keys: string[] }>();
  const found = notes().flatMap(key => {
    const note = parse(key);
    if (!note) localStorage.removeItem(key);
    return note?.projectId === projectId ? [{ key, note }] : [];
  }).sort((a, b) => a.note.at - b.note.at);
  for (const { key, note } of found) {
    const earlier = last.get(targetOf(note));
    last.set(targetOf(note), { before: earlier ? earlier.before : note.before, write: note, keys: [...(earlier?.keys ?? []), key] });
  }
  for (const { before, write, keys } of last.values()) {
    if (same(read(write), before)) save(write);
    for (const key of keys) localStorage.removeItem(key);
  }
}
