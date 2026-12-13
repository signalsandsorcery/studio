/**
 * Master-monitor tools — agent-facing access to the global, MONITOR-ONLY
 * output FX chain (room correction / headphone virtualization).
 *
 *   master_monitor_inspect  — chain contents + availability + pickable FX
 *   master_monitor_set_fx   — add / remove / move / bypass a slot
 *
 * Deliberately narrow, and modelled on `dsl_bus_set_fx` (one mutating verb with
 * an `action` discriminator) rather than one tool per operation.
 *
 * IMPORTANT for anyone extending this: the chain is MONITOR-ONLY. It lives in
 * the engine's audio-device wrapper, downstream of the device sum, and every
 * export path (track freeze, per-layer stems, arrangement export,
 * Export-to-Ableton) is an OFFLINE render that writes to a file without
 * opening the device. Nothing here can affect rendered audio, and no "print
 * this slot" option should ever be added — see MasterMonitorChain.h.
 *
 * Both are `deferLoading: true`, matching every other hardware-shaped tool in
 * audio-routing-tools.ts: this is monitoring setup, not musical state, so it
 * should not inflate every agent prompt.
 */

import { monitorSession, inMonitorSession, monitorCall, MONITOR_FX_UNAVAILABLE, type MonitorSession } from '../services/master-monitor-session';
import { getSharedEngine } from '../../audio-engine/engine-client';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { requireProjectAsync } from './lib/prerequisites';
import { pluginScanCache } from '../services/plugin-scan-cache';
import { makeDomainEvent } from '../../shared/types/domain-events';
import type { MasterMonitorMutation } from '../services/master-monitor-restore-ledger';

/**
 * Lazily reach the persistence helper. A top-level import would pull in
 * `master-monitor-service` → `main/index` → `app.requestSingleInstanceLock()`,
 * booting the whole Electron entry point the moment anything imports the tool
 * registry (this broke `register-all-tools.test.ts`). Same lazy-import shape
 * the audio mixin uses for `audio-resample`.
 *
 * The mutation is named so the capture can keep a slot's saved state through
 * index shifts when the boot restore could not apply it (S-043).
 */
async function persistChain(mutation: MasterMonitorMutation): Promise<void> {
  const { captureChainToStore } = await import('../services/master-monitor-service');
  await captureChainToStore({ mutation });
}

const UNAVAILABLE_MESSAGE =
  'The master monitor chain is not available in this engine session. It is on by ' +
  'default, so this usually means the engine was started with SAS_MASTER_MONITOR=0, ' +
  'or no audio device type could be wrapped.';

function monitorHandler(action: string, work: (params: Parameters<ToolDefinition['handler']>[0], session: MonitorSession) => Promise<OperationResult>): ToolDefinition['handler'] {
  return async (params) => {
    const session = monitorSession();
    if (!session || (action === 'master_monitor_set_fx' && !session.supportsFx)) {
      return { success: false, action, message: MONITOR_FX_UNAVAILABLE, error: 'master_monitor_unavailable' };
    }
    try { return await inMonitorSession(session, () => work(params, session)); }
    catch (err: unknown) { return { success: false, action, message: err instanceof Error ? err.message : String(err), error: 'master_monitor_unavailable' }; }
  };
}

// ---------------------------------------------------------------------------
// master_monitor_inspect
// ---------------------------------------------------------------------------

export const master_monitor_inspect: ToolDefinition = {
  name: 'master_monitor_inspect',
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'master-monitor inspect',
    examples: ['sas master_monitor_inspect', 'sas master_monitor_inspect --rescan'],
  },
  description: `Inspect the global monitor-only output FX chain (room correction / headphone virtualization) and the FX plugins available to load onto it.

WHEN TO USE: Before changing the monitor chain, or to report what the user is currently listening through.
WHEN NOT TO USE: For per-track or per-panel-bus FX — use dsl_track_fx / dsl_bus_set_fx. This chain affects MONITORING ONLY and is never printed to renders, freezes or exports.
INPUTS: rescan (optional, boolean) — re-scan installed plugins first; slow (20-60s) but retries plugins that failed a previous probe.
OUTPUTS: success → { changes: { available, fx: [{index, pluginId, name, enabled}], availableFx: [{pluginId, name, manufacturer, type}] } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      rescan: {
        type: 'boolean',
        description: 'Re-scan installed plugins before listing (slow; retries failed probes).',
      },
    },
    required: [],
  },
  handler: monitorHandler('master_monitor_inspect', async (params, session): Promise<OperationResult> => {
    const action = 'master_monitor_inspect';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    try {
      if (params.rescan === true) {
        await pluginScanCache.refresh({ clearBlacklist: true });
      }
      const engine = await getSharedEngine();
      const listed = await monitorCall(session, () => engine.listMasterMonitorFx());
      const availableFx = await pluginScanCache.getAvailableFx();

      const available = listed.ok && !!listed.data?.available;
      return {
        success: true,
        action,
        message: available
          ? `Master monitor chain: ${listed.data?.fx?.length ?? 0} FX loaded`
          : UNAVAILABLE_MESSAGE,
        changes: {
          available,
          fx: available ? (listed.data?.fx ?? []) : [],
          availableFx,
        },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to inspect the master monitor chain',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }),
};

// ---------------------------------------------------------------------------
// master_monitor_set_fx
// ---------------------------------------------------------------------------

export const master_monitor_set_fx: ToolDefinition = {
  name: 'master_monitor_set_fx',
  deferLoading: true,
  // Machine-level monitoring setup, persisted to electron-store — the same
  // event audio_set_buffer_size uses. Deliberately NOT a project/scene event:
  // nothing here changes the composition or anything that gets rendered.
  emits: ['settings:changed'],
  cli: {
    command: 'master-monitor set-fx',
    examples: [
      'sas master_monitor_set_fx --action add --pluginId "SoundID Reference Plugin"',
      'sas master_monitor_set_fx --action bypass --index 0 --enabled false',
      'sas master_monitor_set_fx --action remove --index 1',
    ],
  },
  description: `Add, remove, reorder or bypass a plugin on the global monitor-only output chain.

WHEN TO USE: To set up room correction / headphone virtualization (SoundID Reference, Realphones, VSX, NX) on the user's listening path.
WHEN NOT TO USE: For anything that should be audible in a bounce. This chain is MONITOR-ONLY — it is structurally excluded from scene renders, track freezes, arranger stems and Export-to-Ableton, so it can never be used to process a mix.
INPUTS: action ('add' | 'remove' | 'move' | 'bypass'); pluginId (add); index (remove/bypass, and insert position for add); toIndex (move); enabled (bypass).
OUTPUTS: success → { changes: { fx: [...] } } (the chain after the change).
PREREQUISITES: project_bound. Discover pluginId values with master_monitor_inspect.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['add', 'remove', 'move', 'bypass'],
        description: 'What to do to the chain.',
      },
      pluginId: {
        type: 'string',
        description: 'Plugin identifier or name (action=add). From master_monitor_inspect.',
      },
      index: {
        type: 'number',
        description: 'Slot index (remove/bypass/move source, or insert position for add).',
      },
      toIndex: { type: 'number', description: 'Destination index (action=move).' },
      enabled: {
        type: 'boolean',
        description: 'false = bypassed, true = active (action=bypass).',
      },
    },
    required: ['action'],
  },
  handler: monitorHandler('master_monitor_set_fx', async (params, session): Promise<OperationResult> => {
    const action = 'master_monitor_set_fx';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const fail = (message: string, error?: string): OperationResult => ({
      success: false,
      action,
      message,
      error: error ?? message,
    });

    // Narrow the loose tool-registry params once, up front.
    const verb = String(params.action ?? '').toLowerCase();
    const pluginId = typeof params.pluginId === 'string' ? params.pluginId : undefined;
    const index = typeof params.index === 'number' ? params.index : undefined;
    const toIndex = typeof params.toIndex === 'number' ? params.toIndex : undefined;
    const enabled = typeof params.enabled === 'boolean' ? params.enabled : undefined;

    try {
      const engine = await getSharedEngine();

      const status = await monitorCall(session, () => engine.getMasterMonitorStatus());
      if (!status.ok || !status.data?.available) {
        return fail(UNAVAILABLE_MESSAGE);
      }

      let message: string;
      let mutation: MasterMonitorMutation;
      switch (verb) {
        case 'add': {
          if (!pluginId) return fail('pluginId is required for action=add');
          const result = await monitorCall(session, () => engine.loadMasterMonitorFx(pluginId, index));
          if (!result.ok || !result.data) {
            return fail(`Could not load ${pluginId}`, result.error);
          }
          message = `Loaded ${pluginId} on the master monitor chain`;
          mutation = { op: 'load', index: result.data.index };
          break;
        }
        case 'remove': {
          if (index === undefined) return fail('index is required for action=remove');
          const result = await monitorCall(session, () => engine.removeMasterMonitorFx(index));
          if (!result.ok) return fail(`Could not remove slot ${index}`, result.error);
          message = `Removed master monitor FX at index ${index}`;
          mutation = { op: 'remove', index };
          break;
        }
        case 'move': {
          if (index === undefined || toIndex === undefined) {
            return fail('index and toIndex are required for action=move');
          }
          const result = await monitorCall(session, () => engine.moveMasterMonitorFx(index, toIndex));
          if (!result.ok) return fail('Could not reorder the chain', result.error);
          message = `Moved master monitor FX ${index} → ${toIndex}`;
          mutation = { op: 'move', fromIndex: index, toIndex };
          break;
        }
        case 'bypass': {
          if (index === undefined) return fail('index is required for action=bypass');
          if (enabled === undefined) return fail('enabled is required for action=bypass');
          const result = await monitorCall(session, () => engine.setMasterMonitorFxEnabled(index, enabled));
          if (!result.ok) return fail(`Could not toggle slot ${index}`, result.error);
          message = `${enabled ? 'Enabled' : 'Bypassed'} master monitor FX ${index}`;
          mutation = { op: 'enable', index };
          break;
        }
        default:
          return fail(`Unknown action: ${verb}`);
      }

      // Persist the new chain (including each plugin's own state) so it
      // survives a restart, exactly as the UI path does.
      await persistChain(mutation);

      const listed = await monitorCall(session, () => engine.listMasterMonitorFx());
      return {
        success: true,
        action,
        message,
        changes: { fx: listed.ok ? (listed.data?.fx ?? []) : [] },
        events: [makeDomainEvent('settings:changed', { key: 'masterMonitorChain' })],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to change the master monitor chain',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }),
};

export const masterMonitorTools: ToolDefinition[] = [
  master_monitor_inspect,
  master_monitor_set_fx,
];
