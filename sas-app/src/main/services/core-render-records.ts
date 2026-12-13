/**
 * S-643 (ADR 0006 amendment S-643 in sas-engine-core, RM1-RM7; mgmt's rulings Q1-Q7): the render cache, the
 * per-scene mastering config and the measurement store on a project of the engine core. Nothing here reads or writes
 * the music database (a core project never does: core-project-session.ts).
 *
 *   - **The staged mastering config** is D23 meta `app.renderConfig` on the scene (`SceneRenderConfig` verbatim; an
 *     absent key is the default). It is written with one `meta.patch`: undoable, coalesced by the gesture's group
 *     and restored by a plan rollback (declared `render-config-undoable`: today nothing undoes it).
 *   - **The applied config** is the render record's `mastering` (`render.list`), set by `render.setMastering` once the
 *     app's TS mastering pass has mastered the core's raw render into `<name>.mastering-<pid>.tmp` beside it.
 *   - **The version numbers** are derived, not counters (Q2): `pending` = the staged config differs from the applied
 *     one (or, with nothing applied, is not the default); `configVersion = isDefault ? 0 : 1`; `appliedVersion =
 *     pending ? configVersion - 1 : configVersion`. Both of today's tests hold (`configVersion !== appliedVersion` iff
 *     a staged change waits, and `>`). The `-1` after undoing the first set of a mastered scene is declared.
 *   - **Freshness** is the core's: a record is fresh iff its basis equals the scene's now (`render.list`).
 *   - **Measurements** are D27 cache values `app/measurement:<id>` on the scene or track (Q6: at most 8 envelopes per
 *     scope and id, one per content hash, newest first), never truth.
 */

import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { Measurement, MeasurementId } from '../../shared/types/measurement.types';
import {
  DEFAULT_SCENE_RENDER_CONFIG,
  validateSceneRenderConfig,
  type SceneRenderConfig,
} from '../../shared/types/scene-render-config.types';
import { coreWriteFailure, refuse, type CoreWriteResult } from './core-intents';
import type { CoreScene } from './core-document';

/** The scene's staged mastering config (D23 meta, app-owned; not core-reserved). */
export const CORE_RENDER_CONFIG_META_KEY = 'app.renderConfig';
/** The measurement cache's key prefix (D27 `persist: "cache"`). */
export const CORE_MEASUREMENT_KEY_PREFIX = 'app/measurement:';
/** Q6: envelopes kept per scope and measurement id. */
export const CORE_MEASUREMENT_HISTORY = 8;
export const CORE_MEASUREMENTS_SCHEMA = 'sas-measurements/1';
/** D23: a non-integer meta number below this magnitude is refused by the core; the app sends 0 instead. */
const META_MIN_FRACTION = 1e-6;

export type CoreRenderCacheMethod =
  | 'scene.renderBasis'
  | 'render.list'
  | 'render.markStale'
  | 'render.cleanupStale'
  | 'render.setMastering'
  | 'entity.getCache'
  | 'entity.putData';

export interface CoreRenderCacheEngine {
  coreRenderCacheCall(method: CoreRenderCacheMethod, params: Record<string, unknown>): Promise<BridgeResult<unknown>>;
}

export interface CoreRenderEntry {
  name: string;
  sceneId: string;
  outputPath: string;
  basis: string;
  fresh: boolean;
  stale: boolean;
  sampleRate: number | null;
  bitDepth: number;
  bars: number;
  bpm: number;
  durationSeconds: number;
  fileSizeBytes: number;
  renderedAtMs: number;
  mastering: unknown;
  token: string;
}

export interface CoreRenderStats {
  totalCount: number;
  staleCount: number;
  totalSizeBytes: number;
  staleSizeBytes: number;
}

export interface CoreRenderList {
  entries: CoreRenderEntry[];
  stats: CoreRenderStats;
}

export interface CoreCacheTarget {
  kind: 'scene' | 'track';
  id: string;
}

export interface CoreRenderCacheClient {
  list(sceneId?: string): Promise<CoreWriteResult<CoreRenderList>>;
  markStale(sceneId: string, deleteFile: boolean): Promise<CoreWriteResult<{ markedCount: number; deleted: boolean }>>;
  cleanupStale(): Promise<CoreWriteResult<{ deletedCount: number; freedBytes: number }>>;
  setMastering(name: string, token: string, part: string, mastering: unknown): Promise<CoreWriteResult<{ token: string; fileSizeBytes: number }>>;
  renderBasis(items: ReadonlyArray<{ sceneId: string; options: Record<string, unknown> }>): Promise<CoreWriteResult<Array<string | null>>>;
  getCache(target: CoreCacheTarget, keys: readonly string[]): Promise<CoreWriteResult<Record<string, unknown>>>;
  putCache(target: CoreCacheTarget, key: string, value: unknown): Promise<CoreWriteResult<void>>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function shape<T>(method: string, why: string): CoreWriteResult<T> {
  return { ok: false, errorCode: 'REPLY_SHAPE', error: `${method}: the core's reply has an unexpected shape (${why})`, retryable: false };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** One `render.list` entry, or null when it is not one. */
export function parseRenderEntry(v: unknown): CoreRenderEntry | null {
  if (!isRecord(v) || typeof v.name !== 'string' || typeof v.sceneId !== 'string' || typeof v.outputPath !== 'string') return null;
  if (typeof v.basis !== 'string' || typeof v.fresh !== 'boolean' || typeof v.token !== 'string') return null;
  return {
    name: v.name,
    sceneId: v.sceneId,
    outputPath: v.outputPath,
    basis: v.basis,
    fresh: v.fresh,
    stale: v.stale === true,
    sampleRate: typeof v.sampleRate === 'number' ? v.sampleRate : null,
    bitDepth: num(v.bitDepth),
    bars: num(v.bars),
    bpm: num(v.bpm),
    durationSeconds: num(v.durationSeconds),
    fileSizeBytes: num(v.fileSizeBytes),
    renderedAtMs: num(v.renderedAtMs),
    mastering: v.mastering ?? null,
    token: v.token,
  };
}

export function parseRenderList(r: BridgeResult<unknown>): CoreWriteResult<CoreRenderList> {
  if (!r.ok) return coreWriteFailure(r);
  const d = r.data;
  if (!isRecord(d) || !Array.isArray(d.entries) || !isRecord(d.stats)) return shape('render.list', 'entries/stats');
  const entries: CoreRenderEntry[] = [];
  for (const e of d.entries) {
    const p = parseRenderEntry(e);
    if (!p) return shape('render.list', 'an entry');
    entries.push(p);
  }
  const s = d.stats;
  return {
    ok: true,
    data: { entries, stats: { totalCount: num(s.totalCount), staleCount: num(s.staleCount), totalSizeBytes: num(s.totalSizeBytes), staleSizeBytes: num(s.staleSizeBytes) } },
  };
}

export function makeCoreRenderCacheClient(getEngine: () => Promise<CoreRenderCacheEngine>): CoreRenderCacheClient {
  const call = async <T>(method: CoreRenderCacheMethod, params: Record<string, unknown>, parse: (r: BridgeResult<unknown>) => CoreWriteResult<T>): Promise<CoreWriteResult<T>> => {
    try {
      return parse(await (await getEngine()).coreRenderCacheCall(method, params));
    } catch (err: unknown) {
      return { ok: false, errorCode: 'ENGINE_ERROR', error: err instanceof Error ? err.message : String(err), retryable: false };
    }
  };
  return {
    list: (sceneId) => call('render.list', sceneId ? { sceneId } : {}, parseRenderList),
    markStale: (sceneId, deleteFile) =>
      call('render.markStale', { sceneId, ...(deleteFile ? { deleteFile: true } : {}) }, (r) => {
        if (!r.ok) return coreWriteFailure(r);
        const d = r.data;
        if (!isRecord(d) || typeof d.markedCount !== 'number') return shape('render.markStale', 'markedCount');
        return { ok: true, data: { markedCount: d.markedCount, deleted: d.deleted === true } };
      }),
    cleanupStale: () =>
      call('render.cleanupStale', {}, (r) => {
        if (!r.ok) return coreWriteFailure(r);
        const d = r.data;
        if (!isRecord(d) || typeof d.deletedCount !== 'number') return shape('render.cleanupStale', 'deletedCount');
        return { ok: true, data: { deletedCount: d.deletedCount, freedBytes: num(d.freedBytes) } };
      }),
    setMastering: (name, token, part, mastering) =>
      call('render.setMastering', { name, token, part, mastering }, (r) => {
        if (!r.ok) return coreWriteFailure(r);
        const d = r.data;
        if (!isRecord(d) || typeof d.token !== 'string') return shape('render.setMastering', 'token');
        return { ok: true, data: { token: d.token, fileSizeBytes: num(d.fileSizeBytes) } };
      }),
    renderBasis: (items) =>
      call('scene.renderBasis', { items: items.map((i) => ({ sceneId: i.sceneId, options: i.options })) }, (r) => {
        if (!r.ok) return coreWriteFailure(r);
        const d = r.data;
        if (!isRecord(d) || !Array.isArray(d.bases)) return shape('scene.renderBasis', 'bases');
        return { ok: true, data: d.bases.map((b: unknown) => (isRecord(b) && typeof b.basis === 'string' ? b.basis : null)) };
      }),
    getCache: (target, keys) =>
      call('entity.getCache', { target, keys: [...keys] }, (r) => {
        if (!r.ok) return coreWriteFailure(r);
        const d = r.data;
        if (!isRecord(d) || !isRecord(d.values)) return shape('entity.getCache', 'values');
        return { ok: true, data: { ...d.values } };
      }),
    putCache: (target, key, value) =>
      call('entity.putData', { target, key, value, persist: 'cache' }, (r) => (r.ok ? { ok: true, data: undefined } : coreWriteFailure(r))),
  };
}

let clientOverride: CoreRenderCacheClient | null = null;

/** The app's client over the shared engine (lazily imported: this module stays out of the engine's load graph). */
export function coreRenderCacheClient(): CoreRenderCacheClient {
  if (clientOverride) return clientOverride;
  return makeCoreRenderCacheClient(async (): Promise<CoreRenderCacheEngine> => {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    return getSharedEngine();
  });
}

/** Test seam. */
export function _setCoreRenderCacheClientForTests(client: CoreRenderCacheClient | null): void {
  clientOverride = client;
}

// ---------------------------------------------------------------------------------------------------------------
// The mastering config (RM1, RM7)
// ---------------------------------------------------------------------------------------------------------------

/** Today's `SceneRenderConfigSnapshot`, plus the core's additive `pending`. */
export interface CoreRenderConfigSnapshot {
  config: SceneRenderConfig;
  configVersion: number;
  appliedConfig: SceneRenderConfig | null;
  appliedVersion: number;
  isDefault: boolean;
  pending: boolean;
}

function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (isRecord(v)) {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** Two configs equal by value (key order and `1.0` vs `1` aside). */
export function sameRenderConfig(a: SceneRenderConfig, b: SceneRenderConfig): boolean {
  return canon(a) === canon(b);
}

/**
 * The scene's staged config (its meta; a corrupt value throws, as a corrupt row does today) and the applied one (the
 * newest record's `mastering`, when it validates), with the derived numbers (Q2).
 */
export function coreRenderConfigSnapshot(scene: Pick<CoreScene, 'meta'>, newest: CoreRenderEntry | null): CoreRenderConfigSnapshot {
  const raw = scene.meta[CORE_RENDER_CONFIG_META_KEY];
  const isDefault = raw === undefined;
  const config = isDefault ? { ...DEFAULT_SCENE_RENDER_CONFIG, limiter: { ...DEFAULT_SCENE_RENDER_CONFIG.limiter } } : validateSceneRenderConfig(raw);
  let appliedConfig: SceneRenderConfig | null = null;
  if (newest?.mastering) {
    try {
      appliedConfig = validateSceneRenderConfig(newest.mastering);
    } catch {
      appliedConfig = null;
    }
  }
  const pending = appliedConfig ? !sameRenderConfig(config, appliedConfig) : !isDefault;
  const configVersion = isDefault ? 0 : 1;
  const appliedVersion = pending ? configVersion - 1 : configVersion;
  return { config, configVersion, appliedConfig, appliedVersion, isDefault, pending };
}

/** The config as D23 stores it: a non-integer under 1e-6 in magnitude is 0 (the core refuses it otherwise). */
export function metaSafeRenderConfig(c: SceneRenderConfig): SceneRenderConfig {
  const z = (x: number): number => (x !== 0 && !Number.isInteger(x) && Math.abs(x) < META_MIN_FRACTION ? 0 : x);
  return {
    version: 1,
    master_gain_db: z(c.master_gain_db),
    limiter: { enabled: c.limiter.enabled, ceiling_dbfs: z(c.limiter.ceiling_dbfs), soft_knee: z(c.limiter.soft_knee) },
  };
}

/** The newest record of a scene (render.list is newest first), or null. */
export function newestEntry(list: CoreRenderList, sceneId: string): CoreRenderEntry | null {
  return list.entries.find((e) => e.sceneId === sceneId) ?? null;
}

/** The mastering part `render.setMastering` takes: beside the WAV, `<name>.mastering-<pid>.tmp`. */
export function masteringPartPath(outputPath: string, pid: number = process.pid): string {
  return `${outputPath}.mastering-${pid}.tmp`;
}

// ---------------------------------------------------------------------------------------------------------------
// The measurement store (RM4)
// ---------------------------------------------------------------------------------------------------------------

export function measurementKey(id: MeasurementId): string {
  return `${CORE_MEASUREMENT_KEY_PREFIX}${id}`;
}

function isEnvelope(v: unknown): v is Measurement {
  return isRecord(v) && typeof v.id === 'string' && isRecord(v.subject) && typeof v.status === 'string';
}

/** The stored envelopes of one key's value (newest first), or none. */
export function storedEnvelopes(value: unknown): Measurement[] {
  if (!isRecord(value) || value.schema !== CORE_MEASUREMENTS_SCHEMA || !Array.isArray(value.envelopes)) return [];
  return value.envelopes.filter(isEnvelope);
}

/** Q6: `m` first, then the stored ones of other content hashes, at most 8. */
export function withEnvelope(stored: readonly Measurement[], m: Measurement): { schema: string; envelopes: Measurement[] } {
  const key = (x: Measurement): string | null => x.subject.contentHash;
  const rest = stored.filter((x) => key(x) !== key(m));
  return { schema: CORE_MEASUREMENTS_SCHEMA, envelopes: [m, ...rest].slice(0, CORE_MEASUREMENT_HISTORY) };
}

/** The cache target of a scope: the track when there is one, else the scene. */
export function measurementTarget(sceneId: string, trackId: string | null): CoreCacheTarget {
  return trackId ? { kind: 'track', id: trackId } : { kind: 'scene', id: sceneId };
}

/** Persist one envelope (best effort, as `saveMeasurement` is today): false when nothing was written. */
export async function saveCoreMeasurement(client: CoreRenderCacheClient, sceneId: string, trackId: string | null, m: Measurement): Promise<boolean> {
  if (m.status === 'error' || m.subject.sha256 === '') return false;
  const target = measurementTarget(sceneId, trackId);
  const key = measurementKey(m.id);
  const cur = await client.getCache(target, [key]);
  const stored = cur.ok ? storedEnvelopes(cur.data[key]) : [];
  const put = await client.putCache(target, key, withEnvelope(stored, m));
  return put.ok;
}

/** The newest envelope per id of this scope as it is now (`contentHash`), or none (`latestMeasurements`' parity). */
export async function latestCoreMeasurements(
  client: CoreRenderCacheClient,
  sceneId: string,
  trackId: string | null,
  ids: readonly MeasurementId[],
  contentHash: string | null
): Promise<Measurement[]> {
  const target = measurementTarget(sceneId, trackId);
  const r = await client.getCache(target, ids.map(measurementKey));
  if (!r.ok) return [];
  const out: Measurement[] = [];
  for (const id of ids) {
    const hit = storedEnvelopes(r.data[measurementKey(id)]).find((m) => contentHash === null || m.subject.contentHash === contentHash);
    if (hit) out.push(hit);
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** A refusal in the store's words (re-exported for the handlers). */
export const refuseRenderCache = refuse;
