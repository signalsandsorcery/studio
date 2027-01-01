/**
 * Master Monitor IPC handlers — the global, monitor-only output FX chain.
 *
 * Follows the `audio-routing.ts` shape: every handler catches and returns an
 * `{ error }` field rather than throwing, so a renderer meter poll can never
 * take down the strip.
 *
 * Persistence is written after EVERY mutation (`captureChainToStore`), which
 * also snapshots each plugin's own state — that is how a SoundID calibration
 * profile picked in the plugin's own editor survives a restart. Each mutation
 * names itself (`{ mutation }`) so the capture can keep a slot's saved state
 * through index shifts when the restore could not apply it (S-043).
 *
 * getStatus / listFx: a FAILED probe (engine unreachable, RPC timeout) still
 * replies `available: false` for shape compatibility, but carries
 * `retryable: true`. Only the engine's own answer (no flag) says the chain is
 * absent; the strip must re-probe on a retryable reply, never latch hidden.
 */

import { assertCoreOperationCurrent } from '../services/core-operation-guard';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';

import { pluginScanCache } from '../services/plugin-scan-cache';
import {
  applyPersistedChain,
  captureChainToStore,
  syncMonitorChannels,
} from '../services/master-monitor-service';
import { getEngineForTransport } from './engine-access';
import {
  MASTER_MONITOR_LEVEL_FLOOR_DB,
  type MasterMonitorFxEntry,
} from '../../shared/types/master-monitor.types';
import { monitorSession, inMonitorSession, monitorCall, MONITOR_FX_UNAVAILABLE, type MonitorSession } from '../services/master-monitor-session';
import { userIntentHandler } from '../services/user-intent';

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Bind the engine before the first await; captures inherit this scope instead of admitting another engine. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as Electron types a listener's arguments
function monitorMutation<A extends any[], R>(handler: (session: MonitorSession, event: IpcMainInvokeEvent, ...args: A) => Promise<R> | R): (event: IpcMainInvokeEvent, ...args: A) => Promise<R | { success: false; error: string }> {
  return async (event, ...args) => {
    const session = monitorSession();
    if (!session || !session.supportsFx) return { success: false, error: MONITOR_FX_UNAVAILABLE };
    try { return await inMonitorSession(session, async () => handler(session, event, ...args)); }
    catch (error) { return { success: false, error: errorText(error) }; }
  };
}

export function registerMasterMonitorHandlers(): void {
  ipcMain.handle('masterMonitor:getStatus', async () => {
    try {
      const engine = await getEngineForTransport();
      assertCoreOperationCurrent();
      const result = await engine.getMasterMonitorStatus();
      assertCoreOperationCurrent();
      if (!result.ok || !result.data) {
        return {
          available: false,
          fxCount: 0,
          latencySamples: 0,
          error: result.error,
          retryable: true,
        };
      }
      return result.data;
    } catch (error) {
      // Engine not up yet is the common case at boot. Not a verdict on the
      // chain: the strip re-probes (retryable) instead of hiding for good.
      return {
        available: false,
        fxCount: 0,
        latencySamples: 0,
        error: errorText(error),
        retryable: true,
      };
    }
  });

  ipcMain.handle('masterMonitor:listFx', async () => {
    try {
      const engine = await getEngineForTransport();
      assertCoreOperationCurrent();
      const result = await engine.listMasterMonitorFx();
      assertCoreOperationCurrent();
      if (!result.ok || !result.data) {
        return {
          available: false,
          fx: [] as MasterMonitorFxEntry[],
          error: result.error,
          retryable: true,
        };
      }
      return result.data;
    } catch (error) {
      return {
        available: false,
        fx: [] as MasterMonitorFxEntry[],
        error: errorText(error),
        retryable: true,
      };
    }
  });

  ipcMain.handle('masterMonitor:getLevels', async () => {
    try {
      const engine = await getEngineForTransport();
      assertCoreOperationCurrent();
      const result = await engine.getMasterMonitorLevels();
      assertCoreOperationCurrent();
      if (!result.ok || !result.data) {
        return {
          leftDb: MASTER_MONITOR_LEVEL_FLOOR_DB,
          rightDb: MASTER_MONITOR_LEVEL_FLOOR_DB,
          active: false,
        };
      }
      return result.data;
    } catch {
      return {
        leftDb: MASTER_MONITOR_LEVEL_FLOOR_DB,
        rightDb: MASTER_MONITOR_LEVEL_FLOOR_DB,
        active: false,
      };
    }
  });

  ipcMain.handle(
    'masterMonitor:loadFx',
    userIntentHandler('masterMonitor:loadFx', monitorMutation(async (session, _, { pluginId, index }: { pluginId: string; index?: number }) => {
      try {
        const engine = await getEngineForTransport();
      assertCoreOperationCurrent();
        const result = await monitorCall(session, () => engine.loadMasterMonitorFx(pluginId, index));
      assertCoreOperationCurrent();
        if (!result.ok || !result.data) {
          return { success: false, error: result.error ?? 'Failed to load FX' };
        }
        await captureChainToStore({ mutation: { op: 'load', index: result.data.index } });
        return { success: true, index: result.data.index };
      } catch (error) {
        return { success: false, error: errorText(error) };
      }
    }))
  );

  ipcMain.handle('masterMonitor:removeFx', userIntentHandler('masterMonitor:removeFx', monitorMutation(async (session, _, { index }: { index: number }) => {
    try {
      const engine = await getEngineForTransport();
      assertCoreOperationCurrent();
      const result = await monitorCall(session, () => engine.removeMasterMonitorFx(index));
      assertCoreOperationCurrent();
      if (!result.ok) return { success: false, error: result.error };
      await captureChainToStore({ mutation: { op: 'remove', index } });
      return { success: true };
    } catch (error) {
      return { success: false, error: errorText(error) };
    }
  })));

  ipcMain.handle(
    'masterMonitor:moveFx',
    userIntentHandler('masterMonitor:moveFx', monitorMutation(async (session, _, { fromIndex, toIndex }: { fromIndex: number; toIndex: number }) => {
      try {
        const engine = await getEngineForTransport();
      assertCoreOperationCurrent();
        const result = await monitorCall(session, () => engine.moveMasterMonitorFx(fromIndex, toIndex));
      assertCoreOperationCurrent();
        if (!result.ok) return { success: false, error: result.error };
        await captureChainToStore({ mutation: { op: 'move', fromIndex, toIndex } });
        return { success: true };
      } catch (error) {
        return { success: false, error: errorText(error) };
      }
    }))
  );

  ipcMain.handle(
    'masterMonitor:setFxEnabled',
    userIntentHandler('masterMonitor:setFxEnabled', monitorMutation(async (session, _, { index, enabled }: { index: number; enabled: boolean }) => {
      try {
        const engine = await getEngineForTransport();
      assertCoreOperationCurrent();
        const result = await monitorCall(session, () => engine.setMasterMonitorFxEnabled(index, enabled));
      assertCoreOperationCurrent();
        if (!result.ok) return { success: false, error: result.error };
        await captureChainToStore({ mutation: { op: 'enable', index } });
        return { success: true };
      } catch (error) {
        return { success: false, error: errorText(error) };
      }
    }))
  );

  ipcMain.handle('masterMonitor:showFxEditor', monitorMutation(async (session, _, { index }: { index: number }) => {
    try {
      const engine = await getEngineForTransport();
      assertCoreOperationCurrent();
      const result = await monitorCall(session, () => engine.showMasterMonitorFxEditor(index));
      assertCoreOperationCurrent();
      if (!result.ok) {
        console.warn(`[masterMonitor] no window for effect ${index}: ${result.error}`);
        return { success: false, error: 'The window of this effect did not open.' };
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: errorText(error) };
    }
  }));

  /**
   * Persist whatever the plugin's own editor changed. The renderer calls this
   * when the drawer closes; without it, a calibration profile chosen inside
   * SoundID's UI would be lost on restart (the engine broadcasts no event for
   * an internal plugin state change).
   */
  ipcMain.handle('masterMonitor:captureState', async () => {
    try {
      await captureChainToStore();
      return { success: true };
    } catch (error) {
      return { success: false, error: errorText(error) };
    }
  });

  /**
   * Rehydrate from electron-store into an EMPTY engine chain (boot, engine
   * restart). A populated chain is left alone; concurrent calls share one run.
   */
  ipcMain.handle('masterMonitor:applyPersisted', async () => {
    try {
      return await applyPersistedChain();
    } catch (error) {
      return { restored: 0, missing: [], available: false, error: errorText(error) };
    }
  });

  ipcMain.handle('masterMonitor:syncChannels', async () => {
    try {
      await syncMonitorChannels();
      return { success: true };
    } catch (error) {
      return { success: false, error: errorText(error) };
    }
  });

  // The same kind-filtered, VST3-preferred list the track and panel-bus FX
  // pickers use — no separate scan, no separate filtering rules.
  ipcMain.handle('masterMonitor:listAvailableFx', async () => {
    try {
      const { list, notReady } = await pluginScanCache.getAvailableFxStatus();
      return { fx: list, notReady };
    } catch (error) {
      return { fx: [], error: errorText(error) };
    }
  });

  ipcMain.handle('masterMonitor:rescanAvailableFx', async () => {
    try {
      // clearBlacklist: a user-initiated rescan must retry plugins that failed
      // a previous probe, which is the whole reason they pressed Refresh.
      await pluginScanCache.refresh({ clearBlacklist: true });
      return { fx: await pluginScanCache.getAvailableFx() };
    } catch (error) {
      return { fx: [], error: errorText(error) };
    }
  });
}
