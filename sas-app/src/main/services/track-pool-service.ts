import { smokeEnabled } from './packaged-smoke-lifecycle';
/**
 * Track Pool Service
 *
 * Pre-allocates a small pool of tracks with Surge XT already loaded.
 * When a synth track is needed, claim one from the pool (no loadPlugin call = no audio pause).
 * If the pool is empty, callers fall back to current direct-creation behavior.
 *
 * Pool is purely an optimization — never a blocker. Empty pool = current behavior.
 * No database schema changes — pool is in-memory only, uses naming convention for filtering.
 */

import type { EngineClient } from '../../audio-engine/engine-client';
import { getPluginIndexSafe } from '../../audio-engine/plugin-utils';
import { CORE_LOAD_RESCAN_HINT } from '../../audio-engine/engine-mixins/plugin';
import { TRIAL_POOL_SKIPPED_LINE, trialCoreModeOn } from './trial-core-guards';
import { isCoreProjectOpenOrOpening } from './core-project-state';

/** A pre-allocated track in the pool */
export interface PoolTrack {
  engineTrackId: string;
  pluginIndex: number;
}

/** Naming prefix so scanners can filter pool tracks */
export const POOL_PREFIX = '__pool_';

/** Hidden scene that holds pre-allocated pool tracks */
export const POOL_SCENE_NAME = '__pool';

/** How many tracks to keep ready */
export const TARGET_POOL_SIZE = 3;
/** #558: the waits before refilling a pool the engine's unfinished first plugin scan left short (about 90 s in all). */
/** #613 (mac-b's F2): the one toast slot of the Surge notices: a later one (Rescan's answer) replaces the earlier. */
export const SURGE_POOL_TOAST_KEY = 'surge-pool';

/** #613 (D-872): what the user is told when the pool stops waiting for Surge XT, by cause. */
export const POOL_GAVE_UP_TITLE = "Synth sounds aren't ready";
export const POOL_GAVE_UP_MESSAGE = "Surge XT wasn't found. Install it, then click Rescan.";

/** The engine's load refusal, shortened for a notice: its first sentence, at most 160 characters. */
function shortReason(reason: string | null): string {
  const first = (reason ?? '').split(/(?<=[.!?])\s/)[0]?.trim() ?? '';
  if (!first) return 'the audio engine refused to load it';
  return first.length > 160 ? `${first.slice(0, 157)}...` : first;
}

/**
 * #613 rework (mac-b's finding 3): the notice says what is actually wrong. "Not found, install it" only when Surge XT
 * is not installed; when it is installed and the engine still could not load it, the engine's reason and what to try.
 */
export function poolNoticeFor(installed: boolean, reason: string | null): { title: string; message: string } {
  if (!installed) return { title: POOL_GAVE_UP_TITLE, message: POOL_GAVE_UP_MESSAGE };
  return {
    title: POOL_GAVE_UP_TITLE,
    message: `Surge XT is installed but couldn't be loaded: ${shortReason(reason)}. Click Rescan to try again, or reinstall Surge XT.`,
  };
}
export const SCAN_RETRY_DELAYS_MS: readonly number[] = [2000, 4000, 8000, 16000, 30000, 30000];

/** Delay before attempting to replenish after a claim */
const REPLENISH_DELAY_MS = 3000;

/**
 * Check whether a track name belongs to the pool.
 */
export function isPoolTrack(name: string): boolean {
  return name.startsWith(POOL_PREFIX);
}

/**
 * Minimal interface for checking transport state.
 * Avoids tight coupling to PlaybackRuleEngine.
 */
export interface TransportChecker {
  getPlayingDeck(): string | null;
}

export class TrackPoolService {
  private pool: PoolTrack[] = [];
  private engine: EngineClient | null = null;
  private transportChecker: TransportChecker | null = null;
  private poolCounter = 0;
  private replenishTimer: ReturnType<typeof setTimeout> | null = null;
  private replenishInProgress = false;
  private poolSceneId: string | null = null;
  /** #558: the last fill's Surge XT load was refused because the engine's plugin scan had not finished yet. */
  private scanNotReady = false;
  private scanRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private scanRetries = 0;
  /** #613: the scan retries ran out with Surge XT still not loadable; the user was told once (until a refill). */
  private gaveUp = false;
  /** #613: after a drain cancelled the wait, the notice-only check (never builds anything; see drain). */
  private noticeCheckTimer: ReturnType<typeof setTimeout> | null = null;
  /** #613 rework: the last Surge XT load refusal, for the notice (cleared when a fill succeeds). */
  private lastLoadError: string | null = null;

  /**
   * Initialize the pool — creates TARGET_POOL_SIZE tracks with Surge XT loaded + muted.
   * Fire-and-forget safe: failures degrade gracefully (empty or partial pool).
   */
  async initialize(
    engine: EngineClient,
    transportChecker?: TransportChecker
  ): Promise<void> {
    // S-700 (dev-only, never packaged): in the trial core mode (SAS_TRIAL_NO_CORE_PLUGIN_SCAN=1) the pool is never
    // built on the engine core (no __pool scene, track.create or plugin.load 'Surge XT'): boot, reinitialize and the
    // re-init after an open all come here. The pool stays empty and unbound, so claimTrack answers null (the callers'
    // direct-load fallback).
    if (smokeEnabled()) return; // no preload on any peer, including before core identity is known
    // #613 (mac-b's data-safety finding): the pool lives only in the no-project state (boot), never inside a user
    // project: its __pool scene and tracks would be committed to the user's document. A retry or a Rescan that comes
    // while a project is open or opening builds nothing.
    if (isCoreProjectOpenOrOpening()) {
      console.log('[TrackPool] A project is open: the pool is not built inside it');
      return;
    }
    if (trialCoreModeOn()) { // the engine is always the core (EngineKind = 'core', D-672)
      console.warn(TRIAL_POOL_SKIPPED_LINE);
      return;
    }

    this.engine = engine;
    this.transportChecker = transportChecker ?? null;

    console.log(`[TrackPool] Initializing pool (target size: ${TARGET_POOL_SIZE})...`);

    // Create (or find) the hidden __pool scene to hold pre-allocated tracks
    const sceneResult = await engine.getOrCreateScene(POOL_SCENE_NAME);
    if (!sceneResult.ok || !sceneResult.data) {
      console.error(`[TrackPool] Failed to create __pool scene: ${sceneResult.error}`);
      return; // Pool is non-critical — degrade gracefully
    }
    this.poolSceneId = sceneResult.data.sceneId;
    await engine.setSceneMute(this.poolSceneId, true);
    console.log(`[TrackPool] Pool scene ready: ${this.poolSceneId}`);

    // Drain any leftover pool tracks from previous sessions.
    //
    // History: `.sas` files were accumulating `__pool_*` tracks across every
    // save/load cycle because `initialize()` always created TARGET_POOL_SIZE new
    // tracks without ever cleaning up the stale ones that the legacy engine had
    // serialized to disk. Over N sessions, the pool scene would contain
    // 3 + N*3 tracks, and stale pool tracks with reused engine itemIDs
    // (after a project reload) became a source of id collisions that corrupted
    // the scene hierarchy on copy-track claims.
    //
    // Fix: before creating fresh pool tracks, enumerate any track in the engine
    // whose name starts with `__pool_` and delete it. This resets the pool to a
    // known-clean state on every project open. Pool tracks are purely transient
    // session state — it's safe to nuke them, and nothing external should hold
    // a reference to one across project loads.
    try {
      const listResult = await engine.getTrackList();
      if (listResult.ok && listResult.data) {
        const leftovers = listResult.data.filter((t: { id: string; name: string }) =>
          isPoolTrack(t.name)
        );
        if (leftovers.length > 0) {
          console.log(
            `[TrackPool] Draining ${leftovers.length} leftover pool track(s) from previous session: ` +
            leftovers.map((t: { id: string; name: string }) => `${t.name}=${t.id}`).join(', ')
          );
          for (const leftover of leftovers) {
            try {
              await engine.deleteTrack(leftover.id);
            } catch (deleteErr) {
              const msg = deleteErr instanceof Error ? deleteErr.message : String(deleteErr);
              console.warn(`[TrackPool] Failed to delete leftover pool track ${leftover.id}: ${msg}`);
            }
          }
        }
      }
    } catch (enumErr) {
      // Non-fatal — if we can't enumerate, we'll just create fresh tracks on top.
      const msg = enumErr instanceof Error ? enumErr.message : String(enumErr);
      console.warn(`[TrackPool] Failed to enumerate leftover pool tracks (non-fatal): ${msg}`);
    }

    // Also reset any in-memory pool state so we don't hold pointers to deleted tracks.
    this.pool = [];
    this.poolCounter = 0;

    this.scanNotReady = false;
    for (let i = 0; i < TARGET_POOL_SIZE; i++) {
      try {
        const poolTrack = await this.createPoolTrack();
        if (poolTrack) {
          this.pool.push(poolTrack);
        }
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`[TrackPool] Failed to create pool track ${i}: ${msg}`);
        // Continue — partial pool is fine
      }
    }

    console.log(`[TrackPool] Initialized with ${this.pool.length}/${TARGET_POOL_SIZE} tracks`);
    this.retryAfterScanIfNeeded();
  }

  /**
   * #558: on a first launch the pool can be filled before the engine's first plugin scan has finished; every
   * Surge XT load is then refused (SCAN_NOT_READY) and the pool would stay empty for the session. When that was the
   * cause, the fill is tried again on a bounded backoff (SCAN_RETRY_DELAYS_MS) until the pool fills or the delays run
   * out. A drain cancels it (a project switch re-initializes anyway).
   */
  private retryAfterScanIfNeeded(): void {
    if (this.pool.length >= TARGET_POOL_SIZE || !this.scanNotReady) {
      this.scanRetries = 0;
      if (this.pool.length > 0) {
        this.gaveUp = false;
        this.lastLoadError = null;
        return;
      }
      // #613 (mac-b's F1): an empty pool for another reason than an unfinished scan (Surge XT not found once the
      // scan has finished, a refused load) is not retried: say so at once, in the cause's words, once.
      if (this.lastLoadError !== null && !this.gaveUp) {
        this.gaveUp = true;
        this.notifyGaveUp();
      }
      return;
    }
    if (this.scanRetryTimer) return;
    if (this.scanRetries >= SCAN_RETRY_DELAYS_MS.length) {
      if (!this.gaveUp) {
        this.gaveUp = true;
        this.notifyGaveUp();
      }
      return;
    }
    const delay = SCAN_RETRY_DELAYS_MS[this.scanRetries++];
    console.log(`[TrackPool] The engine's plugin scan has not finished: filling the pool again in ${delay / 1000} s`);
    this.scanRetryTimer = setTimeout(() => {
      this.scanRetryTimer = null;
      void this.reinitialize().catch((error: unknown) => {
        console.warn(`[TrackPool] Pool refill after the plugin scan failed (non-fatal): ${error instanceof Error ? error.message : String(error)}`);
      });
    }, delay);
    (this.scanRetryTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Re-run pool setup with the engine/transport captured by the original
   * initialize() call. Used after the engine's known-plugin list changes
   * mid-session (e.g. the setup wizard just installed Surge XT) so a pool
   * that failed to load Surge XT at boot can recover without an app restart.
   */
  /**
   * #613 (D-872): the retries ran out and synth tracks have no pre-loaded Surge XT. Say why and what to do, once, with
   * a Rescan action (setup:rescan-surge-xt, the synth_engine_rescan tool headless) instead of going quiet.
   */
  private notifyGaveUp(): void {
    void (async (): Promise<void> => {
      let installed = false;
      try {
        const { getSurgeManager } = await import('../surge-manager');
        installed = getSurgeManager().getStatus().installed === true;
      } catch {
        // no manager (a test, an early shutdown): the not-installed words
      }
      const notice = poolNoticeFor(installed, this.lastLoadError);
      console.warn(`[TrackPool] ${notice.title}: ${notice.message} (pool ${this.pool.length}/${TARGET_POOL_SIZE})`);
      const { showToast } = await import('../toast-helper');
      showToast({ type: 'warning', title: notice.title, message: notice.message, duration: 0, action: { label: 'Rescan', id: 'surge-rescan' }, key: SURGE_POOL_TOAST_KEY });
    })().catch(() => undefined);
  }

  /**
   * #613: the notice without the pool. When the drained wait's budget would have run out, ask the engine's plugin list
   * whether Surge XT loads; if not, tell the user (the cause's words), once. Builds nothing, in any project.
   */
  private scheduleNoticeCheck(delayMs: number): void {
    if (this.noticeCheckTimer) clearTimeout(this.noticeCheckTimer);
    this.noticeCheckTimer = setTimeout(() => {
      this.noticeCheckTimer = null;
      void (async (): Promise<void> => {
        let loads = false;
        try {
          const { pluginScanCache } = await import('./plugin-scan-cache');
          loads = await pluginScanCache.isAvailableByName('Surge XT');
        } catch {
          loads = false;
        }
        if (!loads && !this.gaveUp) {
          this.gaveUp = true;
          this.notifyGaveUp();
        }
      })();
    }, delayMs);
    (this.noticeCheckTimer as { unref?: () => void }).unref?.();
  }

  /** #613: how full the pool is and whether it gave up waiting for Surge XT (synth_engine_rescan, the Rescan action). */
  status(): { size: number; target: number; gaveUp: boolean; waitingForPluginScan: boolean; lastLoadError: string | null; projectOpen: boolean } {
    return {
      size: this.pool.length,
      target: TARGET_POOL_SIZE,
      gaveUp: this.gaveUp,
      waitingForPluginScan: this.scanRetryTimer !== null || this.noticeCheckTimer !== null,
      lastLoadError: this.lastLoadError,
      // #613: with a project open the pool is empty on purpose (it lives only in the no-project state)
      projectOpen: isCoreProjectOpenOrOpening(),
    };
  }

  /** #613: fill the pool again from a clean retry budget (after a rescan found Surge XT, or the user asked). */
  async refill(): Promise<void> {
    if (this.scanRetryTimer) {
      clearTimeout(this.scanRetryTimer);
      this.scanRetryTimer = null;
    }
    if (this.noticeCheckTimer) {
      clearTimeout(this.noticeCheckTimer);
      this.noticeCheckTimer = null;
    }
    this.scanRetries = 0;
    this.gaveUp = false;
    await this.reinitialize();
  }

  async reinitialize(): Promise<void> {
    if (!this.engine) {
      console.warn('[TrackPool] reinitialize() requested before initialize(); skipping');
      return;
    }
    await this.initialize(this.engine, this.transportChecker ?? undefined);
  }

  /**
   * Claim a pre-allocated track from the pool.
   * Validates the track still exists in the engine before returning.
   * Returns null if pool is empty or all tracks are stale.
   * Schedules deferred replenishment after claiming.
   */
  async claimTrack(): Promise<PoolTrack | null> {
    if (!this.engine) {
      return null;
    }

    while (this.pool.length > 0) {
      const candidate = this.pool.pop()!;

      // Validate the track still exists in the engine
      const infoResult = await this.engine.getTrackInfo(candidate.engineTrackId);
      if (infoResult.ok) {
        console.log(
          `[TrackPool] Claimed track ${candidate.engineTrackId} (pool size: ${this.pool.length})`
        );
        this.scheduleReplenish();
        return candidate;
      }

      // Track is stale (engine restart, project switch, etc.) — discard and try next
      console.warn(
        `[TrackPool] Discarding stale pool track ${candidate.engineTrackId}`
      );
    }

    console.log('[TrackPool] Pool empty, no track to claim');
    return null;
  }

  /**
   * Delete all pool tracks from the engine and clear the in-memory array.
   */
  async drain(): Promise<void> {
    if (this.replenishTimer) {
      clearTimeout(this.replenishTimer);
      this.replenishTimer = null;
    }
    // #613: a project opened while the pool waits for the plugin scan. The pool is never rebuilt inside the project
    // (its scene and tracks would be saved into it), so the retry stops here; but the user is still told, when the
    // budget would have run out, if the engine still cannot load Surge XT (a notice-only check that creates nothing).
    const waitingForScan = this.scanRetryTimer !== null;
    const remainingMs = SCAN_RETRY_DELAYS_MS.slice(Math.max(0, this.scanRetries - 1)).reduce((a, b) => a + b, 0);
    if (this.scanRetryTimer) {
      clearTimeout(this.scanRetryTimer);
      this.scanRetryTimer = null;
    }

    if (!this.engine) {
      this.pool = [];
      return;
    }

    console.log(`[TrackPool] Draining ${this.pool.length} pool tracks...`);
    const drainStart = Date.now();

    for (const poolTrack of this.pool) {
      try {
        await this.engine.deleteTrack(poolTrack.engineTrackId);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`[TrackPool] Failed to delete pool track ${poolTrack.engineTrackId}: ${msg}`);
      }
    }

    console.log(`[LOAD-TIMING] TrackPool.drain (${this.pool.length} tracks): ${Date.now() - drainStart}ms`);
    this.pool = [];

    // Delete the __pool scene and reset state for clean re-initialization
    if (this.engine && this.poolSceneId) {
      try {
        await this.engine.deleteScene(this.poolSceneId);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        console.warn(`[TrackPool] Failed to delete pool scene: ${msg}`);
      }
    }
    this.poolSceneId = null;
    this.replenishInProgress = false;
    if (waitingForScan && !this.gaveUp) this.scheduleNoticeCheck(remainingMs);

    console.log('[TrackPool] Pool drained');
  }

  /**
   * Get the current number of available pool tracks.
   */
  getPoolSize(): number {
    return this.pool.length;
  }

  /**
   * Clear the in-memory pool without deleting engine tracks.
   * Used when engine state is known to be stale (e.g. reconnection).
   */
  clearStalePool(): void {
    if (this.replenishTimer) {
      clearTimeout(this.replenishTimer);
      this.replenishTimer = null;
    }
    const count = this.pool.length;
    this.pool = [];
    if (count > 0) {
      console.log(`[TrackPool] Cleared ${count} stale pool entries`);
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Create a single pool track: engine track + Surge XT loaded + muted.
   */
  private async createPoolTrack(): Promise<PoolTrack | null> {
    if (!this.engine || !this.poolSceneId) {
      return null;
    }

    const trackName = `${POOL_PREFIX}${this.poolCounter++}`;

    // 1. Create track inside the __pool scene (no allowRoot needed)
    const createResult = await this.engine.createTrack(trackName, undefined, this.poolSceneId);
    if (!createResult.ok || !createResult.data) {
      console.error(`[TrackPool] Failed to create track "${trackName}": ${createResult.error}`);
      return null;
    }
    const engineTrackId = createResult.data as string;

    // 2. Load built-in default synthesizer (Simulacrum)
    const loadResult = await this.engine.loadPlugin(engineTrackId, 'Simulacrum');
    if (!loadResult.ok) {
      console.error(`[TrackPool] Failed to load Simulacrum on "${trackName}": ${loadResult.error}`);
      this.lastLoadError = loadResult.error ?? loadResult.errorCode ?? null;
      if (loadResult.errorCode === 'SCAN_NOT_READY' || (loadResult.error ?? '').includes(CORE_LOAD_RESCAN_HINT)) {
        this.scanNotReady = true;
      }
      // Clean up the empty track
      await this.engine.deleteTrack(engineTrackId).catch(() => {});
      return null;
    }

    // 3. Get the plugin index (loadResult.data is the plugin index)
    let pluginIndex: number;
    if (typeof loadResult.data === 'number') {
      pluginIndex = loadResult.data;
    } else {
      // Fallback: look it up
      const search = await getPluginIndexSafe(this.engine, engineTrackId, 'Simulacrum');
      if (!search.found) {
        console.error(`[TrackPool] Simulacrum not found after loading on "${trackName}"`);
        await this.engine.deleteTrack(engineTrackId).catch(() => {});
        return null;
      }
      pluginIndex = search.pluginIndex;
    }

    // 4. Mute the track so it's silent
    await this.engine.setTrackMute(engineTrackId, true);

    console.log(
      `[TrackPool] Created pool track "${trackName}" (id: ${engineTrackId}, pluginIndex: ${pluginIndex})`
    );

    return { engineTrackId, pluginIndex };
  }

  /**
   * Schedule deferred replenishment. Only replenishes when transport is stopped
   * to avoid causing audio glitches from plugin loading.
   */
  private scheduleReplenish(): void {
    if (this.replenishTimer) {
      return; // Already scheduled
    }

    this.replenishTimer = setTimeout(() => {
      this.replenishTimer = null;
      this.tryReplenish().catch((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`[TrackPool] Replenishment error: ${msg}`);
      });
    }, REPLENISH_DELAY_MS);
  }

  /**
   * Attempt to replenish the pool. Skips if transport is playing.
   */
  private async tryReplenish(): Promise<void> {
    if (this.replenishInProgress) {
      return;
    }

    // Don't replenish while any deck is playing — plugin loading causes audio pause
    if (this.transportChecker?.getPlayingDeck()) {
      console.log('[TrackPool] Transport playing, deferring replenishment');
      this.scheduleReplenish();
      return;
    }

    this.replenishInProgress = true;

    try {
      const deficit = TARGET_POOL_SIZE - this.pool.length;
      if (deficit <= 0) {
        return;
      }

      console.log(`[TrackPool] Replenishing ${deficit} pool track(s)...`);

      for (let i = 0; i < deficit; i++) {
        // Re-check transport before each track creation
        if (this.transportChecker?.getPlayingDeck()) {
          console.log('[TrackPool] Transport started during replenishment, stopping');
          this.scheduleReplenish();
          break;
        }

        try {
          const poolTrack = await this.createPoolTrack();
          if (poolTrack) {
            this.pool.push(poolTrack);
          }
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          console.error(`[TrackPool] Replenish failed for track ${i}: ${msg}`);
        }
      }

      console.log(`[TrackPool] Pool size after replenishment: ${this.pool.length}/${TARGET_POOL_SIZE}`);
    } finally {
      this.replenishInProgress = false;
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let instance: TrackPoolService | null = null;

/**
 * Get the singleton TrackPoolService instance.
 */
export function getTrackPoolService(): TrackPoolService {
  if (!instance) {
    instance = new TrackPoolService();
  }
  return instance;
}

/**
 * Reset the singleton (for testing).
 */
export function resetTrackPoolService(): void {
  instance = null;
}
