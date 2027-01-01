import { hasCoreMutationObserver, assertCoreMutationContinuation } from './core-mutation-evidence';
import { offloadLargeFields } from './core-data-blobs';
import { coreIntentClient } from './core-intents';
import { inCoreWriteLane } from './core-intent-inflight';
import { noteCoreWrite } from './core-write-context';
/**
 * S-496 (L5 slice S6, doc 12 §8; ADR 0006 D27 *What the host maps*): the panel-data STORAGE on a project of the
 * engine core, in the shape of S-497's `CorePanelDataPort` (core-panel-data-port.ts, S5's seam: S5 owns which host
 * methods route here, the plugin's identity, the scope check, the close barrier and the read-only refusal).
 *
 * Built on S-497 (this patch applies after S5's): {@link installCorePanelDataPort} registers it with S5's
 * `registerCorePanelDataPort`; the session's default deps call it once, at the first core entry point. The types
 * below are the port's (checked against it at the install).
 *
 *   - `set` / `delete` queue an `entity.putData` on the host writer (core-entity-data.ts: one ordered path per key,
 *     latest wins, at most one write per key per 500 ms, ENGINE_BUSY retried, never a batch member, no `baseSeq`,
 *     no `ifRef`). They resolve once queued: the SDK swallows write errors, so a failure is told to the user by the
 *     writer, never returned to a panel's `.catch` (D27).
 *   - A scene key `track:<id>:<name>` whose `<id>` is a track of that scene is stored on that track's `data`; every
 *     other scene key on the scene's. A name outside the grammar is hashed and kept inside the value.
 *   - `get` reads the latest value (what waits here, else the core's latest accepted); `getAll` is reassembled from
 *     `Scene.data` plus the scene's tracks' `data` (D27), mapped back to the panel's own key names.
 */

import { activeCoreDocument } from './core-document-runtime';
import { getCurrentCoreProject } from './core-project-state';
import { coreScenes, findCoreScene, type CoreDocument } from './core-document';
import { CoreEntityDataWriter, hashedName, mapLegacyPanelKey, readEntityData, unwrapHashed, wrapForKey, type MappedKey } from './core-entity-data';
import { undoClassForPanelKey } from './core-data-undo-ledger';
import { addCoreAppDataCloseHook, coreAppDataClient, type DataTarget } from './core-app-data';
import { corePanelDataPort, registerCorePanelDataPort, type CorePanelDataPort } from './core-panel-data-port';

/** S-497's `CorePanelDataScope`, structurally. */
export type PanelDataScope = { kind: 'scene'; sceneId: string } | { kind: 'project' };
/** S-497's `CorePanelDataCaller`, structurally. */
export interface PanelDataCaller {
  pluginId: string;
  actor: string;
  group?: string;
  /** S-497 r2: the core project (`core:<path>`) the call started on; a write is refused when another one is open. */
  projectRef?: string;
}
/** S-497's `CorePanelDataPort`, structurally. */
export interface PanelDataStorage {
  captureSceneCopy?(sceneId: string, tracks: readonly string[]): () => boolean;
  get(caller: PanelDataCaller, scope: PanelDataScope, key: string): Promise<unknown>;
  getAll(caller: PanelDataCaller, scope: PanelDataScope): Promise<Record<string, unknown>>;
  set(caller: PanelDataCaller, scope: PanelDataScope, key: string, value: unknown): Promise<void>;
  /** S-871 P3a fix: the write sent now and settled by the core's acceptance (rejects when it was not applied). */
  setAccepted(caller: PanelDataCaller, scope: PanelDataScope, key: string, value: unknown): Promise<void>;
  delete(caller: PanelDataCaller, scope: PanelDataScope, key: string): Promise<void>;
}

function docOrThrow(): CoreDocument {
  const held = activeCoreDocument();
  if (!held) {
    // N11: never a silent loss: the SDK swallows the throw, so say it here.
    console.warn('[CoreData] a panel data call arrived before the project document was loaded; nothing was read or written');
    throw new Error('The project document is not loaded yet.');
  }
  return held.doc;
}

const TRACK_KEY = /^track:([0-9a-fA-F-]{36}):(.+)$/;
const SYNTH_PANEL = '@signalsandsorcery/synth-generator';
const SYNTH_HISTORY = `${SYNTH_PANEL}/soundHistory`;
const PORTED_SYNTH_HISTORY = 'sas-synth-plugin/soundHistory';

/**
 * Rework S6 / re-read NS4: which entity a `track:<id>:` key lands on never depends on read-model lag. When `<id>` is
 * not a track of the scene in the document held now, ONE targeted read asks the core (`entity.getData` on the track
 * target: `NOT_FOUND {kind: "track"}` when the core holds no such track): no snapshot re-read, no clip-cache drop, no
 * `*` change. An id the core does not hold as a track (an alt-group id, a deleted track's stale key) stays on the
 * scene, as D27 says. The "not a track" answer is remembered while the scene's track list in the read model is
 * unchanged.
 */
const notATrack = new Map<string, string>();

function trackIdsOf(d: CoreDocument, scope: PanelDataScope): string[] {
  return scope.kind === 'scene' ? findCoreScene(d.project, scope.sceneId)?.scene.tracks.map((t) => t.id) ?? [] : [];
}

/** Counted for the tests (re-read NS4: no read per write under churn). */
export const _trackProbeStats = { probes: 0 };

async function sceneTrackIdsFor(caller: PanelDataCaller, scope: PanelDataScope, key: string): Promise<{ doc: CoreDocument; ids: string[] }> {
  const doc = docOrThrow();
  const ids = trackIdsOf(doc, scope);
  const m = scope.kind === 'scene' ? TRACK_KEY.exec(key) : null;
  if (!m) return { doc, ids };
  const trackId = (m[1] as string).toLowerCase();
  if (ids.includes(trackId)) return { doc, ids };
  const memo = `${scope.kind === 'scene' ? scope.sceneId : ''}\u0000${trackId}`;
  const shape = ids.join(',');
  if (notATrack.get(memo) === shape) return { doc, ids };
  _trackProbeStats.probes++;
  const probe = await coreAppDataClient().getEntityData({ kind: 'track', id: trackId }, [`${caller.pluginId}/probe`]);
  assertCoreMutationContinuation();
  if (probe.ok) return { doc, ids: [...ids, trackId] };
  const d = probe.details as Record<string, unknown> | undefined;
  if (probe.errorCode === 'NOT_FOUND' && (d === undefined || d.kind === undefined || d.kind === 'track')) {
    notATrack.set(memo, shape);
    return { doc, ids };
  }
  throw new Error(`${probe.errorCode}: ${probe.error}`);
}

async function mapped(caller: PanelDataCaller, scope: PanelDataScope, key: string): Promise<MappedKey> {
  const { ids } = await sceneTrackIdsFor(caller, scope, key);
  const m = mapLegacyPanelKey(caller.pluginId, scope.kind, scope.kind === 'scene' ? scope.sceneId : null, key, ids);
  if (!m) throw new Error(`no core home for ${scope.kind} data`);
  return m;
}

/** The entries of one entity's `data` map that belong to `pluginId` (key -> stored name). */
function entriesOf(data: Record<string, unknown>, pluginId: string): string[] {
  const prefix = `${pluginId}/`;
  return Object.keys(data).filter((k) => k.startsWith(prefix) && k.lastIndexOf('/') === prefix.length - 1);
}

function hasPortedSynthHistory(caller: PanelDataCaller, trackData: Record<string, unknown>): boolean {
  return caller.pluginId === SYNTH_PANEL && Object.hasOwn(trackData, PORTED_SYNTH_HISTORY);
}

function hasPortedSynthHistoryInScope(caller: PanelDataCaller, scope: PanelDataScope, key: MappedKey): boolean {
  if (scope.kind !== 'scene' || key.target.kind !== 'track' || key.key !== SYNTH_HISTORY) return false;
  const { id } = key.target;
  const track = findCoreScene(docOrThrow().project, scope.sceneId)?.scene.tracks.find(track => track.id === id);
  return track !== undefined && hasPortedSynthHistory(caller, track.data);
}

function panelWriteValue(caller: PanelDataCaller, scope: PanelDataScope, key: MappedKey, value: unknown): unknown {
  // Keep the panel's ordinary empty History value after a delete so the old row cannot reappear.
  return value === null && hasPortedSynthHistoryInScope(caller, scope, key) ? { entries: [], cursor: -1 } : value;
}

/** N10: a stored name is a hashed one only when its value is the wrapper of an original that hashes to it. */
function hashedOriginal(name: string, value: unknown): string | null {
  if (!name.startsWith('h.') || typeof value !== 'object' || value === null) return null;
  const orig = (value as Record<string, unknown>).originalKey;
  return typeof orig === 'string' && hashedName(orig) === name ? orig : null;
}

/** S-871 P3a: `setAccepted`'s waits before its retries of a busy core (then the busy refusal is the answer). */
export const ACCEPTED_BUSY_RETRY_MS: readonly number[] = [250, 1_000, 3_000];

/** A retryable busy refusal of an accepted write (retried by `setAccepted`). */
class AcceptedWriteBusy extends Error {}

export function makeCorePanelDataStorage(writer?: CoreEntityDataWriter): PanelDataStorage {
  const w =
    writer ??
    new CoreEntityDataWriter({
      now: () => Date.now(),
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      notify: (message) => {
        void import('../toast-helper').then(({ showToast }) => showToast({ type: 'warning', title: 'Not saved', message, duration: 8000 })).catch(() => undefined);
      },
      warn: (m) => console.warn(m),
    });
  // Queued writes are sent before a close starts and dropped (and reported) at the close (core-app-data.ts hooks).
  const activity = new Map<string, { revision: number; pending: number }>();
  addCoreAppDataCloseHook({ flush: () => w.flush(), sendWaiting: () => w.sendWaiting(), reset: () => { w.reset(); activity.clear(); notATrack.clear(); } });

  // Count mapping and accepted writes as well as queued values. A scene can
  // receive another edit while the mapper waits for a track identity probe.
  async function trackWrite(scope: PanelDataScope, work: () => Promise<void>): Promise<void> {
    if (scope.kind !== 'scene') return work();
    const state = activity.get(scope.sceneId) ?? { revision: 0, pending: 0 };
    activity.set(scope.sceneId, state);
    state.revision++;
    state.pending++;
    try { await work(); } finally { state.pending--; }
  }

  async function readOne(m: MappedKey): Promise<unknown> {
    const r = await readEntityData(w, m.target, [m.key]);
    if (!r.ok) throw new Error(`${r.errorCode}: ${r.error}`);
    return unwrapHashed(r.data[m.key] ?? null, m.originalKey);
  }

  /** S-497 r2: a write whose call started on another core project is refused (never written into this one). */
  function assertSameProject(caller: PanelDataCaller): void {
    const cur = getCurrentCoreProject()?.id;
    if (caller.projectRef !== undefined && caller.projectRef !== cur) {
      console.warn(`[CoreData] ${caller.pluginId}: a write that started on ${caller.projectRef} arrived after ${cur ?? 'no project'} was opened; refused`);
      throw new Error('PROJECT_CHANGED: the project changed while this panel call ran; nothing was written.');
    }
  }

  function put(caller: PanelDataCaller, m: MappedKey, panelKey: string, value: unknown): void {
    assertSameProject(caller);
    w.put(m.target, m.key, value === null ? null : wrapForKey(m, value), {
      actor: caller.actor,
      // B2: the class is the ledger's for the panel's OWN key (a hashed stored name carries none).
      undo: undoClassForPanelKey(caller.pluginId, panelKey),
      ...(caller.group !== undefined ? { group: caller.group } : {}),
    });
  }

  /** One `entity.putData` sent now, resolved once the core confirmed it applied (or answered it unchanged). */
  async function putAccepted(caller: PanelDataCaller, m: MappedKey, key: string, value: unknown): Promise<void> {
    const offloaded = await offloadLargeFields(value === null ? null : wrapForKey(m, value));
    assertCoreMutationContinuation();
    if (!offloaded.ok) throw new Error(`${offloaded.errorCode}: ${offloaded.error}`);
    const reply = await inCoreWriteLane(async () => {
      assertCoreMutationContinuation();
      return coreIntentClient().putData({ target: m.target.kind === 'project' ? { kind: 'project' } : { kind: m.target.kind, id: m.target.id }, key: m.key, value: offloaded.data, undo: undoClassForPanelKey(caller.pluginId, key) }, { actor: caller.actor, ...(caller.group !== undefined ? { group: caller.group } : {}) });
    });
    assertCoreMutationContinuation();
    if (!reply.ok) {
      if ((reply.errorCode === 'ENGINE_BUSY' || reply.errorCode === 'WRITER_BUSY') && reply.retryable === true) throw new AcceptedWriteBusy(`${reply.errorCode}: ${reply.error}`);
      throw new Error(`${reply.errorCode}: ${reply.error}`);
    }
    const raw = reply.data.raw;
    if (!(typeof raw.seq === 'number' || (raw.changed === false && typeof raw.headSeq === 'number')) ||
        (value === null ? raw.ref !== null : typeof raw.ref !== 'string' || !/^data\/[0-9a-f]{64}\.json$/.test(raw.ref))) {
      throw new Error('UNCERTAIN: panel data reply did not confirm application.');
    }
    noteCoreWrite();
  }

  const storage: PanelDataStorage = {
    async get(caller, scope, key): Promise<unknown> {
      const projectId = getCurrentCoreProject()?.id;
      const m = await mapped(caller, scope, key);
      const value = await readOne(m);
      if (value !== null || projectId !== getCurrentCoreProject()?.id || !hasPortedSynthHistoryInScope(caller, scope, m)) return value;
      return readOne({ target: m.target, key: PORTED_SYNTH_HISTORY });
    },

    async getAll(caller, scope): Promise<Record<string, unknown>> {
      const projectId = getCurrentCoreProject()?.id;
      const doc = docOrThrow();
      const prefix = `${caller.pluginId}/`;
      const reads: Array<{
        target: DataTarget;
        keys: string[];
        panelKey: (name: string) => string;
        portedSynthHistory?: boolean;
      }> = [];
      // S4: the document's entries plus every key the writer knows and the document does not show yet (read-your-writes).
      const keysOf = (target: DataTarget, data: Record<string, unknown>): string[] => [
        ...new Set([...entriesOf(data, caller.pluginId), ...w.localKeys(target, doc.seq).filter((k) => k.startsWith(prefix))]),
      ];
      if (scope.kind === 'project') {
        const t: DataTarget = { kind: 'project' };
        reads.push({ target: t, keys: keysOf(t, doc.project.data), panelKey: (n) => n });
      } else {
        const scene = findCoreScene(doc.project, scope.sceneId)?.scene ?? coreScenes(doc.project).find((s) => s.scene.id === scope.sceneId)?.scene;
        if (!scene) return {};
        const st: DataTarget = { kind: 'scene', id: scene.id };
        reads.push({ target: st, keys: keysOf(st, scene.data), panelKey: (n) => n });
        for (const tr of scene.tracks) {
          const tt: DataTarget = { kind: 'track', id: tr.id };
          const keys = keysOf(tt, tr.data);
          const portedSynthHistory = hasPortedSynthHistory(caller, tr.data);
          if (portedSynthHistory && !keys.includes(SYNTH_HISTORY)) keys.push(SYNTH_HISTORY);
          if (keys.length > 0) reads.push({ target: tt, keys, panelKey: (n) => `track:${tr.id}:${n}`, portedSynthHistory });
        }
      }
      const out: Record<string, unknown> = {};
      for (const r of reads) {
        if (r.keys.length === 0) continue;
        const got = await readEntityData(w, r.target, r.keys);
        if (!got.ok) throw new Error(`${got.errorCode}: ${got.error}`);
        for (const k of r.keys) {
          const stored = got.data[k] ?? null;
          if (stored === null) continue;
          const name = k.slice(prefix.length);
          const orig = hashedOriginal(name, stored);
          if (orig !== null) out[orig] = unwrapHashed(stored, orig);
          else out[r.panelKey(name)] = stored;
        }
        if (r.portedSynthHistory && got.data[SYNTH_HISTORY] === null && projectId === getCurrentCoreProject()?.id) {
          const history = await readOne({ target: r.target, key: PORTED_SYNTH_HISTORY });
          if (history !== null) out[r.panelKey('soundHistory')] = history;
        }
      }
      return out;
    },

    async set(caller, scope, key, value): Promise<void> {
      assertSameProject(caller);
      const m = await mapped(caller, scope, key);
      assertCoreMutationContinuation();
      const stored = panelWriteValue(caller, scope, m, value);
      if (!hasCoreMutationObserver()) { put(caller, m, key, stored); return; }
      // Composition must await actual acceptance; the ordinary SDK path remains buffered/best-effort.
      await putAccepted(caller, m, key, stored);
    },

    async setAccepted(caller, scope, key, value): Promise<void> {
      assertSameProject(caller);
      const m = await mapped(caller, scope, key);
      assertCoreMutationContinuation();
      const stored = panelWriteValue(caller, scope, m, value);
      // S-871 P3a: a busy core is retried here (bounded), as the queued writer would; any other refusal rejects.
      for (let attempt = 0; ; attempt++) {
        try {
          await putAccepted(caller, m, key, stored);
          return;
        } catch (err: unknown) {
          const delay = ACCEPTED_BUSY_RETRY_MS[attempt];
          if (!(err instanceof AcceptedWriteBusy) || delay === undefined) throw err;
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
          assertSameProject(caller);
        }
      }
    },

    async delete(caller, scope, key): Promise<void> {
      assertSameProject(caller);
      const m = await mapped(caller, scope, key);
      put(caller, m, key, panelWriteValue(caller, scope, m, null));
    },
  };
  return {
    ...storage,
    captureSceneCopy(sceneId, tracks) {
      const state = activity.get(sceneId);
      const revision = state?.revision;
      const ready = w.captureSceneCopy(sceneId, tracks);
      if (state?.pending) return () => false;
      return () => activity.get(sceneId)?.revision === revision && ready();
    },
    set: (c, s, k, v) => trackWrite(s, () => storage.set(c, s, k, v)),
    setAccepted: (c, s, k, v) => trackWrite(s, () => storage.setAccepted(c, s, k, v)),
    delete: (c, s, k) => trackWrite(s, () => storage.delete(c, s, k)),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// mgmt ruling (S-497 Q2): the persisted audio-clip offset and cue points are panel data
// ---------------------------------------------------------------------------------------------------------------

/** The legacy per-track key names (plugin-host-mixins/samples.ts, scene scope `track:<id>:<name>`). */
export const CLIP_OFFSET_KEY = 'offset_samples';
export const CLIP_CUE_POINTS_KEY = 'cue_points';
export const CLIP_RAW_CUE_POINTS_KEY = 'raw_cue_points';

export interface CoreClipPlacement {
  /** The persisted start offset in samples (null: none stored). */
  offsetSamples: number | null;
  /** The persisted cue points as the panel stored them (null: none). */
  cuePoints: unknown;
  /** The raw (pre-trim) cue points (plugin-host-mixins/audio-clip.ts `raw_cue_points`), or null. */
  rawCuePoints: unknown;
}

/**
 * What S5's `writeAudioClip` needs to place a clip on a core track: the panel's persisted offset and cue points,
 * read from the track's panel data (`<pluginId>/offset_samples`, `<pluginId>/cue_points` on the track; the legacy
 * scene keys `track:<id>:offset_samples` / `:cue_points` map there). Never throws: an unreadable value is null.
 */
export async function coreClipPlacementFor(storage: PanelDataStorage, pluginId: string, sceneId: string, trackId: string): Promise<CoreClipPlacement> {
  const caller = { pluginId, actor: `plugin:${pluginId}` };
  const scope = { kind: 'scene' as const, sceneId };
  const read = async (name: string): Promise<unknown> => {
    try {
      return await storage.get(caller, scope, `track:${trackId}:${name}`);
    } catch {
      return null;
    }
  };
  const [offset, cues, raw] = await Promise.all([read(CLIP_OFFSET_KEY), read(CLIP_CUE_POINTS_KEY), read(CLIP_RAW_CUE_POINTS_KEY)]);
  const n = typeof offset === 'number' ? offset : typeof offset === 'string' ? Number(offset) : NaN;
  return { offsetSamples: Number.isFinite(n) && n >= 0 ? Math.round(n) : null, cuePoints: cues ?? null, rawCuePoints: raw ?? null };
}

let installed: PanelDataStorage | null = null;

/** Register the app's core panel-data storage with S5's host port (once; later calls return the same storage). */
export function installCorePanelDataPort(): PanelDataStorage {
  if (installed && corePanelDataPort() === installed) return installed;
  const storage: CorePanelDataPort & PanelDataStorage = installed ?? makeCorePanelDataStorage();
  installed = storage;
  registerCorePanelDataPort(storage);
  return storage;
}

/** The installed storage (S5's `writeAudioClip` reads {@link coreClipPlacementFor} through it), or null. */
export function installedCorePanelDataStorage(): PanelDataStorage | null {
  return installed;
}
