/**
 * EngineClient - the AudioEngineBridge client for the engine process (the Rust `sas-core`).
 *
 * Connects to the engine over TCP and translates the AudioEngineBridge interface to its
 * JSON-RPC wire. The class keeps its historical name; it is the live client.
 */

import { EngineClientCore } from './engine-client-core';
import { TransportMethods } from './engine-mixins/transport';
import { TrackMethods } from './engine-mixins/track';
import { PluginMethods } from './engine-mixins/plugin';
import { PanelBusMethods } from './engine-mixins/bus';
import { MasterMonitorMethods } from './engine-mixins/monitor';
import { SceneProjectMidiMethods } from './engine-mixins/scene-project-midi';
import { AudioMethods } from './engine-mixins/audio';
import { DeckClipLauncherMethods } from './engine-mixins/deck-clip-launcher';
import { PerformanceRenderMethods } from './engine-mixins/performance-render';
import { ArrangementMethods } from './engine-mixins/arrangement';
import { getAudioEnginePort } from './port-registry';
import { setSharedLinkPinger } from './shared-link-ping';
import type { SharedLinkPingOutcome } from './shared-link-ping';
import type { AudioEngineBridge } from './bridge-interface';
import type { SandboxSilencedEntry } from './render-sandbox-silenced';
import { hasEngineCapability } from '../main/services/engine-capabilities';


/**
 * Engine event types that can be emitted
 */
export interface EngineEvent {
  eventName: string;
  params: Record<string, unknown>;
}

/**
 * Engine event listener callback type
 */
export type EngineEventListener = (event: EngineEvent) => void;

// ============================================
// Performance Deck Types (Option E: Bounce + Simple Player)
// ============================================

/**
 * Performance deck render options
 */
export interface PerformanceDeckRenderOptions {
  /**
   * S-241: makes the render cancellable — `scene.renderCancel {cancelToken}` stops it (answered on the
   * engine's IPC reader thread, so it works while the render holds the message thread). A token unique
   * to each render; never part of the cache key. Tokenless renders are never cancelled.
   */
  cancelToken?: string;
  sampleRate?: number;
  bitDepth?: number;
  blockSize?: number;
  usePlugins?: boolean;
  useMasterPlugins?: boolean;
  loopBars?: number;
  bpm?: number;
  /** If true, restore plugin state before rendering (required for synth plugins like Surge XT) */
  restorePluginState?: boolean;
  /** Enable RMS-based loudness normalization (default: true in C++) */
  normaliseByRMS?: boolean;
  /** Target RMS level in dBFS for normalization (default: -14.0 in C++) */
  normaliseToLevelDb?: number;
  /** Milliseconds to wait after plugin state restore before rendering (warmup for synths) */
  initDelayMs?: number;
  /** If true, pump the message loop during init delay (helps plugins process restored state) */
  pumpMessageLoop?: boolean;
  /** Duration (ms) to pump the message loop when pumpMessageLoop is true (default: 100 in C++) */
  messageLoopMs?: number;
  /** Extra seconds appended to render to capture reverb/delay tails (default: 0) */
  endAllowanceSeconds?: number;
  /** Enable post-render peak limiting (default: true in C++) */
  peakLimitEnabled?: boolean;
  /** Peak limit ceiling in dBFS (default: -0.3, matching SimpleLoopPlayer) */
  peakLimitCeilingDb?: number;
  /**
   * Trim-to-ceiling: if the render's true float peak exceeds peakLimitCeilingDb,
   * the engine multiplies the ENTIRE buffer by ceiling/peak (one pure linear
   * gain — zero distortion, unlike the brick-wall clamp) before the final
   * integer write, and reports the applied dB in `appliedTrimDb`. Designed for
   * bit-honest recipes (peakLimitEnabled: false), where the 24-bit write used
   * to hard-clip hot fader-neutral stems silently (2026-08-12 freeze incident).
   * Callers compensate playback with -appliedTrimDb (e.g. frozen clip gain).
   */
  trimToCeiling?: boolean;
  /** Per-track filter: when non-empty, only render tracks whose engine_track_id (itemID) is in this list. Used for per-layer stem rendering in the v1 transition generator. */
  trackIds?: string[];
  /**
   * When true, each rendered track's mixer PAN is neutralized (centered) for the
   * render only and restored synchronously inside the render — the stem comes out
   * pan-neutral WITHOUT changing the saved/live project. Used by the Ableton
   * export so pan can be re-applied on Ableton's mixer knob without double-panning.
   */
  neutralizePan?: boolean;
  /**
   * When true, each rendered track's mixer VOLUME fader is set to unity (0 dB)
   * for the render only and restored inside the render (same scope-guard
   * discipline as neutralizePan). Track-freeze stems use this so the stem is
   * FADER-NEUTRAL: freeze/unfreeze only swaps what feeds the fader, and the
   * live Volume & Pan applies the user's mix identically to stem and chain
   * (deep-freeze-and-export.md §4.2 slider invariant).
   */
  neutralizeVolume?: boolean;
  /**
   * S-578 (sas-engine-core s578b-dormant 3c0409e): with `neutralizeVolume`, also drop the track's VOLUME AUTOMATION lane
   * for the render. The core keeps the lane by default (C++ parity); a freeze stem must not carry it, or a frozen track
   * with a volume lane plays the lane twice (once in the stem, once live on the fader). Core projects only; the C++
   * engine ignores the unknown option.
   */
  dropVolumeLane?: boolean;
  /**
   * Scene meter numerator for the render (with timeSigDenominator). Render
   * duration becomes bars × (num × 4/den) quarter notes, and the render-cache
   * filename gains a `_ts{num}-{den}` suffix ONLY when ≠ 4/4 — existing 4/4
   * cache files stay byte-identically addressed. Omitted → engine default 4.
   */
  timeSigNumerator?: number;
  /** Scene meter denominator for the render (see timeSigNumerator). Omitted → engine default 4. */
  timeSigDenominator?: number;
  /**
   * S-063c windowed layer render (the contract's EdgeRender): an ENTRY window
   * [beat, toBeat) from silence (with its own decay past toBeat in `tailPath`),
   * or the EXIT decay of a steady-state pass cut at `beat`. `loopBars` is the loop.
   */
  layerCut?:
    | { kind: 'entry'; beat: number; toBeat?: number; withTail?: boolean }
    | { kind: 'exit'; beat: number; passes?: 'auto' | number; tailSeconds?: number; floorDb?: number; fadeMs?: number };
  /** S-088 literal passes for nonlinear chains ("auto" or 1..64); `loopBars` is ONE loop. */
  passes?: 'auto' | number;
  passTailBars?: number;
}

/** S-063c: what a `layerCut` render produced. */
export interface LayerCutReport {
  kind: 'entry' | 'exit';
  beat: number;
  startFrame: number;
  endFrame: number;
  frames: number;
  loopFrames: number;
  sampleRate: number;
  bpm: number;
  toBeat?: number;
  tailFrames?: number;
  tailPeakDb?: number;
}

/** S-088: how many literal passes a render used, and where CYCLIC / TAIL start. */
export interface RenderPassesReport {
  count: number;
  loopFrames: number;
  cyclicStartFrame: number;
  tailStartFrame: number;
  tailBars?: number;
  reason: string;
}

/**
 * Performance deck render result
 */
/** S-241: `scene.renderCancel` — whether a render with that token was running (else remembered for 5 s). */
export interface SceneRenderCancelResult {
  requested: boolean;
  running: boolean;
  matched: boolean;
}

/** The cancelled `scene.renderOnly` reply's code (S-241). */
export const RENDER_CANCELLED = 'RENDER_CANCELLED' as const;

export interface PerformanceDeckRenderResult {
  success: boolean;
  /** S-241: the render was cancelled (`errorCode: 'RENDER_CANCELLED'`): no file, no cache entry. */
  cancelled?: boolean;
  outputPath: string;
  errorMessage?: string;
  error?: string;
  durationSeconds: number;
  fileSizeBytes: number;
  /** Final peak level in dBFS (after limiting) */
  peakDb?: number;
  /** Final RMS level in dBFS (after limiting) */
  rmsDb?: number;
  /** Number of samples that exceeded ceiling before limiting was applied */
  clippedSamplesBefore?: number;
  /** Whether peak limiting was applied to this render */
  peakLimitApplied?: boolean;
  /**
   * Wave clips the renderer left OUT because their source file is missing on
   * disk (each entry is the missing path). Rendering proceeds without them;
   * before 2026-09-16 such a clip hung the render for ever.
   */
  missingSourceFiles?: string[];
  /** core:notices S-850 (render.rs `notices`): worded notices, `renderSilent` today (core-playback-notices.ts `renderNoticeWarnings`). */
  notices?: unknown;
  /**
   * Pure linear gain applied to the whole buffer by trimToCeiling, in dB —
   * ALWAYS <= 0; 0 or absent (older engine binaries) = buffer untouched.
   * Compensate playback with -appliedTrimDb. `peakDb` reports the TRUE
   * pre-trim peak whenever this is non-zero.
   */
  appliedTrimDb?: number;
  /** S-063c: a `layerCut` render's report ("" outputPath when an exit has 0 frames). */
  cut?: LayerCutReport;
  /** S-063c: an entry's own decay past its window (`withTail`). */
  tailPath?: string;
  /** S-088: the literal passes a render used. */
  passes?: RenderPassesReport;
  /** Machine code of a refused render (e.g. RENDER_SANDBOX_SILENCED, RENDER_PREPARE_UNCONFIRMED, RENDER_CANCELLED). */
  errorCode?: string;
  /** S-262: sandboxed plugins silenced during the render (also below the refusal threshold). */
  sandboxSilenced?: SandboxSilencedEntry[];
  /** S-299: the sandboxed plugins that did not confirm their fresh prepare (RENDER_PREPARE_UNCONFIRMED). */
  prepareUnconfirmed?: string[];
  /** S-262 / S-299: set by the bridge on a RENDER_SANDBOX_SILENCED or RENDER_PREPARE_UNCONFIRMED refusal — try again. */
  retryable?: boolean;
  /** S-821 (core only, R5): the items a RENDER_NOT_COMPILED refusal names (`{kind, ...}`; `kind: "internal"` is the core's own error). */
  notCompiled?: Array<Record<string, unknown>>;
  /** S-821 (core only): set by the bridge on R5's `internal` refusal (render-core-answers.ts). */
  internalError?: boolean;
  /** S-530 / S-821 (core only): what the render played differently from live or named for the user: `{slotId, ownerId, code, reason}`. */
  pluginNotices?: Array<Record<string, unknown>>;
  /** S-643 (core only): the scene basis of the render's snapshot (null when nothing was published). */
  basis?: string | null;
  /** S-643 (core only): the render's cache record (`render.setMastering` names it by `name` and `token`). */
  record?: { name: string; token: string } | null;
}

/**
 * Performance deck state
 */
export interface PerformanceDeckState {
  sceneId: string;
  isPlaying: boolean;
  hasAudioLoaded: boolean;
  playPositionSeconds: number;
  durationSeconds: number;
  sampleRate: number;
  /**
   * Meter of the loaded loop. The C++ SimpleLoopPlayer has always published
   * `beatsPerBar` (the TS type used to drop it); it equals the numerator.
   * The explicit num/den pair is the meter source of truth for display math
   * (beat display counts DENOMINATOR units 1..num; loop math is quarter
   * notes). Optional: absent on older engine binaries.
   */
  beatsPerBar?: number;
  timeSigNumerator?: number;
  timeSigDenominator?: number;
}

/**
 * State of the preview player — the second SimpleLoopPlayer instance
 * dedicated to lightweight one-shot sample audition through the cue
 * (headphone) output. Mirrors the subset of SimpleLoopPlayer state
 * that callers actually need.
 */
export interface PreviewPlayerState {
  available: boolean;
  isPlaying?: boolean;
  hasAudioLoaded?: boolean;
  loadedFilePath?: string;
  playPositionSeconds?: number;
  durationSeconds?: number;
  sampleRate?: number;
  outputLeftChannel?: number;
  outputRightChannel?: number;
}

/**
 * Musical position for performance deck (Phase 2)
 *
 * Meter semantics: `beatsPerBar` remains the numerator (unchanged contract);
 * `currentBeat`/`beatsUntilLoopEnd` count DENOMINATOR units (1..numerator) —
 * identical to quarter notes in 4/4. The explicit num/den pair is optional
 * (absent on older engine binaries).
 */
export interface MusicalPosition {
  currentBar: number;
  currentBeat: number;
  totalBars: number;
  beatsPerBar: number;
  bpm: number;
  beatsUntilLoopEnd: number;
  timeSigNumerator?: number;
  timeSigDenominator?: number;
}

/**
 * Queued loop info (Phase 2)
 */
export interface QueuedLoopInfo {
  hasQueuedLoop: boolean;
  filePath?: string;
  bpm?: number;
  barCount?: number;
  sceneId?: string;
  /** Meter of the queued loop (echoed from performanceDeck.queueLoop; absent on older engines). */
  timeSigNumerator?: number;
  timeSigDenominator?: number;
}

/**
 * Engine performance metrics snapshot returned by engine.getPerformanceMetrics
 */
export interface EnginePerformanceMetrics {
  audioCpuPercent: number;
  xrunCount: number;
  xrunsSinceLastQuery: number;
  bufferSizeSamples: number;
  sampleRate: number;
  activeOutputChannels: number;
  trackCount: number;
  sceneCount: number;
  commandQueueUtilization: number;
  decksPlaying: number;
  uptimeSeconds: number;
  /** From the engine's position to the speaker: the device's own time, a buffer included. Absent on older engines. */
  outputLatencySamples?: number;
}

/**
 * RPC latency statistics for a method or overall
 */
export interface RpcLatencyStats {
  p50: number;
  p95: number;
  p99: number;
  count: number;
  avgMs: number;
}

/**
 * Transition event info - returned when polling for queue transitions
 */
export interface TransitionEvent {
  occurred: boolean;
  previousSceneId: string;
  newSceneId: string;
  loopCount: number;
}

/**
 * The engine client: the AudioEngineBridge implementation
 *
 * Communicates with the native engine process (the Rust `sas-core`)
 * via JSON-RPC over TCP.
 */
export class EngineClient extends ArrangementMethods(MasterMonitorMethods(PerformanceRenderMethods(DeckClipLauncherMethods(AudioMethods(SceneProjectMidiMethods(PanelBusMethods(PluginMethods(TrackMethods(TransportMethods(EngineClientCore)))))))))) implements AudioEngineBridge {}

// ============================================
// Singleton Instance for Shared Access
// ============================================

// Global singleton instance - ensures all code uses the same connection
let sharedEngineInstance: EngineClient | null = null;
let sharedEngineInitializing: Promise<void> | null = null;
// Mutex to prevent race conditions during ping check and reconnection
let sharedEngineAcquiring: Promise<EngineClient> | null = null;

// Global event listeners that persist across reconnections
// These are re-registered on new engine instances when reconnection occurs
type GlobalEventListener = (event: EngineEvent) => void;
const globalEventListeners: Set<GlobalEventListener> = new Set();

/**
 * Register a persistent event listener that survives reconnections.
 * Returns an unsubscribe function.
 */
export function onSharedEngineEvent(listener: GlobalEventListener): () => void {
  globalEventListeners.add(listener);

  // If engine already exists, register immediately AND remember how to remove
  // it. CRITICAL: capture the per-instance unsubscribe. Previously this return
  // value was discarded and the cleanup below only removed the GLOBAL listener,
  // so every subscribe/unsubscribe cycle leaked one per-instance listener on
  // sharedEngineInstance. A re-subscribing effect accumulated hundreds of
  // thousands of them, turning every emitEvent into an O(leak) walk and
  // flooding stdout — observed as an "extremely slow load" with the engine
  // listener total climbing past 160k.
  let perInstanceUnsub: (() => void) | null = null;
  if (sharedEngineInstance) {
    perInstanceUnsub = sharedEngineInstance.onEvent(listener);
  }

  return () => {
    globalEventListeners.delete(listener);
    if (perInstanceUnsub) {
      perInstanceUnsub();
      perInstanceUnsub = null;
    }
  };
}

/**
 * Emit a synthetic engine event to all global listeners.
 * Used to notify plugins after the full reload completes (tracks are now in the engine).
 */
export function emitSyntheticEngineEvent(event: EngineEvent): void {
  console.log(`[EngineClient] Emitting synthetic event: ${event.eventName}`);
  for (const listener of globalEventListeners) {
    try {
      listener(event);
    } catch (err: unknown) {
      console.warn(`[EngineClient] Synthetic event listener error:`, err);
    }
  }
}

/** S-468: hooks run (detached) after every successful shared-engine connect: boot, reconnect, restart. */
type SharedEngineConnectHook = (engine: EngineClient) => void | Promise<void>;
const sharedEngineConnectHooks: Set<SharedEngineConnectHook> = new Set();

/**
 * Register a hook that runs after each new shared engine connects (the first connect, and every reconnect
 * after a drop or an engine restart, which start with the engine's defaults). Best-effort: a hook's
 * failure is logged and never reaches the connect. Returns an unsubscribe function.
 */
export function onSharedEngineConnected(hook: SharedEngineConnectHook): () => void {
  sharedEngineConnectHooks.add(hook);
  return (): void => {
    sharedEngineConnectHooks.delete(hook);
  };
}

async function runSharedEngineConnectHooks(engine: EngineClient): Promise<void> {
  for (const hook of [...sharedEngineConnectHooks]) {
    try {
      await hook(engine);
    } catch (err) {
      console.warn('[EngineClient] an engine connect hook failed (ignored):', err);
    }
  }
}

/** Test seam: run the registered connect hooks against `engine`. */
export async function _runSharedEngineConnectHooksForTests(engine: EngineClient): Promise<void> {
  await runSharedEngineConnectHooks(engine);
}

/**
 * Re-register all global event listeners on a new engine instance
 */
function reRegisterGlobalListeners(engine: EngineClient): void {
  for (const listener of globalEventListeners) {
    engine.onEvent(listener);
  }
  if (globalEventListeners.size > 0) {
    console.log(`[EngineClient] Re-registered ${globalEventListeners.size} global event listener(s)`);
  }
}

/**
 * Get the shared EngineClient singleton instance.
 * This ensures all code (IPC handlers, MCP tools, bridges) uses the same connection.
 * Includes retry logic to wait for the engine to become available.
 * Uses mutex pattern to prevent multiple simultaneous reconnection attempts.
 */
export async function getSharedEngine(): Promise<EngineClient> {
  // Phase 5F test hook — short-circuits all networked acquisition so e2e
  // tests can run a stand-in engine without spawning the engine binary.
  if (sharedEngineOverride) {
    return sharedEngineOverride;
  }

  // If another caller is currently acquiring/checking the engine, wait for them
  if (sharedEngineAcquiring) {
    return sharedEngineAcquiring;
  }

  // If we have a healthy instance, return it immediately
  if (sharedEngineInstance && sharedEngineInstance.isConnected()) {
    return sharedEngineInstance;
  }

  // We need to check/reconnect - create a mutex promise
  let resolveAcquire: (engine: EngineClient) => void;
  let rejectAcquire: (error: Error) => void;
  sharedEngineAcquiring = new Promise<EngineClient>((resolve, reject) => {
    resolveAcquire = resolve;
    rejectAcquire = reject;
  });

  try {
    const engine = await doGetSharedEngine();
    resolveAcquire!(engine);
    return engine;
  } catch (error) {
    rejectAcquire!(error instanceof Error ? error : new Error(String(error)));
    throw error;
  } finally {
    sharedEngineAcquiring = null;
  }
}

/**
 * Internal function to get/create the shared engine.
 * Called only while holding the mutex.
 */
async function doGetSharedEngine(): Promise<EngineClient> {
  const MAX_CONNECT_RETRIES = 5;
  const RETRY_DELAY_MS = 1000;

  // If we have an existing engine, check if it's still connected
  if (sharedEngineInstance) {
    const isAlive = await sharedEngineInstance.ping();
    if (!isAlive) {
      console.log('[EngineClient] Shared connection lost, will reconnect...');
      // Close the dead socket to prevent connection leak, but don't reject pending requests
      // (they'll timeout naturally)
      sharedEngineInstance.closeSocket();
      sharedEngineInstance = null;
      sharedEngineInitializing = null;
    }
  }

  // If already initializing, wait for it
  if (sharedEngineInitializing) {
    try {
      await sharedEngineInitializing;
      sharedEngineInitializing = null;
      if (sharedEngineInstance) {
        return sharedEngineInstance;
      }
    } catch {
      // Initialization failed, will retry below
      sharedEngineInitializing = null;
    }
  }

  if (!sharedEngineInstance) {
    // Retry connection with exponential backoff
    for (let attempt = 1; attempt <= MAX_CONNECT_RETRIES; attempt++) {
      console.log(`[EngineClient] Connecting to engine (attempt ${attempt}/${MAX_CONNECT_RETRIES})...`);

      sharedEngineInstance = new EngineClient({ enginePort: getAudioEnginePort() });

      try {
        sharedEngineInitializing = sharedEngineInstance.initialize();
        await sharedEngineInitializing;
        sharedEngineInitializing = null;
        // Re-register global event listeners on the new instance
        reRegisterGlobalListeners(sharedEngineInstance);
        // S-468: state the app keeps outside the engine (e.g. the stored input settings) goes back on it.
        void runSharedEngineConnectHooks(sharedEngineInstance);
        console.log('[EngineClient] ✓ Connected to shared engine');

        // CRITICAL: Scan for plugins after connection so they're available for loading
        // Without this, plugin.load calls fail with "Plugin not found"
        // T3 (the trial path): the core's first-run scan, detached (a first scan can take minutes; the connect does not
        // wait for it), and (S-549 S6) armed only: it starts once the first new-engine open has finished, never racing
        // it. Its lists go to the plugin scan cache under the core's kind.
        void startCoreFirstScan(sharedEngineInstance);

        return sharedEngineInstance;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[EngineClient] Connection attempt ${attempt} failed: ${message}`);
        // Close socket without rejecting pending requests
        if (sharedEngineInstance) {
          sharedEngineInstance.closeSocket();
        }
        sharedEngineInstance = null;
        sharedEngineInitializing = null;

        if (attempt < MAX_CONNECT_RETRIES) {
          // Wait before retrying, with increasing delay
          const delay = RETRY_DELAY_MS * attempt;
          console.log(`[EngineClient] Waiting ${delay}ms before retry...`);
          await new Promise(resolve => setTimeout(resolve, delay));
        }
      }
    }

    throw new Error(`Failed to connect to the audio engine after ${MAX_CONNECT_RETRIES} attempts`);
  }

  return sharedEngineInstance;
}

/** S-555 r3 (N1): the heal listener on the instance the first scan was armed for (one at a time). */
let coreFirstScanHealUnsub: (() => void) | null = null;
/** The listener for scans that somebody else asked for (one at a time, on the shared event bus). */
let coreScanEndUnsub: (() => void) | null = null;

/** T3: the engine core's first-run plugin scan (core-first-scan.ts), with the app's toast and the scan cache. */
async function startCoreFirstScan(engine: EngineClient): Promise<void> {
  try {
    // S-700 (dev-only, never packaged): SAS_TRIAL_NO_CORE_PLUGIN_SCAN: the core's first scan is never armed (connect and
    // heal alike)
    if ((await import('../main/services/trial-core-guards')).suppressCorePluginScan('first scan after open, not armed')) return;
    const [{ runCoreFirstScan, armCoreFirstScan, noteCoreScanProgress }, { pluginScanCache }, { toast, sendPluginScanView }, coreState, guard] = await Promise.all([
      import('../main/services/core-first-scan'),
      import('../main/services/plugin-scan-cache'),
      import('../main/toast-helper'),
      import('../main/services/core-project-state'),
      import('../main/services/project-transition-guard'),
    ]);
    const busy = (): boolean => coreState.isCoreProjectOpening() || guard.isProjectTransitionInProgress();
    const idle = (): boolean => coreState.getCurrentCoreProject() !== null && !busy();
    // S-555 r3: Cancel goes to the engine in use NOW (never a retired instance), and progress rides the shared event
    // bus (it survives a reconnect); the scan itself stays on `engine`: a new connect or a heal re-arms, which ends
    // this run (armCoreFirstScan → abortCoreFirstScan), and a link down for LINK_LOST_MS ends it too.
    const now = (): EngineClient => peekSharedEngine() ?? engine;
    // N1: the same instance healed (the core restarted under it): its in-flight plugin.scan never answers. Re-arm.
    coreFirstScanHealUnsub?.();
    coreFirstScanHealUnsub = engine.onLinkHealed(() => {
      void startCoreFirstScan(engine);
    });
    coreScanEndUnsub?.();
    coreScanEndUnsub = onSharedEngineEvent((ev) => {
      if (ev.eventName === 'pluginScanProgress') noteCoreScanProgress(ev.params);
    });
    armCoreFirstScan(() => runCoreFirstScan({
      canScan: () => hasEngineCapability('pluginScan'),
      // S-555: the plain request walks on the core's first call too, so both carry the long bound.
      scan: (opts) => engine.scanPlugins({ ...(opts.rescan ? { rescan: true } : {}), timeoutMs: opts.timeoutMs }),
      populate: (descriptors) =>
        pluginScanCache.populateFromScanResult(descriptors as Parameters<typeof pluginScanCache.populateFromScanResult>[0]),
      toast: (t) => toast[t.type](t.title, t.message, t.duration),
      view: (v) => sendPluginScanView(v),
      onProgress: (listener) => onSharedEngineEvent((ev) => {
        if (ev.eventName === 'pluginScanProgress') listener(ev.params);
      }),
      cancel: async () => {
        const r = await now().cancelPluginScan();
        return r.ok && r.data?.cancelled === true;
      },
      alive: () => engine.isConnected(),
      log: (m) => console.log(m),
      warn: (m) => console.warn(m),
    }), idle, 2000, busy);
  } catch (err: unknown) {
    console.warn(`[EngineClient] core first scan: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Reset the shared engine instance (useful for testing or reconnection)
 */
/**
 * S-135: is the shared engine up RIGHT NOW? A peek — it never connects,
 * spawns or waits (unlike getSharedEngine), so a status check can't
 * stall behind an engine start.
 */
/**
 * S-240: the engine instance in use RIGHT NOW (a test override first), or null. A peek — it never
 * connects. For identity checks (is this still the live instance?) and feature detection; callers that
 * do work await `getSharedEngine()`.
 */
export function peekSharedEngine(): EngineClient | null {
  return sharedEngineOverride ?? sharedEngineInstance;
}

export function isSharedEngineConnected(): boolean {
  if (sharedEngineOverride) return typeof sharedEngineOverride.isConnected === 'function' ? sharedEngineOverride.isConnected() : true;
  return !!sharedEngineInstance && sharedEngineInstance.isConnected();
}

/**
 * S-327: the health ping rides THIS shared connection (see shared-link-ping.ts). Only the real connection
 * answers — never a test override — and only for the port it is connected to; anything else is `no-link`,
 * so AudioEngineManager asks on a fresh socket as it always did. A peek: it never connects or waits.
 */
setSharedLinkPinger(async (port: number, timeoutMs: number): Promise<SharedLinkPingOutcome> => {
  const engine = sharedEngineInstance;
  if (!engine || engine.enginePort() !== port) return { kind: 'no-link' };
  return engine.pingLiveness(timeoutMs);
});

export function resetSharedEngine(): void {
  if (sharedEngineInstance) {
    sharedEngineInstance.shutdown();
    sharedEngineInstance = null;
    sharedEngineInitializing = null;
  }
}

// ---------------------------------------------------------------------------
// Test-only override (Phase 5F)
//
// `setSharedEngineOverride()` lets tests inject a stand-in engine — an
// in-memory `MockEngineClient`, an instrumented spy, etc. — without
// going through the JSON-RPC connection. When set, every subsequent
// `getSharedEngine()` call resolves to the override; calling
// `setSharedEngineOverride(null)` restores normal behavior.
//
// This sidesteps the engine binary in CI / e2e tests while still
// exercising the real `ToolRegistry → engine.X()` call path.
// ---------------------------------------------------------------------------

let sharedEngineOverride: EngineClient | null = null;

/**
 * Set (or clear) the test override. Pass an instance to swap in a mock,
 * `null` to revert to the production singleton. Idempotent; safe to call
 * across `beforeEach` / `afterEach` blocks.
 */
export function setSharedEngineOverride(engine: EngineClient | null): void {
  sharedEngineOverride = engine;
}

/** True when a test override is currently installed. */
export function hasSharedEngineOverride(): boolean {
  return sharedEngineOverride !== null;
}

/**
 * Return the override if set. Hooked into `getSharedEngine()` at
 * its top — the rest of that function (acquiring + retry + reconnect) is
 * skipped when an override is present.
 */
export function getEngineOverride(): EngineClient | null {
  return sharedEngineOverride;
}
