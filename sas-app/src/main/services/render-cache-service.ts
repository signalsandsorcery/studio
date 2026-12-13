/**
 * Render Cache Service
 *
 * Single-purpose helper that answers "is there a current valid render on
 * disk for this scene?" without side effects.
 *
 * Originally this logic lived inline in `setup-handlers.ts:1509-1570`
 * (deck-assignment:load-scene-to-deck), duplicated in `audio:exportScene`
 * and the (D-674 retired) `render-to-performance` workflow. Extracting it lets the
 * `render_available` gate (Section 8 / gates.ts) query the same cache
 * state those handlers rely on.
 *
 * We do NOT refactor the three existing inline callers in this PR — they
 * keep working. New consumers (gates, future handlers) should use this
 * service so the migration can be incremental.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export type RenderStatus = 'fresh' | 'stale' | 'missing' | 'none';

export interface RenderCacheEntry {
  status: RenderStatus;
  /** Absolute path to the cached WAV file (only set for status === 'fresh' | 'stale'). */
  path?: string;
  /** Content hash currently stored for the cached file (fresh | stale). */
  cachedHash?: string;
  /** Freshly-computed content hash for the scene's current state. */
  currentHash?: string;
}

export interface GetRenderStatusOptions {
  sceneId: string;
  /** Tempo the render would target. Defaults to project tempo at the call site. */
  bpm: number;
  /** Bar count the render would target. */
  bars: number;
  /**
   * Scene meter ("N/D") the render would target — read from
   * `loop_sections.time_signature` wherever the caller reads `bars`.
   * The renders-table lookup stays keyed on (sceneId, bpm, bars); the meter
   * rides the CONTENT HASH instead, so a meter change flips the entry to
   * 'stale' and forces a re-render. Omitted or '4/4' → hash unchanged
   * (byte-identical to pre-meter; existing caches stay fresh).
   */
  timeSignature?: string;
}

/**
 * Look up the render cache entry for a scene + (bpm, bars) combination
 * and classify it as fresh / stale / missing / none.
 *
 * Pure read — does not render, does not mutate state.
 */
export async function getRenderStatus(opts: GetRenderStatusOptions): Promise<RenderCacheEntry> {
  // The renders table was the retired music DB's (D-672): its lookup refuses, as the legacy RenderService's did.
  throw new LegacyDatabaseRetiredError(`render cache: ${opts.sceneId} @ ${opts.bpm} BPM / ${opts.bars} bars`);
}

/**
 * Convenience — boolean view for callers that only care whether a cached
 * render can be used as-is.
 */
export async function isRenderFresh(opts: GetRenderStatusOptions): Promise<boolean> {
  const r = await getRenderStatus(opts);
  return r.status === 'fresh';
}

/**
 * Result of `ensureSceneRenderCached`. `status === 'fresh'` means a render
 * existed (or was created) and the DB row + file are both valid.
 * `error` is set only when status === 'failed'.
 */
export interface EnsureRenderResult {
  status: 'fresh' | 'failed';
  /** Absolute WAV path for the cached render (set when status === 'fresh'). */
  path?: string;
  /** Whether a render was performed during this call. False when the
   * existing cache entry was already fresh. */
  rendered: boolean;
  /** Error reason when status === 'failed'. Surfaces the actual engine error
   * (e.g. "Render failed: VST instance crashed") instead of the gate's
   * stale "Render is none" message. */
  error?: string;
}

export interface EnsureRenderOptions extends GetRenderStatusOptions {
  /** Project ID for the renders DB row. Required when a new row needs to be
   * created (status was 'none'). If omitted, attempts to fall back to
   * projectBindingService.getCurrentProject(). */
  projectId?: string;
}

/**
 * Ensure a fresh render is cached for `{ sceneId, bpm, bars }`. Idempotent:
 * fast-paths when the cache is already fresh; otherwise renders via
 * `engine.sceneRenderOnly` AND writes the corresponding row to the renders
 * table so the next `getRenderStatus` call reports 'fresh'.
 *
 * The `render:getOrCreate` IPC handler (`setup-handlers.ts:5793`) is the
 * historical source-of-truth for this flow. This helper is the shared
 * extraction the gate's autoResolve can call without going through IPC.
 * Render options (initDelayMs, restorePluginState, etc.) mirror that
 * handler exactly — divergence would mean two different "fresh renders"
 * with different audio characteristics.
 */
export async function ensureSceneRenderCached(
  opts: EnsureRenderOptions,
): Promise<EnsureRenderResult> {
  // Its first step, getRenderStatus, refuses (the retired music DB's renders table, D-672).
  return getRenderStatus(opts).then((): never => {
    throw new LegacyDatabaseRetiredError(`render cache: ${opts.sceneId}`);
  });
}
