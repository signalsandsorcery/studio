import {
  PluginError,
  type InstrumentDescriptor,
  type PanelBusFxEntry,
  type PanelBusLevelsUpdate,
  type PanelBusMotionState,
  type PanelBusMotionUpdate,
  type PanelBusSidechainState,
  type PanelBusState,
  type UnsubscribeFn,
} from '../../../shared/types/plugin-sdk.types';
import type { PanelBusLevels, PluginInfo } from '../../../audio-engine/bridge-interface';
import { onSharedEngineEvent } from '../../../audio-engine/engine-client';
import {
  invalidatePanelBusCache,
  panelBusCacheGeneration,
  panelBusCacheOnEngineEvent,
  panelBusCacheSlot,
  readPanelBusCache,
  writePanelBusCache,
} from '../panel-bus-state-cache';
import type { EngineEvent } from '../../../audio-engine/engine-client';
import { acquirePanelBusLevelStream } from '../panel-bus-level-stream';
import { STILL_LOOKING } from '../core-first-scan';
import { isCoreProjectOpenOrOpening } from '../core-project-state';
import { scheduleProjectSave } from '../debounced-project-save';
import { readStableRawState } from '../plugin-state-read';
import { hostMixOf, type PluginHostMix } from '../plugin-host-mix';
import { applyFxRecipe } from '../fx-rebuild-apply';
import type { PluginHostImplCore } from '../plugin-host-impl';
import { LegacyDatabaseRetiredError } from '../../../music-engine/legacy-db-retirement';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/** Scene-scoped plugin_data key holding the panel's bus blob. */
/** S-254: engine events that change buses (or reload the project) invalidate the bus-state cache — once. */
let panelBusCacheSubscribed = false;
function subscribePanelBusCacheToEngine(): void {
  if (panelBusCacheSubscribed) return;
  panelBusCacheSubscribed = true;
  try {
    onSharedEngineEvent((event: EngineEvent): void => panelBusCacheOnEngineEvent(event.eventName));
  } catch {
    panelBusCacheSubscribed = false; // no engine bridge yet: try again on the next read
  }
}

export const PANEL_BUS_KEY = 'panelBus';

/**
 * Scene-scoped plugin_data key marking a bus the user EXPLICITLY disengaged.
 * Auto-engage (getPanelBusState) would otherwise recreate the bus on the very
 * next read, making disengage a no-op for any panel that owns tracks. Kept as
 * its own key rather than an `engaged: false` blob so "blob present" stays
 * exactly equivalent to "bus engaged" everywhere else. Cleared by
 * panelBusEngage — any explicit engage is the user changing their mind.
 */
export const PANEL_BUS_DISENGAGED_KEY = 'panelBusDisengaged';

/** Cooldown between realize retries fired from the (15 Hz) levels path. */
const PANEL_BUS_REALIZE_RETRY_MS = 2000;

/**
 * Consecutive route failures before a track is left alone for the session.
 * More than one so a track still being created engine-side isn't written off
 * on a single race; small enough that a stale DB row stops costing an RPC on
 * every scene read.
 */
const PANEL_BUS_ROUTE_MAX_STRIKES = 3;

/** One FX entry in the persisted blob. All picker-loadable FX are external
 *  (scanned VST3/AU), so every entry carries the raw state discipline. */
export interface PanelBusFxBlobEntry {
  pluginId: string;
  name: string;
  enabled: boolean;
  /**
   * Raw plugin state captured via the raw path (`getRawPluginState`).
   * Re-applied after every reopen because the legacy engine's ValueTree route
   * corrupts raw VST3 patches (the Diva/Serum lesson — see
   * apply-plugin-state.ts). Also what a `.sasproj` import rebuilds from.
   */
  rawState?: string;
  /**
   * S-110: the legacy host's Dry / Wet Level around it — OUTSIDE `rawState`, so a
   * rebuild (and the arrangement's instance) from `rawState` alone lost them.
   * Absent: the legacy host's defaults (dry 0, wet 1).
   */
  host?: PluginHostMix;
}

/**
 * The persisted bus blob (scene-scoped `plugin_data`, key `panelBus`).
 * Presence == engaged. Contains NO engine ids — those are session-scoped;
 * identity is always re-derived (`bus:<pluginId>:<sceneId>`).
 * Sources-of-truth contract: docs/panel-bus.md §3 — the `.sas` edit file
 * owns bus existence + chain structure; this blob owns mixer values +
 * raw-VST3 state re-apply, and is the rebuild source after `.sasproj`
 * import (which does not carry the edit file).
 */
/** Persisted sidechain (kick→bass ducking) config — the user's two knobs.
 *  Onsets are NEVER stored here: they are re-derived from the scene's kick
 *  MIDI on every push (kick-onset-service.ts), which is what keeps clones
 *  and regenerated kicks self-healing. */
export interface PanelBusSidechainBlob {
  /** 0..1, 0 = off (the engine ducker stays in the chain but idles). */
  amount: number;
  presetId: 'subtle' | 'classic' | 'hard';
  /** Onset source: real kick MIDI (default), or a synthetic ghost grid for
   *  kick-free pumping ('four-floor' = every beat, 'eighths' = every 8th). */
  source?: 'kicks' | 'four-floor' | 'eighths';
  /** How long each dip lasts, as a musical division — the tempo-synced
   *  "length" knob every trigger-shaper ships. 'preset' (default) keeps the
   *  preset's own hold+release span; the rest rescale it to fit. Stored
   *  symbolically, resolved to quarter-notes at push time so 'bar' follows
   *  the scene's meter (kick-onset-service.deriveSceneBarQn). */
  length?: PanelBusDuckLength;
}

/** Duck-length divisions offered by the strip. Quarter-note spans are
 *  resolved in `panelBusPushSidechain` — 'bar' is meter-dependent. */
export type PanelBusDuckLength = 'preset' | '1/8' | '1/4' | '1/2' | 'bar';

export const DUCK_LENGTHS: ReadonlySet<PanelBusDuckLength> = new Set<PanelBusDuckLength>([
  'preset',
  '1/8',
  '1/4',
  '1/2',
  'bar',
]);

/** Persisted motion (tempo-locked filter wobble/sweep) config — the user's
 *  knobs only. barQn and loopLengthQn are NEVER stored here: they are
 *  re-derived from the scene's bars + meter on every push (self-healing on
 *  bar-count/meter edits, same philosophy as duck onsets). */
export interface PanelBusMotionBlob {
  /** 0..1 motion depth, 0 = off (the engine plugin stays but idles). */
  amount: number;
  /** 'filter' (default) drives the cutoff; 'amp' drives GAIN — the trance
   *  gate / level ride, no filter in circuit. */
  target?: 'filter' | 'amp' | 'pan';
  mode: 'lfo' | 'sweep';
  filter: 'lp' | 'hp' | 'bp';
  shape: 'sine' | 'triangle' | 'saw' | 'square' | 'random';
  /** LFO period in quarter-notes (1 = 1/4 wobble, 0.5 = 1/8, 1/3 = 1/8T). */
  rateQn: number;
  /** Per-bar periods (qn); overrides rateQn, phase restarts each bar. */
  patternQn?: number[];
  phase01?: number;
  baseHz?: number;
  depthOct?: number;
  resonance01?: number;
  sweepFromHz?: number;
  sweepToHz?: number;
  sweepCurve?: 'lin' | 'exp';
}

export interface PanelBusBlob {
  version: 1;
  engaged: true;
  volume: number;
  muted: boolean;
  soloed: boolean;
  fx: PanelBusFxBlobEntry[];
  /** Present once the user has touched the sidechain control. */
  sidechain?: PanelBusSidechainBlob;
  /** Present once the user has touched the motion control. */
  motion?: PanelBusMotionBlob;
}

/** Master-section plugins hidden from the panel's FX list (they are the
 *  strip's fader/meter, seeded by asSubmix folder creation). Matches the
 *  engine's own skip-list in SceneManager::copyTrackInto. The Sidechain
 *  Ducker is host-managed chain furniture like the fader: hiding it here
 *  keeps it out of both the panel FX list AND blob.fx, so the .sasproj
 *  REBUILD path never tries to re-load it as an external plugin — it is
 *  recreated from blob.sidechain by the ensurePanelBus push instead. */
const HIDDEN_BUS_PLUGIN_NAMES = new Set(['Volume & Pan', 'Volume & Pan Plugin', 'Level Meter', 'volume', 'level', 'Sidechain Ducker', 'Motion Filter']);

/** Exported so the arrangement's bus-FX sync indexes the SAME user chain (S-059). */
export function isHiddenBusPlugin(info: PluginInfo): boolean {
  return HIDDEN_BUS_PLUGIN_NAMES.has(info.name);
}

/** S-574: the FX list answers logged per panel (the first one, and every empty one), so an empty picker is never silent. */
const fxAnswerLogged = new Set<string>();

/**
 * The FX picker's list (the panel-bus strip and the track FX section). S-574 (Steve's trial: the drum bus picker said
 * "No FX plugins found" while the synth bus listed plugins): on the engine core, a read during its first plugin scan is
 * served an empty list (S-555), and the SDK's pickers keep the first list they get for the panel's lifetime, so one
 * early open left that panel's picker empty for the session. An empty list that only means "not scanned yet" is now
 * a retryable refusal (the picker keeps nothing and asks again on its next open; the host toasts why); a list served
 * from a finished scan is returned as before, empty or not.
 */
export async function answerFxList(pluginId: string, method: string): Promise<InstrumentDescriptor[]> {
  const { pluginScanCache } = await import('../plugin-scan-cache');
  const { list, notReady, why } = await pluginScanCache.getAvailableFxStatus();
  const first = !fxAnswerLogged.has(pluginId);
  if (first || list.length === 0) {
    fxAnswerLogged.add(pluginId);
    console.log(`[PluginHost:${pluginId}] ${method} -> ${list.length} effect(s): ${why}${notReady && list.length === 0 ? ' (refused as not ready, retryable)' : ''}`);
  }
  if (notReady && list.length === 0) {
    throw stillLooking();
  }
  return list;
}

/** The refusal of a list that is empty because the plug-ins are still being looked for: the picker asks again. */
export const stillLooking = (): PluginError =>
  new PluginError('ENGINE_ERROR', `${STILL_LOOKING} Open the list again in a moment.`, { reason: 'PLUGIN_SCAN_IN_PROGRESS', retryable: true });

/** Test seam: forget which panels' first FX answers were logged. */
export function _resetFxAnswerLogForTests(): void {
  fxAnswerLogged.clear();
}

/**
 * #618: this panel's core buses (bus id → scene id), or null with no core project (core-host-methods.ts
 * `corePanelBusScenesOf`). Required lazily: core-host-methods reaches the host classes through its own imports.
 */
function corePanelBusScenes(pluginId: string): ReadonlyMap<string, string> | null {
  if (!isCoreProjectOpenOrOpening()) return null;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { corePanelBusScenesOf } = require('../core-host-methods') as typeof import('../core-host-methods');
  return corePanelBusScenesOf(pluginId);
}

function defaultBlob(): PanelBusBlob {
  return { version: 1, engaged: true, volume: 0, muted: false, soloed: false, fx: [] };
}

/** Fill-in values for optional motion fields (blob stores only what the user
 *  set; the engine receives a complete config on every push). */
export const MOTION_DEFAULTS = {
  target: 'filter',
  mode: 'lfo',
  filter: 'lp',
  shape: 'sine',
  rateQn: 0.5, // 1/8-note wobble — the dubstep default
  phase01: 0,
  baseHz: 16000,
  depthOct: 4,
  resonance01: 0.35,
  sweepFromHz: 200,
  sweepToHz: 16000,
  sweepCurve: 'lin',
} as const;

const MOTION_TARGETS = new Set(['filter', 'amp', 'pan']);
const MOTION_MODES = new Set(['lfo', 'sweep']);
const SIDECHAIN_SOURCES = new Set(['kicks', 'four-floor', 'eighths']);
const MOTION_FILTERS = new Set(['lp', 'hp', 'bp']);
const MOTION_SHAPES = new Set(['sine', 'triangle', 'saw', 'square', 'random']);
const MOTION_CURVES = new Set(['lin', 'exp']);
const MOTION_MAX_PATTERN_BARS = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Merge a partial update onto the stored motion blob (or defaults), with
 *  validation. Enum fields throw VALIDATION_ERROR; numeric fields clamp. */
export function mergeMotionBlob(
  current: PanelBusMotionBlob | undefined,
  update: PanelBusMotionUpdate
): PanelBusMotionBlob {
  const assertOneOf = (field: string, value: string, allowed: Set<string>): void => {
    if (!allowed.has(value)) {
      throw new PluginError(
        'VALIDATION_ERROR',
        `Unknown motion ${field} '${value}' (${[...allowed].join(' | ')})`
      );
    }
  };
  if (update.target !== undefined) assertOneOf('target', update.target, MOTION_TARGETS);
  if (update.mode !== undefined) assertOneOf('mode', update.mode, MOTION_MODES);
  if (update.filter !== undefined) assertOneOf('filter', update.filter, MOTION_FILTERS);
  if (update.shape !== undefined) assertOneOf('shape', update.shape, MOTION_SHAPES);
  if (update.sweepCurve !== undefined) assertOneOf('sweepCurve', update.sweepCurve, MOTION_CURVES);
  if (update.patternQn !== undefined && update.patternQn.length > MOTION_MAX_PATTERN_BARS) {
    throw new PluginError(
      'VALIDATION_ERROR',
      `Motion pattern too long (${update.patternQn.length} bars, max ${MOTION_MAX_PATTERN_BARS})`
    );
  }

  const base: PanelBusMotionBlob = current ?? {
    amount: 0,
    mode: MOTION_DEFAULTS.mode,
    filter: MOTION_DEFAULTS.filter,
    shape: MOTION_DEFAULTS.shape,
    rateQn: MOTION_DEFAULTS.rateQn,
  };

  const next: PanelBusMotionBlob = {
    ...base,
    ...(update.amount !== undefined ? { amount: clamp(update.amount, 0, 1) } : {}),
    ...(update.target !== undefined ? { target: update.target } : {}),
    ...(update.mode !== undefined ? { mode: update.mode } : {}),
    ...(update.filter !== undefined ? { filter: update.filter } : {}),
    ...(update.shape !== undefined ? { shape: update.shape } : {}),
    ...(update.rateQn !== undefined ? { rateQn: clamp(update.rateQn, 1 / 16, 16) } : {}),
    ...(update.phase01 !== undefined ? { phase01: clamp(update.phase01, 0, 1) } : {}),
    ...(update.baseHz !== undefined ? { baseHz: clamp(update.baseHz, 100, 20000) } : {}),
    ...(update.depthOct !== undefined ? { depthOct: clamp(update.depthOct, 0, 8) } : {}),
    ...(update.resonance01 !== undefined ? { resonance01: clamp(update.resonance01, 0, 1) } : {}),
    ...(update.sweepFromHz !== undefined ? { sweepFromHz: clamp(update.sweepFromHz, 20, 20000) } : {}),
    ...(update.sweepToHz !== undefined ? { sweepToHz: clamp(update.sweepToHz, 20, 20000) } : {}),
    ...(update.sweepCurve !== undefined ? { sweepCurve: update.sweepCurve } : {}),
  };

  if (update.patternQn !== undefined) {
    const cleaned = update.patternQn
      .filter((p): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0)
      .map((p) => clamp(p, 1 / 16, 16));
    if (cleaned.length > 0) {
      next.patternQn = cleaned;
    } else {
      delete next.patternQn; // empty array clears the pattern
    }
  }

  return next;
}

/** The SDK-facing state view of a stored motion blob (defaults filled in). */
export function panelBusMotionStateFromBlob(
  motion: PanelBusMotionBlob | undefined
): PanelBusMotionState {
  return {
    engaged: !!motion,
    amount: motion?.amount ?? 0,
    target: motion?.target ?? MOTION_DEFAULTS.target,
    mode: motion?.mode ?? MOTION_DEFAULTS.mode,
    filter: motion?.filter ?? MOTION_DEFAULTS.filter,
    shape: motion?.shape ?? MOTION_DEFAULTS.shape,
    rateQn: motion?.rateQn ?? MOTION_DEFAULTS.rateQn,
    patternQn: motion?.patternQn ?? [],
    phase01: motion?.phase01 ?? MOTION_DEFAULTS.phase01,
    baseHz: motion?.baseHz ?? MOTION_DEFAULTS.baseHz,
    depthOct: motion?.depthOct ?? MOTION_DEFAULTS.depthOct,
    resonance01: motion?.resonance01 ?? MOTION_DEFAULTS.resonance01,
    sweepFromHz: motion?.sweepFromHz ?? MOTION_DEFAULTS.sweepFromHz,
    sweepToHz: motion?.sweepToHz ?? MOTION_DEFAULTS.sweepToHz,
    sweepCurve: motion?.sweepCurve ?? MOTION_DEFAULTS.sweepCurve,
  };
}

/**
 * Panel-bus methods for PluginHostImpl (docs/panel-bus.md §9): the panel
 * master strip's host surface. Scoped to (this.pluginId, active scene) — the
 * bus id is host-derived (`bus:<pluginId>:<sceneId>`), never client-supplied,
 * which is the bus analogue of assertOwned().
 *
 * Reload survival is ADOPT-FIRST: the `.sas` natively persists the folder,
 * its chain, every FX's state and the marker. `ensurePanelBus` re-links by
 * marker and re-applies ONLY the mixer values the blob owns. It rebuilds the
 * whole chain (with the blob's raw states) solely when no marked folder
 * exists (`.sasproj` import / deleted folder).
 *
 * Adopt never replays FX state from the blob (S-023 / D-013, 2026-09-26). The
 * blob lags native-editor tweaks, and a stale recipe replayed over the drum
 * bus's KNOCK turned it into "Default Preset". The engine restores bus FX
 * from the edit: since the S-023 engine fix, folder-track plugins are flushed
 * at every save, and legacy standard-base64 states are read.
 */
export function PanelBusMethods<TBase extends GConstructor<PluginHostImplCore>>(Base: TBase) {
  return class extends Base {
    /** sceneId → engine folder id realized THIS engine session (adopt guard). */
    readonly panelBusRealizedFolders = new Map<string, string>();

    /** sceneId → earliest ms at which another realize retry may run. */
    readonly panelBusRealizeRetryAt = new Map<string, number>();

    /** Scenes with a realize retry in flight — never two at once. */
    readonly panelBusRealizeInFlight = new Set<string>();

    /**
     * sceneId → engineTrackId → consecutive route failures. Session-scoped and
     * cleared whenever the folder is (re)adopted or rebuilt, so an engine
     * restart (which mints new track ids) starts everyone from zero.
     */
    readonly panelBusRouteFailures = new Map<string, Map<string, number>>();

    // -----------------------------------------------------------------------
    // Discovery
    // -----------------------------------------------------------------------

    async getAvailableFx(): Promise<InstrumentDescriptor[]> {
      return answerFxList(this.pluginId, 'getAvailableFx');
    }

    /**
     * Force a plugin re-scan (clearing the engine's failed-probe blacklist) and
     * return the refreshed FX list. Backs the "Rescan" button on both the
     * panel-bus strip and the per-track FX section: a plugin installed
     * mid-session, or one that crashed a previous scan probe and got
     * blacklisted (the scanner's dead-man's-pedal), reappears without an app restart.
     * Runs a full directory walk — slow (20-60s), so it is listed in
     * ipc-plugin-host's UNLOCKED_METHODS to avoid blocking the plugin's other
     * host calls for the scan's duration.
     */
    async rescanAvailableFx(): Promise<InstrumentDescriptor[]> {
      const { pluginScanCache } = await import('../plugin-scan-cache');
      await pluginScanCache.refresh({ clearBlacklist: true });
      return answerFxList(this.pluginId, 'rescanAvailableFx');
    }

    // -----------------------------------------------------------------------
    // State
    // -----------------------------------------------------------------------

    async getPanelBusState(sceneId: string): Promise<PanelBusState> {
      this.panelBusAssertScene(sceneId);
      // S-254: unchanged inputs since the last realize → that answer, with no engine work (see
      // panel-bus-state-cache.ts for the key and every invalidation source).
      subscribePanelBusCacheToEngine();
      const slot = panelBusCacheSlot(this.pluginId, this.projectId, sceneId);
      const keyOf = async (): Promise<string | null> => {
        try {
          const svc = this.assertDataService();
          const own = await this.panelBusOwnership(sceneId);
          return JSON.stringify([
            panelBusCacheGeneration(),
            svc.get<PanelBusBlob>('scene', sceneId, PANEL_BUS_KEY) ?? null,
            svc.get<boolean>('scene', sceneId, PANEL_BUS_DISENGAGED_KEY) ?? null,
            [...own.engineTrackIds].sort(),
            own.ownsUnresolvedTracks,
            // The host's own realize guard: cleared (an engine restart, a re-adopt) → realize again.
            this.panelBusRealizedFolders.get(sceneId) ?? null,
          ]);
        } catch {
          return null;
        }
      };
      const remember = async (state: PanelBusState): Promise<PanelBusState> => {
        // A route still being retried (self-heal: strikes below the write-off) needs the next read to
        // realize again — never answered from the cache while one is pending.
        const failures = this.panelBusRouteFailures.get(sceneId);
        const retrying = !!failures && [...failures.values()].some((n: number) => n < PANEL_BUS_ROUTE_MAX_STRIKES);
        if (retrying) return state;
        const key = await keyOf();
        if (key) writePanelBusCache(slot, key, state);
        return state;
      };
      const before = await keyOf();
      const cached = before ? readPanelBusCache(slot, before) : null;
      if (cached) return cached;

      let blob = await this.panelBusReadBlob(sceneId);
      if (!blob) {
        // AUTO-ENGAGE — supersedes the original inert-when-unused invariant
        // (docs/panel-bus.md §7.2). The strip renders in every panel whether
        // or not a bus exists, and a disengaged bus has no folder track, so
        // its meter could never move: the panel read as broken rather than
        // as un-bussed.
        //
        // The gate is OWNERSHIP, not mere presence: a panel with no tracks in
        // this scene stays fully inert (no blob, no engine traffic, no folder
        // track), so the graph only grows a submix where there is actually
        // something to sum. Combined with panelBusAssertScene, buses appear
        // only for the active scene — i.e. scenes the user actually opens.
        const disengaged = this.assertDataService().get<boolean>(
          'scene',
          sceneId,
          PANEL_BUS_DISENGAGED_KEY
        );
        if (disengaged === true) {
          return remember({ engaged: false, volume: 0, muted: false, soloed: false, fx: [] });
        }
        const ownership = await this.panelBusOwnership(sceneId);
        if (ownership.engineTrackIds.length === 0 && !ownership.ownsUnresolvedTracks) {
          return remember({ engaged: false, volume: 0, muted: false, soloed: false, fx: [] });
        }
        blob = defaultBlob();
        await this.panelBusWriteBlob(sceneId, blob);
      }

      // Reading (re)realizes: adopt-by-marker on reopen, rebuild after a
      // .sasproj import, and route any not-yet-routed panel tracks.
      const realized = await this.ensurePanelBus(sceneId);
      if (!realized) {
        // Engine unavailable / scene not linked — report the persisted view.
        return {
          engaged: true,
          volume: blob.volume,
          muted: blob.muted,
          soloed: blob.soloed,
          fx: blob.fx.map((f, i) => ({ index: i, pluginId: f.pluginId, name: f.name, enabled: f.enabled })),
        };
      }

      // A host reset mid-call (project switch unbinds plugin data) must not
      // turn a realized bus into a rejection — the panel would hide its strip
      // until the next scene change. The blob read at the top is still valid.
      let fresh: PanelBusBlob | null = null;
      try {
        fresh = await this.panelBusReadBlob(sceneId);
      } catch {
        fresh = null;
      }
      const effective = fresh ?? blob;
      return remember({
        engaged: true,
        volume: effective.volume,
        muted: effective.muted,
        soloed: effective.soloed,
        fx: realized.fx,
      });
    }

    /**
     * Stereo output levels for the strip's bus meter (~30 Hz poll).
     * CHEAP by design: the healthy path is one in-memory map hit (no DB read,
     * no engage, no ensure). Returns null when unrealized or on any engine
     * hiccup; the meter just floors.
     */
    async getPanelBusLevels(sceneId: string): Promise<PanelBusLevels | null> {
      if (!this.panelBusRealizedFolders.has(sceneId)) {
        // Engaged but NOT realized — getPanelBusState reports engaged from the
        // persisted blob even when ensurePanelBus failed (engine not up yet,
        // scene not linked). The strip then polls forever against a bus that
        // was never realized, and nothing on this path retried: the meter
        // stayed dead until a mutation happened to re-ensure. Nudge it here
        // instead, cooldown- and in-flight-guarded so a 15 Hz poll can never
        // become an ensure storm.
        void this.panelBusRetryRealize(sceneId);
        return null;
      }
      try {
        const engine = await this.getEngine();
        const result = await engine.getPanelBusLevels(this.panelBusIdFor(sceneId));
        return result.ok && result.data ? result.data : null;
      } catch {
        return null;
      }
    }

    /**
     * Subscribe to the engine's batched `panelBusLevels` stream, filtered to
     * THIS plugin's buses and re-keyed by sceneId (the SDK addresses its
     * meter by scene, not by the host-internal `bus:<plugin>:<scene>` id).
     * Replaces the strip's 15 Hz getPanelBusLevels polling on hosts that
     * support it; the poll path stays as the pre-2.70 fallback.
     *
     * Holds one refcount on the engine stream while subscribed
     * (panel-bus-level-stream.ts turns the producer on/off). A project
     * switch does not end it — like onEngineReady, this is an
     * IPC-bridge listener tied to the renderer panel's lifecycle, not the
     * project's; ipc-plugin-host.ts tears it down on unsubscribe/unmount.
     *
     * Also the re-homed self-heal hook: with no poll left on the healthy
     * path, an engaged-but-unrealized active-scene bus nudges the same
     * cooldown-guarded retry the poll used to fire.
     */
    onPanelBusLevels(listener: (updates: PanelBusLevelsUpdate[]) => void): UnsubscribeFn {
      const prefix = `bus:${this.pluginId}:`;
      const releaseStream = acquirePanelBusLevelStream();
      const unsubEngine = onSharedEngineEvent((event: EngineEvent): void => {
        if (event.eventName !== 'panelBusLevels') return;
        const raw = event.params.buses;
        if (!Array.isArray(raw)) return;

        // #618: on a core project the stream names each bus by its own id; this panel's buses map to their scenes
        // (null: no core project, the legacy `bus:<plugin>:<scene>` keying).
        const coreScenes = corePanelBusScenes(this.pluginId);
        const updates: PanelBusLevelsUpdate[] = [];
        for (const entry of raw as Array<Record<string, unknown>>) {
          const panelBusId = typeof entry.panelBusId === 'string' ? entry.panelBusId : '';
          const sceneId = coreScenes
            ? coreScenes.get(panelBusId)
            : panelBusId.startsWith(prefix)
              ? panelBusId.slice(prefix.length)
              : undefined;
          if (!sceneId) continue;
          updates.push({
            sceneId,
            leftDb: typeof entry.leftDb === 'number' ? entry.leftDb : -120,
            rightDb: typeof entry.rightDb === 'number' ? entry.rightDb : -120,
            clipped: entry.clipped === true,
          });
        }

        // Self-heal (re-homed from the poll path): engaged-but-unrealized
        // active-scene bus → guarded realize retry. Frame-driven, so it can
        // only fire while frames flow; the getPanelBusState path (panel
        // load / reload) covers the quiet case via ensurePanelBus.
        // Legacy projects only: a core project's buses are the core's (the realize path is the retired one).
        const activeSceneId = this.activeSceneId;
        if (!coreScenes && activeSceneId && !this.panelBusRealizedFolders.has(activeSceneId)) {
          void this.panelBusRetryRealize(activeSceneId);
        }

        try {
          listener(updates);
        } catch (err) {
          console.error(`[PluginHost:${this.pluginId}] onPanelBusLevels listener threw:`, err);
        }
      });
      return (): void => {
        unsubEngine();
        releaseStream();
      };
    }

    /**
     * One guarded realize attempt for an engaged-but-unrealized bus, fired
     * from the levels poll. Inert without a blob (ensurePanelBus returns null),
     * so this heals a bus the user already has — it never engages one.
     */
    async panelBusRetryRealize(sceneId: string): Promise<void> {
      invalidatePanelBusCache('panelBusRetryRealize'); // S-254: any bus change, on any host, drops every cached bus state
      if (this.panelBusRealizeInFlight.has(sceneId)) return;
      const now = Date.now();
      if (now < (this.panelBusRealizeRetryAt.get(sceneId) ?? 0)) return;
      this.panelBusRealizeRetryAt.set(sceneId, now + PANEL_BUS_REALIZE_RETRY_MS);
      this.panelBusRealizeInFlight.add(sceneId);
      try {
        await this.ensurePanelBus(sceneId);
      } catch {
        // Engine still unavailable — the next poll retries after the cooldown.
      } finally {
        this.panelBusRealizeInFlight.delete(sceneId);
      }
    }

    // -----------------------------------------------------------------------
    // Mixer
    // -----------------------------------------------------------------------

    async setPanelBusVolume(sceneId: string, volumeDb: number): Promise<void> {
      invalidatePanelBusCache('setPanelBusVolume'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const { busId } = await this.panelBusEngage(sceneId);
      const engine = await this.getEngine();
      const result = await engine.setPanelBusVolume(busId, volumeDb);
      if (!result.ok) {
        throw new PluginError('ENGINE_ERROR', `Failed to set bus volume: ${result.error ?? 'unknown'}`);
      }
      await this.panelBusUpdateBlob(sceneId, (blob) => {
        blob.volume = volumeDb;
      });
      scheduleProjectSave(engine);
    }

    async setPanelBusMute(sceneId: string, muted: boolean): Promise<void> {
      invalidatePanelBusCache('setPanelBusMute'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const { busId } = await this.panelBusEngage(sceneId);
      const engine = await this.getEngine();
      const result = await engine.setPanelBusMute(busId, muted);
      if (!result.ok) {
        throw new PluginError('ENGINE_ERROR', `Failed to set bus mute: ${result.error ?? 'unknown'}`);
      }
      await this.panelBusUpdateBlob(sceneId, (blob) => {
        blob.muted = muted;
      });
      scheduleProjectSave(engine);
    }

    async setPanelBusSolo(sceneId: string, soloed: boolean): Promise<void> {
      invalidatePanelBusCache('setPanelBusSolo'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const { busId } = await this.panelBusEngage(sceneId);
      const engine = await this.getEngine();
      const result = await engine.setPanelBusSolo(busId, soloed);
      if (!result.ok) {
        throw new PluginError('ENGINE_ERROR', `Failed to set bus solo: ${result.error ?? 'unknown'}`);
      }
      await this.panelBusUpdateBlob(sceneId, (blob) => {
        blob.soloed = soloed;
      });
      scheduleProjectSave(engine);
    }

    // -----------------------------------------------------------------------
    // FX chain
    // -----------------------------------------------------------------------

    async loadPanelBusFx(sceneId: string, pluginId: string): Promise<PanelBusFxEntry> {
      invalidatePanelBusCache('loadPanelBusFx'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const { busId } = await this.panelBusEngage(sceneId);
      const engine = await this.getEngine();

      const result = await engine.loadPanelBusFx(busId, pluginId);
      if (!result.ok || !result.data) {
        throw new PluginError('ENGINE_ERROR', `Failed to load bus FX '${pluginId}': ${result.error ?? 'unknown'}`);
      }

      const { pluginScanCache } = await import('../plugin-scan-cache');
      const descriptor = await pluginScanCache.getFxByPluginId(pluginId);

      await this.panelBusRefreshBlobFx(sceneId, busId);
      scheduleProjectSave(engine);

      return {
        index: result.data.index,
        pluginId,
        name: descriptor?.name ?? pluginId,
        enabled: true,
      };
    }

    async removePanelBusFx(sceneId: string, fxIndex: number): Promise<void> {
      invalidatePanelBusCache('removePanelBusFx'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const { busId } = await this.panelBusEngage(sceneId);
      const engine = await this.getEngine();
      const result = await engine.removePanelBusFx(busId, fxIndex);
      if (!result.ok) {
        throw new PluginError('ENGINE_ERROR', `Failed to remove bus FX: ${result.error ?? 'unknown'}`);
      }
      await this.panelBusRefreshBlobFx(sceneId, busId);
      scheduleProjectSave(engine);
    }

    async setPanelBusFxEnabled(sceneId: string, fxIndex: number, enabled: boolean): Promise<void> {
      invalidatePanelBusCache('setPanelBusFxEnabled'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const { busId } = await this.panelBusEngage(sceneId);
      const engine = await this.getEngine();
      const result = await engine.setPanelBusFxEnabled(busId, fxIndex, enabled);
      if (!result.ok) {
        throw new PluginError('ENGINE_ERROR', `Failed to toggle bus FX: ${result.error ?? 'unknown'}`);
      }
      await this.panelBusRefreshBlobFx(sceneId, busId);
      scheduleProjectSave(engine);
    }

    /** Move a bus FX to another slot (drag-to-reorder; splice semantics —
     *  the FX lands AT `toFxIndex`). The engine closes the bus's open plugin
     *  editors first and re-pins Volume & Pan + the level meter to the chain
     *  tail. @since SDK 2.53.0 */
    async movePanelBusFx(sceneId: string, fromFxIndex: number, toFxIndex: number): Promise<void> {
      invalidatePanelBusCache('movePanelBusFx'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const { busId } = await this.panelBusEngage(sceneId);
      const engine = await this.getEngine();
      const result = await engine.reorderPanelBusFx(busId, fromFxIndex, toFxIndex);
      if (!result.ok) {
        throw new PluginError('ENGINE_ERROR', `Failed to move bus FX: ${result.error ?? 'unknown'}`);
      }
      await this.panelBusRefreshBlobFx(sceneId, busId);
      scheduleProjectSave(engine);
    }

    async showPanelBusFxEditor(sceneId: string, fxIndex: number): Promise<void> {
      invalidatePanelBusCache('showPanelBusFxEditor'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const { busId } = await this.panelBusEngage(sceneId);
      // S-106: one editor per bus FX, on the Edit you are hearing — the arrangement's instance while it plays.
      const handoff = await import('../arranger/bus-fx-handoff');
      if (await handoff.routeEditorOpen(sceneId, this.pluginId, fxIndex)) return;
      const engine = await this.getEngine();
      const result = await engine.showPanelBusFxEditor(busId, fxIndex);
      if (!result.ok) {
        throw new PluginError('ENGINE_ERROR', `Failed to open bus FX editor: ${result.error ?? 'unknown'}`);
      }
      handoff.noteCompositionEditorOpened(sceneId, this.pluginId, fxIndex);
      // A native-editor edit never passes through the app: re-capture this
      // bus's FX recipe after every save for the rest of the session (S-023).
      try {
        const projectId = this.projectId;
        if (projectId) {
          const { registerPostSaveBlobRefresh } = await import('../post-save-blob-refresh');
          registerPostSaveBlobRefresh(`bus-fx:${busId}`, projectId, async () => {
            await this.panelBusRefreshBlobFx(sceneId, busId);
          });
        }
      } catch {
        // best-effort: the next bus read refreshes the recipe too
      }
    }

    // -----------------------------------------------------------------------
    // Sidechain (kick→bass ducking) — docs/panel-bus.md sidechain contract
    // -----------------------------------------------------------------------

    /**
     * Read the sidechain state. Blob-only plus a DB kick census — preserves
     * the inert-when-unused invariant (no engage, no engine traffic).
     */
    async getPanelBusSidechain(sceneId: string): Promise<PanelBusSidechainState> {
      this.panelBusAssertScene(sceneId);
      const blob = await this.panelBusReadBlob(sceneId);
      const sidechain = blob?.sidechain;

      const kickTrackCount = 0;
      const kickOnsetCount = 0;
      if (this.projectId) {
        try {
          // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
          throw new LegacyDatabaseRetiredError('bus: the music DB rows');
        } catch {
          // census is a UI hint — never fail the read over it
        }
      }

      return {
        engaged: !!sidechain,
        amount: sidechain?.amount ?? 0,
        presetId: sidechain?.presetId ?? 'classic',
        source: sidechain?.source ?? 'kicks',
        length: sidechain?.length ?? 'preset',
        kickTrackCount,
        kickOnsetCount,
      };
    }

    /**
     * Set the user's two sidechain knobs. Engages the bus on first touch,
     * persists to the blob, and pushes freshly-derived onsets to the engine
     * ducker. amount 0 keeps the config (and the engine plugin, idling) so
     * the preset survives toggling off/on.
     */
    async setPanelBusSidechain(
      sceneId: string,
      amount: number,
      presetId: PanelBusSidechainBlob['presetId'],
      source: NonNullable<PanelBusSidechainBlob['source']> = 'kicks',
      length: PanelBusDuckLength = 'preset'
    ): Promise<void> {
      invalidatePanelBusCache('setPanelBusSidechain'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      if (!['subtle', 'classic', 'hard'].includes(presetId)) {
        throw new PluginError('VALIDATION_ERROR', `Unknown sidechain preset '${presetId}' (subtle | classic | hard)`);
      }
      if (!SIDECHAIN_SOURCES.has(source)) {
        throw new PluginError('VALIDATION_ERROR', `Unknown sidechain source '${String(source)}' (kicks | four-floor | eighths)`);
      }
      if (!DUCK_LENGTHS.has(length)) {
        throw new PluginError(
          'VALIDATION_ERROR',
          `Unknown duck length '${String(length)}' (preset | 1/8 | 1/4 | 1/2 | bar)`
        );
      }
      const clamped = Math.max(0, Math.min(1, amount));

      await this.panelBusEngage(sceneId);
      await this.panelBusUpdateBlob(sceneId, (blob) => {
        blob.sidechain = { amount: clamped, presetId, source, length };
      });
      await this.panelBusPushSidechain(sceneId);
      const engine = await this.getEngine();
      scheduleProjectSave(engine);
    }

    /**
     * Re-derive kick onsets and re-push the ducker config. System-facing
     * (sidechain-refresh-service, on kick-affecting mutations): scene-explicit
     * and deliberately NOT active-scene-asserted. No-op unless configured.
     */
    async refreshPanelBusSidechain(sceneId: string): Promise<void> {
      invalidatePanelBusCache('refreshPanelBusSidechain'); // S-254: any bus change, on any host, drops every cached bus state
      const blob = await this.panelBusReadBlob(sceneId);
      if (!blob?.sidechain) return;
      const realized = await this.ensurePanelBus(sceneId);
      if (!realized) return; // engine unavailable — next refresh self-heals
      await this.panelBusPushSidechain(sceneId);
    }

    /**
     * Derive onsets + loop span from the DB and write the full ducker config
     * (engine-side find-or-create). No-op when unconfigured or unbound.
     */
    async panelBusPushSidechain(sceneId: string): Promise<void> {
      invalidatePanelBusCache('panelBusPushSidechain'); // S-254: any bus change, on any host, drops every cached bus state
      const blob = await this.panelBusReadBlob(sceneId);
      const sidechain = blob?.sidechain;
      if (!sidechain || !this.projectId) return;
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('bus: the music DB rows');
      } catch (error) {
        console.warn(`[PluginHost:${this.pluginId}] sidechain onset derivation failed:`, error);
        return;
      }
    }

    // -----------------------------------------------------------------------
    // Motion (tempo-locked filter wobble/sweep) — same lifecycle contract as
    // the sidechain: blob = source of truth for the knobs, engine push
    // re-derives the scene-shape inputs (barQn/loopLengthQn) every time.
    // -----------------------------------------------------------------------

    /**
     * Read the motion state. Blob-only — preserves the inert-when-unused
     * invariant (no engage, no engine traffic).
     */
    async getPanelBusMotion(sceneId: string): Promise<PanelBusMotionState> {
      this.panelBusAssertScene(sceneId);
      const blob = await this.panelBusReadBlob(sceneId);
      return panelBusMotionStateFromBlob(blob?.motion);
    }

    /**
     * Update the motion config (merge semantics — a debounced amount slider
     * can send `{ amount }` alone). Engages the bus on first touch, persists
     * to the blob, and pushes the full config with freshly-derived scene
     * shape. amount 0 keeps the config (and the engine plugin, idling) so
     * the settings survive toggling off/on.
     */
    async setPanelBusMotion(sceneId: string, update: PanelBusMotionUpdate): Promise<void> {
      invalidatePanelBusCache('setPanelBusMotion'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const current = (await this.panelBusReadBlob(sceneId))?.motion;
      const next = mergeMotionBlob(current, update);

      await this.panelBusEngage(sceneId);
      await this.panelBusUpdateBlob(sceneId, (blob) => {
        blob.motion = next;
      });
      await this.panelBusPushMotion(sceneId);
      const engine = await this.getEngine();
      scheduleProjectSave(engine);
    }

    /**
     * Re-derive scene shape (bars/meter) and re-push the motion config.
     * System-facing (bus-refresh service): scene-explicit and deliberately
     * NOT active-scene-asserted. No-op unless configured.
     */
    async refreshPanelBusMotion(sceneId: string): Promise<void> {
      invalidatePanelBusCache('refreshPanelBusMotion'); // S-254: any bus change, on any host, drops every cached bus state
      const blob = await this.panelBusReadBlob(sceneId);
      if (!blob?.motion) return;
      const realized = await this.ensurePanelBus(sceneId);
      if (!realized) return; // engine unavailable — next refresh self-heals
      await this.panelBusPushMotion(sceneId);
    }

    /**
     * Derive barQn + loop span from the DB and write the full motion config
     * (engine-side find-or-create). No-op when unconfigured or unbound.
     */
    async panelBusPushMotion(sceneId: string): Promise<void> {
      invalidatePanelBusCache('panelBusPushMotion'); // S-254: any bus change, on any host, drops every cached bus state
      const blob = await this.panelBusReadBlob(sceneId);
      const motion = blob?.motion;
      if (!motion || !this.projectId) return;
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('bus: the music DB rows');
      } catch (error) {
        console.warn(`[PluginHost:${this.pluginId}] motion scene-shape derivation failed:`, error);
        return;
      }
    }

    // -----------------------------------------------------------------------
    // Lifecycle
    // -----------------------------------------------------------------------

    async disengagePanelBus(sceneId: string): Promise<void> {
      invalidatePanelBusCache('disengagePanelBus'); // S-254: any bus change, on any host, drops every cached bus state
      this.panelBusAssertScene(sceneId);
      const busId = this.panelBusIdFor(sceneId);
      const engine = await this.getEngine();

      // Destroy engine-side if realized (tracks reparent back to the scene).
      // Tolerate a missing bus — the blob is the source of "engaged".
      try {
        const result = await engine.destroyPanelBus(busId);
        if (!result.ok && !(result.error ?? '').includes('PANEL_BUS_NOT_FOUND')) {
          console.warn(`[PluginHost:${this.pluginId}] destroyPanelBus(${busId}) failed:`, result.error);
        }
      } catch (e) {
        console.warn(`[PluginHost:${this.pluginId}] destroyPanelBus(${busId}) threw:`, e);
      }

      this.panelBusRealizedFolders.delete(sceneId);
      this.panelBusRealizeRetryAt.delete(sceneId);
      this.panelBusRouteFailures.delete(sceneId);
      const svc = this.assertDataService();
      svc.delete('scene', sceneId, PANEL_BUS_KEY);
      // Durable opt-out: without it auto-engage rebuilds the bus on the next
      // state read, and disengage never sticks.
      svc.set('scene', sceneId, PANEL_BUS_DISENGAGED_KEY, true);
      scheduleProjectSave(engine);
    }

    /**
     * The durability linchpin (docs/panel-bus.md §9). Idempotent; adopt-first:
     *   0. no blob → inert (never creates anything).
     *   1. marked folder exists → ADOPT: re-apply mixer values only. The
     *      chain AND each FX's state came back via the .sas edit file (S-023).
     *   2. no marked folder → REBUILD the chain from the blob (.sasproj
     *      import / deleted folder).
     *   3. route owned-but-unrouted panel tracks through the bus.
     *   4. refresh the blob's fx view from the live chain (export recipe).
     * Returns the realized view, or null when disengaged / engine unavailable.
     */
    async ensurePanelBus(sceneId: string): Promise<{ engineFolderId: string; fx: PanelBusFxEntry[] } | null> {
      const blob = await this.panelBusReadBlob(sceneId);
      if (!blob) return null;

      const busId = this.panelBusIdFor(sceneId);
      const engineSceneId = await this.panelBusEngineSceneId(sceneId);
      if (!engineSceneId) {
        console.warn(`[PluginHost:${this.pluginId}] ensurePanelBus: scene ${sceneId} is not in the engine (no live scene folder)`);
        return null;
      }

      const engine = await this.getEngine();
      const listResult = await engine.listPanelBuses(engineSceneId);
      if (!listResult.ok) {
        console.warn(`[PluginHost:${this.pluginId}] ensurePanelBus: listPanelBuses failed:`, listResult.error);
        return null;
      }
      const existing = (listResult.data ?? []).find((b) => b.panelBusId === busId);

      let engineFolderId: string;
      // A rebuild that could not load every blob FX must not then shrink the
      // blob to the partial live chain — the blob is the recipe (rawState
      // included) and the only rebuild source (2026-09-26: startup engine,
      // loadFx timeouts mid project.load).
      let rebuildIncomplete = false;
      if (existing) {
        engineFolderId = existing.engineFolderId;
        const alreadyRealized = this.panelBusRealizedFolders.get(sceneId) === engineFolderId;
        if (!alreadyRealized) {
          // Fresh adopt (reopen / engine restart): track ids are re-minted, so
          // last session's route write-offs mean nothing.
          this.panelBusRouteFailures.delete(sceneId);
          // ADOPT: the .sas brought the folder, the chain and every FX state
          // back. Re-apply only what the blob owns: the mixer values.
          await engine.setPanelBusVolume(busId, blob.volume);
          await engine.setPanelBusMute(busId, blob.muted);
          await engine.setPanelBusSolo(busId, blob.soloed);
          // The adopted ducker carries last-session onsets; re-derive so the
          // pump matches the kicks as they are NOW (once per session). The
          // motion filter's scene shape (bars/meter) re-derives the same way.
          await this.panelBusPushTails(sceneId);
        }
      } else {
        // REBUILD from the blob (.sasproj import has no edit file).
        this.panelBusRouteFailures.delete(sceneId);
        const createResult = await engine.createPanelBus(engineSceneId, this.generatorType, busId);
        if (!createResult.ok || !createResult.data) {
          console.warn(`[PluginHost:${this.pluginId}] ensurePanelBus: create failed:`, createResult.error);
          return null;
        }
        engineFolderId = createResult.data.engineFolderId;
        for (const fx of blob.fx) {
          const loadResult = await engine.loadPanelBusFx(busId, fx.pluginId);
          if (!loadResult.ok || !loadResult.data) {
            console.warn(`[PluginHost:${this.pluginId}] ensurePanelBus: rebuild of '${fx.pluginId}' failed:`, loadResult.error);
            rebuildIncomplete = true;
            continue;
          }
          const index = loadResult.data.index;
          const host = hostMixOf(fx.host);
          // S-468 (R2/R12): read both replies. A refused state (default patch) or bypass (audible) takes the
          // FX out again and marks the rebuild incomplete, so the stored recipe is not rewritten from it.
          const outcome = await applyFxRecipe(
            { pluginId: fx.pluginId, enabled: fx.enabled, rawState: fx.rawState, host },
            {
              setRawState: (state, mix) =>
                mix ? engine.setRawPluginState(engineFolderId, index, state, mix) : engine.setRawPluginState(engineFolderId, index, state),
              disable: () => engine.setPanelBusFxEnabled(busId, index, false),
              remove: () => engine.removePanelBusFx(busId, index),
            }
          );
          if (!outcome.ok) {
            console.warn(
              `[PluginHost:${this.pluginId}] ensurePanelBus: rebuild of '${fx.pluginId}': the ${outcome.step === 'state' ? 'saved state' : 'bypass'} was refused (${outcome.error}); ` +
                (outcome.removed ? 'removed it again' : 'could not remove it')
            );
            rebuildIncomplete = true;
          }
        }
        await engine.setPanelBusVolume(busId, blob.volume);
        await engine.setPanelBusMute(busId, blob.muted);
        await engine.setPanelBusSolo(busId, blob.soloed);
        // REBUILD: the ducker + motion filter are hidden from blob.fx by
        // design — recreate them from blob.sidechain / blob.motion with
        // freshly-derived inputs (.sasproj import).
        await this.panelBusPushTails(sceneId);
      }

      this.panelBusRealizedFolders.set(sceneId, engineFolderId);

      // Route owned-but-unrouted panel tracks (DB-scoped: this scene, this
      // panel's ownership rules — see panelBusOwnership: owned `tracks` rows,
      // or the scene's loops for the sample generator).
      const busTrackIds = new Set(existing?.trackIds ?? []);
      const failures = this.panelBusRouteFailures.get(sceneId) ?? new Map<string, number>();
      for (const engineTrackId of await this.panelBusOwnedTrackEngineIds(sceneId)) {
        if (busTrackIds.has(engineTrackId)) continue;
        // A `tracks` row can outlive its engine track — orphans are filtered
        // from the UI but never auto-deleted, so they sit in the ownership
        // query forever. Retrying those costs an RPC per panel per scene read
        // and buries real failures in log noise; write one off after N
        // CONSECUTIVE misses (a success resets the count).
        if ((failures.get(engineTrackId) ?? 0) >= PANEL_BUS_ROUTE_MAX_STRIKES) continue;
        const routeResult = await engine.routePanelBusTrack(busId, engineTrackId);
        if (routeResult.ok) {
          failures.delete(engineTrackId);
          continue;
        }
        const strikes = (failures.get(engineTrackId) ?? 0) + 1;
        failures.set(engineTrackId, strikes);
        console.warn(
          `[PluginHost:${this.pluginId}] ensurePanelBus: route ${engineTrackId} failed (${strikes}/${PANEL_BUS_ROUTE_MAX_STRIKES}):`,
          routeResult.error
        );
      }
      if (failures.size > 0) this.panelBusRouteFailures.set(sceneId, failures);
      else this.panelBusRouteFailures.delete(sceneId);

      const fx = await this.panelBusRefreshBlobFx(sceneId, busId, { persist: !rebuildIncomplete });
      return { engineFolderId, fx };
    }

    // -----------------------------------------------------------------------
    // Internals (panelBus-prefixed to avoid cross-mixin name collisions)
    // -----------------------------------------------------------------------

    panelBusIdFor(sceneId: string): string {
      return `bus:${this.pluginId}:${sceneId}`;
    }

    panelBusAssertScene(sceneId: string): void {
      const active = this.assertActiveScene();
      if (sceneId !== active) {
        throw new PluginError(
          'NO_ACTIVE_SCENE',
          `Panel bus operations are scoped to the active scene (got ${sceneId}, active ${active})`
        );
      }
    }

    async panelBusReadBlob(sceneId: string): Promise<PanelBusBlob | null> {
      const svc = this.assertDataService();
      const raw = svc.get<PanelBusBlob>('scene', sceneId, PANEL_BUS_KEY);
      if (!raw || raw.engaged !== true) return null;
      return raw;
    }

    async panelBusWriteBlob(sceneId: string, blob: PanelBusBlob): Promise<void> {
      invalidatePanelBusCache('panelBusWriteBlob'); // S-254: any bus change, on any host, drops every cached bus state
      const svc = this.assertDataService();
      svc.set('scene', sceneId, PANEL_BUS_KEY, blob);
    }

    async panelBusUpdateBlob(sceneId: string, mutate: (blob: PanelBusBlob) => void): Promise<void> {
      const blob = (await this.panelBusReadBlob(sceneId)) ?? defaultBlob();
      mutate(blob);
      await this.panelBusWriteBlob(sceneId, blob);
    }

    /** Engage (write the blob if absent) and realize. Returns the bus id. */
    async panelBusEngage(sceneId: string): Promise<{ busId: string }> {
      invalidatePanelBusCache('panelBusEngage'); // S-254: any bus change, on any host, drops every cached bus state
      const existing = await this.panelBusReadBlob(sceneId);
      if (!existing) {
        await this.panelBusWriteBlob(sceneId, defaultBlob());
        // An explicit engage retires any earlier disengage.
        this.assertDataService().delete('scene', sceneId, PANEL_BUS_DISENGAGED_KEY);
      }
      const realized = await this.ensurePanelBus(sceneId);
      if (!realized) {
        throw new PluginError('ENGINE_ERROR', 'Panel bus could not be realized (engine unavailable or scene not linked)');
      }
      return { busId: this.panelBusIdFor(sceneId) };
    }

    /**
     * The LIVE engine-side scene id (FolderTrack itemID) for a scene.
     *
     * Validated against the engine's scene list, not read raw from
     * `loop_sections.engine_item_id`: that cache goes stale whenever
     * `project.load` times out on the RPC (plugin-heavy projects) or the
     * scene was minted in the pre-project startup engine — 2026-09-26
     * yapyap: cached 1021, live 1954, so every panel's ensurePanelBus listed
     * buses under a folder that no longer existed, never adopted the real
     * (FX-carrying) buses, and tried to create new ones ("scene not found:
     * 1021"). resolveLiveSceneEngineId is the shared validate-and-heal path
     * (freeze / export / anchor already use it).
     */
    async panelBusEngineSceneId(_sceneId: string): Promise<string | null> {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('bus: the music DB rows');
      } catch {
        return null;
      }
    }

    /** Engine ids of THIS panel's tracks in the scene (the tracks its bus routes). */
    async panelBusOwnedTrackEngineIds(sceneId: string): Promise<string[]> {
      return (await this.panelBusOwnership(sceneId)).engineTrackIds;
    }

    /**
     * Which tracks in the scene belong to THIS panel's bus.
     *
     * - `sample` generator (the loops panel, S-027): the scene's
     *   `sample_tracks` rows ONLY, resolved to live engine tracks by
     *   `sasTrackId` (project open NULLs the stored ids). It never reads
     *   `tracks`: there the sample content type would match the legacy
     *   NULL-owner rows. Only ONE sample generator may exist — sample_tracks
     *   has no plugin_id to tell two apart (see panel-bus-route.ts).
     * - Every other generator: `tracks` rows this panel OWNS
     *   (`plugin_id = <this panel>`). Unclaimed legacy rows (NULL plugin_id)
     *   are no longer routed (gap G2, S-027): they matched EVERY panel's
     *   query, so two engaged buses in one scene pulled the same track back
     *   and forth on alternate reads. `adoptSceneTracks` claims such a row for
     *   exactly one panel, and that panel's bus routes it from then on.
     *
     * `ownsUnresolvedTracks`: the panel has rows in the scene but the engine
     * track list could not be read, so their live ids are unknown. That is
     * not "no tracks" — the auto-engage gate must not treat it as absence.
     */
    async panelBusOwnership(_sceneId: string): Promise<{ engineTrackIds: string[]; ownsUnresolvedTracks: boolean }> {
      try {
        // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
        throw new LegacyDatabaseRetiredError('bus: the music DB rows');
      } catch {
        return { engineTrackIds: [], ownsUnresolvedTracks: false };
      }
    }

    /**
     * Re-derive the sidechain ducker + motion filter inputs after an
     * adopt/rebuild. Best-effort: both only RE-DERIVE (onsets, scene shape)
     * from state that is already persisted, so a failure must not fail the
     * realize. It used to — a project switch resetting this host mid-call
     * (plugin data unbound) made them throw "No project is bound", which
     * rejected getPanelBusState and left the panel's bus strip hidden for the
     * rest of the session (2026-09-26, drum/bass/arp on yapyap).
     */
    async panelBusPushTails(sceneId: string): Promise<void> {
      invalidatePanelBusCache('panelBusPushTails'); // S-254: any bus change, on any host, drops every cached bus state
      try {
        await this.panelBusPushSidechain(sceneId);
      } catch (err: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] panel bus sidechain re-derive skipped:`, err instanceof Error ? err.message : err);
      }
      try {
        await this.panelBusPushMotion(sceneId);
      } catch (err: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] panel bus motion re-derive skipped:`, err instanceof Error ? err.message : err);
      }
    }

    /**
     * Refresh the blob's fx view (names/order/enabled + rawState capture)
     * from the live chain — the engine owns chain STRUCTURE; the blob is the
     * export recipe + rebuild source. Returns the filtered panel-facing list.
     *
     * `persist: false` returns the live view without writing it (a partial
     * rebuild must not overwrite the recipe). A failed write (host reset for
     * a project switch mid-call) is logged, never thrown: the live list is
     * still the right answer for the caller.
     */
    async panelBusRefreshBlobFx(
      sceneId: string,
      busId: string,
      options: { persist?: boolean } = {}
    ): Promise<PanelBusFxEntry[]> {
      invalidatePanelBusCache('panelBusRefreshBlobFx'); // S-254: any bus change, on any host, drops every cached bus state
      const engine = await this.getEngine();
      const listResult = await engine.listPanelBusFx(busId);
      if (!listResult.ok || !listResult.data) return [];

      const folderId = this.panelBusRealizedFolders.get(sceneId);
      const visible = listResult.data.filter((p) => !isHiddenBusPlugin(p));

      // Stored recipe: a doubtful read never overwrites its bytes (S-023).
      let prior: PanelBusBlob | null = null;
      try {
        prior = await this.panelBusReadBlob(sceneId);
      } catch {
        prior = null;
      }
      const priorConsumed = new Set<number>();

      const entries: PanelBusFxEntry[] = [];
      const blobFx: PanelBusFxBlobEntry[] = [];
      for (const p of visible) {
        entries.push({ index: p.index, pluginId: p.pluginId, name: p.name, enabled: p.enabled });
        const priorIdx = prior
          ? prior.fx.findIndex((f: PanelBusFxBlobEntry, i: number) => !priorConsumed.has(i) && f.pluginId === p.pluginId)
          : -1;
        if (priorIdx >= 0) priorConsumed.add(priorIdx);
        const priorRaw = priorIdx >= 0 && prior ? prior.fx[priorIdx].rawState : undefined;
        const priorHost = priorIdx >= 0 && prior ? hostMixOf(prior.fx[priorIdx].host) : null;

        let rawState: string | undefined = priorRaw;
        let host: PluginHostMix | null = priorHost;
        if (folderId && p.hasState) {
          const read = await readStableRawState(engine, folderId, p.index);
          if (read) {
            rawState = read.state;
            // S-110: its Dry/Wet ride with it (an engine without S-109 reports none: keep what we had).
            if (read.host) host = read.host;
          } else if (priorRaw !== undefined) {
            console.warn(`[PluginHost:${this.pluginId}] bus FX "${p.name}": live read unavailable, kept the stored state`);
          }
        }
        blobFx.push({ pluginId: p.pluginId, name: p.name, enabled: p.enabled, rawState, ...(host ? { host } : {}) });
      }

      if (options.persist === false) {
        console.warn(
          `[PluginHost:${this.pluginId}] panel bus ${busId}: rebuild was incomplete — keeping the stored FX recipe (${visible.length} live FX not written back)`
        );
        return entries;
      }
      try {
        await this.panelBusUpdateBlob(sceneId, (blob) => {
          blob.fx = blobFx;
        });
      } catch (err: unknown) {
        console.warn(`[PluginHost:${this.pluginId}] panel bus FX recipe not refreshed:`, err instanceof Error ? err.message : err);
      }
      return entries;
    }
  };
}
