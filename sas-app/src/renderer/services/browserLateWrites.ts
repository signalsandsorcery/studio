/**
 * The last edits of a page that is being left. An edit waits for the project's lock, and a page that is closed, loaded
 * again or ended by the browser is gone before the lock answers. So every edit is noted when it is asked for, without the
 * lock and without touching the song, and the note goes when the edit is in the song or refused. What a page leaves behind
 * the next one makes again, through the same call and under the lock, before it shows the song. A page that is still open
 * makes its own edits, so its notes are let be.
 *
 * The new scenes and tracks of an edit take their ids from the note's own, so the repeated edit gives the same song and
 * not one like it.
 *
 * With each note goes a mark of what the edit is about, as it was before. If that has changed since, somebody else edited
 * it: their work stays and the note is dropped. So a deleted track is never brought back, and one that was edited is
 * never deleted.
 */
import { browserStorageKey } from './browserClerkLoader';
import { BUS_FX_CALLS, TRACK_FX_CALLS } from './browserFxCalls';
import { withEditIds, type EditIds } from './browserIds';
import type { BrowserPluginStateStore } from './browserPluginState';
import type { BrowserProjectState } from './browserProjectPersistence';
import { rejected } from './browserProjectSession';

const prefix = `${browserStorageKey('sas-browser-late-write')}:`;
/** How often a page that is behind at its start loads itself again, one time after the other. */
const STARTS = 3;
const startsKey = `${prefix}starts`;
/** A note whose edit fails at this many starts is given up. */
const TRIES = 3;
/** Each open page holds a lock of this name and its own id, so that others know that it is there. */
const pageLock = `${prefix}page:`;
const thisPage = crypto.randomUUID();
/** How long a page waits at its start for the edits of another open one. */
const OTHERS_MS = 5000;

export interface SongNow {
  projectId(): string;
  state(): BrowserProjectState;
  plugins: BrowserPluginStateStore;
}
/** What a page does whose song was saved elsewhere since it read it. */
export interface Behind {
  isBehind(): boolean;
  /** Load the page again. */
  startAgain(): void;
}
type Args = readonly unknown[];
type About = (song: SongNow, args: Args) => unknown;

interface Note {
  projectId: string;
  /** `area.call` of the page's API. */
  path: string;
  args: unknown[];
  at: number;
  before: string;
  tries?: number;
  /** The page that asked. */
  page?: string;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const sceneOf = (song: SongNow, id: unknown) => {
  const state = song.state();
  return state.scenes[text(id) || state.activeSceneId || ''];
};
const sceneIds: About = (song) => Object.keys(song.state().scenes);
/** The older forms of some calls name the project first. */
const lastId = (args: Args): string => text(args[1]) || text(args[0]);

/** What each edit is about. A call that is not here is not noted. */
const PAGE_EDITS: Readonly<Record<string, About>> = {
  'projectBinding.saveTempo': (song) => song.state().bpm,
  'projectBinding.saveSceneChordProgression': (song, [params]) => {
    const scene = sceneOf(song, (params as { sceneId?: unknown } | undefined)?.sceneId);
    return [scene?.key, scene?.chords, scene?.genre];
  },
  'projectBinding.saveSceneGenre': (song, args) => sceneOf(song, args[0])?.genre,
  'projectBinding.saveSceneContractPrompt': (song, args) => sceneOf(song, args[0])?.contractPrompt,
  'projectBinding.createScene': sceneIds,
  'projectBinding.duplicateScene': sceneIds,
  'projectBinding.deleteScene': (song, args) => {
    const id = lastId(args);
    return [song.state().scenes[id], song.plugins.listSceneTracks(id).map((t) => song.plugins.captureTrack(t.pluginId, t.id, id))];
  },
  'loopProject.updateSceneDisplayName': (song, [scene]) => sceneOf(song, scene)?.name,
  'scene.setBars': (song, [scene]) => sceneOf(song, scene)?.bars,
  'scene.setTimeSignature': (song, [scene]) => sceneOf(song, scene)?.timeSignature,
  'arrangement.applyOps': (song) => song.state().arrangement,
};

type PanelAbout = (song: SongNow, plugin: string, scene: string, args: Args) => unknown;
const trackField = (field: 'name' | 'role' | 'volume' | 'pan' | 'muted' | 'soloed'): PanelAbout =>
  (song, plugin, scene, [track]) => song.plugins.getTrackInfo(plugin, text(track), scene)?.[field];
const wholeTrack: PanelAbout = (song, plugin, scene, [track]) => song.plugins.captureTrack(plugin, text(track), scene);
const trackIds: PanelAbout = (song, _plugin, scene) => song.plugins.listSceneTracks(scene).map((t) => t.id);
const notes: PanelAbout = (song, plugin, scene, [track]) => song.plugins.get(plugin, `track:${text(track)}:midi`, scene);
const trackMeta = (field: 'fx' | 'volumeLane'): PanelAbout => (song, plugin, scene, [track]) =>
  song.plugins.getTrackInfo(plugin, text(track), scene)?.meta?.[field];
const bus: PanelAbout = (song, plugin, scene) => song.state().scenes[scene]?.panelBuses?.[plugin];
const PANEL_EDITS: Readonly<Record<string, PanelAbout>> = {
  setSceneData: (song, plugin, scene, args) => song.plugins.get(plugin, text(args[1]), text(args[0]) || scene),
  writeMidiClip: notes, clearMidi: notes,
  setTrackName: trackField('name'), setTrackRole: trackField('role'), setTrackVolume: trackField('volume'), setTrackPan: trackField('pan'),
  setTrackMute: trackField('muted'), setTrackSolo: trackField('soloed'),
  createTrack: trackIds, addTrack: trackIds, duplicateTrack: trackIds, reorderTracks: trackIds,
  deleteTrack: wholeTrack, removeTrack: wholeTrack,
  setTrackVolumeAutomation: trackMeta('volumeLane'), copyTrackFxFrom: trackMeta('fx'),
  ...Object.fromEntries([...TRACK_FX_CALLS].filter(([, edit]) => edit !== 'edit' && edit !== 'params').map(([call]) => [call, trackMeta('fx')])),
  ...Object.fromEntries([...BUS_FX_CALLS].filter(([, edit]) => edit !== 'edit' && edit !== 'params').map(([call]) => [call, bus])),
  setPanelBusVolume: bus, setPanelBusMute: bus, setPanelBusSolo: bus, setPanelBusSidechain: bus, setPanelBusMotion: bus, disengagePanelBus: bus,
};

function aboutOf(path: string, args: Args): About | null {
  if (path !== 'pluginHost.invoke') return Object.hasOwn(PAGE_EDITS, path) ? PAGE_EDITS[path] : null;
  const [plugin, method, own, scene] = args;
  const about = Object.hasOwn(PANEL_EDITS, text(method)) ? PANEL_EDITS[text(method)] : null;
  return about && ((song) => about(song, text(plugin), text(scene), Array.isArray(own) ? own : []));
}

/** Short, so that a note about a large song still finds room in the storage. */
function markOf(value: unknown): string {
  const all = JSON.stringify(value ?? null);
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < all.length; i += 1) {
    const c = all.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  return `${all.length}:${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}
const mark = (song: SongNow, note: Pick<Note, 'path' | 'args'>): string => markOf(aboutOf(note.path, note.args)?.(song, note.args));

let gone = false;
const waiting = new Set<{ noteNow(): void }>();
const noteAll = (): void => { for (const one of [...waiting]) one.noteNow(); };

/** Called once, when Web's own host is installed: before every listener of the page, so a panel that saves in its own `pagehide` finds the mark set. */
export function watchPageLeaving(): void {
  window.addEventListener('pagehide', () => { gone = true; noteAll(); }, true);
  window.addEventListener('pageshow', () => { gone = false; }, true);
  document.addEventListener('visibilitychange', () => { if (pageIsLeaving()) noteAll(); }, true);
  // Refused only when the page goes.
  void navigator.locks?.request(pageLock + thisPage, () => new Promise<void>(() => undefined)).catch(() => undefined);
}

/** The page is hidden or going: a write that waits for the project's lock may never run. */
export const pageIsLeaving = (): boolean => gone || document.visibilityState === 'hidden';

let count = 0;
const noted = new Map<string, Note>();
const keep = (key: string, note: Note): void => {
  try {
    localStorage.setItem(key, JSON.stringify(note));
    noted.set(key, note);
  } catch { /* storage is full: the real write still runs if the page lives long enough */ }
};

/** The song needs the room that this page's notes take. Whether there were any. */
export function dropNotesForRoom(): boolean {
  const some = noted.size > 0;
  for (const key of noted.keys()) localStorage.removeItem(key);
  noted.clear();
  return some;
}

/** What an edit is about: all but the value it gives. */
function subjectOf(song: SongNow, path: string, args: Args): string {
  const own = path === 'pluginHost.invoke' ? (args[2] as unknown[]) : args;
  return JSON.stringify([path, song.projectId(), ...(own === args ? [] : args.slice(0, 2)), own.slice(0, own.length > 1 ? -1 : undefined)]);
}

/**
 * Edits that are made and wait to be stored, by what they are about: the steps of a moving fader. The note of the last one
 * stays until then, with the mark of what is stored, because that is what the next page finds.
 */
const unstored = new Map<string, { key: string; before: string }>();
const markStored = (song: SongNow, note: Pick<Note, 'path' | 'args'>): string =>
  (unstored.size > 0 ? unstored.get(subjectOf(song, note.path, note.args))?.before : undefined) ?? mark(song, note);
/** What is still noted follows what the song has now. */
function markAgain(song: SongNow): void {
  for (const [key, note] of noted) {
    const before = markStored(song, note);
    if (before !== note.before) keep(key, { ...note, before });
  }
}
/** The song is stored with all that was made, or a full storage took it back. Without steps that waited, it is the store of an edit whose own note is still there: its end marks the others. */
export function songIsStored(song: SongNow): void {
  if (unstored.size === 0) return;
  for (const { key } of unstored.values()) {
    localStorage.removeItem(key);
    noted.delete(key);
  }
  unstored.clear();
  markAgain(song);
}

/** Edits that a panel has not asked for yet, by what they change. */
const soon = new Map<string, { key: string; call: string }>();

/** Notes an edit that the page will ask for in a moment. The last one about the same thing counts, and the call itself takes the note over. */
export function noteEditSoon(song: SongNow, path: string, args: unknown[]): () => void {
  if (!aboutOf(path, args)) return () => {};
  const about = subjectOf(song, path, args);
  const key = soon.get(about)?.key ?? prefix + crypto.randomUUID();
  const entry = { key, call: JSON.stringify([path, args]) };
  soon.set(about, entry);
  count += 1;
  keep(key, { projectId: song.projectId(), path, args, page: thisPage, at: Date.now() * 1000 + (count % 1000), before: markStored(song, { path, args }) });
  return () => {
    if (soon.get(about) !== entry) return;
    soon.delete(about);
    localStorage.removeItem(key);
    noted.delete(key);
  };
}
/** The note of exactly this call, which is the call's from now on. */
function takeOver(path: string, args: unknown[]): string | null {
  if (soon.size === 0) return null;
  const call = JSON.stringify([path, args]);
  for (const [about, entry] of soon) {
    if (entry.call !== call) continue;
    soon.delete(about);
    return noted.has(entry.key) ? entry.key : null;
  }
  return null;
}
/** The ids that the edit of this note gives. */
const idsOf = (key: string): EditIds => ({ seed: key.slice(prefix.length), drawn: 0 });

/** Notes an edit until it is done. Call the result with whether it was made, and whether it waits to be stored. Other calls are let be. */
export function holdLateEdit(song: SongNow, path: string, args: unknown[]): ((made: boolean, waits?: boolean) => void) & { ids?: EditIds } {
  if (!aboutOf(path, args)) return () => {};
  const projectId = song.projectId();
  let key = takeOver(path, args);
  const one = {
    noteNow: (): void => {
      if (key || projectId !== song.projectId()) return;
      key = prefix + crypto.randomUUID();
      count += 1;
      keep(key, { projectId, path, args, page: thisPage, at: Date.now() * 1000 + (count % 1000), before: markStored(song, { path, args }) });
    },
  };
  waiting.add(one);
  one.noteNow();
  const done = (made: boolean, waits = false): void => {
    waiting.delete(one);
    // A page that goes has its writes broken off: that is no refusal, and the next page makes the edit.
    if (!key || (!made && gone)) return;
    const own = made && waits ? noted.get(key) : undefined;
    if (own) {
      const about = subjectOf(song, path, args);
      const last = unstored.get(about);
      if (last) { localStorage.removeItem(last.key); noted.delete(last.key); }
      unstored.set(about, { key, before: last?.before ?? own.before });
    } else {
      localStorage.removeItem(key);
      noted.delete(key);
    }
    markAgain(song);
  };
  return Object.assign(done, key ? { ids: idsOf(key) } : {});
}

function parse(at: string): Note | null {
  try {
    const raw = JSON.parse(localStorage.getItem(at) ?? '') as Partial<Note> & { pluginId?: string; sceneId?: string | null; key?: string; value?: unknown; before?: unknown };
    // A page of an earlier version noted a panel's saved values only.
    if (!raw.path && typeof raw.key === 'string') {
      return { projectId: text(raw.projectId), path: 'pluginHost.invoke', args: [raw.pluginId, 'setSceneData', [raw.sceneId, raw.key, raw.value], raw.sceneId], at: 0, before: markOf(raw.before) };
    }
    return typeof raw.path === 'string' && Array.isArray(raw.args) && aboutOf(raw.path, raw.args) ? (raw as Note) : null;
  } catch {
    return null;
  }
}

/** Other pages that are open and still have notes after a while. A note of theirs is gone in a moment: the edit is in the song then. */
async function notesOfOpenPages(me: string): Promise<ReadonlySet<string | undefined>> {
  const locks = navigator.locks;
  if (!locks?.query) return new Set();
  for (const end = Date.now() + OTHERS_MS; ; await new Promise((next) => { setTimeout(next, 50); })) {
    const pages = new Set(Object.keys(localStorage).filter((name) => name.startsWith(prefix)).map((name) => parse(name)?.page));
    const open = pages.size > 0 ? new Set((await locks.query()).held?.map(({ name }) => name)) : null;
    const theirs = new Set([...pages].filter((page) => page && page !== me && open?.has(pageLock + page)));
    if (theirs.size === 0 || Date.now() > end) return theirs;
  }
}

/** Makes again what a closed page noted for the open song, in its order. When the page is behind, the notes stay as they are for the next start. */
export async function redoLateEdits(song: SongNow, run: (path: string, args: unknown[]) => Promise<unknown>, isBehind = (): boolean => false, me: string = thisPage): Promise<void> {
  if (isBehind()) return;
  const theirs = await notesOfOpenPages(me);
  if (isBehind()) return;
  const open: Array<{ key: string; note: Note }> = [];
  for (const key of Object.keys(localStorage).filter((name) => name.startsWith(prefix))) {
    const note = parse(key);
    if (!note) localStorage.removeItem(key);
    else if (note.projectId === song.projectId() && note.page !== me && !theirs.has(note.page)) open.push({ key, note });
  }
  open.sort((a, b) => a.note.at - b.note.at);
  // All were noted before any of them was made, so all are compared before the first one is.
  const wanted = open.filter(({ key, note }) => {
    if (mark(song, note) === note.before) return true;
    localStorage.removeItem(key);
    return false;
  });
  for (const [i, { key, note }] of wanted.entries()) {
    try {
      await withEditIds(idsOf(key), () => run(note.path, note.args));
      localStorage.removeItem(key);
    } catch {
      // Refused for that alone: what it was compared with is old as well.
      if (isBehind()) return;
      const tries = (note.tries ?? 0) + 1;
      if (tries >= TRIES) localStorage.removeItem(key);
      else keepForLater([{ key, note: { ...note, tries } }]);
    }
    // The page may go again before the rest is made.
    keepForLater(wanted.slice(i + 1).map(({ key: other, note: rest }) => ({ key: other, note: { ...rest, before: mark(song, rest) } })));
  }
}

function keepForLater(rest: ReadonlyArray<{ key: string; note: Note }>): void {
  for (const { key, note } of rest) {
    try { localStorage.setItem(key, JSON.stringify(note)); } catch { /* it stays as it was noted */ }
  }
}

type Calls = Record<string, Record<string, (...args: unknown[]) => Promise<unknown>>>;
/** The page reads the song with these. They wait until the late edits are in it. */
const READS = ['projectBinding.getCurrentProject', 'engineState.getState', 'arrangement.getView', 'arrangement.enterMode'] as const;

/** Puts the notes to work on the page's API: edits are held, late ones made again, and the song is read after that. */
export function keepLateEdits(api: object, song: SongNow, behind?: Behind): void {
  const root = api as Calls;
  const call = (path: string) => {
    const [area, name] = path.split('.');
    return { area: root[area], name };
  };
  const raw = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  for (const path of [...Object.keys(PAGE_EDITS), ...READS, 'pluginHost.invoke']) {
    const { area, name } = call(path);
    if (typeof area?.[name] === 'function') raw.set(path, area[name].bind(area));
  }
  song.plugins.setOnStored(() => songIsStored(song));
  (api as { noteEdit?: unknown }).noteEdit = (path: string, args: unknown[]) => noteEditSoon(song, path, args);
  let ready: Promise<void> | null = null;
  if (Object.keys(localStorage).some((name) => name.startsWith(prefix))) {
    ready = redoLateEdits(song, async (path, args) => raw.get(path)?.(...args), behind?.isBehind).catch(() => undefined).then(() => {
      // The last write of the page that closed can arrive after this one has read the song. Nothing is shown yet, so it reads it again.
      const starts = Number(sessionStorage.getItem(startsKey) ?? 0);
      if (behind?.isBehind() && starts < STARTS) {
        sessionStorage.setItem(startsKey, String(starts + 1));
        behind.startAgain();
        return new Promise<void>(() => undefined);
      }
      sessionStorage.removeItem(startsKey);
      ready = null;
      return undefined;
    });
  }
  for (const [path, run] of raw) {
    const { area, name } = call(path);
    area[name] = async (...given: unknown[]) => {
      const args = path === 'pluginHost.invoke' && !given[3] ? [...given.slice(0, 3), song.state().activeSceneId ?? null, ...given.slice(4)] : given;
      const done = holdLateEdit(song, path, args);
      let made = false;
      try {
        if (ready) await ready;
        const answer = await withEditIds(done.ids ?? null, () => run(...given));
        made = !rejected(answer);
        return answer;
      } finally {
        done(made, song.plugins.hasWaitingSteps());
      }
    };
  }
}
