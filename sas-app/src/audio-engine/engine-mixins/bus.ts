import type {
  BridgeResult,
  PanelBusInfo,
  PanelBusLevels,
  PanelBusMotionConfig,
  PanelBusMotionInfo,
  PanelBusSidechainConfig,
  PanelBusSidechainInfo,
  PluginInfo,
} from '../bridge-interface';
import type { EngineClientCore } from '../engine-client-core';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type GConstructor<T = object> = new (...args: any[]) => T;

/**
 * Panel-bus methods (panelBus.* RPCs) for EngineClient — the per-panel
 * submix bus surface (docs/panel-bus.md §8). Thin pass-throughs: the engine
 * owns all validation (marker resolution, instrument rejection, V&P-last,
 * volume clamping) and broadcasts a `panelBusChanged` event after mutations.
 *
 * Buses are addressed by the stable `panelBusId` marker, never by engine
 * folder id (exception: restampPanelBus, driven by the scene-duplicate flow).
 * NOTE: the generic plugin.* methods (PluginMethods mixin) also accept a
 * bus's engine folder id as `trackId` — that path carries raw-VST3 state
 * replay (`setRawPluginState`) for bus FX.
 */
export function PanelBusMethods<TBase extends GConstructor<EngineClientCore>>(Base: TBase) {
  return class extends Base {
    async createPanelBus(
      sceneId: string,
      generatorType: string,
      panelBusId: string
    ): Promise<BridgeResult<{ panelBusId: string; engineFolderId: string }>> {
      return this.callMethod<{ panelBusId: string; engineFolderId: string }>('panelBus.create', {
        sceneId,
        generatorType,
        panelBusId,
      });
    }

    async destroyPanelBus(panelBusId: string): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.destroy', { panelBusId });
    }

    async listPanelBuses(sceneId: string): Promise<BridgeResult<PanelBusInfo[]>> {
      return this.callMethod<PanelBusInfo[]>('panelBus.list', { sceneId });
    }

    async routePanelBusTrack(panelBusId: string, trackId: string): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.routeTrack', { panelBusId, trackId });
    }

    async unroutePanelBusTrack(panelBusId: string, trackId: string): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.unrouteTrack', { panelBusId, trackId });
    }

    async restampPanelBus(engineFolderId: string, panelBusId: string): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.restamp', { engineFolderId, panelBusId });
    }

    async loadPanelBusFx(
      panelBusId: string,
      pluginId: string,
      index?: number
    ): Promise<BridgeResult<{ index: number }>> {
      const params: Record<string, unknown> = { panelBusId, pluginId };
      if (index !== undefined) {
        params.index = index;
      }
      return this.callMethod<{ index: number }>('panelBus.loadFx', params);
    }

    async removePanelBusFx(panelBusId: string, pluginIndex: number): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.removeFx', { panelBusId, pluginIndex });
    }

    async reorderPanelBusFx(
      panelBusId: string,
      fromIndex: number,
      toIndex: number
    ): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.reorderFx', { panelBusId, fromIndex, toIndex });
    }

    async setPanelBusFxEnabled(
      panelBusId: string,
      pluginIndex: number,
      enabled: boolean
    ): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.setFxEnabled', { panelBusId, pluginIndex, enabled });
    }

    async listPanelBusFx(panelBusId: string): Promise<BridgeResult<PluginInfo[]>> {
      return this.callMethod<PluginInfo[]>('panelBus.listFx', { panelBusId });
    }

    async showPanelBusFxEditor(
      panelBusId: string,
      pluginIndex: number
    ): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.showFxEditor', { panelBusId, pluginIndex });
    }

    async setPanelBusVolume(panelBusId: string, volumeDb: number): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.setVolume', { panelBusId, volumeDb });
    }

    async setPanelBusMute(panelBusId: string, muted: boolean): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.setMute', { panelBusId, muted });
    }

    async setPanelBusSolo(panelBusId: string, solo: boolean): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.setSolo', { panelBusId, solo });
    }

    async getPanelBusLevels(panelBusId: string): Promise<BridgeResult<PanelBusLevels>> {
      return this.callMethod<PanelBusLevels>('panelBus.getLevels', { panelBusId });
    }

    /**
     * Enable/disable the engine's batched `panelBusLevels` event stream
     * (~15 Hz, change-suppressed — one event for ALL buses). Managed by
     * panel-bus-level-stream.ts, which refcounts subscribed panel meters
     * and gates on main-window visibility.
     */
    async setPanelBusLevelStreaming(
      enabled: boolean,
      intervalMs?: number
    ): Promise<BridgeResult<{ enabled: boolean; intervalMs: number }>> {
      return this.callMethod<{ enabled: boolean; intervalMs: number }>(
        'panelBus.setLevelStreaming',
        intervalMs !== undefined ? { enabled, intervalMs } : { enabled }
      );
    }

    /** Find-or-create the bus's Sidechain Ducker and write its full config. */
    async setPanelBusSidechain(
      panelBusId: string,
      config: PanelBusSidechainConfig
    ): Promise<BridgeResult<{ onsetCount: number }>> {
      return this.callMethod<{ onsetCount: number }>('panelBus.setSidechain', {
        panelBusId,
        amount: config.amount,
        presetId: config.presetId,
        onsetsQn: config.onsetsQn,
        onsetVels: config.onsetVels ?? [],
        duckLengthQn: config.duckLengthQn ?? 0,
        loopLengthQn: config.loopLengthQn ?? 0,
      });
    }

    async getPanelBusSidechain(panelBusId: string): Promise<BridgeResult<PanelBusSidechainInfo>> {
      return this.callMethod<PanelBusSidechainInfo>('panelBus.getSidechain', { panelBusId });
    }

    /** Find-or-create the bus's Motion Filter and write its full config. */
    async setPanelBusMotion(
      panelBusId: string,
      config: PanelBusMotionConfig
    ): Promise<BridgeResult<void>> {
      return this.callMethod<void>('panelBus.setMotion', {
        panelBusId,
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

    async getPanelBusMotion(panelBusId: string): Promise<BridgeResult<PanelBusMotionInfo>> {
      return this.callMethod<PanelBusMotionInfo>('panelBus.getMotion', { panelBusId });
    }
  };
}
