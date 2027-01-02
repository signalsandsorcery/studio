import type { AnimationSpec } from '../../shared/types/plugin-sdk.types';
import { cutText } from '../../shared/cut-text';
import { browserStorageKey } from './browserClerkLoader';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import type { BrowserSceneRecord } from '../../shared/sasplay/reader';
// localStorage-backed persistence for browser-mode projectBinding & scene state.

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type { BrowserSceneRecord };

export const STUDIO_PROJECT_FORMAT_VERSION = 1;
export type ProjectOrigin = 'cloud' | 'local';

export interface BrowserProjectState {
  projectId: string;
  formatVersion?: number;
  origin?: ProjectOrigin;
  arrangement?: ArrangementDoc;
  /** Persisted marker indicating the user explicitly edited `arrangement` so auto-sync never clobbers edits on cold reload/export. */
  arrangementEdited?: boolean;
  bpm?: number;
  beatsPerBar?: number;
  activeSceneId: string | null;
  scenes: Record<string, BrowserSceneRecord>;
  updatedAt: string;
}

export interface PersistResult {
  success: boolean;
  error?: string;
  sceneId?: string;
  state?: BrowserProjectState;
  bars?: number;
  chordProgressionCleared?: boolean;
}

import { toPanelBus, type BrowserPanelBus, toSceneLevelDb } from './browserMixer';
import { clampEngineBpm } from '../../shared/utils/bpm-clamp';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { ALLOWED_SCENE_BARS } from '../../music-engine/services/transition-bars';
import { formatMeter, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { expandChordsToBeats } from '../../music-engine/services/contract-prompt-pure';
import { UNSAFE_OBJECT_KEYS } from '../../shared/utils/safe-object-keys';
import { sanitizeDisplayName } from '../../shared/utils/sanitize-text';
import { newBrowserEntityId } from './browserIds';
import { isPlainObject, PROJECT_UNREADABLE, STORAGE_BLOCKED, storageErrorWords } from './browserStoredRecords';

const STATE_PREFIX = browserStorageKey('sas_browser_project_state::');
export const projectStateKey = (id: string): string => STATE_PREFIX + id;
const UNSAFE_SCENE_KEYS = UNSAFE_OBJECT_KEYS;
const DEFAULT_SCENE_CHORDS = ['C:maj', 'A:min', 'F:maj', 'G:maj'] as const;

function normalizeSceneChords(
  rawChords: readonly string[] | undefined,
  bars: number,
  timeSignature: string,
): string[] {
  const beatsPerBar = tryParseTimeSignature(timeSignature)?.slotsPerBar ?? 4;
  const source = rawChords && rawChords.length > 0 ? rawChords : DEFAULT_SCENE_CHORDS;
  return source.length === bars * beatsPerBar
    ? [...source]
    : expandChordsToBeats(source, bars, beatsPerBar);
}

function isSafeKey(value: string): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !UNSAFE_SCENE_KEYS.has(trimmed);
}

function isSafeSceneId(sceneId: string): boolean {
  return isSafeKey(sceneId);
}

function isSafeProjectId(projectId: string): boolean {
  return isSafeKey(projectId);
}

function sanitizeScenes(rawScenes: unknown): Record<string, BrowserSceneRecord> {
  const clean: Record<string, BrowserSceneRecord> = Object.create(null);
  if (!isPlainObject(rawScenes)) return clean;
  for (const [key, value] of Object.entries(rawScenes)) {
    if (!isSafeSceneId(key) || !isPlainObject(value)) continue;
    clean[key] = value as unknown as BrowserSceneRecord;
  }
  return clean;
}

function resolveStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return (globalThis as unknown as { localStorage?: StorageLike }).localStorage ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

/** The last text that read well: an edit reads a record and then checks it before writing, and parses it once. */
let lastRead = '';

/**
 * A project's record: null when nothing is stored, `unreadable` when something is and this Studio cannot read it. That goes for
 * one of a newer format too: an old page that wrote it back would lose what it does not know.
 */
function readRecord(projectId: string, store: StorageLike): Record<string, unknown> | 'unreadable' | null {
  try {
    const raw = store.getItem(projectStateKey(projectId));
    if (!raw) return null;
    const record: unknown = JSON.parse(raw);
    if (!isPlainObject(record) || (record.scenes !== undefined && !isPlainObject(record.scenes))
      || (typeof record.formatVersion === 'number' && record.formatVersion > STUDIO_PROJECT_FORMAT_VERSION)) return 'unreadable';
    lastRead = raw;
    return record;
  } catch {
    return 'unreadable';
  }
}

/** Whether the stored record, if any, must not be written over. */
function isUnreadable(projectId: string, store: StorageLike): boolean {
  try {
    if (lastRead && store.getItem(projectStateKey(projectId)) === lastRead) return false;
  } catch {
    return true;
  }
  return readRecord(projectId, store) === 'unreadable';
}

/** The stored text of a project whose scenes cannot be read ('' when even the text cannot), or null. */
export function unreadableProjectText(projectId: string, storage?: StorageLike): string | null {
  const store = resolveStorage(storage);
  if (!store || !isSafeProjectId(projectId) || !isUnreadable(projectId, store)) return null;
  try {
    return store.getItem(projectStateKey(projectId)) ?? '';
  } catch {
    return '';
  }
}

let activeSeen: { raw: string; id: string | null } = { raw: '', id: null };
/** The stored project's active scene. Every panel call and every meter asks: the project is read again only when it changed. */
export function activeSceneOf(projectId: string, storage?: StorageLike): string | null {
  let raw: string | null = null;
  try {
    raw = resolveStorage(storage)?.getItem(projectStateKey(projectId)) ?? null;
  } catch {
    // Storage that cannot be read has no active scene, as below.
  }
  if (raw === null || raw !== activeSeen.raw) activeSeen = { raw: raw ?? '', id: loadProjectState(projectId, storage).activeSceneId };
  return activeSeen.id;
}

/** The stored project. One with nothing stored, or nothing that can be read, has no scenes; only the first can be saved. */
export function loadProjectState(
  projectId: string,
  storage?: StorageLike,
): BrowserProjectState {
  const store = resolveStorage(storage);
  const record = store && isSafeProjectId(projectId) ? readRecord(projectId, store) : null;
  if (!record || record === 'unreadable') {
    return { projectId, activeSceneId: null, scenes: {}, updatedAt: new Date().toISOString() };
  }
  const parsed = record as Partial<BrowserProjectState>;
  const scenes = sanitizeScenes(parsed.scenes);
  const activeSceneId =
    typeof parsed.activeSceneId === 'string' && isSafeSceneId(parsed.activeSceneId)
      ? parsed.activeSceneId
      : null;
  return {
    projectId,
    bpm: typeof parsed.bpm === 'number' && Number.isFinite(parsed.bpm) ? parsed.bpm : undefined,
    beatsPerBar:
      typeof parsed.beatsPerBar === 'number' && Number.isFinite(parsed.beatsPerBar)
        ? parsed.beatsPerBar
        : undefined,
    activeSceneId,
    scenes,
    ...(parsed.arrangement?.projectId === projectId ? { arrangement: parsed.arrangement } : {}),
    ...(parsed.arrangementEdited === true ? { arrangementEdited: true } : {}),
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
  };
}

export function deleteProjectState(projectId: string, storage?: StorageLike): { success: boolean } {
  if (!projectId) return { success: false };
  const store = resolveStorage(storage);
  if (!store) return { success: false };
  try {
    store.removeItem(`${STATE_PREFIX}${projectId}`);
    return { success: true };
  } catch {
    return { success: false };
  }
}

export function saveProjectState(
  state: BrowserProjectState,
  storage?: StorageLike,
): PersistResult {
  if (!isSafeProjectId(state.projectId)) {
    return { success: false, error: 'invalid projectId' };
  }
  const store = resolveStorage(storage);
  if (!store) {
    return { success: false, error: STORAGE_BLOCKED };
  }
  if (isUnreadable(state.projectId, store)) return { success: false, error: PROJECT_UNREADABLE };
  const next: BrowserProjectState = {
    ...state,
    formatVersion: state.formatVersion ?? STUDIO_PROJECT_FORMAT_VERSION,
    updatedAt: new Date().toISOString(),
  };
  try {
    store.setItem(`${STATE_PREFIX}${next.projectId}`, JSON.stringify(next));
    return { success: true, state: next };
  } catch (err) {
    return { success: false, error: storageErrorWords(err) };
  }
}

/** What every scene call answers for a scene the project does not have, as on Desktop. Nothing is written. */
export const SCENE_NOT_FOUND = 'scene_not_found';

/** The answer for a scene that is not in the project as read: the project may hold it and not be readable. */
const sceneMissing = (projectId: string, storage?: StorageLike): PersistResult =>
  ({ success: false, error: unreadableProjectText(projectId, storage) === null ? SCENE_NOT_FOUND : PROJECT_UNREADABLE });

/**
 * One edit of one scene that the project has. An edit never changes which scene is active: only
 * `switchActiveScene` does, and the calls that add a scene to a project that has none. A scene the project
 * does not have is refused and no record is made for it (#683 row 82).
 */
function updateScene(
  projectId: string,
  sceneId: string,
  mutate: (scene: BrowserSceneRecord, state: BrowserProjectState) => BrowserSceneRecord,
  storage?: StorageLike,
): PersistResult {
  if (!isSafeProjectId(projectId)) {
    return { success: false, error: 'invalid projectId' };
  }
  if (!isSafeSceneId(sceneId)) {
    return { success: false, error: 'invalid sceneId' };
  }
  if (!resolveStorage(storage)) return { success: false, error: STORAGE_BLOCKED };
  const state = loadProjectState(projectId, storage);
  if (!Object.hasOwn(state.scenes, sceneId)) {
    return sceneMissing(projectId, storage);
  }
  const updated = mutate(state.scenes[sceneId], state);
  state.scenes[sceneId] = { ...updated, id: sceneId, updatedAt: new Date().toISOString() };
  const res = saveProjectState(state, storage);
  return res.success ? { ...res, sceneId } : res;
}

export function saveSceneGenre(
  projectId: string,
  sceneId: string,
  genre: string,
  storage?: StorageLike,
): PersistResult {
  return updateScene(projectId, sceneId, (s) => ({ ...s, genre }), storage);
}

export function saveSceneContractPrompt(
  projectId: string,
  sceneId: string,
  contractPrompt: string,
  storage?: StorageLike,
): PersistResult {
  return updateScene(projectId, sceneId, (s) => ({ ...s, contractPrompt }), storage);
}

export function saveSceneChordProgression(
  projectId: string,
  sceneId: string,
  chordProgression: {
    key?: { tonic?: string; mode?: string };
    chords?: unknown[];
  },
  storage?: StorageLike,
  /** A contract description's genre, written with its key and chords in the same save (one undo step). */
  genre?: string | null,
): PersistResult {
  const rawKey = chordProgression?.key;
  const key =
    rawKey && typeof rawKey.tonic === 'string' && rawKey.tonic.trim() && typeof rawKey.mode === 'string' && rawKey.mode.trim()
      ? { tonic: rawKey.tonic.trim(), mode: rawKey.mode.trim() }
      : undefined;
  const rawChords = Array.isArray(chordProgression?.chords) ? chordProgression.chords : [];
  const chords = rawChords
    .map((c) => {
      if (typeof c === 'string' && c.trim()) return c.trim();
      if (c && typeof c === 'object') {
        const obj = c as { root?: unknown; quality?: unknown };
        if (typeof obj.root === 'string' && obj.root.trim()) {
          const quality = typeof obj.quality === 'string' && obj.quality.trim() ? obj.quality.trim() : 'maj';
          return `${obj.root.trim()}:${quality}`;
        }
      }
      return '';
    })
    .filter((c) => c.length > 0);
  return updateScene(
    projectId,
    sceneId,
    (s) => ({
      ...s,
      ...(key ? { key } : {}),
      ...(chords.length > 0 ? { chords } : {}),
      ...(genre !== undefined ? { genre: genre ?? '' } : {}),
    }),
    storage,
  );
}

export function createSceneInBrowser(
  projectId: string,
  name?: string,
  color?: string,
  storage?: StorageLike,
): PersistResult {
  if (!isSafeProjectId(projectId)) {
    return { success: false, error: 'invalid projectId' };
  }
  const state = loadProjectState(projectId, storage);
  const existingCount = Object.keys(state.scenes).length;
  let sceneId = newBrowserEntityId();
  while (Object.hasOwn(state.scenes, sceneId)) sceneId = newBrowserEntityId();
  if (!isSafeSceneId(sceneId)) {
    return { success: false, error: 'invalid sceneId' };
  }
  const activeScene = state.activeSceneId ? state.scenes[state.activeSceneId] : undefined;
  const inheritedTs = activeScene?.timeSignature ?? '4/4';
  const bars = 4;
  const displayName =
    typeof name === 'string' && name.trim().length > 0
      ? name.trim()
      : `Scene ${existingCount + 1}`;
  state.scenes[sceneId] = {
    id: sceneId,
    name: displayName,
    color: typeof color === 'string' && color.trim() ? color.trim() : undefined,
    key: { tonic: 'C', mode: 'major' },
    chords: normalizeSceneChords(undefined, bars, inheritedTs),
    bars,
    timeSignature: inheritedTs,
    updatedAt: new Date().toISOString(),
  };
  // One call, one effect, as on Desktop: the scene is added and the active scene stays; the caller activates
  // (#683 3f). Only a project with no active scene takes the new one, so it is never left with none.
  if (!activeScene) state.activeSceneId = sceneId;
  const res = saveProjectState(state, storage);
  return res.success ? { ...res, sceneId } : res;
}

export interface CreateBrowserTransitionOptions {
  fromSceneId: string;
  toSceneId: string;
  barLength: number;
  chords?: string[];
  contractPrompt?: string;
  color?: string;
}

export function createTransitionSceneInBrowser(
  projectId: string,
  opts: CreateBrowserTransitionOptions,
  storage?: StorageLike,
): PersistResult {
  if (!isSafeProjectId(projectId)) {
    return { success: false, error: 'invalid projectId' };
  }
  if (!isSafeSceneId(opts.fromSceneId) || !isSafeSceneId(opts.toSceneId)) {
    return { success: false, error: 'invalid sceneId' };
  }
  if (!(ALLOWED_SCENE_BARS as readonly number[]).includes(opts.barLength)) {
    return {
      success: false,
      error: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${opts.barLength}`,
    };
  }
  const state = loadProjectState(projectId, storage);
  const from = state.scenes[opts.fromSceneId];
  if (!from) {
    return { success: false, error: `Source scene not found in current project: ${opts.fromSceneId}` };
  }
  const to = opts.toSceneId === opts.fromSceneId ? from : state.scenes[opts.toSceneId];
  if (!to) {
    return { success: false, error: `Target scene not found in current project: ${opts.toSceneId}` };
  }
  let sceneId = newBrowserEntityId();
  while (Object.hasOwn(state.scenes, sceneId)) sceneId = newBrowserEntityId();
  if (!isSafeSceneId(sceneId)) {
    return { success: false, error: 'invalid sceneId' };
  }
  const fromName = from.name?.trim() || 'Scene';
  const toName = to.name?.trim() || 'Scene';
  const displayName = cutText(`${fromName} → ${toName}`, 80);
  const timeSignature = to.timeSignature ?? '4/4';
  const key = to.key ? { tonic: to.key.tonic, mode: to.key.mode } : { tonic: 'C', mode: 'major' };
  const chords = normalizeSceneChords(opts.chords, opts.barLength, timeSignature);
  state.scenes[sceneId] = {
    id: sceneId,
    name: displayName,
    color: typeof opts.color === 'string' && opts.color.trim() ? opts.color.trim() : '#9333EA',
    sceneType: 'transition',
    transitionFromSceneId: from.id,
    transitionToSceneId: to.id,
    bars: opts.barLength,
    timeSignature,
    key,
    chords,
    ...(to.genre ? { genre: to.genre } : {}),
    ...(opts.contractPrompt ? { contractPrompt: opts.contractPrompt } : {}),
    updatedAt: new Date().toISOString(),
  };
  state.activeSceneId = sceneId;
  const res = saveProjectState(state, storage);
  return res.success ? { ...res, sceneId } : res;
}

export function deleteScene(
  projectId: string,
  sceneId: string,
  storage?: StorageLike,
): PersistResult {
  if (!isSafeProjectId(projectId)) {
    return { success: false, error: 'invalid projectId' };
  }
  if (!isSafeSceneId(sceneId)) {
    return { success: false, error: 'invalid sceneId' };
  }
  if (!resolveStorage(storage)) return { success: false, error: STORAGE_BLOCKED };
  const state = loadProjectState(projectId, storage);
  if (!Object.hasOwn(state.scenes, sceneId)) {
    return sceneMissing(projectId, storage);
  }
  if (Object.keys(state.scenes).length <= 1) {
    return { success: false, error: 'Cannot delete the last remaining scene' };
  }
  delete state.scenes[sceneId];
  if (state.activeSceneId === sceneId) {
    const remaining = Object.keys(state.scenes);
    state.activeSceneId = remaining.length > 0 ? remaining[0] : null;
  }
  return saveProjectState(state, storage);
}

export function duplicateScene(
  projectId: string,
  sceneId: string,
  newSceneId?: string,
  storage?: StorageLike,
  /** What Animate does in the copy. Without it the copy keeps its source's, which name the source's tracks. */
  animations?: readonly AnimationSpec[],
): PersistResult {
  if (!isSafeProjectId(projectId)) {
    return { success: false, error: 'invalid projectId' };
  }
  if (!isSafeSceneId(sceneId)) {
    return { success: false, error: 'invalid sceneId' };
  }
  const state = loadProjectState(projectId, storage);
  const src = state.scenes[sceneId];
  if (!src || src.id !== sceneId) return sceneMissing(projectId, storage);
  // A copy gets its own id from the one generator, never one made from its source's id. `newSceneId` is for
  // stores that restore a known id (tests, a project file): the page API passes none.
  const base = newSceneId && newSceneId.length > 0 ? newSceneId : newBrowserEntityId();
  if (!isSafeSceneId(base)) {
    return { success: false, error: 'invalid sceneId' };
  }
  if (newSceneId && Object.hasOwn(state.scenes, base)) return { success: false, error: 'Scene already exists' };
  let copyId = base;
  while (Object.hasOwn(state.scenes, copyId)) copyId = newBrowserEntityId();
  const dupName = src?.name ? cutText(`${src.name} (Copy)`, 80) : undefined;
  const bars = src?.bars ?? 4;
  const timeSignature = src?.timeSignature ?? '4/4';
  state.scenes[copyId] = {
    ...(src ?? { id: sceneId }),
    key: src?.key ? { ...src.key } : { tonic: 'C', mode: 'major' },
    chords: src?.chords?.length === 0 ? [] : normalizeSceneChords(src?.chords, bars, timeSignature),
    id: copyId,
    name: dupName,
    ...(animations ? { animations: [...animations] } : {}),
    updatedAt: new Date().toISOString(),
  };
  // One call, one effect, as on Desktop: the copy is added and the active scene stays; the Duplicate control
  // activates the copy with a second call (#683). Only a project with no active scene takes the copy.
  if (!state.activeSceneId || !Object.hasOwn(state.scenes, state.activeSceneId)) state.activeSceneId = copyId;
  const res = saveProjectState(state, storage);
  return res.success ? { ...res, sceneId: copyId } : res;
}

export function freezeScene(
  projectId: string,
  sceneId: string,
  frozen = true,
  storage?: StorageLike,
): PersistResult {
  return updateScene(projectId, sceneId, (s) => ({ ...s, frozen }), storage);
}


export function setSceneBars(
  projectId: string,
  sceneId: string,
  bars: number,
  storage?: StorageLike,
): PersistResult {
  const clamped = clampSceneBars(bars);
  let chordProgressionCleared = false;
  const res = updateScene(
    projectId,
    sceneId,
    (s) => {
      // A new length clears the chords, as on Desktop. A record without the field shows the default progression, so it
      // has chords to clear; an empty list means the scene has none.
      const changed = (s.bars ?? 4) !== clamped;
      chordProgressionCleared = changed && s.chords?.length !== 0;
      return { ...s, bars: clamped, ...(changed ? { chords: [] } : {}) };
    },
    storage,
  );
  return res.success ? { ...res, bars: clamped, chordProgressionCleared } : res;
}

export function setSceneTimeSignature(
  projectId: string,
  sceneId: string,
  timeSignature: string,
  storage?: StorageLike,
): PersistResult {
  const trimmed = typeof timeSignature === 'string' ? timeSignature.trim() : '';
  const parsed = tryParseTimeSignature(trimmed);
  if (!parsed) {
    return { success: false, error: 'invalid timeSignature' };
  }
  const nextTs = formatMeter(parsed);
  return updateScene(
    projectId,
    sceneId,
    (s) => ({
      ...s,
      timeSignature: nextTs,
      ...(Array.isArray(s.chords) && s.chords.length > 0
        ? { chords: normalizeSceneChords(s.chords, s.bars ?? 4, nextTs) }
        : {}),
    }),
    storage,
  );
}

export function setSceneLevel(projectId: string, sceneId: string, levelDb: number, storage?: StorageLike): PersistResult {
  return updateScene(projectId, sceneId, (s) => ({ ...s, levelDb: toSceneLevelDb(levelDb) }), storage);
}

/** What Animate does in one scene. A scene without any keeps no field. */
export function setSceneAnimations(projectId: string, sceneId: string, animations: readonly AnimationSpec[], storage?: StorageLike): PersistResult {
  return updateScene(projectId, sceneId, ({ animations: _held, ...s }) => ({ ...s, ...(animations.length > 0 ? { animations: [...animations] } : {}) }), storage);
}

/** One panel's bus in one scene: the values given change, the others stay. */
export function setPanelBus(
  projectId: string,
  sceneId: string,
  pluginId: string,
  change: Partial<BrowserPanelBus>,
  storage?: StorageLike,
): PersistResult {
  if (!pluginId || UNSAFE_OBJECT_KEYS.has(pluginId)) return { success: false, error: 'invalid pluginId' };
  return updateScene(
    projectId,
    sceneId,
    (s) => ({ ...s, panelBuses: { ...s.panelBuses, [pluginId]: toPanelBus({ ...s.panelBuses?.[pluginId], ...change }) } }),
    storage,
  );
}

export function setSceneName(
  projectId: string,
  sceneId: string,
  name: string,
  storage?: StorageLike,
): PersistResult {
  // A cleared name is the scene's default one, from its place in the list, as on Desktop.
  const place = Object.keys(loadProjectState(projectId, storage).scenes).indexOf(sceneId) + 1;
  const saved = sanitizeDisplayName(name, 80) || `Scene ${place}`;
  return updateScene(
    projectId,
    sceneId,
    (s) => ({ ...s, name: saved }),
    storage,
  );
}

export function saveSceneExtractionAudit(
  projectId: string,
  sceneId: string,
  audit: Record<string, unknown>,
  storage?: StorageLike,
): PersistResult {
  return updateScene(projectId, sceneId, (s) => ({ ...s, extractionAudit: audit }), storage);
}

export function setProjectBpm(
  projectId: string,
  bpm: number,
  storage?: StorageLike,
): PersistResult {
  if (!isSafeProjectId(projectId)) return { success: false, error: 'invalid projectId' };
  const clamped = clampEngineBpm(bpm);
  const state = loadProjectState(projectId, storage);
  state.bpm = clamped;
  return saveProjectState(state, storage);
}

export interface SaveProjectAsOptions {
  projectId: string;
  sourceProjectId?: string;
  projectName: string;
  bpm: number;
  beatsPerBar?: number;
  tracks?: readonly Record<string, unknown>[];
  persistProjects: () => { ok: boolean; error?: string };
  persistActiveProject: () => { ok: boolean; error?: string };
  buildZip: (input: {
    projectId: string;
    projectName: string;
    bpm: number;
    beatsPerBar?: number;
    activeSceneId?: string | null;
    scenes?: readonly Record<string, unknown>[];
    tracks?: readonly Record<string, unknown>[];
  }) => { fileName: string; blobUrl: string | null };
  storage?: StorageLike;
  doc?: {
    body: { appendChild: (el: unknown) => void };
    createElement: (tag: string) => {
      href: string;
      download: string;
      rel: string;
      click: () => void;
      remove: () => void;
    };
  };
  urlApi?: { revokeObjectURL: (url: string) => void };
}

export function performBrowserSaveProjectAs(opts: SaveProjectAsOptions): {
  success: boolean;
  error?: string;
  kind?: 'core';
  projectId?: string;
  projectName?: string;
  filePath?: string;
} {
  // Listed last: a page that dies on the way has no copy in its list that is not whole.
  const activeRes = opts.persistActiveProject();
  if (!activeRes.ok) {
    return { success: false, error: activeRes.error ?? 'Failed to persist active project' };
  }
  const writeRes = opts.persistProjects();
  if (!writeRes.ok) {
    return { success: false, error: writeRes.error ?? 'Failed to persist project' };
  }
  const persistedState = loadProjectState(opts.sourceProjectId ?? opts.projectId, opts.storage);
  const zip = opts.buildZip({
    projectId: opts.projectId,
    projectName: opts.projectName,
    bpm: opts.bpm,
    beatsPerBar: opts.beatsPerBar,
    activeSceneId: persistedState.activeSceneId,
    scenes: Object.values(persistedState.scenes).map((s) => ({ ...s })),
    tracks: opts.tracks ?? [],
  });
  const doc = 'doc' in opts ? opts.doc : (typeof document !== 'undefined' ? document : undefined);
  const urlApi = opts.urlApi ?? (typeof URL !== 'undefined' ? URL : undefined);
  if (zip.blobUrl) {
    try {
      if (doc) {
        const a = doc.createElement('a') as {
          href: string;
          download: string;
          rel: string;
          click: () => void;
          remove: () => void;
        };
        a.href = zip.blobUrl;
        a.download = zip.fileName;
        a.rel = 'noopener';
        (doc.body as { appendChild: (el: unknown) => void }).appendChild(a);
        a.click();
        a.remove();
      }
    } finally {
      if (urlApi && typeof urlApi.revokeObjectURL === 'function') {
        urlApi.revokeObjectURL(zip.blobUrl);
      }
    }
  }
  return {
    success: true,
    kind: 'core',
    projectId: opts.projectId,
    projectName: opts.projectName,
    filePath: zip.fileName,
  };
}
