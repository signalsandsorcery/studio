import type { BridgeResult } from '../bridge-interface';
import type { EngineClientCore } from '../engine-client-core';
import type {
  MasterMonitorFxEntry,
  MasterMonitorLevels,
} from '../../shared/types/master-monitor.types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

// A monitor plugin instantiates (and restores its state) on the engine's
// message thread. VSX took ~31 s at boot on 2026-09-27 (the sandbox bridge
// gave up at 15 s, then the in-process fallback), and on the transport's 5 s
// default the app abandoned a load the engine went on to finish, skipping the
// saved-state restore (S-043). Same lesson and budget as plugin.load
// (PLUGIN_LOAD_TIMEOUT_MS): a timeout should mean the engine is wedged. A
// timed-out load is never re-issued: the engine may still insert it.
export const MASTER_MONITOR_LOAD_TIMEOUT_MS = 60_000;

/** Reply shape of `masterMonitor.getStatus`. */
export interface MasterMonitorStatus {
  /**
   * False when the engine was started without `SAS_MASTER_MONITOR=1`, or when
   * no platform audio device type could be wrapped. The UI greys the strip out
   * rather than surfacing an error the user cannot act on.
   */
  available: boolean;
  fxCount: number;
  /** Added latency of the enabled slots — already folded into the device's reported latency. */
  latencySamples: number;
}

/**
 * Master-monitor methods (`masterMonitor.*` RPCs) — the global, MONITOR-ONLY
 * output FX chain that hosts room correction and headphone virtualization
 * (SoundID Reference, Realphones, VSX, NX …).
 *
 * The chain lives inside an audio-device wrapper in the engine, i.e.
 * downstream of the audio-device sum. Every export path in the app — track
 * freeze, per-layer stems, arrangement export, Export-to-Ableton — is an
 * OFFLINE render that writes to a file without opening the device, so the
 * chain is topologically incapable of being printed. Do not add a "bake this
 * one in" option; that footgun is exactly what this design removes.
 *
 * Thin pass-throughs, matching `bus.ts`: the engine owns all validation
 * (descriptor resolution, instrument rejection, index bounds) and broadcasts
 * `masterMonitorChanged` after mutations.
 */
export function MasterMonitorMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {
    /** Cheap availability probe — call once at boot before rendering the strip. */
    async getMasterMonitorStatus(): Promise<BridgeResult<MasterMonitorStatus>> {
      return this.callMethod<MasterMonitorStatus>('masterMonitor.getStatus');
    }

    async listMasterMonitorFx(): Promise<
      BridgeResult<{ available: boolean; fx: MasterMonitorFxEntry[] }>
    > {
      return this.callMethod<{ available: boolean; fx: MasterMonitorFxEntry[] }>(
        'masterMonitor.listFx'
      );
    }

    /**
     * Pre-chain stereo peak. Coalesced like the other meter reads so a busy
     * engine yields a STALE meter rather than a backed-up queue — playback
     * always wins over the GUI.
     */
    async getMasterMonitorLevels(): Promise<BridgeResult<MasterMonitorLevels>> {
      return this.callCoalescedRead<MasterMonitorLevels>('masterMonitor.getLevels');
    }

    /** `index` omitted appends to the end of the chain. */
    async loadMasterMonitorFx(
      pluginId: string,
      index?: number
    ): Promise<BridgeResult<{ index: number }>> {
      const params: Record<string, unknown> = { pluginId };
      if (index !== undefined) {
        params.index = index;
      }
      return this.callMethod<{ index: number }>(
        'masterMonitor.loadFx',
        params,
        0,
        MASTER_MONITOR_LOAD_TIMEOUT_MS
      );
    }

    async removeMasterMonitorFx(index: number): Promise<BridgeResult<{ success: boolean }>> {
      return this.callMethod<{ success: boolean }>('masterMonitor.removeFx', { index });
    }

    async moveMasterMonitorFx(
      fromIndex: number,
      toIndex: number
    ): Promise<BridgeResult<{ success: boolean }>> {
      return this.callMethod<{ success: boolean }>('masterMonitor.moveFx', { fromIndex, toIndex });
    }

    async setMasterMonitorFxEnabled(
      index: number,
      enabled: boolean
    ): Promise<BridgeResult<{ success: boolean }>> {
      return this.callMethod<{ success: boolean }>('masterMonitor.setFxEnabled', {
        index,
        enabled,
      });
    }

    /** Plugin's own serialized state (base64) — this is how a SoundID profile survives a restart. */
    async getMasterMonitorFxState(index: number): Promise<BridgeResult<{ state: string }>> {
      return this.callMethod<{ state: string }>('masterMonitor.getFxState', { index });
    }

    async setMasterMonitorFxState(
      index: number,
      state: string
    ): Promise<BridgeResult<{ success: boolean }>> {
      return this.callMethod<{ success: boolean }>(
        'masterMonitor.setFxState',
        { index, state },
        0,
        MASTER_MONITOR_LOAD_TIMEOUT_MS
      );
    }

    async showMasterMonitorFxEditor(index: number): Promise<BridgeResult<{ success: boolean }>> {
      return this.callMethod<{ success: boolean }>('masterMonitor.showFxEditor', { index });
    }

    async clearMasterMonitorFx(): Promise<BridgeResult<{ success: boolean }>> {
      return this.callMethod<{ success: boolean }>('masterMonitor.clear');
    }

    /**
     * Which 0-indexed output channels carry monitoring. Scoping this is what
     * keeps room correction OFF a PA / BlackHole stream feed on another pair —
     * re-assert it whenever the audio-routing config changes.
     */
    async setMasterMonitorChannels(
      left: number,
      right: number
    ): Promise<BridgeResult<{ success: boolean }>> {
      return this.callMethod<{ success: boolean }>('masterMonitor.setMonitorChannels', {
        left,
        right,
      });
    }
  };
}
