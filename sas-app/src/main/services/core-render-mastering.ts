/**
 * S-643 (ADR 0006 amendment S-643 RM1, RM7): the per-scene mastering config and its re-render on a project of the
 * engine core: the services behind `scene_get_render_config` / `scene_set_render_config` / `render_ensure` and the
 * UI's `scene:getRenderConfig` / `scene:setRenderConfig` / `scene:reRenderWithConfig` (F1: those IPC channels used
 * to reach the music database for a core project, where `setRenderConfig` failed its foreign key).
 *
 *   - get: the scene's `app.renderConfig` meta and the newest render record's `mastering` (core-render-records.ts);
 *   - set: ONE `meta.patch` (undoable; declared `render-config-undoable`);
 *   - re-render: under the app's render lock (as today, kind `scene-mastering`), `scene.renderOnly` with today's
 *     options, then today's TS mastering pass (`applyMasteringChain`) into `<outputPath>.mastering-<pid>.tmp`, then
 *     `render.setMastering`, which renames it over the core's WAV and records the config (a conflict: another render
 *     won the race, "render superseded"). A failed mastering pass leaves the raw render recorded with no mastering, so
 *     the config stays pending, as today's Render button stays visible.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import type { PerformanceDeckRenderOptions, PerformanceDeckRenderResult } from '../../audio-engine/engine-client';
import { validateSceneRenderConfig, type SceneRenderConfig } from '../../shared/types/scene-render-config.types';
import type { ApplyMasteringChainOptions } from '../utils/wav-mastering';
import { activeCoreDocument } from './core-document-runtime';
import { findCoreScene, type CoreScene } from './core-document';
import { metaPatchIntent, metaPatchIsNoop } from './core-meta';
import { submitCoreIntents } from './core-write-context';
import {
  CORE_RENDER_CONFIG_META_KEY,
  coreRenderCacheClient,
  coreRenderConfigSnapshot,
  masteringPartPath,
  metaSafeRenderConfig,
  newestEntry,
  type CoreRenderConfigSnapshot,
} from './core-render-records';
import type { RenderLockKind } from './transition-render-lock';

export interface CoreMasteringEngine {
  sceneRenderOnly(sceneId: string, options?: PerformanceDeckRenderOptions): Promise<BridgeResult<PerformanceDeckRenderResult>>;
}

export interface CoreMasteringDeps {
  engine(): Promise<CoreMasteringEngine>;
  sampleRate(): Promise<number>;
  withRenderLock<T>(kind: RenderLockKind, fn: () => Promise<T>): Promise<T>;
  master(input: string, output: string, opts: ApplyMasteringChainOptions): Promise<unknown>;
}

const DEFAULT_DEPS: CoreMasteringDeps = {
  async engine(): Promise<CoreMasteringEngine> {
    const { getSharedEngine } = await import('../../audio-engine/engine-client');
    return getSharedEngine();
  },
  async sampleRate(): Promise<number> {
    const { getEngineSampleRate } = await import('./engine-sample-rate');
    return getEngineSampleRate();
  },
  async withRenderLock<T>(kind: RenderLockKind, fn: () => Promise<T>): Promise<T> {
    const { getTransitionRenderLock } = await import('./transition-render-lock');
    let lock: ReturnType<typeof getTransitionRenderLock> | null = null;
    try {
      lock = getTransitionRenderLock();
    } catch {
      lock = null; // not configured (a test, a headless start)
    }
    return lock ? lock.withLock(() => fn(), { silent: true, transitionId: undefined, kind }) : fn();
  },
  async master(input: string, output: string, opts: ApplyMasteringChainOptions): Promise<unknown> {
    const { applyMasteringChain } = await import('../utils/wav-mastering');
    return applyMasteringChain(input, output, opts);
  },
};

let deps: CoreMasteringDeps = DEFAULT_DEPS;

/** Test seam (null: the defaults). */
export function _setCoreMasteringDepsForTests(next: Partial<CoreMasteringDeps> | null): void {
  deps = next ? { ...DEFAULT_DEPS, ...next } : DEFAULT_DEPS;
}

/** A typed failure the tools and the IPC channels word. */
export class CoreMasteringError extends Error {
  constructor(
    public readonly code: 'no_project' | 'scene_not_found' | 'render_failed' | 'superseded' | 'cache_failed' | 'write_failed',
    message: string
  ) {
    super(message);
    this.name = 'CoreMasteringError';
  }
}

function sceneOrThrow(sceneId: string): CoreScene {
  const a = activeCoreDocument();
  if (!a) throw new CoreMasteringError('no_project', 'The project document is not loaded yet.');
  const place = findCoreScene(a.doc.project, sceneId);
  if (!place) throw new CoreMasteringError('scene_not_found', `Scene not found: ${sceneId}`);
  return place.scene;
}

/** `getSceneRenderConfig` on core: the staged meta and the applied record. */
export async function getCoreSceneRenderConfig(sceneId: string): Promise<CoreRenderConfigSnapshot> {
  const scene = sceneOrThrow(sceneId);
  const list = await coreRenderCacheClient().list(scene.id);
  if (!list.ok) throw new CoreMasteringError('cache_failed', `Failed to read the render cache: ${list.error}`);
  return coreRenderConfigSnapshot(scene, newestEntry(list.data, scene.id));
}

/** `setSceneRenderConfig` on core: one undoable `meta.patch` (nothing sent when the value is already staged). */
export async function setCoreSceneRenderConfig(sceneId: string, config: unknown): Promise<{ configVersion: number; seq: number | null }> {
  const validated = metaSafeRenderConfig(validateSceneRenderConfig(config));
  const scene = sceneOrThrow(sceneId);
  const m = metaPatchIntent({ kind: 'scene', id: scene.id }, { [CORE_RENDER_CONFIG_META_KEY]: validated });
  if (!m.ok) throw new CoreMasteringError('write_failed', `The render config cannot be stored: ${m.error}`);
  if (metaPatchIsNoop(scene.meta, m.patch)) return { configVersion: 1, seq: null };
  const r = await submitCoreIntents([m.intent]);
  if (!r.ok) throw new CoreMasteringError('write_failed', `Failed to stage the render config: ${r.error}`);
  return { configVersion: 1, seq: r.data.seq };
}

export interface CoreReRenderResult {
  filePath: string;
  renderId: string;
  appliedVersion: number;
  appliedConfig: SceneRenderConfig;
  durationSeconds: number;
}

/**
 * `reRenderSceneWithConfig` on core: the staged config (snapshotted at the start, as today), the render, the mastering
 * pass beside the core's WAV, and `render.setMastering`.
 */
export async function reRenderCoreSceneWithConfig(args: { sceneId: string; bpm: number; bars: number }): Promise<CoreReRenderResult> {
  const scene = sceneOrThrow(args.sceneId);
  const raw = scene.meta[CORE_RENDER_CONFIG_META_KEY];
  const snapshot = coreRenderConfigSnapshot(scene, null);
  const config = raw === undefined ? snapshot.config : validateSceneRenderConfig(raw);
  return deps.withRenderLock('scene-mastering', async (): Promise<CoreReRenderResult> => {
    const engine = await deps.engine();
    const sampleRate = await deps.sampleRate();
    const r = await engine.sceneRenderOnly(scene.id, {
      loopBars: args.bars,
      bpm: args.bpm,
      sampleRate,
      timeSigNumerator: scene.meter.num,
      timeSigDenominator: scene.meter.den,
      restorePluginState: true,
      initDelayMs: 500,
      pumpMessageLoop: true,
      messageLoopMs: 300,
      endAllowanceSeconds: 1.0,
    });
    if (!r.ok || !r.data?.success) {
      throw new CoreMasteringError('render_failed', r.error || r.data?.errorMessage || 'Scene render failed');
    }
    const outputPath = r.data.outputPath;
    const record = r.data.record;
    if (!record) throw new CoreMasteringError('cache_failed', 'The engine rendered the scene but recorded no cache entry for it');
    const part = masteringPartPath(outputPath);
    try {
      await deps.master(outputPath, part, {
        gainDb: config.master_gain_db,
        limiter: { enabled: config.limiter.enabled, ceilingDbfs: config.limiter.ceiling_dbfs, softKneeFactor: config.limiter.soft_knee },
      });
    } catch (err) {
      await fs.unlink(part).catch(() => undefined);
      throw new CoreMasteringError('render_failed', `The mastering pass failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // The core takes the part's plain name, in its own cache folder beside the WAV (RM6).
    const set = await coreRenderCacheClient().setMastering(record.name, record.token, path.basename(part), config);
    if (!set.ok) {
      await fs.unlink(part).catch(() => undefined);
      if (set.errorCode === 'RENDER_RECORD_CONFLICT') {
        throw new CoreMasteringError('superseded', 'Another render of this scene finished first (render superseded); render again');
      }
      throw new CoreMasteringError('cache_failed', `The mastered render could not be recorded: ${set.error}`);
    }
    return { filePath: outputPath, renderId: record.name, appliedVersion: raw === undefined ? 0 : 1, appliedConfig: config, durationSeconds: r.data.durationSeconds ?? 0 };
  });
}
