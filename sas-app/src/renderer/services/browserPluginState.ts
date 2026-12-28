import { SLIDER_UNITY } from '../../shared/utils/volume-conversion';
import { getWebSynthPresetById, getWebSynthPresets, resolveDefaultWebSynthPreset } from '../../shared/audio/webSynthPresets';
import { isSurgeAvailable, shuffleSurgePreset } from './browserSurgePresets';
import { resolveTrackSynthInstrumentId } from './browserTrackSound';
import { shufflePresetForInstrument } from './browserWasmInstruments';
import { browserStorageKey } from './browserClerkLoader';
import { trackNameFor } from './browserTrackNames';
import { activeProjectId as activeId, activeProjectKey as ACTIVE_PROJECT } from './browserProjectSession';
import { ownDrumPreset, ownPitchedPreset, ownSoundDigest } from '../../shared/audio/own-sounds';
import { instrumentFolders, presetForSample } from './browserGrimoireSampler';
/**
 * In-memory + localStorage-backed plugin host state for Web Lab browser mode.
 * Supports track lifecycle (addTrack/removeTrack/listSceneTracks/getSceneTracks/
 * updateTrack/setTrackMix) and scoped key-value persistence (save/delete/get).
 */

import { PluginError } from '../../shared/types/plugin-sdk.types';
import type { VolumeLanePoint } from '../../shared/sasplay/volume-lane';
import { presetCategoryOf } from '../../shared/utils/preset-category';
import { UNSAFE_OBJECT_KEYS } from '../../shared/utils/safe-object-keys';
import { newBrowserEntityId } from './browserIds';
import { unreadableProjectText } from './browserProjectPersistence';
import { isPlainObject, PROJECT_UNREADABLE, storageErrorWords } from './browserStoredRecords';

/** Desktop's DEFAULT_MAX_TRACKS_PER_PLUGIN. */
export const MAX_TRACKS_PER_PANEL = 16;
const STORAGE_KEY = browserStorageKey('sas-web-plugin-state-v1');
const UNSAFE_KEYS = UNSAFE_OBJECT_KEYS;
/** The scene data key of a panel's own row order: the same key as Desktop's (main/services/core-host-methods.ts). */
export const PANEL_TRACK_ORDER_KEY = 'panelTrackOrder';

export interface BrowserPluginTrack {
  id: string;
  dbId?: string;
  altGroupId?: string | null;
  altGroupOrder?: number | null;
  pluginId: string;
  sceneId: string;
  name: string;
  role: string | null;
  contentType: 'midi' | 'sample' | 'audio';
  volume: number;
  pan: number;
  muted: boolean;
  soloed: boolean;
  createdAt: string;
  updatedAt: string;
  meta?: Record<string, unknown>;
}

export interface PluginSnapshot {
  tracks: BrowserPluginTrack[];
  kv: Record<string, unknown>;
}

/** One track's place in an alternatives group; both values are null when it is in none. */
export interface AltMembershipWrite {
  trackId: string;
  altGroupId: string | null;
  altGroupOrder: number | null;
}

export interface RemovedTrack {
  track: BrowserPluginTrack;
  index: number;
  entries: [string, unknown][];
}

/** The tracks of one scene with their places in the list, and everything the panels keep for it. */
export interface HeldSceneTracks {
  tracks: { track: BrowserPluginTrack; index: number }[];
  entries: [string, unknown][];
}

interface PersistedPluginState extends PluginSnapshot {
  projectId?: string;
  settings?: Record<string, Record<string, unknown>>;
}

export const pluginSnapshotKey = (id: string): string => STORAGE_KEY + '::' + id;
/** Where the tracks that could not be read are kept once their project is left: its last save stays beside them. */
export const leftUnreadKey = (id: string): string => STORAGE_KEY + '::unread::' + id;

function readSnapshot(id: string): PluginSnapshot {
  const value = localStorage.getItem(pluginSnapshotKey(id));
  if (!value) return { tracks: [], kv: {} };
  const parsed: PluginSnapshot = JSON.parse(value);
  if (!Array.isArray(parsed?.tracks) || !parsed.kv || typeof parsed.kv !== 'object' || Array.isArray(parsed.kv)) {
    throw new Error('Invalid saved project tracks');
  }
  return parsed;
}

export interface BrowserMetricEntry {
  pluginId: string;
  name: string;
  data: unknown;
  ts: string;
}

const MAX_METRIC_LOG = 100;

function emitBrowserEvent(name: string, detail: Record<string, unknown>): void {
  try {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    }
  } catch {
    // Ignore event dispatch errors in headless/non-DOM environments
  }
}

/** The open project's tracks, or the text that cannot be read as such. */
function readStorage(): PersistedPluginState & { unread?: string } {
  if (typeof localStorage === 'undefined') return { tracks: [], kv: {}, settings: {} };
  let raw: string | null = null;
  let settings: PersistedPluginState['settings'] = {};
  const unreadable = (text: string | null) => ({ tracks: [], kv: {}, settings, unread: text ?? '' });
  try {
    raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { tracks: [], kv: {}, settings: {} };
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return unreadable(raw);
    const { projectId, tracks = [], kv = {} } = parsed;
    if (isPlainObject(parsed.settings)) settings = parsed.settings as PersistedPluginState['settings'];
    if (projectId && projectId !== activeId()) {
      raw = localStorage.getItem(pluginSnapshotKey(activeId()));
      return { ...readSnapshot(activeId()), settings };
    }
    if (!Array.isArray(tracks) || !isPlainObject(kv)) return unreadable(raw);
    return { tracks, kv, settings };
  } catch {
    return unreadable(raw);
  }
}

function writeStorage(state: PersistedPluginState, projectId = activeId()): void {
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, projectId }));
}

/** A transition that its own step refused, as opposed to one that threw. */
class TransitionRefused extends Error {}

/** Where a scene id would stand, for data of the whole project. No scene has this id. */
const PROJECT_SCOPE = '__project__';

export class BrowserPluginStateStore {
  private tracks: BrowserPluginTrack[] = [];
  private kv = new Map<string, unknown>();
  private settings: Record<string, Record<string, unknown>> = {};
  private metricLog: BrowserMetricEntry[] = [];
  private onTrackRemoved?: (trackId: string) => void;
  /** The stored text that could not be read, and whose it is. Nothing is written over it. */
  private unread: { projectId: string; text: string } | null = null;

  /** Register a cleanup hook invoked when a track is deleted (e.g. AudioEngine track teardown). */
  setOnTrackRemoved(cb?: (trackId: string) => void): void {
    this.onTrackRemoved = cb;
  }

  /** A fader being dragged: the song is stored at its first step, then at most this often. */
  static readonly STEP_SAVE_MS = 500;
  private saveSteps?: () => void;
  private stepping = false;
  private lastStepSaveAt = -Infinity;
  private waiting: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.reload();
  }

  /** Who stores the waiting steps when their time has come. Without one every step is stored at once. */
  setSaveSteps(save: () => void): void {
    this.saveSteps = save;
  }

  /** Runs one step of a drag: storing the whole song may wait a moment, see `flushSteps`. */
  step<T>(apply: () => T): T {
    this.stepping = true;
    try {
      return apply();
    } finally {
      this.stepping = false;
    }
  }

  private onStored?: () => void;
  /** Called when the song was stored, or could not be and was read again: nothing waits then. */
  setOnStored(stored: () => void): void {
    this.onStored = stored;
  }

  hasWaitingSteps(): boolean {
    return this.waiting !== null;
  }

  /** Stores the steps that wait. Every other edit does this first, so its own refusal cannot take them back. */
  flushSteps(): void {
    if (this.waiting !== null) this.persist();
  }

  private stopWaiting(): void {
    if (this.waiting !== null) clearTimeout(this.waiting);
    this.waiting = null;
  }

  private reload(): void {
    const saved = readStorage();
    this.unread = saved.unread === undefined ? null : { projectId: activeId(), text: saved.unread };
    this.tracks = saved.tracks;
    this.kv = new Map(Object.entries(saved.kv));
    this.settings = saved.settings ?? {};
  }

  snapshot(): PluginSnapshot {
    return JSON.parse(JSON.stringify({ tracks: this.tracks, kv: Object.fromEntries(this.kv) }));
  }

  /** The text of this project's tracks when it cannot be read, or null. */
  unreadText(projectId: string): string | null {
    return this.unread?.projectId === projectId ? this.unread.text : null;
  }

  private assertReadable(projectId: string): void {
    if (this.unreadText(projectId) !== null || unreadableProjectText(projectId) !== null) throw new Error(PROJECT_UNREADABLE);
  }

  /**
   * Without a project: the open one's tracks. For a project that opens next, its tracks are written before anything else
   * names it: a page that dies here still has the open project, whose tracks were archived.
   */
  replaceSnapshot(snapshot: PluginSnapshot, projectId = activeId()): { success: boolean; error?: string } {
    try {
      this.assertReadable(projectId);
    } catch (err) {
      return { success: false, error: storageErrorWords(err) };
    }
    return this.show(snapshot, projectId);
  }

  private show(snapshot: PluginSnapshot, projectId = activeId()): { success: boolean; error?: string } {
    try {
      writeStorage({ ...snapshot, settings: this.settings }, projectId);
    } catch (err) {
      return { success: false, error: storageErrorWords(err) };
    }
    this.unread = null;
    this.tracks = snapshot.tracks;
    this.kv = new Map(Object.entries(snapshot.kv));
    return { success: true };
  }

  // The existing account-scoped key remains the active document for older hosts.
  // Archive it under its own project ID before changing the active pointer.
  checkpoint(projectId: string): void {
    if (activeId() !== projectId) throw new Error('Another song was opened in the meantime, so this was not done.');
    this.assertReadable(projectId);
    this.archive(projectId);
  }

  private archive(projectId: string): void {
    localStorage.setItem(pluginSnapshotKey(projectId), JSON.stringify(this.snapshot()));
  }

  /** Before another project opens: this one's tracks are saved, or, when they could not be read, their text is kept. */
  leave(projectId: string): void {
    if (activeId() !== projectId) throw new Error('Another song was opened in the meantime, so this was not done.');
    const text = this.unreadText(projectId);
    if (text === null) this.archive(projectId);
    else if (text && text !== localStorage.getItem(pluginSnapshotKey(projectId))) localStorage.setItem(leftUnreadKey(projectId), text);
  }

  openSnapshot(projectId: string): { success: boolean; error?: string } {
    let snapshot: PluginSnapshot;
    try {
      snapshot = readSnapshot(projectId);
    } catch {
      return this.openUnread(projectId);
    }
    return this.show(snapshot);
  }

  /** Opens a project without its tracks: the open document says that it is no project's, so they are read, and refused, where they are. */
  private openUnread(projectId: string): { success: boolean; error?: string } {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ tracks: [], kv: {}, settings: this.settings, projectId: `not ${projectId}` }));
    } catch (err) {
      return { success: false, error: storageErrorWords(err) };
    }
    this.reload();
    return { success: true };
  }

  // A synchronous compensation boundary for multi-key browser storage operations.
  // Restore the original bytes, including absent entries, before notifying the UI.
  transition<T extends { success: boolean; error?: string }>(
    keys: string[], apply: () => T,
  ): T | { success: false; error: string } {
    const original = new Map<string, string | null>();
    try {
      this.flushSteps();
      for (const key of [STORAGE_KEY, ACTIVE_PROJECT, ...keys]) original.set(key, localStorage.getItem(key));
      const result = apply();
      // A refusal keeps its own words (a code such as scene_not_found stays a code); only a thrown fault is described.
      if (!result.success) throw new TransitionRefused(result.error ?? 'Project switch failed');
      return result;
    } catch (err) {
      let recoveryFailed = false;
      for (const [key, value] of Array.from(original).reverse()) {
        try {
          if (localStorage.getItem(key) === value) continue;
          if (value === null) localStorage.removeItem(key);
          else localStorage.setItem(key, value);
        } catch {
          recoveryFailed = true;
        }
      }
      this.reload();
      if (recoveryFailed) return { success: false, error: 'Project storage recovery failed' };
      return { success: false, error: err instanceof TransitionRefused ? err.message : storageErrorWords(err) };
    }
  }

  private held = false;
  /** An edit that changes several things is stored once: a page that dies meanwhile has stored all of it or nothing. */
  private storedOnce<T>(apply: () => T): T {
    if (this.held) return apply();
    this.held = true;
    let result: T;
    try {
      result = apply();
    } catch (err) {
      this.reload();
      throw err;
    } finally {
      this.held = false;
    }
    this.persist();
    return result;
  }

  private persist(): void {
    if (this.held) return;
    if (this.stepping && this.saveSteps) {
      if (this.waiting !== null) return;
      const due = this.lastStepSaveAt + BrowserPluginStateStore.STEP_SAVE_MS - performance.now();
      if (due > 0) {
        this.waiting = setTimeout(() => this.saveSteps?.(), due);
        return;
      }
    }
    this.stopWaiting();
    this.lastStepSaveAt = performance.now();
    try {
      this.assertReadable(activeId());
      writeStorage({ tracks: this.tracks, kv: Object.fromEntries(this.kv), settings: this.settings });
    } catch (err) {
      this.lastStepSaveAt = -Infinity; // the next step asks the storage again instead of waiting
      this.reload();
      throw new Error(storageErrorWords(err));
    } finally {
      this.onStored?.();
    }
  }

  /** Clear all project tracks and scene-scoped plugin KV data (e.g. on New Project). */
  clearTracksAndSceneData(): void {
    const removedIds = this.tracks.map((t) => t.id);
    this.tracks = [];
    this.kv.clear();
    this.persist();
    if (this.onTrackRemoved) {
      for (const id of removedIds) {
        this.onTrackRemoved(id);
      }
    }
  }

  private sceneKey(activeSceneId?: string | null): string {
    return typeof activeSceneId === 'string' && activeSceneId.trim() ? activeSceneId.trim() : 'default';
  }

  kvKey(pluginId: string, sceneId: string, key: string): string {
    return `${pluginId}::${sceneId}::${key}`;
  }

  /** A panel holds as many tracks in one scene as on Desktop. A song file and an Undo are not held to it. */
  private assertRoom(pluginId: string, sceneId: string): void {
    if (this.tracks.filter(t => t.pluginId === pluginId && t.sceneId === sceneId).length < MAX_TRACKS_PER_PANEL) return;
    throw new PluginError('TRACK_LIMIT_EXCEEDED', `Plugin "${pluginId}" has reached the maximum of ${MAX_TRACKS_PER_PANEL} tracks`,
      { pluginId, maxTracks: MAX_TRACKS_PER_PANEL });
  }

  addTrack(
    pluginId: string,
    opts: Record<string, unknown> = {},
    activeSceneId?: string | null,
  ): BrowserPluginTrack {
    const sceneId = this.sceneKey(
      typeof opts.sceneId === 'string' ? opts.sceneId : activeSceneId,
    );
    const now = new Date().toISOString();
    const contentType =
      opts.contentType === 'sample' || opts.contentType === 'audio' ? opts.contentType : 'midi';
    // `opts.id` is for restoring a known track (tests, a project file): the page API passes none.
    const trackId = typeof opts.id === 'string' && opts.id.trim() ? opts.id.trim() : newBrowserEntityId();
    const dbId = typeof opts.dbId === 'string' && opts.dbId.trim() ? opts.dbId.trim() : trackId;
    const track: BrowserPluginTrack = {
      id: trackId,
      dbId,
      altGroupId: null,
      altGroupOrder: null,
      pluginId,
      sceneId,
      name: typeof opts.name === 'string' && opts.name.trim() ? trackNameFor(opts.name.trim(), this.tracks.map((t) => t.name)) : 'Track',
      role: typeof opts.role === 'string' ? opts.role : null,
      contentType,
      volume: typeof opts.volume === 'number' && Number.isFinite(opts.volume) ? Math.max(0, Math.min(1, opts.volume)) : SLIDER_UNITY,
      pan: typeof opts.pan === 'number' && Number.isFinite(opts.pan) ? Math.max(-1, Math.min(1, opts.pan)) : 0,
      muted: opts.muted === true,
      soloed: opts.soloed === true,
      createdAt: now,
      updatedAt: now,
      ...(opts.meta && typeof opts.meta === 'object' ? { meta: opts.meta as Record<string, unknown> } : {}),
    };
    this.tracks.push(track);
    this.persist();
    return { ...track };
  }

  captureTrack(pluginId: string, trackId: string, scene?: string | null): RemovedTrack | null {
    const index = this.tracks.findIndex(t =>
      t.id === trackId && t.pluginId === pluginId && (!scene || t.sceneId === scene));
    if (index === -1) return null;
    const track = this.tracks[index];
    const prefix = this.kvKey(pluginId, track.sceneId, 'track:' + trackId + ':');
    const entries = Array.from(this.kv).filter(([key]) => key.startsWith(prefix));
    return JSON.parse(JSON.stringify({ track, index, entries }));
  }

  /**
   * Put one track and its saved values (notes, settings) back as `captured` held them, or take the track out when
   * `captured` is null. This is how an edit-history step is applied: no removal hook runs, and the track keeps its id.
   */
  setTrackState(pluginId: string, trackId: string, sceneId: string, captured: RemovedTrack | null): boolean {
    const next = this.snapshot();
    const at = next.tracks.findIndex(t => t.id === trackId && t.pluginId === pluginId && t.sceneId === sceneId);
    if (at !== -1) next.tracks.splice(at, 1);
    const prefix = this.kvKey(pluginId, sceneId, 'track:' + trackId + ':');
    for (const key of Object.keys(next.kv)) if (key.startsWith(prefix)) delete next.kv[key];
    if (captured) {
      next.tracks.splice(Math.min(captured.index, next.tracks.length), 0, captured.track);
      for (const [key, value] of captured.entries) next.kv[key] = value;
    }
    return this.replaceSnapshot(JSON.parse(JSON.stringify(next)) as PluginSnapshot).success;
  }

  /** Give one track these values in place of its own ones. Nothing else is read or copied. False when the track is gone. */
  setTrackMeta(pluginId: string, trackId: string, sceneId: string, meta: NonNullable<BrowserPluginTrack['meta']>): boolean {
    const at = this.tracks.findIndex(t => t.id === trackId && t.pluginId === pluginId && t.sceneId === sceneId);
    if (at === -1) return false;
    this.tracks[at] = { ...this.tracks[at], meta: JSON.parse(JSON.stringify(meta)) };
    this.persist();
    return true;
  }

  restoreTrack(removed: RemovedTrack): boolean {
    if (this.tracks.some(t => t.id === removed.track.id)) return false;
    const next = this.snapshot();
    next.tracks.splice(removed.index, 0, removed.track);
    for (const [k, v] of removed.entries) next.kv[k] = v;
    return this.replaceSnapshot(next).success;
  }

  /**
   * A panel that loads its rows replays the sound it remembers (`restore: true`). A track that has a sound keeps it, as
   * on Desktop: the panel's memory may be of a sound that Undo took back.
   */
  private holdsSound(pluginId: string, [trackId, sound]: unknown[]): boolean {
    if ((sound as { restore?: unknown } | null | undefined)?.restore !== true) return false;
    return this.tracks.some(t => t.id === trackId && t.pluginId === pluginId && typeof t.meta?.presetId === 'string');
  }

  /** The drum panel reads its row's sample from here, so the two never differ. */
  private savePanelSamplePath(pluginId: string, trackId: string, path: unknown): void {
    const track = this.tracks.find(t => t.id === trackId && t.pluginId === pluginId);
    if (track && track.meta?.samplePath === path) this.save(pluginId, `track:${track.dbId ?? track.id}:samplePath`, path, track.sceneId);
  }

  removeTrack(pluginId: string, trackId: string, activeSceneId?: string | null): { success: boolean; removed: boolean } {
    const sceneId = this.sceneKey(activeSceneId);
    const removedScenes = new Set<string>();
    this.tracks = this.tracks.filter((t) => {
      const match = t.id === trackId && t.pluginId === pluginId && (activeSceneId == null || t.sceneId === sceneId);
      if (match) removedScenes.add(t.sceneId);
      return !match;
    });
    const removed = removedScenes.size > 0;
    if (removed) {
      for (const sc of removedScenes) {
        const prefix = `${pluginId}::${sc}::track:${trackId}:`;
        for (const k of Array.from(this.kv.keys())) {
          if (k.startsWith(prefix)) this.kv.delete(k);
        }
      }
      this.persist();
      try {
        this.onTrackRemoved?.(trackId);
      } catch {
        // Never fail track deletion if cleanup listener throws
      }
    }
    return { success: true, removed };
  }

  removeSceneTracks(activeSceneId: string): { success: boolean; removedCount: number; removedIds: string[] } {
    const sceneId = this.sceneKey(activeSceneId);
    const removedIds: string[] = [];
    this.tracks = this.tracks.filter((t) => {
      if (t.sceneId === sceneId) {
        removedIds.push(t.id);
        return false;
      }
      return true;
    });
    const kvMarker = `::${sceneId}::`;
    let kvRemoved = false;
    for (const k of Array.from(this.kv.keys())) {
      if (k.includes(kvMarker)) {
        this.kv.delete(k);
        kvRemoved = true;
      }
    }
    if (removedIds.length > 0 || kvRemoved) {
      this.persist();
      for (const trackId of removedIds) {
        try {
          this.onTrackRemoved?.(trackId);
        } catch {
          // Never fail scene cleanup if audio listener throws
        }
      }
    }
    return { success: true, removedCount: removedIds.length, removedIds };
  }

  captureSceneTracks(sceneId: string): HeldSceneTracks {
    const tracks = this.tracks.flatMap((track, index) => (track.sceneId === sceneId ? [{ track, index }] : []));
    const entries = Array.from(this.kv).filter(([key]) => key.includes(`::${sceneId}::`));
    return JSON.parse(JSON.stringify({ tracks, entries })) as HeldSceneTracks;
  }

  /** Put a removed scene's tracks back as `captureSceneTracks` held them. */
  restoreSceneTracks(held: HeldSceneTracks): boolean {
    const next = this.snapshot();
    for (const { track, index } of held.tracks) {
      if (next.tracks.some(({ id }) => id === track.id)) return false;
      next.tracks.splice(index, 0, track);
    }
    for (const [key, value] of held.entries) next.kv[key] = value;
    return this.replaceSnapshot(JSON.parse(JSON.stringify(next)) as PluginSnapshot).success;
  }

  cloneSceneTracks(fromSceneId: string, toSceneId: string): BrowserPluginTrack[] {
    return this.storedOnce(() => {
      // The scene is stored after its tracks. When the page ended between the two, the same copy is made again.
      if (toSceneId !== fromSceneId) this.removeSceneTracks(toSceneId);
      return this.cloneInto(fromSceneId, toSceneId);
    });
  }

  private cloneInto(fromSceneId: string, toSceneId: string): BrowserPluginTrack[] {
    const srcKey = this.sceneKey(fromSceneId);
    const dstKey = this.sceneKey(toSceneId);
    if (!srcKey || !dstKey || srcKey === dstKey) return [];
    const sourceTracks = this.tracks.filter((t) => t.sceneId === srcKey);
    if (sourceTracks.length === 0) return [];
    const now = new Date().toISOString();
    const cloned: BrowserPluginTrack[] = sourceTracks.map((t) => {
      const id = newBrowserEntityId();
      const copy: BrowserPluginTrack = {
        ...t,
        id,
        dbId: id,
        sceneId: dstKey,
        createdAt: now,
        updatedAt: now,
        ...(t.meta ? { meta: { ...t.meta } } : {}),
      };
      this.tracks.push(copy);
      this.copyTrackValues(t.pluginId, srcKey, t.id, dstKey, id);
      return { ...copy };
    });
    // Each panel's row order comes along, naming the copies.
    const copyOf = new Map(sourceTracks.map((t, i) => [t.dbId ?? t.id, cloned[i].id]));
    for (const pluginId of new Set(sourceTracks.map((t) => t.pluginId))) {
      const order = this.trackOrder(pluginId, srcKey);
      if (order) {
        this.kv.set(this.kvKey(pluginId, dstKey, PANEL_TRACK_ORDER_KEY), order.flatMap((id) => copyOf.get(id) ?? []));
      }
    }
    return cloned;
  }

  /** Copies one track, with its sound, mix and everything saved under it, to the end of the same panel in another scene. */
  copyTrackInto(source: BrowserPluginTrack, sceneId: string, name: string, meta: Record<string, unknown>, clip?: unknown): BrowserPluginTrack {
    this.assertRoom(source.pluginId, sceneId);
    const { name: _name, id: _id, dbId: _dbId, sceneId: _scene, meta: own, ...rest } = source;
    return this.storedOnce(() => {
      const copy = this.addTrack(source.pluginId, { ...rest, name, sceneId, meta: { ...own, ...meta } });
      this.copyTrackValues(source.pluginId, source.sceneId, source.id, sceneId, copy.id);
      if (clip !== undefined) this.kv.set(this.kvKey(source.pluginId, sceneId, `track:${copy.id}:midi`), clip);
      return copy;
    });
  }

  /** The row order a panel saved for a scene (track dbIds, top to bottom), or null when it saved none. */
  private trackOrder(pluginId: string, sceneId: string): string[] | null {
    const saved = this.kv.get(this.kvKey(pluginId, sceneId, PANEL_TRACK_ORDER_KEY));
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : null;
  }

  /**
   * Save a panel's row order for the active scene. As on Desktop it is view state: kept with the project, never an
   * Undo step. Without an active scene there is nothing to store.
   */
  reorderTracks(pluginId: string, ordered: unknown, activeSceneId?: string | null): void {
    if (!Array.isArray(ordered) || ordered.some((id) => typeof id !== 'string')) {
      throw new PluginError('VALIDATION_ERROR', 'reorderTracks: orderedTrackIds must be an array of track ids', { reason: 'NOT_AN_ID_LIST' });
    }
    if (!activeSceneId?.trim()) return;
    this.save(pluginId, PANEL_TRACK_ORDER_KEY, [...ordered], activeSceneId);
  }

  /** Copies everything stored under one track (its notes, sound and settings) to another track. */
  private copyTrackValues(pluginId: string, fromScene: string, fromId: string, toScene: string, toId: string): boolean {
    const from = this.kvKey(pluginId, fromScene, `track:${fromId}:`);
    const to = this.kvKey(pluginId, toScene, `track:${toId}:`);
    const values = Array.from(this.kv.entries()).filter(([key]) => key.startsWith(from));
    for (const [key, value] of values) this.kv.set(to + key.slice(from.length), value === undefined ? value : JSON.parse(JSON.stringify(value)));
    return values.length > 0;
  }

  listAllTracks(): BrowserPluginTrack[] {
    return this.tracks.map((t) => ({ ...t }));
  }

  /** Whether the track holds notes. A new track of the MIDI kind holds none. */
  private hasNotes(track: BrowserPluginTrack): boolean {
    const saved = this.get(track.pluginId, `track:${track.id}:midi`, track.sceneId) as { notes?: unknown[] } | null;
    return Array.isArray(saved?.notes) && saved.notes.length > 0;
  }

  listSceneTracks(activeSceneId?: string | null): Array<BrowserPluginTrack & { dbId: string; hasMidi: boolean }> {
    const sceneId = this.sceneKey(activeSceneId);
    return this.tracks
      .filter((t) => t.sceneId === sceneId)
      .map((t) => {
        return {
          ...t,
          dbId: t.dbId ?? t.id,
          altGroupId: t.altGroupId ?? null,
          altGroupOrder: t.altGroupOrder ?? null,
          hasMidi: this.hasNotes(t),
        };
      });
  }

  getSceneTracks(pluginId: string, activeSceneId?: string | null): BrowserPluginTrack[] {
    const sceneId = this.sceneKey(activeSceneId);
    const tracks = this.tracks
      .filter((t) => t.pluginId === pluginId && t.sceneId === sceneId)
      .map((t) => ({
        ...t,
        dbId: t.dbId ?? t.id,
        altGroupId: t.altGroupId ?? null,
        altGroupOrder: t.altGroupOrder ?? null,
      }));
    const order = this.trackOrder(pluginId, sceneId);
    if (!order) return tracks;
    // Rows the saved order does not name keep the document's order at the end.
    const rank = new Map<string, number>();
    for (const id of order) if (!rank.has(id)) rank.set(id, rank.size);
    const rankOf = (t: { dbId: string }): number => rank.get(t.dbId) ?? rank.size;
    return tracks.sort((a, b) => rankOf(a) - rankOf(b));
  }

  updateTrack(
    pluginId: string,
    trackId: string,
    patch: Record<string, unknown> = {},
    activeSceneId?: string | null,
  ): BrowserPluginTrack | null {
    const sceneId = this.sceneKey(activeSceneId);
    const idx = this.tracks.findIndex(
      (t) => t.id === trackId && t.pluginId === pluginId && (activeSceneId == null || t.sceneId === sceneId),
    );
    if (idx === -1) return null;
    const cur = this.tracks[idx];
    const mutedVal = typeof patch.muted === 'boolean' ? patch.muted : typeof patch.mute === 'boolean' ? patch.mute : undefined;
    const soloedVal = typeof patch.soloed === 'boolean' ? patch.soloed : typeof patch.solo === 'boolean' ? patch.solo : undefined;
    const next: BrowserPluginTrack = {
      ...cur,
      ...(typeof patch.name === 'string' ? { name: patch.name } : {}),
      ...(patch.contentType === 'audio' ? { contentType: 'audio' as const } : {}),
      ...(typeof patch.role === 'string' || patch.role === null ? { role: patch.role as string | null } : {}),
      ...(typeof patch.volume === 'number' && Number.isFinite(patch.volume) ? { volume: Math.max(0, Math.min(1, patch.volume)) } : {}),
      ...(typeof patch.pan === 'number' && Number.isFinite(patch.pan) ? { pan: Math.max(-1, Math.min(1, patch.pan)) } : {}),
      ...(mutedVal !== undefined ? { muted: mutedVal } : {}),
      ...(soloedVal !== undefined ? { soloed: soloedVal } : {}),
      ...(patch.meta && typeof patch.meta === 'object'
        ? { meta: { ...(cur.meta ?? {}), ...(patch.meta as Record<string, unknown>) } }
        : {}),
      updatedAt: new Date().toISOString(),
    };
    this.tracks[idx] = next;
    this.persist();
    return { ...next };
  }

  /**
   * Set the preset a track plays, or take it off (undefined: the panel's default). `sample` also sets a drum track's
   * sample path, on the track and where its panel reads it. False when the track is gone.
   */
  /** Save these volume curves together: all of them or, when the browser refuses, none. */
  setVolumeLanes(lanes: ReadonlyArray<{ trackId: string; sceneId: string; points: readonly VolumeLanePoint[] }>): { success: boolean; error?: string } {
    const next = this.snapshot();
    for (const { trackId, sceneId, points } of lanes) {
      const at = next.tracks.findIndex((t) => t.id === trackId && t.sceneId === sceneId);
      if (at !== -1) next.tracks[at] = { ...next.tracks[at], meta: { ...next.tracks[at].meta, volumeLane: points }, updatedAt: new Date().toISOString() };
    }
    return this.replaceSnapshot(next);
  }

  setTrackPreset(trackId: string, sceneId: string, presetId: string | undefined, sample?: { path: string | undefined }): boolean {
    const at = this.tracks.findIndex((t) => t.id === trackId && t.sceneId === sceneId);
    if (at === -1) return false;
    const { presetId: _old, similarAnchorPresetId: _oldAnchor, ...meta } = this.tracks[at].meta ?? {};
    if (sample) {
      const { id, dbId, pluginId } = this.tracks[at];
      const key = this.kvKey(pluginId, sceneId, `track:${dbId ?? id}:samplePath`);
      if (sample.path === undefined) {
        delete meta.samplePath;
        this.kv.delete(key);
      } else {
        meta.samplePath = sample.path;
        this.kv.set(key, sample.path);
      }
    }
    this.tracks[at] = {
      ...this.tracks[at],
      meta: presetId === undefined ? meta : { ...meta, presetId },
      updatedAt: new Date().toISOString(),
    };
    this.persist();
    return true;
  }

  /** Write the alternatives groups of a scene's tracks as one change. A track that is gone is left out. */
  setAltMemberships(sceneId: string, writes: readonly AltMembershipWrite[]): void {
    const byId = new Map(writes.map((w) => [w.trackId, w]));
    const now = new Date().toISOString();
    this.tracks = this.tracks.map((t) => {
      const write = t.sceneId === sceneId ? byId.get(t.id) : undefined;
      return write ? { ...t, altGroupId: write.altGroupId, altGroupOrder: write.altGroupOrder, updatedAt: now } : t;
    });
    this.persist();
  }

  setTrackMix(
    pluginId: string,
    trackId: string,
    mix: { volume?: number; pan?: number; muted?: boolean; mute?: boolean; soloed?: boolean; solo?: boolean } = {},
    activeSceneId?: string | null,
  ): BrowserPluginTrack | null {
    return this.updateTrack(pluginId, trackId, mix, activeSceneId);
  }

  updateTrackById(
    trackId: string,
    patch: Record<string, unknown> = {},
  ): BrowserPluginTrack | null {
    const idx = this.tracks.findIndex((t) => t.id === trackId);
    if (idx === -1) return null;
    const cur = this.tracks[idx];
    return this.updateTrack(cur.pluginId, trackId, patch, cur.sceneId);
  }

  getTrackInfo(
    pluginId: string,
    trackId: string,
    activeSceneId?: string | null,
  ): (BrowserPluginTrack & {
    dbId: string;
    plugins: unknown[];
    hasMidi: boolean;
    hasAudio: boolean;
  }) | null {
    const sceneId = this.sceneKey(activeSceneId);
    const track = this.tracks.find(
      (t) => t.id === trackId && t.pluginId === pluginId && (activeSceneId == null || t.sceneId === sceneId),
    );
    if (!track) return null;
    return {
      ...track,
      dbId: track.dbId ?? track.id,
      plugins: [],
      hasMidi: this.hasNotes(track),
      hasAudio: track.contentType === 'audio' || track.contentType === 'sample',
    };
  }

  isAnySoloActive(activeSceneId?: string | null): boolean {
    const sceneId = this.sceneKey(activeSceneId);
    return this.tracks.some(
      (t) => (activeSceneId == null || t.sceneId === sceneId) && t.soloed === true,
    );
  }

  // A clip and its initial voice are one edit. A quota error must leave
  // neither a new preset without notes nor notes without a voice.
  writeClip(pluginId: string, sceneId: string, trackId: string, clip: unknown, presetId: string): void {
    const track = this.tracks.find(t => t.id === trackId && t.pluginId === pluginId && t.sceneId === sceneId);
    if (!track) throw Error('Track is not in the selected scene');
    if (!track.meta?.presetId) track.meta = { ...track.meta, presetId };
    this.save(pluginId, 'track:' + trackId + ':midi', clip, sceneId);
  }

  save(pluginId: string, key: string, value: unknown, activeSceneId?: string | null): { success: boolean } {
    const sceneId = this.sceneKey(activeSceneId);
    this.kv.set(this.kvKey(pluginId, sceneId, key), value);
    this.persist();
    return { success: true };
  }

  get(pluginId: string, key: string, activeSceneId?: string | null): unknown {
    const sceneId = this.sceneKey(activeSceneId);
    return this.kv.has(this.kvKey(pluginId, sceneId, key))
      ? this.kv.get(this.kvKey(pluginId, sceneId, key))
      : null;
  }

  delete(pluginId: string, key: string, activeSceneId?: string | null): { success: boolean; deleted: boolean } {
    const sceneId = this.sceneKey(activeSceneId);
    const deleted = this.kv.delete(this.kvKey(pluginId, sceneId, key));
    if (deleted) this.persist();
    return { success: true, deleted };
  }

  getAllSceneData(pluginId: string, activeSceneId?: string | null): Record<string, unknown> {
    const sceneId = this.sceneKey(activeSceneId);
    const prefix = `${pluginId}::${sceneId}::`;
    const out = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of this.kv.entries()) {
      if (k.startsWith(prefix)) {
        const subKey = k.slice(prefix.length);
        if (!UNSAFE_KEYS.has(subKey)) {
          out[subKey] = v;
        }
      }
    }
    return out;
  }

  /** A panel's data for the whole project. `undefined`: nothing is stored under the key. */
  getProjectData(pluginId: string, key: string): unknown {
    return this.kv.get(this.kvKey(pluginId, PROJECT_SCOPE, key));
  }

  /** `undefined` takes the key away. */
  setProjectData(pluginId: string, key: string, value: unknown): void {
    const at = this.kvKey(pluginId, PROJECT_SCOPE, key);
    if (value === undefined) this.kv.delete(at);
    else this.kv.set(at, value);
    this.persist();
  }

  setSetting(pluginId: string, key: string, value: unknown): { success: boolean } {
    if (!pluginId || !key || UNSAFE_KEYS.has(pluginId) || UNSAFE_KEYS.has(key)) {
      return { success: false };
    }
    if (!Object.prototype.hasOwnProperty.call(this.settings, pluginId) || !this.settings[pluginId]) {
      this.settings[pluginId] = Object.create(null) as Record<string, unknown>;
    }
    this.settings[pluginId][key] = value;
    this.persist();
    return { success: true };
  }

  getSetting(pluginId: string, key: string, defaultValue: unknown = null): unknown {
    if (UNSAFE_KEYS.has(pluginId) || UNSAFE_KEYS.has(key)) return defaultValue;
    if (!Object.prototype.hasOwnProperty.call(this.settings, pluginId)) return defaultValue;
    const bucket = this.settings[pluginId];
    if (!bucket || !Object.prototype.hasOwnProperty.call(bucket, key)) return defaultValue;
    return bucket[key];
  }

  getAllSettings(pluginId: string): Record<string, unknown> {
    return { ...(this.settings[pluginId] ?? {}) };
  }

  showToast(pluginId: string, arg0: unknown, arg1?: unknown, arg2?: unknown): { success: boolean } {
    const obj = arg0 && typeof arg0 === 'object' ? (arg0 as Record<string, unknown>) : null;
    const isToastType = (v: unknown): v is string =>
      v === 'info' || v === 'success' || v === 'warning' || v === 'error';
    let type = 'info';
    let title = '';
    let message = '';
    if (obj) {
      type = String(obj.type ?? 'info');
      title = String(obj.title ?? '');
      message = String(obj.message ?? title);
    } else if (isToastType(arg0) && typeof arg1 === 'string') {
      type = arg0;
      title = arg1;
      message = typeof arg2 === 'string' ? arg2 : arg1;
    } else {
      message = typeof arg0 === 'string' ? arg0 : '';
      type = typeof arg1 === 'string' ? arg1 : 'info';
      title = message;
    }
    emitBrowserEvent('sas:plugin-toast', { pluginId, type, title, message });
    return { success: true };
  }

  logMetric(pluginId: string, name: string, data?: unknown): { success: boolean } {
    this.metricLog.push({ pluginId, name, data: data ?? null, ts: new Date().toISOString() });
    if (this.metricLog.length > MAX_METRIC_LOG) {
      this.metricLog.shift();
    }
    return { success: true };
  }

  getMetricLog(): readonly BrowserMetricEntry[] {
    return this.metricLog;
  }

  getSampleTrackInfo(pluginId: string, trackId: string, activeSceneId?: string | null): Record<string, unknown> | null {
    const sceneId = activeSceneId != null ? this.sceneKey(activeSceneId) : null;
    const track = this.tracks.find(
      (t) => t.id === trackId && t.pluginId === pluginId && (sceneId === null || t.sceneId === sceneId),
    );
    if (!track) return null;
    return {
      id: track.id,
      name: track.name,
      role: track.role,
      contentType: track.contentType,
      samplePath: typeof track.meta?.samplePath === 'string' ? track.meta.samplePath : null,
      bpm: typeof track.meta?.bpm === 'number' ? track.meta.bpm : null,
      bars: typeof track.meta?.bars === 'number' ? track.meta.bars : null,
      browserMode: true,
    };
  }

  invoke(
    pluginId: string,
    method: string,
    args: unknown[] = [],
    activeSceneId?: string | null,
  ): { handled: boolean; result: unknown } {
    switch (method) {
      case 'addTrack':
      case 'createTrack': {
        const opts = (args[0] && typeof args[0] === 'object' ? args[0] : {}) as Record<string, unknown>;
        this.assertRoom(pluginId, this.sceneKey(typeof opts.sceneId === 'string' ? opts.sceneId : activeSceneId));
        return { handled: true, result: this.addTrack(pluginId, opts, activeSceneId) };
      }
      case 'removeTrack':
      case 'deleteTrack': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        return { handled: true, result: this.removeTrack(pluginId, trackId, activeSceneId) };
      }
      case 'listSceneTracks':
        return { handled: true, result: this.listSceneTracks(typeof args[0] === 'string' ? args[0] : activeSceneId) };
      case 'getSceneTracks':
      case 'getPluginTracks':
        return { handled: true, result: this.getSceneTracks(pluginId, activeSceneId) };
      case 'updateTrack': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const patch = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as Record<string, unknown>;
        return { handled: true, result: this.updateTrack(pluginId, trackId, patch, activeSceneId) };
      }
      case 'setTrackMix': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const mix = (args[1] && typeof args[1] === 'object' ? args[1] : {}) as {
          volume?: number;
          pan?: number;
          muted?: boolean;
          soloed?: boolean;
        };
        return { handled: true, result: this.setTrackMix(pluginId, trackId, mix, activeSceneId) };
      }
      case 'setTrackMute': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const muted = Boolean(args[1]);
        return { handled: true, result: this.updateTrack(pluginId, trackId, { muted }, activeSceneId) };
      }
      case 'setTrackSolo': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const soloed = Boolean(args[1]);
        return { handled: true, result: this.updateTrack(pluginId, trackId, { soloed }, activeSceneId) };
      }
      case 'setTrackVolume': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const volume = typeof args[1] === 'number' ? args[1] : undefined;
        return { handled: true, result: this.updateTrack(pluginId, trackId, { volume }, activeSceneId) };
      }
      case 'setTrackPan': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const pan = typeof args[1] === 'number' ? args[1] : undefined;
        return { handled: true, result: this.updateTrack(pluginId, trackId, { pan }, activeSceneId) };
      }
      case 'getTrackInfo': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        return { handled: true, result: this.getTrackInfo(pluginId, trackId, activeSceneId) };
      }
      case 'isAnySoloActive':
        return { handled: true, result: this.isAnySoloActive(activeSceneId) };
      case 'setTrackName': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const name = typeof args[1] === 'string' ? args[1] : '';
        return { handled: true, result: this.updateTrack(pluginId, trackId, { name }, activeSceneId) };
      }
      case 'setTrackRole': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const role = typeof args[1] === 'string' ? args[1] : null;
        return { handled: true, result: this.updateTrack(pluginId, trackId, { role }, activeSceneId) };
      }
      case 'duplicateTrack': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const orig = this.getTrackInfo(pluginId, trackId, activeSceneId);
        if (!orig) {
          return { handled: true, result: null };
        }
        this.assertRoom(pluginId, orig.sceneId);
        const copy = this.storedOnce(() => {
          const added = this.addTrack(
            pluginId,
            {
              name: `${orig.name} Copy`,
              role: orig.role,
              contentType: orig.contentType,
              volume: orig.volume,
              pan: orig.pan,
              sceneId: orig.sceneId,
              ...(orig.meta ? { meta: { ...orig.meta } } : {}),
            },
            activeSceneId,
          );
          this.copyTrackValues(pluginId, orig.sceneId, trackId, added.sceneId, added.id);
          // In a panel with a saved row order, the copy is the row right after its source.
          const order = this.trackOrder(pluginId, orig.sceneId);
          const at = order ? order.indexOf(orig.dbId) : -1;
          if (order && at !== -1) {
            order.splice(at + 1, 0, added.dbId ?? added.id);
            this.kv.set(this.kvKey(pluginId, orig.sceneId, PANEL_TRACK_ORDER_KEY), order);
          }
          return added;
        });
        return { handled: true, result: copy };
      }
      case 'reorderTracks':
        this.reorderTracks(pluginId, args[0], activeSceneId);
        return { handled: true, result: undefined };
      case 'adoptSceneTracks':
        return { handled: true, result: this.getSceneTracks(pluginId, activeSceneId) };
      case 'readMidiNotes': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        const saved = this.get(pluginId, `track:${trackId}:midi`, activeSceneId) as { notes?: unknown } | null;
        const notes = Array.isArray(saved?.notes) ? saved.notes : [];
        return { handled: true, result: { notes } };
      }
      case 'clearMidi': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        return { handled: true, result: this.delete(pluginId, `track:${trackId}:midi`, activeSceneId) };
      }
      case 'shufflePreset': {
        const track = this.getTrackInfo(pluginId, String(args[0]), activeSceneId);
        if (!track) throw new Error('This track is not in the scene any more.');
        const excluded = Array.isArray(args[1]) ? args[1].filter((n): n is string => typeof n === 'string') : [];
        const opts = (args[2] && typeof args[2] === 'object' ? args[2] : {}) as {
          category?: unknown;
          description?: unknown;
          mode?: unknown;
        };
        const shuffleMode: 'random' | 'similar' = opts.mode === 'similar' ? 'similar' : 'random';
        const savedMidi = this.get(pluginId, `track:${track.id}:midi`, activeSceneId) as {
          notes?: Array<{ pitch?: unknown; midi?: unknown }>;
        } | null;
        const midiPitches = Array.isArray(savedMidi?.notes)
          ? savedMidi.notes
              .map((n) => (typeof n?.pitch === 'number' ? n.pitch : typeof n?.midi === 'number' ? n.midi : NaN))
              .filter((p) => Number.isFinite(p))
          : [];
        const activeInst = resolveTrackSynthInstrumentId(track);
        const currentPresetId = typeof track.meta?.presetId === 'string' ? track.meta.presetId : null;
        const pinnedAnchorId =
          shuffleMode === 'similar'
            ? (typeof track.meta?.similarAnchorPresetId === 'string' && track.meta.similarAnchorPresetId
                ? track.meta.similarAnchorPresetId
                : currentPresetId)
            : null;
        const next = shufflePresetForInstrument({
          instrumentId: activeInst,
          pluginId,
          role: track.role,
          currentId: currentPresetId,
          anchorId: pinnedAnchorId,
          mode: shuffleMode,
          excludeNames: excluded,
          category: typeof opts.category === 'string' ? opts.category : null,
          description: typeof opts.description === 'string' ? opts.description : null,
          midiPitches,
          currentBucket: typeof track.meta?.desktopBucket === 'string' ? track.meta.desktopBucket : null,
        });
        this.updateTrack(
          pluginId,
          track.id,
          {
            meta: {
              presetId: next.id,
              similarAnchorPresetId: shuffleMode === 'similar' ? (pinnedAnchorId ?? next.id) : undefined,
              ...(next.desktopBucket ? { desktopBucket: next.desktopBucket } : { desktopBucket: undefined }),
            },
          },
          activeSceneId,
        );
        return { handled: true, result: { presetName: next.name, presetCategory: next.category } };
      }
      case 'setTrackDrumKit': {
        if (this.holdsSound(pluginId, args)) return { handled: true, result: { success: true } };
        const path = (args[1] as {samplePath?: unknown} | undefined)?.samplePath;
        const own = ownSoundDigest(path, 'drums');
        const sample = own ? ownDrumPreset(own) : typeof path === 'string' && presetForSample(path, 'drums');
        if (sample && pluginId === '@signalsandsorcery/drum-generator') {
          this.updateTrack(pluginId, String(args[0]), {
            meta: { presetId: sample, samplePath: path },
          }, activeSceneId);
          this.savePanelSamplePath(pluginId, String(args[0]), path);
          return { handled: true, result: { success: true } };
        }
        const hit = typeof path === 'string' && /^web-synth:\/\/drums\/(kick|snare|hat|tom)\/\1(-deep|-bright)?\.wav$/.exec(path);
        if (hit && pluginId === '@signalsandsorcery/drum-generator') {
          this.updateTrack(pluginId, String(args[0]), {
            meta: { presetId: 'web-drum-kit' + (hit[2] ?? ''), samplePath: path },
          }, activeSceneId);
          this.savePanelSamplePath(pluginId, String(args[0]), path);
          return { handled: true, result: { success: true } };
        }
        return { handled: false, result: undefined };
      }
      case 'classifyPresetCategory':
        return { handled: true, result: presetCategoryOf(String(args[0] ?? '')) };
      case 'scanInstrumentLibrary': {
        const rawRoot = typeof args[0] === 'string' ? args[0].trim() : '';
        const safeRoot =
          rawRoot &&
          !rawRoot.includes('..') &&
          !rawRoot.includes('\\') &&
          rawRoot.length <= 256 &&
          Array.from(rawRoot).every(ch => ch.charCodeAt(0) >= 32)
            ? rawRoot
            : 'opfs://browser-packs';
        if (pluginId === '@signalsandsorcery/instrument-generator' && rawRoot === 'opfs://browser-packs') {
          const folders = instrumentFolders();
          if (folders.length) return { handled: true, result: { root: safeRoot, version: '1', flat: [], folders } };
          // Virtual zones select Web Audio voices. No sample download or native sampler is involved.
          return { handled: true, result: { root: safeRoot, version: 'web-synth-1', folders: [], flat: [
            { categoryId: 'flute', filename: 'lead-soft-sine.wav', prompt: 'Flute (Web synth)' },
            { categoryId: 'flute', filename: 'keys-glass-fm.wav', prompt: 'Glass flute (Web synth)' },
            { categoryId: 'keys', filename: 'keys-warm-ep.wav', prompt: 'Electric piano (Web synth)' },
            { categoryId: 'keys', filename: 'keys-lofi-rhodes.wav', prompt: 'Lo-fi Rhodes (Web synth)' },
          ] } };
        }
        return { handled: true, result: { root: safeRoot, version: '', flat: [], folders: [] } };
      }
      case 'setTrackInstrumentSampler': {
        if (this.holdsSound(pluginId, args)) return { handled: true, result: { success: true } };
        const instrument = args[1] as { zones?: Array<{ samplePath?: string; rootKey?: number }> } | undefined;
        const path = instrument?.zones?.[0]?.samplePath;
        if (pluginId === '@signalsandsorcery/instrument-generator' && typeof args[0] === 'string' &&
            typeof path === 'string' && path) {
          const own = ownSoundDigest(path, 'instruments');
          const presetId = own ? ownPitchedPreset(own, instrument?.zones?.[0]?.rootKey ?? 60) : presetForSample(path, 'instruments') ?? getWebSynthPresetById(path.split('/').pop()?.replace(/\.wav$/, ''))?.id
            ?? resolveDefaultWebSynthPreset(pluginId).id;
          this.updateTrack(pluginId, args[0], { meta: { presetId } }, activeSceneId);
        }
        return { handled: true, result: { success: true } };
      }
      case 'save': {
        const key = typeof args[0] === 'string' ? args[0] : 'default';
        return { handled: true, result: this.save(pluginId, key, args[1], activeSceneId) };
      }
      case 'delete': {
        const key = typeof args[0] === 'string' ? args[0] : 'default';
        return { handled: true, result: this.delete(pluginId, key, activeSceneId) };
      }
      case 'setSceneData': {
        const sceneId = typeof args[0] === 'string' ? args[0] : activeSceneId;
        const key = typeof args[1] === 'string' ? args[1] : 'default';
        return { handled: true, result: this.save(pluginId, key, args[2], sceneId) };
      }
      case 'getSceneData': {
        const sceneId = typeof args[0] === 'string' ? args[0] : activeSceneId;
        const key = typeof args[1] === 'string' ? args[1] : 'default';
        return { handled: true, result: this.get(pluginId, key, sceneId) };
      }
      case 'deleteSceneData': {
        const sceneId = typeof args[0] === 'string' ? args[0] : activeSceneId;
        const key = typeof args[1] === 'string' ? args[1] : 'default';
        return { handled: true, result: this.delete(pluginId, key, sceneId) };
      }
      case 'getAllSceneData': {
        const sceneId = typeof args[0] === 'string' ? args[0] : activeSceneId;
        return { handled: true, result: this.getAllSceneData(pluginId, sceneId) };
      }
      case 'settings.set': {
        const key = typeof args[0] === 'string' ? args[0] : 'default';
        return { handled: true, result: this.setSetting(pluginId, key, args[1]) };
      }
      case 'settings.get': {
        const key = typeof args[0] === 'string' ? args[0] : 'default';
        const fallback = args.length > 1 ? args[1] : null;
        return { handled: true, result: this.getSetting(pluginId, key, fallback) };
      }
      case 'settings.getAll':
        return { handled: true, result: this.getAllSettings(pluginId) };
      case 'showToast':
        return { handled: true, result: this.showToast(pluginId, args[0], args[1], args[2]) };
      case 'logMetric': {
        const name = typeof args[0] === 'string' ? args[0] : 'unknown';
        return { handled: true, result: this.logMetric(pluginId, name, args[1]) };
      }
      case 'getSampleTrackInfo': {
        const trackId = typeof args[0] === 'string' ? args[0] : '';
        return { handled: true, result: this.getSampleTrackInfo(pluginId, trackId, activeSceneId) };
      }
      default:
        return { handled: false, result: undefined };
    }
  }
}

let sharedStore: BrowserPluginStateStore | null = null;

export function getBrowserPluginStateStore(): BrowserPluginStateStore {
  if (!sharedStore) sharedStore = new BrowserPluginStateStore();
  return sharedStore;
}
