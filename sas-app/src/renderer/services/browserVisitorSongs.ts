/**
 * The songs that a visitor makes before signing in belong to nobody yet. Whoever then signs in from that page takes them
 * along: they move from the visitor's place in this browser to the account's. Signing in anywhere else moves nothing, so
 * on a shared computer nobody finds a stranger's song in the own list.
 *
 * All of it is one step: when anything is in the way, nothing has moved and the songs are where they were, to be seen
 * again after signing out. Audio is kept by its content, for every account of the browser, and need not move.
 */
import { isPlainObject } from './browserStoredRecords';

const MARK = 'studio:v2:visitor-signs-in';
/** An e-mail with a code can take its time. */
const MARK_MS = 30 * 60_000;

const PROJECTS = 'sas-browser-projects';
const ACTIVE = 'sas-browser-active-project';
const REVISION = 'sas-browser-writer-revision';
const TRACKS = 'sas-web-plugin-state-v1';
const SAMPLES = 'sas-samples-v1';
const OWN_SAMPLES = 'sas-own-samples-v1';
/** Not a song's: who was signed in, and how often a page started. */
const LEFT_BEHIND = new Set(['sas-auth_token', 'sas-browser-late-write:starts']);

/** The visitor's page is asked for the sign-in. */
export function noteVisitorSignsIn(storage: Storage = localStorage): void {
  try { storage.setItem(MARK, String(Date.now())); } catch { /* full: the songs stay where they are */ }
}

type Row = Record<string, unknown>;
const rows = (text: string | null): Row[] => {
  const list: unknown = JSON.parse(text ?? '[]');
  if (!Array.isArray(list) || !list.every((row) => isPlainObject(row) && typeof row.id === 'string')) throw Error('not a list');
  return list;
};
const joined = (own: string | null, theirs: string): string => {
  const list = rows(own);
  return JSON.stringify([...list, ...rows(theirs).filter(({ id }) => !list.some((row) => row.id === id))]);
};
const joinedPacks = (own: string | null, theirs: string): string => {
  if (own === null) return theirs;
  const [a, b] = [JSON.parse(own), JSON.parse(theirs)] as { packs: Row[] }[];
  const name = ({ kind, slug }: Row): string => JSON.stringify([kind, slug]);
  return JSON.stringify({ ...b, ...a, packs: [...a.packs, ...b.packs.filter((pack) => !a.packs.some((p) => name(p) === name(pack)))] });
};

/** The open song's tracks have a place of their own: they are put beside those of the other songs, as when another one is opened. */
function closed(text: string | null, active: string | null): [string, string] | null {
  if (text === null) return null;
  const { tracks, kv, projectId = active } = JSON.parse(text) as { tracks: unknown; kv: unknown; projectId?: string | null };
  if (!Array.isArray(tracks) || !isPlainObject(kv)) throw Error('not a song');
  return projectId ? [`${TRACKS}::${projectId}`, JSON.stringify({ tracks, kv })] : null;
}

/**
 * Moves the visitor's songs when this sign-in came from their page. `from` and `to` are the beginnings of the visitor's
 * and the account's keys. 'kept': they could not be moved and are still the visitor's.
 */
export function bringVisitorSongs(from: string, to: string, storage: Storage = localStorage): 'none' | 'brought' | 'kept' {
  const asked = Number(storage.getItem(MARK) ?? NaN);
  if (!(Math.abs(Date.now() - asked) < MARK_MS)) { storage.removeItem(MARK); return 'none'; }
  const before = new Map<string, string | null>();
  try {
    const visitor = new Map(Array.from({ length: storage.length }, (_, i) => storage.key(i) ?? '')
      .filter((key) => key.startsWith(from)).map((key) => [key.slice(from.length), storage.getItem(key) ?? '']));
    const own = (key: string): string | null => storage.getItem(to + key);
    const songs = rows(visitor.get(PROJECTS) ?? null);
    if (songs.length === 0) { storage.removeItem(MARK); return 'none'; }
    const ownSongs = rows(own(PROJECTS));
    if (songs.some(({ id }) => ownSongs.some((song) => song.id === id))) throw Error('two songs with one id');

    const writes = new Map<string, string>();
    for (const [key, text] of visitor) {
      if (LEFT_BEHIND.has(key) || key === ACTIVE || key === REVISION || key === TRACKS) continue;
      if (key === PROJECTS || key === SAMPLES) writes.set(key, joined(own(key), text));
      else if (key === OWN_SAMPLES) writes.set(key, joinedPacks(own(key), text));
      else if (own(key) === null) writes.set(key, text);      // a setting of the account's stays the account's
    }
    const ownOpen = closed(own(TRACKS), own(ACTIVE));
    if (ownOpen) writes.set(...ownOpen);
    const active = visitor.get(ACTIVE) ?? null;
    const open = closed(visitor.get(TRACKS) ?? null, active);
    if (open) writes.set(...open);
    if (active) {
      writes.set(ACTIVE, active);
      // The page reads the open song's tracks from their own place, and finds none when that is missing.
      const { settings } = JSON.parse(own(TRACKS) ?? visitor.get(TRACKS) ?? '{}') as { settings?: unknown };
      const shown = writes.get(`${TRACKS}::${active}`) ?? '{"tracks":[],"kv":{}}';
      writes.set(TRACKS, JSON.stringify({ ...JSON.parse(shown) as Row, settings: settings ?? {}, projectId: active }));
    }
    writes.set(REVISION, crypto.randomUUID());                // the account's other open pages read their song again

    for (const [key, text] of writes) {
      before.set(key, own(key));
      storage.setItem(to + key, text);
      if (own(key) !== text) throw Error('not stored');
    }
    // The list goes first: a page that dies here has moved the songs, and does not move them twice.
    for (const key of [PROJECTS, ...visitor.keys()]) storage.removeItem(from + key);
    storage.removeItem(MARK);
    return 'brought';
  } catch (error) {
    for (const key of before.keys()) storage.removeItem(to + key);      // room first
    for (const [key, text] of before) if (text !== null) storage.setItem(to + key, text);
    console.warn('[studio] The songs from before signing in stay where they are:', error);
    return 'kept';
  }
}
