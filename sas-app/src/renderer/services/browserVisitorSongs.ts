/**
 * The songs that a visitor makes before signing in belong to nobody yet. Whoever then signs in from that page takes them
 * along: they move from the visitor's place in this browser to the account's. Signing in anywhere else moves nothing, so
 * on a shared computer nobody finds a stranger's song in the own list.
 *
 * All of it is one step: when anything is in the way, nothing has moved and the songs are where they were, to be seen
 * again after signing out. Audio is kept by its content, for every account of the browser, and need not move.
 */
import { expandChordsToBeats } from '../../music-engine/services/contract-prompt-pure';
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
const STARTER_ID = 'browser-default';
const PROJECT_STATE_PREFIX = 'sas_browser_project_state::';
const STEM_PREFIX = 'sas-stem-v1:';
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

const UNTOUCHED_STARTER_NAMES = new Set(['Starter Project', 'Untitled Project', 'Untitled Song']);
const DEFAULT_STARTER_CHORDS = expandChordsToBeats(['C:maj', 'A:min', 'F:maj', 'G:maj'], 4, 4);

function isDefaultAutoArrangement(arrangement: unknown, firstSceneId: unknown): boolean {
  if (!isPlainObject(arrangement)) return false;
  if (arrangement.id !== `auto-${STARTER_ID}`) return false;
  const instances = isPlainObject(arrangement.instances) ? Object.values(arrangement.instances) : null;
  if (!instances || instances.length !== 1) return false;
  const only = instances[0];
  if (!isPlainObject(only)) return false;
  if (typeof firstSceneId === 'string' && only.sceneId !== undefined && only.sceneId !== firstSceneId) {
    return false;
  }
  return true;
}

function hasVisitorStarterWork(visitor: Map<string, string>, songs: Row[]): boolean {
  const starterRow = songs.find((row) => row.id === STARTER_ID);
  if (typeof starterRow?.name === 'string') {
    const trimmedName = starterRow.name.trim();
    if (trimmedName && !UNTOUCHED_STARTER_NAMES.has(trimmedName)) return true;
  }

  for (const key of visitor.keys()) {
    if (
      key.endsWith(`::${STARTER_ID}`) &&
      key !== `${PROJECT_STATE_PREFIX}${STARTER_ID}` &&
      key !== `${TRACKS}::${STARTER_ID}`
    ) {
      return true;
    }
    if (key.startsWith(STEM_PREFIX)) {
      try {
        const tuple = JSON.parse(key.slice(STEM_PREFIX.length)) as unknown;
        if (Array.isArray(tuple) && tuple[0] === STARTER_ID) return true;
      } catch {
        return true;
      }
    }
  }

  const active = visitor.get(ACTIVE) ?? STARTER_ID;
  for (const raw of [
    active === STARTER_ID ? visitor.get(TRACKS) : undefined,
    visitor.get(`${TRACKS}::${STARTER_ID}`),
  ]) {
    if (!raw) continue;
    let parsed: { tracks?: unknown; kv?: unknown; projectId?: string | null };
    try {
      parsed = JSON.parse(raw) as { tracks?: unknown; kv?: unknown; projectId?: string | null };
    } catch {
      return true;
    }
    if ((parsed.projectId ?? STARTER_ID) !== STARTER_ID && raw === visitor.get(TRACKS)) continue;
    if (Array.isArray(parsed.tracks) && parsed.tracks.length > 0) return true;
    if (isPlainObject(parsed.kv) && Object.keys(parsed.kv).length > 0) return true;
  }

  const rawState = visitor.get(`${PROJECT_STATE_PREFIX}${STARTER_ID}`);
  if (!rawState) return false;
  let state: {
    bpm?: unknown;
    arrangement?: unknown;
    arrangementEdited?: unknown;
    scenes?: Record<string, Record<string, unknown>>;
  };
  try {
    state = JSON.parse(rawState) as typeof state;
  } catch {
    return true;
  }
  if (typeof state.bpm === 'number' && state.bpm !== 120) return true;
  if (state.arrangementEdited === true) return true;
  const scenes = isPlainObject(state.scenes) ? Object.values(state.scenes) : [];
  if (scenes.length > 1) return true;
  const first = scenes[0];
  if (state.arrangement !== undefined && !isDefaultAutoArrangement(state.arrangement, isPlainObject(first) ? first.id : undefined)) {
    return true;
  }
  if (!isPlainObject(first)) return false;
  if (typeof first.name === 'string' && first.name.trim() && first.name.trim() !== 'Scene 1') return true;
  if (typeof first.bars === 'number' && first.bars !== 4) return true;
  if (typeof first.timeSignature === 'string' && first.timeSignature !== '4/4') return true;
  if (typeof first.genre === 'string' && first.genre !== 'Electronic') return true;
  if (typeof first.contractPrompt === 'string' && first.contractPrompt !== 'Starter groove in C major') return true;
  if (isPlainObject(first.key) && (first.key.tonic !== 'C' || first.key.mode !== 'major')) return true;
  if (Array.isArray(first.chords)) {
    if (first.chords.length !== DEFAULT_STARTER_CHORDS.length) return true;
    if (first.chords.some((ch, i) => ch !== DEFAULT_STARTER_CHORDS[i])) return true;
  }
  return false;
}

function rekeyVisitorStarter(visitor: Map<string, string>, songs: Row[], newId: string): Row[] {
  const updatedSongs = songs.map((row) => (row.id === STARTER_ID ? { ...row, id: newId } : row));
  visitor.set(PROJECTS, JSON.stringify(updatedSongs));
  if ((visitor.get(ACTIVE) ?? STARTER_ID) === STARTER_ID) {
    visitor.set(ACTIVE, newId);
  }
  const openTracks = visitor.get(TRACKS);
  if (openTracks !== undefined) {
    const parsed = JSON.parse(openTracks) as { tracks: unknown; kv: unknown; projectId?: string | null; settings?: unknown };
    if (!Array.isArray(parsed.tracks) || !isPlainObject(parsed.kv)) throw Error('not a song');
    if ((parsed.projectId ?? STARTER_ID) === STARTER_ID) {
      visitor.set(TRACKS, JSON.stringify({ ...parsed, projectId: newId }));
    }
  }
  for (const [key, text] of [...visitor.entries()]) {
    if (key.endsWith(`::${STARTER_ID}`)) {
      const prefix = key.slice(0, -(STARTER_ID.length + 2));
      visitor.delete(key);
      if (key.startsWith(PROJECT_STATE_PREFIX)) {
        const parsedState = JSON.parse(text) as Row;
        visitor.set(`${prefix}::${newId}`, JSON.stringify({ ...parsedState, projectId: newId }));
      } else {
        visitor.set(`${prefix}::${newId}`, text);
      }
    } else if (key.startsWith(STEM_PREFIX)) {
      try {
        const tuple = JSON.parse(key.slice(STEM_PREFIX.length)) as unknown;
        if (Array.isArray(tuple) && tuple[0] === STARTER_ID) {
          visitor.delete(key);
          visitor.set(`${STEM_PREFIX}${JSON.stringify([newId, ...tuple.slice(1)])}`, text);
        }
      } catch {
        // leave unparseable stem key untouched
      }
    }
  }
  return updatedSongs;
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
    const originalVisitorKeys = [...visitor.keys()];
    const own = (key: string): string | null => storage.getItem(to + key);
    let songs = rows(visitor.get(PROJECTS) ?? null);
    if (songs.length === 0) { storage.removeItem(MARK); return 'none'; }
    const ownSongs = rows(own(PROJECTS));

    // Every visitor and returning account starts with 'browser-default'. When both have it,
    // either re-key a modified visitor 'browser-default' to a fresh ID or drop an untouched stub.
    if (
      songs.some(({ id }) => id === STARTER_ID) &&
      ownSongs.some(({ id }) => id === STARTER_ID)
    ) {
      if (hasVisitorStarterWork(visitor, songs)) {
        songs = rekeyVisitorStarter(visitor, songs, `browser-${crypto.randomUUID()}`);
      } else {
        songs = songs.filter(({ id }) => id !== STARTER_ID);
        visitor.set(PROJECTS, JSON.stringify(songs));
        visitor.delete(`${PROJECT_STATE_PREFIX}${STARTER_ID}`);
        visitor.delete(`${TRACKS}::${STARTER_ID}`);
        const openTracks = visitor.get(TRACKS);
        if (openTracks !== undefined) {
          const parsedOpen = JSON.parse(openTracks) as { projectId?: string | null };
          const openPid = parsedOpen.projectId ?? visitor.get(ACTIVE) ?? STARTER_ID;
          if (openPid === STARTER_ID) {
            visitor.delete(TRACKS);
          }
        }
        if (visitor.get(ACTIVE) === STARTER_ID) {
          const nextActive = typeof songs[0]?.id === 'string' ? songs[0].id : null;
          if (nextActive) visitor.set(ACTIVE, nextActive);
          else visitor.delete(ACTIVE);
        }
        if (songs.length === 0) {
          for (const key of [PROJECTS, ...originalVisitorKeys]) storage.removeItem(from + key);
          storage.removeItem(MARK);
          return 'none';
        }
      }
    }

    if (songs.some(({ id }) => ownSongs.some((song) => song.id === id))) throw Error('two songs with one id');

    const allowedSongIds = new Set(songs.map((row) => String(row.id)));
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
    if (open && allowedSongIds.has(open[0].slice(TRACKS.length + 2))) writes.set(...open);
    if (active && allowedSongIds.has(active)) {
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
    for (const key of [PROJECTS, ...originalVisitorKeys]) storage.removeItem(from + key);
    storage.removeItem(MARK);
    return 'brought';
  } catch (error) {
    for (const key of before.keys()) storage.removeItem(to + key);      // room first
    for (const [key, text] of before) if (text !== null) storage.setItem(to + key, text);
    console.warn('[studio] The songs from before signing in stay where they are:', error);
    return 'kept';
  }
}
