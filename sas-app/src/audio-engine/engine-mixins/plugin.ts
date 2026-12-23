import type {
  BridgeResult,
  CloseAllEditorsOutcome,
  PanelBusMotionConfig,
  PanelBusSidechainConfig,
  PluginDescriptor,
  PluginInfo,
  PluginParamAutomationPoint,
  PluginParameterInfo,
  PluginStateDigests,
  UnsupportedPluginDescriptor,
} from '../bridge-interface';
import { METHOD_NOT_FOUND, RPC_TIMEOUT, type SetWarmOutcome, type WarmStats } from '../bridge-interface';
import { runPluginLoadGuard } from '../plugin-load-guard';
import type { EngineClientCore } from '../engine-client-core';
import { CORE_FIRST_SCAN_TIMEOUT_MS } from '../../main/services/core-first-scan';
import { suppressCorePluginScan } from '../../main/services/trial-core-guards';

/**
 * S-560 (S-555 red team NIT, mgmt): what a failed plugin.load on the engine core says. The core's rescan walks every
 * plugin out of process (S-551) and can take minutes, so it runs in the background with the long bound and the failed
 * load answers at once; the user's next load sees the refreshed list.
 */
export const CORE_LOAD_RESCAN_HINT = 'the plugin list is being rescanned in the background; try again when it finishes';

/** S-468 (S-460 #3): the error code of a plugin edit the engine answered `{success:false}`. */
export const PLUGIN_NOT_FOUND = 'PLUGIN_NOT_FOUND';

/** S-533: the core's plugin host snapshot (`plugin.getHostState`, `event.pluginHostChanged`). */
export interface CorePluginHostState {
  state: 'none' | 'starting' | 'up' | 'backoff' | 'down';
  /** Set when `down`: `crashLoop` | `incompatible` | `pairMismatch` | `usage` (a later reason may appear). */
  reason: string | null;
  pid: number | null;
  attempts: number;
  restartHelps: boolean;
  /** Unsaved changes of plugins that a crash of the host cost, counted since the project was opened (a later engine). */
  droppedEdits?: Array<{ slotId: string; plugin: string; count: number }>;
}

/**
 * S-468 (S-460 #3): plugin.remove and plugin.setEnabled answer `{success:false}` INSIDE an ok reply when the
 * track or plugin index is not found (IPCServer.cpp:2124, :2212). Treated as done, it emitted `pluginChanged`
 * and every ok-only caller counted the plugin as removed or enabled. A reply without `success` (older
 * engines, fakes) stays a success.
 */
function refusedAsFailure(method: string, result: BridgeResult<void>): BridgeResult<void> {
  const data: unknown = result.data;
  if (result.ok && data !== null && typeof data === 'object' && (data as { success?: unknown }).success === false) {
    return {
      ok: false,
      error: `${method} refused: the track or plugin index was not found`,
      errorCode: PLUGIN_NOT_FOUND,
    };
  }
  return result;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

// The engine resolves plugin.load against the list scanned at connection
// time, so a plugin installed mid-session (e.g. Surge XT via the setup
// wizard) fails to load until plugin.scan runs again. A failed load
// triggers one rescan-and-retry; the debounce keeps repeated loads of a
// genuinely missing plugin from paying the scan cost on every call.
// A load the TRANSPORT gave up on (RPC_TIMEOUT) is excluded: the engine did
// not fail it and will still insert the instance when instantiation
// finishes, so re-issuing it stacks a second copy (see PLUGIN_LOAD_TIMEOUT_MS).
const LOAD_RESCAN_DEBOUNCE_MS = 30_000;

// plugin.load instantiates the plugin on the engine's message thread. Sampler
// hosts exceed the transport's 5 s default (Kontakt 8 measured ~6 s cold,
// 2026-09-04: "Message thread has not drained IPC for 5005ms"), and the 5 s
// timeout + blind retry left two Kontakt 8 instances on one track. Budget
// enough that a timeout means the engine is genuinely wedged — same as
// plugin.scan.
const PLUGIN_LOAD_TIMEOUT_MS = 60_000;

// plugin.closeAllEditors (S-046, D-031) runs on the engine's message thread.
// Closing windows is quick unless a plugin has that thread wedged (a preset
// scan can hold it 20-60 s), and the callers are lifecycle paths (window hide,
// project switch, quit) that must not wait on that. A timeout only means "gave
// up waiting": the close is idempotent, and the engine also closes editors on
// project unload.
/** S-161: `plugin.setWarm`'s L1.1 counts, or null when the engine sent none. */
function warmStatsOf(data: Record<string, unknown> | undefined): WarmStats | null {
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const warmBlocks = num(data?.warmBlocks);
  if (warmBlocks === null) return null;
  return { warmBlocks, warmPeak: num(data?.warmPeak) ?? 0, childBlocks: num(data?.childBlocks) ?? -1, childPeak: num(data?.childPeak) ?? 0 };
}

export type { PluginStateDigest, PluginStateDigests } from '../bridge-interface';

export const CLOSE_ALL_EDITORS_TIMEOUT_MS = 3000;

/**
 * Plugin hosting on core projects (core-plugin-hosting.ts): the engine core's C++-parity plugin wire (sas-engine-core
 * `crates/core/src/plugins.rs`, `ext_plugins.rs`), sent with the request's `actor` and D26 `group` (S-499: a façade
 * request's `group` joins its submits to the app's undo step). Allow-listed so nothing else is sent through here; never
 * called for a legacy-engine project (D-418).
 */
export const CORE_HOSTING_WIRE_METHODS: ReadonlySet<string> = new Set([
  'plugin.load',
  'plugin.loadBuiltIn',
  'plugin.remove',
  'plugin.move',
  'plugin.setEnabled',
  'plugin.setState',
  'plugin.getState',
  'plugin.setRawState',
  'plugin.getRawState',
  // S-639 B4: an engine built-in's parameters (the safety limiter, applyManagedFxPreset): their names, and a set
  'plugin.listParameters',
  'plugin.setParameter',
  // reads: the chain as the core names it (S-565 G1), the apply verdict (G5)
  'plugin.list',
  'plugin.getStateDigests',
  'sampler.setSingleSound',
  'sampler.setMultiZone',
  // S-572 (S-557): the panel bus (its creation, its tracks, its effects), as the core serves C++'s panelBus.* wire
  'panelBus.create',
  'panelBus.destroy',
  'panelBus.routeTrack',
  'panelBus.loadFx',
  'panelBus.removeFx',
  'panelBus.setFxEnabled',
  'panelBus.reorderFx',
  // S-573 (D-475): the bus strip (fader, M, S), its Duck and Motion, and their reads
  'panelBus.setVolume',
  'panelBus.setMute',
  'panelBus.setSolo',
  'panelBus.setSidechain',
  'panelBus.setMotion',
  'panelBus.getSidechain',
  'panelBus.getMotion',
  // S-577: a sample track's clip and a track's audio (crates/core/src/aclip.rs: the file imported into the package,
  // then one audioClip.insert, in the request's group)
  'audio.addClip',
  // S-637 (ADR 0006 amendment 2026-11-13, S-577 A1/A2): the import without the insert (a blob the app names in ONE
  // batch next: the atomic replace, the raw file of a trim) and a clip moved or trimmed in place (the offset knob)
  'audio.import',
  'audioClip.setPlacement',
  // S-578 (ADR 0006 amendment FZ1/FZ2): the freeze swap as ONE intent each way (track-freeze on a core project)
  'track.freezeSwap',
  'track.unfreezeSwap',
  // S-647 (ADR 0006 S-633 amendment CF1-CF9): another track's external effects copied onto a track as ONE batch
  'track.copyFxFrom',
  // a drawn note played once with the track's own sound: no intent, nothing written
  'track.auditionNote',
  // S-592: the Animate panel's three mechanisms on a target track (crates/core/src/builtins.rs find-or-create of the
  // Motion filter and the Ducker; facade.rs the fader's volume lane), each an intent in the request's group
  'plugin.setMotion',
  'plugin.setSidechain',
  'track.setVolumeAutomation',
  // #591 census: the core's legacy facade copies (core-scene-copy-handlers.ts scene_duplicate, core-plugin-hosting.ts
  // panel duplicateTrack), each one intent batch in the request's group; both copy chains (plugin loads)
  'scene.duplicate',
  'track.copyToScene',
]);

/** A sampler sound imports its files into the package (ADR 0006 D10) within one request: the load's long bound. */
const CORE_HOSTING_LONG: ReadonlySet<string> = new Set(['scene.duplicate', 'track.copyToScene', 'track.freezeSwap', 'track.unfreezeSwap', 'plugin.load', 'panelBus.loadFx', 'sampler.setSingleSound', 'sampler.setMultiZone', 'plugin.setState', 'plugin.setRawState', 'audio.addClip', 'audio.import']);
const CORE_HOSTING_TIMEOUT_MS = 15_000;

/**
 * Plugin methods (plugin.* RPCs: operations, raw-state, editor-window) for
 * EngineClient, extracted as a mixin from engine-client.ts (god-file split
 * W8). Self-contained; reaches the transport via the protected callMethod.
 */
export function PluginMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {
  private lastLoadRescanAt = 0;
  /** S-560: the core's background load-failure rescan, while it runs (one at a time). */
  private coreLoadRescan: Promise<void> | null = null;
  private closeAllEditorsUnsupportedLogged = false;

  async scanPlugins(options?: { rescan?: boolean; clearBlacklist?: boolean; timeoutMs?: number }): Promise<BridgeResult<PluginDescriptor[]>> {
    // Plugin scanning can take 20+ seconds when the engine walks the plugin
    // directories (first scan of an engine session, or rescan=true), so use a
    // long timeout. Default rescan=false serves the engine's persisted known
    // list instantly after the session's first walk (Stage 0 fast path);
    // pass { rescan: true } when a plugin may have been installed mid-session.
    // { clearBlacklist: true } additionally drops the engine's dead-man's-pedal
    // blacklist so a plugin that crashed a previous probe is re-tried (the
    // user-initiated "rescan plugins" action); it implies a walk engine-side.
    // S-700 (dev-only, never packaged): SAS_TRIAL_NO_CORE_PLUGIN_SCAN: the ONE plugin.scan sender sends nothing to the
    // engine core and answers an empty list (the scan cache, the rack tools, any caller)
    if (suppressCorePluginScan(options?.rescan || options?.clearBlacklist ? 'scanPlugins rescan' : 'scanPlugins')) return { ok: true, data: [] };
    const params: Record<string, unknown> = {};
    if (options?.rescan) params.rescan = true;
    if (options?.clearBlacklist) params.clearBlacklist = true;
    // T3: the engine core's first scan probes every plugin out of process and passes a longer bound.
    return this.callMethodWithTimeout<PluginDescriptor[]>('plugin.scan', params, options?.timeoutMs ?? 60000);
  }

  /**
   * S-555: core-only `plugin.cancelScan` → `{cancelled}`: the running walk stops before its next probe (a probe in
   * flight is never interrupted) and its waiting `plugin.scan` requests answer the list as it stands. The legacy
   * engine does not serve it (METHOD_NOT_FOUND).
   */
  async cancelPluginScan(): Promise<BridgeResult<{ cancelled: boolean }>> {
    return this.callMethod<{ cancelled: boolean }>('plugin.cancelScan', {});
  }

  /**
   * Files on the engine's dead-man's-pedal blacklist (plugins that crashed a
   * scan probe; persisted in the engine's Settings.xml). Read-only — lets the
   * app distinguish "not installed" from "blacklisted after a crash", which
   * have different user remedies (install vs rescan-with-clear).
   */
  async getPluginBlacklist(): Promise<BridgeResult<string[]>> {
    return this.callMethod<string[]>('plugin.getBlacklist', {});
  }

  /**
   * Plugins present on this machine but EXCLUDED from scan results because
   * their binaries cannot run in this process (wrong CPU architecture —
   * engine-side PluginArchCompat). Read-only diagnostics; the engine
   * rebuilds the list on every scan. Older engine binaries without the
   * method surface as a non-ok result — treat that as "unknown", not [].
   */
  async getUnsupportedPlugins(): Promise<BridgeResult<UnsupportedPluginDescriptor[]>> {
    return this.callMethod<UnsupportedPluginDescriptor[]>('plugin.getUnsupported', {});
  }

  async loadPlugin(
    trackId: string,
    pluginId: string,
    index?: number
  ): Promise<BridgeResult<number>> {
    const params: Record<string, unknown> = { trackId, pluginId };
    if (index !== undefined) {
      params.index = index;
    }
    const result = await this.callMethod<number>('plugin.load', params, 0, PLUGIN_LOAD_TIMEOUT_MS);
    if (!result.ok && result.errorCode === RPC_TIMEOUT) {
      // The engine never reported a failure — it is (probably) still
      // instantiating and will insert the plugin when it finishes. Re-issuing
      // the load here is exactly how a track ended up with two Kontakt 8
      // instances (2026-09-04). Surface the timeout; never retry it.
      console.warn(
        `[EngineClient] plugin.load timed out for "${pluginId}" after ${PLUGIN_LOAD_TIMEOUT_MS}ms — NOT retrying (the engine may still complete the load)`
      );
      return result;
    }
    if (!result.ok) {
      // S-700 (dev-only, never packaged): SAS_TRIAL_NO_CORE_PLUGIN_SCAN: no background rescan after a failed load
      if (suppressCorePluginScan(`load-failure rescan after plugin.load "${pluginId}"`)) return result;
      // S-560: never hold a user's load for the core's walk. The rescan runs in the background with the long bound;
      // the failed load answers now. Nothing re-issues this load later: the caller has its failure, and a load that
      // landed after it (or beside the user's own retry) would be an instance nobody asked for.
      if (!this.coreLoadRescan && Date.now() - this.lastLoadRescanAt >= LOAD_RESCAN_DEBOUNCE_MS) {
        this.lastLoadRescanAt = Date.now();
        console.log(`[EngineClient] plugin.load failed for "${pluginId}" on the engine core: rescanning the plugin list in the background`);
        this.coreLoadRescan = this.scanPlugins({ rescan: true, timeoutMs: CORE_FIRST_SCAN_TIMEOUT_MS })
          .then((r) => {
            if (!r.ok) console.warn(`[EngineClient] background plugin rescan failed: ${r.error ?? r.errorCode ?? 'unknown'}`);
          })
          .catch((err: unknown) => {
            console.warn(`[EngineClient] background plugin rescan failed: ${err instanceof Error ? err.message : String(err)}`);
          })
          .finally(() => {
            this.coreLoadRescan = null;
          });
      }
      if (this.coreLoadRescan) return { ...result, error: `${result.error ?? 'plugin.load failed'} (${CORE_LOAD_RESCAN_HINT})` };
      return result;
    }
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'pluginChanged', value: true });
      // S-037: a plugin landing on a FROZEN track is disabled (installed guard; no-op when unset).
      if (typeof result.data === 'number') await runPluginLoadGuard(this, trackId, result.data);
    }
    return result;
  }

  /**
   * Load an engine built-in plugin onto a track by xmlTypeName.
   * Supports: "reverb", "delay", "equaliser", "compressor", "chorus", "phaser"
   * @param trackId - Track to add plugin to
   * @param builtInName - Plugin xmlTypeName (e.g., "reverb", "delay")
   * @param index - Optional position in FX chain (-1 = before VolumeAndPan)
   * @returns FX chain index of loaded plugin
   */
  async loadBuiltInPlugin(
    trackId: string,
    builtInName: string,
    index?: number
  ): Promise<BridgeResult<{ success: boolean; trackId: string; builtInName: string; index: number }>> {
    const params: Record<string, unknown> = { trackId, builtInName };
    if (index !== undefined) {
      params.index = index;
    }
    const result = await this.callMethod<{ success: boolean; trackId: string; builtInName: string; index: number }>(
      'plugin.loadBuiltIn',
      params
    );
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'pluginChanged', value: true });
      // S-037: the engine inserts ENABLED and is freeze-unaware; a frozen track's chain stays off.
      if (result.data && typeof result.data.index === 'number') {
        await runPluginLoadGuard(this, trackId, result.data.index);
      }
    }
    return result;
  }

  /**
   * Configure a built-in SamplerPlugin (loaded via `loadBuiltInPlugin`
   * with builtInName="sampler") with a single one-shot sound that
   * triggers on any MIDI note. Used by the drum-generator plugin via
   * `host.setTrackDrumKit`.
   *
   * `openEnded` (default true) = note-off ignored, the sample rings to its
   * natural end. false = note-off stops the voice — set for open-hat tracks
   * so the interplay-computed MIDI duration audibly chokes the ring.
   */
  async setSamplerSingleSound(
    trackId: string,
    pluginIndex: number,
    samplePath: string,
    openEnded: boolean = true
  ): Promise<BridgeResult<{ success: boolean; trackId: string; pluginIndex: number; samplePath: string }>> {
    const result = await this.callMethod<{ success: boolean; trackId: string; pluginIndex: number; samplePath: string }>(
      'sampler.setSingleSound',
      { trackId, pluginIndex, samplePath, openEnded }
    );
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'samplerSoundChanged', value: samplePath });
    }
    return result;
  }

  /**
   * Configure a built-in SamplerPlugin with N disjoint key-mapped zones
   * for a pitched, polyphonic instrument. Used by the instrument-generator
   * plugin via `host.setTrackInstrument` from a manifest.json.
   *
   * Zones must be disjoint and ordered low->high; the engine will reject
   * overlapping ranges because the engine would otherwise double-trigger
   * every matching sound on each note-on.
   *
   * Loop points are NOT supported in v1; for sustaining instruments set
   * openEnded=true on each zone and pre-trim the source WAV to the
   * loopable steady-state region.
   */
  async setSamplerMultiZone(
    trackId: string,
    pluginIndex: number,
    zones: ReadonlyArray<{
      samplePath: string;
      rootKey: number;
      minKey: number;
      maxKey: number;
      openEnded: boolean;
    }>
  ): Promise<BridgeResult<{ success: boolean; trackId: string; pluginIndex: number; zoneCount: number }>> {
    const result = await this.callMethod<{
      success: boolean; trackId: string; pluginIndex: number; zoneCount: number;
    }>(
      'sampler.setMultiZone',
      { trackId, pluginIndex, zones }
    );
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'samplerInstrumentChanged', value: zones.length });
    }
    return result;
  }

  async removePlugin(trackId: string, pluginIndex: number): Promise<BridgeResult<void>> {
    const result = refusedAsFailure('plugin.remove', await this.callMethod<void>('plugin.remove', { trackId, pluginIndex }));
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'pluginChanged', value: true });
    }
    return result;
  }

  async movePlugin(trackId: string, fromIndex: number, toIndex: number): Promise<BridgeResult<void>> {
    const result = await this.callMethod<void>('plugin.move', { trackId, fromIndex, toIndex });
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'pluginChanged', value: true });
    }
    return result;
  }

  /**
   * List a track's plugin chain. `opts.timeoutMs` overrides the transport's
   * default budget (S-037: the one retry of a read that timed out while a
   * project.save held the engine).
   */
  async getPluginList(trackId: string, opts?: { timeoutMs?: number }): Promise<BridgeResult<PluginInfo[]>> {
    if (opts?.timeoutMs !== undefined) {
      return this.callMethod<PluginInfo[]>('plugin.list', { trackId }, 0, opts.timeoutMs);
    }
    return this.callMethod<PluginInfo[]>('plugin.list', { trackId });
  }

  async getPluginState(trackId: string, pluginIndex: number): Promise<BridgeResult<string>> {
    return this.callMethod<string>('plugin.getState', { trackId, pluginIndex });
  }

  async setPluginState(
    trackId: string,
    pluginIndex: number,
    state: string
  ): Promise<BridgeResult<void>> {
    // Surge XT preset states can be ~5MB; deserializing the XML ValueTree
    // under load (playing audio, health checks) easily exceeds the default
    // 5s timeout.  Use 30s to match the payload size.
    const result = await this.callMethodWithTimeout<void>('plugin.setState', { trackId, pluginIndex, state }, 30000);
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'presetChanged', value: true });
    }
    return result;
  }

  async setPluginEnabled(
    trackId: string,
    pluginIndex: number,
    enabled: boolean
  ): Promise<BridgeResult<void>> {
    const result = refusedAsFailure(
      'plugin.setEnabled',
      await this.callMethod<void>('plugin.setEnabled', { trackId, pluginIndex, enabled })
    );
    if (result.ok) {
      this.emitEvent('trackStateChanged', { trackId, property: 'pluginChanged', value: true });
    }
    return result;
  }

  /**
   * List all automatable parameters of a plugin
   * @param trackId - Track containing the plugin
   * @param pluginIndex - Position in FX chain
   * @returns Array of parameter info
   */
  async listPluginParameters(
    trackId: string,
    pluginIndex: number
  ): Promise<BridgeResult<PluginParameterInfo[]>> {
    return this.callMethod<PluginParameterInfo[]>('plugin.listParameters', { trackId, pluginIndex });
  }

  /**
   * Set a single parameter value on a plugin
   * @param trackId - Track containing the plugin
   * @param pluginIndex - Position in FX chain
   * @param paramIndex - Index of the parameter
   * @param value - New value for the parameter
   * @param group - The Undo step the value is part of
   */
  async setPluginParameter(
    trackId: string,
    pluginIndex: number,
    paramIndex: number,
    value: number,
    group?: string
  ): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('plugin.setParameter', {
      trackId,
      pluginIndex,
      paramIndex,
      value,
      ...(group !== undefined ? { group } : {}),
    });
  }

  /**
   * Replace a plugin parameter's automation curve — the transition-fade
   * mechanism (track.setVolumeAutomation) generalized to any automatable
   * parameter. Empty points clears the curve (static value back in charge).
   * Curves persist in the .sas edit and render in bounces; times are seconds
   * from edit start, so callers convert bars→seconds at the scene BPM/meter
   * and re-push when BPM changes (the fade-builder discipline).
   */
  async setPluginParameterAutomation(
    trackId: string,
    pluginIndex: number,
    paramIndex: number,
    points: PluginParamAutomationPoint[]
  ): Promise<BridgeResult<{ pointCount: number }>> {
    return this.callMethod<{ pointCount: number }>('plugin.setParameterAutomation', {
      trackId,
      pluginIndex,
      paramIndex,
      points,
    });
  }

  /**
   * Find-or-create the Motion Filter on a TRACK and write its full config
   * (quarter-note units, scene-relative — the panel-bus twin is
   * setPanelBusMotion). The animate surface's cyclic/sweep mechanism.
   */
  async setTrackMotion(
    trackId: string,
    config: PanelBusMotionConfig
  ): Promise<BridgeResult<void>> {
    return this.callMethod<void>('plugin.setMotion', {
      trackId,
      amount: config.amount,
      target: config.target ?? 'filter',
      mode: config.mode,
      filter: config.filter,
      shape: config.shape,
      rateQn: config.rateQn,
      patternQn: config.patternQn ?? [],
      phase01: config.phase01 ?? 0,
      baseHz: config.baseHz ?? 16000,
      depthOct: config.depthOct ?? 4,
      resonance01: config.resonance01 ?? 0.35,
      sweepFromHz: config.sweepFromHz ?? 200,
      sweepToHz: config.sweepToHz ?? 16000,
      sweepCurve: config.sweepCurve ?? 'lin',
      barQn: config.barQn ?? 4,
      loopLengthQn: config.loopLengthQn ?? 0,
    });
  }

  /**
   * Find-or-create the Sidechain Ducker on a TRACK and write its full config
   * (onsets in quarter-notes, scene-relative — the panel-bus twin is
   * setPanelBusSidechain). The animate surface's duck mechanism; onsets are
   * derived app-side (MIDI/ghost grids/analysis) and never persisted.
   */
  async setTrackSidechain(
    trackId: string,
    config: PanelBusSidechainConfig
  ): Promise<BridgeResult<{ onsetCount: number }>> {
    return this.callMethod<{ onsetCount: number }>('plugin.setSidechain', {
      trackId,
      amount: config.amount,
      presetId: config.presetId,
      onsetsQn: config.onsetsQn,
      onsetVels: config.onsetVels ?? [],
      duckLengthQn: config.duckLengthQn ?? 0,
      loopLengthQn: config.loopLengthQn ?? 0,
    });
  }

  /**
   * Get a single parameter value from a plugin
   * @param trackId - Track containing the plugin
   * @param pluginIndex - Position in FX chain
   * @param paramIndex - Index of the parameter
   */
  async getPluginParameter(
    trackId: string,
    pluginIndex: number,
    paramIndex: number
  ): Promise<BridgeResult<PluginParameterInfo>> {
    return this.callMethod<PluginParameterInfo>('plugin.getParameter', {
      trackId,
      pluginIndex,
      paramIndex,
    });
  }

  // ============================================
  // Plugin Raw State (bypasses the engine's wrapper — captures native editor changes)
  // ============================================

  /**
   * Plugin hosting on core projects: one allow-listed method of the core's plugin wire, its params as built by
   * core-plugin-hosting.ts (with `actor` and `group`). The `0` is callMethod's retry counter's start: a request that
   * never left this process is re-sent after a reconnect, one whose fate is unknown after a drop is not (callMethod's
   * rule), and an `RPC_TIMEOUT` means "maybe applied". The reply is returned unchecked; the caller shape-checks it.
   */
  async coreHostingCall(method: string, params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    if (!CORE_HOSTING_WIRE_METHODS.has(method)) {
      return { ok: false, errorCode: 'INVALID_PARAMS', error: `${method} is not a core plugin-hosting method` };
    }
    return this.callMethod<unknown>(method, params, 0, CORE_HOSTING_LONG.has(method) ? PLUGIN_LOAD_TIMEOUT_MS : CORE_HOSTING_TIMEOUT_MS);
  }

  /** S-109: `host` = the engine's Dry/Wet around an external plugin (null for built-ins; absent on an older engine). */
  async getRawPluginState(
    trackId: string,
    pluginIndex: number
  ): Promise<BridgeResult<{ state: string; host?: { dry: number; wet: number } | null }>> {
    return this.callMethod<{ state: string; host?: { dry: number; wet: number } | null }>('plugin.getRawState', {
      trackId,
      pluginIndex,
    });
  }

  /**
   * S-090: digests of every plugin's CURRENT state on these tracks — change
   * detection without fetching the states (a Kontakt state is megabytes; a
   * sandboxed plugin is hashed in its child, so only hex crosses the wire).
   */
  async getPluginStateDigests(trackIds: string[]): Promise<BridgeResult<PluginStateDigests>> {
    return this.callMethod<PluginStateDigests>('plugin.getStateDigests', { trackIds });
  }

  /** S-109/S-110: `host` also sets its Dry/Wet (absent: untouched; either key may be omitted). `state` may be null to set only `host`. */
  async setRawPluginState(
    trackId: string,
    pluginIndex: number,
    state: string | null,
    host?: { dry?: number; wet?: number } | null
  ): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('plugin.setRawState', {
      trackId,
      pluginIndex,
      ...(state !== null ? { state } : {}),
      ...(host ? { host } : {}),
    });
  }

  // ============================================
  // Plugin Editor Window Operations
  // ============================================

  async hasPluginEditor(
    trackId: string,
    pluginIndex: number
  ): Promise<BridgeResult<{ hasEditor: boolean }>> {
    return this.callMethod<{ hasEditor: boolean }>('plugin.hasEditor', {
      trackId,
      pluginIndex,
    });
  }

  async showPluginEditor(
    trackId: string,
    pluginIndex: number,
    guardEditorReset = false
  ): Promise<BridgeResult<{ success: boolean }>> {
    const result = await this.callMethod<{ success: boolean }>('plugin.showEditor', {
      trackId,
      pluginIndex,
      guardEditorReset,
    });
    // S-238: the engine announces editor CLOSES only; every app-side open passes here, so announce
    // it locally — the arrangement's bus FX handoff keeps a shown bus FX on its digest check.
    if (result.ok) this.emitEvent('pluginEditorShown', { trackId, pluginIndex });
    return result;
  }

  async hidePluginEditor(
    trackId: string,
    pluginIndex: number
  ): Promise<BridgeResult<{ success: boolean }>> {
    return this.callMethod<{ success: boolean }>('plugin.hideEditor', {
      trackId,
      pluginIndex,
    });
  }

  /**
   * S-151 (engine L1.1): warm (or un-warm) a DISABLED plugin — it runs on the block + MIDI (an
   * instrument plays and preloads) while its output is replaced by the latency-delayed input, so a
   * frozen track's stem stays bit-exact. Transient, never saved. Never throws: 'not-warm' carries
   * the engine's reason ('in-process' | 'dormant' | 'not external'); an engine that predates it is
   * 'unsupported' (METHOD_NOT_FOUND).
   */
  async setPluginWarm(trackId: string, pluginIndex: number, warm: boolean): Promise<SetWarmOutcome> {
    const result = await this.callMethod<Record<string, unknown>>('plugin.setWarm', { trackId, pluginIndex, warm });
    if (result.ok) {
      // S-161: the L1.1 counts since the previous call (absent on an engine that doesn't send them).
      const stats = warmStatsOf(result.data);
      if (!warm) return { status: 'cleared', ...(stats ? { stats } : {}) };
      if (result.data?.warm === true) return { status: 'warm', ...(stats ? { stats } : {}) };
      return { status: 'not-warm', reason: typeof result.data?.reason === 'string' ? result.data.reason : 'unknown' };
    }
    if (result.errorCode === METHOD_NOT_FOUND) return { status: 'unsupported' };
    return { status: 'failed', error: result.error ?? 'unknown engine error', ...(result.errorCode ? { errorCode: result.errorCode } : {}) };
  }

  /**
   * Close EVERY open native editor window: track, bus and folder plugins
   * in-process, sandboxed plugins, and the master monitor chain
   * (`plugin.closeAllEditors`, S-046, D-031). Idempotent.
   *
   * Never throws. An engine binary that predates the RPC answers JSON-RPC
   * -32601, which callMethod tags METHOD_NOT_FOUND; that is reported as
   * 'unsupported' (a no-op, logged once per engine client), never read from
   * the message text.
   */
  async closeAllPluginEditors(
    timeoutMs: number = CLOSE_ALL_EDITORS_TIMEOUT_MS
  ): Promise<CloseAllEditorsOutcome> {
    const result = await this.callMethod<{ closed?: unknown }>('plugin.closeAllEditors', {}, 0, timeoutMs);
    if (result.ok) {
      const closed = result.data?.closed;
      return { status: 'closed', closed: typeof closed === 'number' ? closed : 0 };
    }
    if (result.errorCode === METHOD_NOT_FOUND) {
      if (!this.closeAllEditorsUnsupportedLogged) {
        this.closeAllEditorsUnsupportedLogged = true;
        console.log(
          '[EngineClient] plugin.closeAllEditors is not served by this engine binary (METHOD_NOT_FOUND); ' +
            'plugin editor windows are left open until an engine with S-046 is staged'
        );
      }
      return { status: 'unsupported' };
    }
    if (result.errorCode === RPC_TIMEOUT) {
      return { status: 'timeout' };
    }
    return {
      status: 'failed',
      error: result.error ?? 'unknown engine error',
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
    };
  }

  /**
   * S-533 (sas-engine-core ADR 0005 amendment S-533, core-only): the plugin host's state, `{state, reason, pid,
   * attempts, restartHelps}`. An engine without it (the C++ engine) answers METHOD_NOT_FOUND.
   */
  async pluginGetHostState(): Promise<BridgeResult<CorePluginHostState>> {
    return this.callMethod<CorePluginHostState>('plugin.getHostState', {});
  }

  /**
   * S-533: respawn the plugin host (also from its exhausted state; it clears the quarantines). The core refuses a
   * running host (`PLUGIN_HOST_RUNNING`) unless `force`; `NO_PLUGIN_HOST` when none runs.
   */
  async pluginRestartHost(force: boolean): Promise<BridgeResult<{ ok: boolean; state: CorePluginHostState }>> {
    return this.callMethod<{ ok: boolean; state: CorePluginHostState }>('plugin.restartHost', force ? { force: true } : {});
  }
  };
}
