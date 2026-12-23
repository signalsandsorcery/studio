/**
 * FX rack tools — agent-facing per-plugin CRUD on a track's rack.
 *
 * Distinct from `dsl_load_fx_chain` (loads a NAMED preset chain — a
 * curated bundle). These tools operate on the granular per-plugin
 * surface that the FX rack panel exposes:
 *
 *   fx_list_plugins   — enumerate the rack on a track
 *   fx_list_params    — enumerate one plugin's parameters
 *   fx_add_plugin     — load a scanned 3rd-party plugin by id at index
 *   fx_remove_plugin  — remove a plugin at index
 *   fx_move_plugin    — move a plugin to another slot (reorder)
 *   fx_set_bypass     — toggle a single plugin's enabled flag
 *   fx_set_param      — set one parameter on one plugin
 *
 * Every tool resolves the track via `findTrackBySelector`, so callers can
 * pass either an engine_track_id or a track name. Prereqs are wired so a
 * call against a plugin that doesn't exist returns a structured
 * remediation (track_has_plugin chain).
 */

import { PANEL_PLUGIN_IDS } from '../../shared/constants/panel-names';
import { getSharedEngine } from '../../audio-engine/engine-client';
import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import {
  findTrackBySelector,
  requireProjectAsync,
  requireTrackHasPlugin,
} from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import {
  CHAIN_UNREADABLE,
  chainUnreadableMessage,
  chainUnreadableRemediation,
} from '../services/instrument-slot-read';

/** Where the effect is: on a track, or on a panel's bus. */
const PLACE = {
  track: { type: 'string', description: 'Track id or name. Leave out when you pass panel.' },
  panel: { type: 'string', description: `The effects on a panel's bus instead of a track's: ${Object.keys(PANEL_PLUGIN_IDS).join(' | ')}` },
} as const;

// ---------------------------------------------------------------------------
// fx_list_plugins
// ---------------------------------------------------------------------------

export const fx_list_plugins: ToolDefinition = {
  name: 'fx_list_plugins',
  deferLoading: true,
  cli: {
    command: 'fx list-plugins',
    examples: ['sas fx_list_plugins --track Bass', 'sas fx list-plugins --track t1'],
  },
  description: `List every plugin in a track's FX rack, in order. Returns name, id, and bypass state per slot — the right input for fx_remove_plugin / fx_set_bypass / fx_set_param.

WHEN TO USE: Before removing or modifying a specific plugin. Also for inspection ("what's on the bass rack?").
WHEN NOT TO USE: For bus-level FX (a panel's shared bus chain), those live on the panel bus, not the track rack. For the effects installed on this machine (what could be added), use list_effects.
INPUTS: track="<id-or-name>", or panel="<name>" for the effects on that panel's bus.
OUTPUTS: success → { changes: { trackId, plugins: [{name, id, index, enabled}] } }.
PREREQUISITES: project_bound, track_exists (with track).`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      ...PLACE,
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'fx_list_plugins';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
    if (!trackGate.ok) return trackGate.errorResult;

    try {
      const engine = await getSharedEngine();
      const result = await engine.getPluginList(trackGate.trackId);
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to read plugin list',
          error: result.error || 'Unknown engine error',
        };
      }
      return {
        success: true,
        action,
        message: `Found ${result.data?.length ?? 0} plugin(s) on '${trackGate.trackName}'`,
        changes: {
          trackId: trackGate.trackId,
          trackName: trackGate.trackName,
          plugins: result.data ?? [],
        },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to list plugins',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// fx_list_params
// ---------------------------------------------------------------------------

export const fx_list_params: ToolDefinition = {
  name: 'fx_list_params',
  deferLoading: true,
  cli: {
    command: 'fx list-params',
    examples: ['sas fx_list_params --track Bass --plugin-index 0'],
  },
  description: `List the automatable parameters of a single plugin in a track's rack.

WHEN TO USE: Before calling fx_set_param, to discover param names + index + ranges.
WHEN NOT TO USE: For preset-level changes, use rack_set_instrument or dsl_load_fx_chain instead — those swap the entire plugin state at once.
INPUTS: track="<id-or-name>", or panel="<name>" for the effects on that panel's bus; pluginIndex=<int> (required, 0-based slot in the rack).
OUTPUTS: success → { changes: { trackId, pluginIndex, parameters: [{name, index, value, min, max}] } }.
PREREQUISITES: project_bound, track_exists (with track), track_has_plugin.`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      ...PLACE,
      pluginIndex: { type: 'number', description: '0-based plugin slot' },
    },
    required: ['pluginIndex'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'fx_list_params';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
    if (!trackGate.ok) return trackGate.errorResult;
    const pluginGate = await requireTrackHasPlugin(trackGate.trackId, action);
    if (!pluginGate.ok) return pluginGate.errorResult;

    const pluginIndex = Number(params.pluginIndex);
    if (!Number.isInteger(pluginIndex) || pluginIndex < 0) {
      return {
        success: false,
        action,
        message: 'pluginIndex must be a non-negative integer',
        error: 'Invalid pluginIndex',
      };
    }

    try {
      const engine = await getSharedEngine();
      const result = await engine.listPluginParameters(trackGate.trackId, pluginIndex);
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to read plugin parameters',
          error: result.error || 'Unknown engine error',
        };
      }
      return {
        success: true,
        action,
        message: `Plugin ${pluginIndex} on '${trackGate.trackName}' has ${result.data?.length ?? 0} parameter(s)`,
        changes: {
          trackId: trackGate.trackId,
          pluginIndex,
          parameters: result.data ?? [],
        },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to list parameters',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// fx_add_plugin
// ---------------------------------------------------------------------------

export const fx_add_plugin: ToolDefinition = {
  name: 'fx_add_plugin',
  deferLoading: true,
  cli: {
    command: 'fx add-plugin',
    examples: [
      'sas fx_add_plugin --track Bass --plugin-id "VST3/ValhallaSupermassive"',
      'sas fx_add_plugin --track Drums --plugin-id "AU/Surge XT" --index 0',
    ],
  },
  description: `Add a single plugin to a track's FX rack at a given slot.

WHEN TO USE: User asks for a specific effect on a specific track ("add reverb to the bass", "put a delay first in the chain"). For loading a curated bundle (e.g., a "warm vocal" chain) use dsl_load_fx_chain instead — it loads multiple plugins at once with sane defaults.
WHEN NOT TO USE: To swap the active preset on the synth slot, use rack_set_instrument. To bypass an existing plugin without removing it, use fx_set_bypass. A track carries exactly ONE instrument: adding a scanned instrument to a rack that already has one is refused (remove the current instrument with fx_remove_plugin first, or swap presets with dsl_set_preset).
INPUTS: track="<id-or-name>", or panel="<name>" for the effects on that panel's bus; pluginId=<string> (required — an installed effect's pluginId from list_effects); index=<int> (optional, 0-based; default = end of chain).
OUTPUTS: success → { changes: { trackId, pluginIndex } }.
PREREQUISITES: project_bound, track_exists (with track).`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      ...PLACE,
      pluginId: {
        type: 'string',
        description: 'Scanned 3rd-party plugin id (from list_plugins)',
      },
      index: {
        type: 'number',
        description: 'Optional 0-based slot. Omit for end-of-chain.',
      },
    },
    required: ['pluginId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'fx_add_plugin';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
    if (!trackGate.ok) return trackGate.errorResult;

    const pluginId = String(params.pluginId ?? '');
    if (!pluginId) {
      return {
        success: false,
        action,
        message: 'pluginId required',
        error: 'Missing pluginId',
        remediation: mkRemediation('validation_failed', {
          reason: 'fx_add_plugin needs the id of the plugin to install; the agent likely skipped plugin discovery.',
          fix: 'List the available plugins and pass one of their ids.',
          cli: 'sas run list_effects',
          mcp: { tool: 'list_effects', args: {} },
        }),
      };
    }
    const index =
      typeof params.index === 'number' && Number.isInteger(params.index)
        ? params.index
        : undefined;

    try {
      const engine = await getSharedEngine();
      // Rack invariant — exactly ONE instrument per track. Adding a scanned
      // INSTRUMENT to a rack that already carries one stacks it downstream of
      // the existing instrument, where it replaces that audio with silence
      // (instrument plugins take no audio input — 2026-09-04, Kontakt 8 ×2).
      // Refuse with the remedy instead of building a silent rack.
      //
      // S-042 (Steve, D-028): the rack is read STRICTLY. A failed plugin.list
      // is never "no instrument" (loadPlugin always inserts, so taking it for
      // an empty rack stacked a second instrument): a timed-out read is retried
      // once with the longer budget, and a read that still fails refuses with
      // `chain_unreadable` before anything is loaded.
      const { isScannedInstrumentId, findRackInstrumentsStrict } = await import(
        '../services/rack-instrument-guard'
      );
      if (await isScannedInstrumentId(pluginId)) {
        const rack = await findRackInstrumentsStrict(engine, trackGate.trackId);
        if (!rack.ok) {
          const message = chainUnreadableMessage(trackGate.trackName, `"${pluginId}"`, rack.error);
          console.error(`[fx_add_plugin] refused: ${message}`);
          const remediation = chainUnreadableRemediation(message);
          return {
            success: false,
            action,
            message,
            error: CHAIN_UNREADABLE,
            remediation,
            suggestion: remediationToSuggestion(remediation),
            changes: { trackId: trackGate.trackId, pluginId },
          };
        }
        const existing = rack.instruments;
        if (existing.length > 0) {
          const current = existing[0];
          return {
            success: false,
            action,
            message: `'${trackGate.trackName}' already has an instrument ("${current.name}" at slot ${current.index}) — a track carries exactly one instrument`,
            error: 'Track already has an instrument',
            remediation: mkRemediation('validation_failed', {
              reason: `'${pluginId}' is an instrument and '${trackGate.trackName}' already carries "${current.name}" at slot ${current.index}. A second instrument sits downstream of the first and replaces its audio with silence.`,
              fix: `Remove the current instrument first (fx_remove_plugin pluginIndex=${current.index}) and then add the new one, or choose a preset with dsl_set_preset, which swaps the instrument in place.`,
              cli: `sas fx_remove_plugin --track "${trackGate.trackName}" --plugin-index ${current.index}`,
              mcp: {
                tool: 'fx_remove_plugin',
                args: { track: trackGate.trackName, pluginIndex: current.index },
              },
            }),
            changes: {
              trackId: trackGate.trackId,
              existingInstrument: { name: current.name, index: current.index },
            },
          };
        }
      }
      const result = await engine.loadPlugin(trackGate.trackId, pluginId, index);
      if (!result.ok) {
        return {
          success: false,
          action,
          message: `Failed to add plugin '${pluginId}'`,
          error: result.error || 'Unknown engine error',
        };
      }
      // External insert — keep the durable per-track FX blob honest
      // (raw-state capture + reopen replay; track-external-fx-service.ts).
      const { refreshTrackExternalFxBlobSafe } = await import('../services/track-external-fx-service');
      await refreshTrackExternalFxBlobSafe(trackGate.trackId);
      return {
        success: true,
        action,
        message: `Added '${pluginId}' to '${trackGate.trackName}' at slot ${result.data}`,
        changes: {
          trackId: trackGate.trackId,
          pluginIndex: result.data,
          pluginId,
        },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to add plugin',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// fx_remove_plugin
// ---------------------------------------------------------------------------

export const fx_remove_plugin: ToolDefinition = {
  name: 'fx_remove_plugin',
  deferLoading: true,
  cli: {
    command: 'fx remove-plugin',
    examples: ['sas fx_remove_plugin --track Bass --plugin-index 0'],
  },
  description: `Remove a single plugin from a track's FX rack by slot index.

WHEN TO USE: User wants to delete one plugin without touching the rest of the rack ("remove the reverb on the bass", "drop the second delay").
WHEN NOT TO USE: To clear the entire rack, call fx_remove_plugin in a loop OR use rack_set_instrument with a bare preset.
INPUTS: track="<id-or-name>", or panel="<name>" for the effects on that panel's bus; pluginIndex=<int> (required, 0-based slot from fx_list_plugins).
OUTPUTS: success → { changes: { trackId, removedIndex } }.
PREREQUISITES: project_bound, track_exists (with track), track_has_plugin.`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      ...PLACE,
      pluginIndex: { type: 'number', description: '0-based plugin slot' },
    },
    required: ['pluginIndex'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'fx_remove_plugin';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
    if (!trackGate.ok) return trackGate.errorResult;
    const pluginGate = await requireTrackHasPlugin(trackGate.trackId, action);
    if (!pluginGate.ok) return pluginGate.errorResult;

    const pluginIndex = Number(params.pluginIndex);
    if (!Number.isInteger(pluginIndex) || pluginIndex < 0) {
      const remediation = mkRemediation('validation_failed', {
        reason: `pluginIndex must be a non-negative integer (got ${params.pluginIndex}).`,
        fix: 'Call fx_list_plugins first to see slot indices.',
      });
      return {
        success: false,
        action,
        message: 'Invalid pluginIndex',
        error: 'Invalid pluginIndex',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    try {
      const engine = await getSharedEngine();
      const result = await engine.removePlugin(trackGate.trackId, pluginIndex);
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to remove plugin',
          error: result.error || 'Unknown engine error',
        };
      }
      // Removing a plugin shifts every later plugin's index — the cached
      // synth-parameter table (keyed trackId:pluginIndex, holding the
      // relative-write origin) may now describe the wrong plugin.
      const { invalidateParamCache } = await import('../services/plugin-host-mixins/instrument');
      invalidateParamCache(trackGate.trackId);
      // Keep the durable external-FX blob honest (removed inserts must not
      // resurrect on the next reopen replay).
      const { refreshTrackExternalFxBlobSafe } = await import('../services/track-external-fx-service');
      await refreshTrackExternalFxBlobSafe(trackGate.trackId);
      return {
        success: true,
        action,
        message: `Removed plugin at slot ${pluginIndex} on '${trackGate.trackName}'`,
        changes: { trackId: trackGate.trackId, removedIndex: pluginIndex },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to remove plugin',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// fx_move_plugin
// ---------------------------------------------------------------------------

export const fx_move_plugin: ToolDefinition = {
  name: 'fx_move_plugin',
  deferLoading: true,
  cli: {
    command: 'fx move-plugin',
    examples: [
      'sas fx_move_plugin --track Bass --from-index 2 --to-index 0',
    ],
  },
  description: `Move a plugin to another slot in a track's FX rack (reorder the processing chain).

WHEN TO USE: User wants the same plugins in a different order ("put the compressor before the reverb", "move the delay to the end of the chain"). Slot indices come from fx_list_plugins.
WHEN NOT TO USE: To add or delete plugins use fx_add_plugin / fx_remove_plugin. To silence one without moving it, use fx_set_bypass.
INPUTS: track="<id-or-name>", or panel="<name>" for the effects on that panel's bus; fromIndex=<int> (required, 0-based slot of the plugin to move); toIndex=<int> (required, 0-based slot it lands AT — splice semantics, i.e. remove-then-reinsert).
OUTPUTS: success → { changes: { trackId, fromIndex, toIndex } }.
PREREQUISITES: project_bound, track_exists (with track), track_has_plugin.
NOTE: The engine keeps the track's Volume & Pan pinned to the chain tail, so a move can never park FX after the fader. Any open plugin editor windows on the track are closed by the move.`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      ...PLACE,
      fromIndex: { type: 'number', description: '0-based slot of the plugin to move (from fx_list_plugins)' },
      toIndex: { type: 'number', description: '0-based slot the plugin lands at' },
    },
    required: ['fromIndex', 'toIndex'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'fx_move_plugin';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
    if (!trackGate.ok) return trackGate.errorResult;
    const pluginGate = await requireTrackHasPlugin(trackGate.trackId, action);
    if (!pluginGate.ok) return pluginGate.errorResult;

    const fromIndex = Number(params.fromIndex);
    const toIndex = Number(params.toIndex);
    if (!Number.isInteger(fromIndex) || fromIndex < 0 || !Number.isInteger(toIndex) || toIndex < 0) {
      const remediation = mkRemediation('validation_failed', {
        reason: `fromIndex and toIndex must be non-negative integers (got from=${params.fromIndex}, to=${params.toIndex}).`,
        fix: 'Call fx_list_plugins first to see slot indices.',
      });
      return {
        success: false,
        action,
        message: 'Invalid fromIndex/toIndex',
        error: 'Invalid fromIndex/toIndex',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    try {
      const engine = await getSharedEngine();
      const result = await engine.movePlugin(trackGate.trackId, fromIndex, toIndex);
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to move plugin',
          error: result.error || 'Unknown engine error',
        };
      }
      // Moving a plugin renumbers indices — drop the cached synth-parameter
      // table (keyed trackId:pluginIndex) so no later write lands on the
      // wrong plugin via a stale index.
      const { invalidateParamCache } = await import('../services/plugin-host-mixins/instrument');
      invalidateParamCache(trackGate.trackId);
      // Keep the durable external-FX blob honest (the persisted insert order
      // must match the live chain on the next reopen replay).
      const { refreshTrackExternalFxBlobSafe } = await import('../services/track-external-fx-service');
      await refreshTrackExternalFxBlobSafe(trackGate.trackId);
      return {
        success: true,
        action,
        message: `Moved plugin from slot ${fromIndex} to slot ${toIndex} on '${trackGate.trackName}'`,
        changes: { trackId: trackGate.trackId, fromIndex, toIndex },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to move plugin',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// fx_set_bypass
// ---------------------------------------------------------------------------

export const fx_set_bypass: ToolDefinition = {
  name: 'fx_set_bypass',
  deferLoading: true,
  cli: {
    command: 'fx set-bypass',
    examples: [
      'sas fx_set_bypass --track Bass --plugin-index 0 --bypass',
      'sas fx_set_bypass --track Bass --plugin-index 0 --bypass false',
    ],
  },
  description: `Toggle the enabled flag on a single plugin in a track's FX rack. Bypassed plugins are still LOADED — their state is preserved — but their audio path is skipped.

WHEN TO USE: User wants to A/B test a single plugin ("turn off the reverb for a sec"). Idempotent.
WHEN NOT TO USE: To remove the plugin entirely, use fx_remove_plugin.
INPUTS: track="<id-or-name>", or panel="<name>" for the effects on that panel's bus; pluginIndex=<int> (required); bypass=true|false (required — true bypasses, false enables).
OUTPUTS: success → { changes: { trackId, pluginIndex, enabled } }.
PREREQUISITES: project_bound, track_exists (with track), track_has_plugin.`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      ...PLACE,
      pluginIndex: { type: 'number', description: '0-based plugin slot' },
      bypass: {
        type: 'boolean',
        description: 'true to bypass (audio skips the plugin); false to enable',
      },
    },
    required: ['pluginIndex', 'bypass'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'fx_set_bypass';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
    if (!trackGate.ok) return trackGate.errorResult;
    const pluginGate = await requireTrackHasPlugin(trackGate.trackId, action);
    if (!pluginGate.ok) return pluginGate.errorResult;

    const pluginIndex = Number(params.pluginIndex);
    if (!Number.isInteger(pluginIndex) || pluginIndex < 0) {
      return {
        success: false,
        action,
        message: 'pluginIndex must be a non-negative integer',
        error: 'Invalid pluginIndex',
      };
    }
    if (typeof params.bypass !== 'boolean') {
      return {
        success: false,
        action,
        message: 'bypass must be a boolean',
        error: 'Invalid bypass',
      };
    }
    const enabled = !params.bypass;

    try {
      const engine = await getSharedEngine();
      const result = await engine.setPluginEnabled(trackGate.trackId, pluginIndex, enabled);
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to set plugin bypass',
          error: result.error || 'Unknown engine error',
        };
      }
      // Persist the enabled flag into the external-FX blob (reopen replay).
      const { refreshTrackExternalFxBlobSafe } = await import('../services/track-external-fx-service');
      await refreshTrackExternalFxBlobSafe(trackGate.trackId);
      return {
        success: true,
        action,
        message: `${enabled ? 'Enabled' : 'Bypassed'} plugin ${pluginIndex} on '${trackGate.trackName}'`,
        changes: {
          trackId: trackGate.trackId,
          pluginIndex,
          enabled,
          bypassed: !enabled,
        },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set plugin bypass',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// fx_set_param
// ---------------------------------------------------------------------------

export const fx_set_param: ToolDefinition = {
  name: 'fx_set_param',
  deferLoading: true,
  cli: {
    command: 'fx set-param',
    examples: [
      'sas fx_set_param --track Bass --plugin-index 0 --param-index 3 --value 0.7',
    ],
  },
  description: `Set a single parameter on a single plugin in a track's FX rack. Parameter values are normalized 0..1 unless the parameter info reports a different range.

WHEN TO USE: Granular knob tweak ("turn the reverb wet to 30%", "set delay feedback to 0.7"). Discover paramIndex via fx_list_params first.
WHEN NOT TO USE: For preset-level changes (warm/dark/clean), use rack_set_instrument. For high-level mix moves (volume, pan), use dsl_track_volume / dsl_track_pan.
INPUTS: track="<id-or-name>", or panel="<name>" for the effects on that panel's bus; pluginIndex=<int> (required); paramIndex=<int> (required); value=<number> (required).
OUTPUTS: success → { changes: { trackId, pluginIndex, paramIndex, value } }.
PREREQUISITES: project_bound, track_exists (with track), track_has_plugin.`,
  scope: 'scene',
  inputSchema: {
    type: 'object',
    properties: {
      ...PLACE,
      pluginIndex: { type: 'number', description: '0-based plugin slot' },
      paramIndex: { type: 'number', description: '0-based parameter index' },
      value: { type: 'number', description: 'Parameter value (typically 0..1)' },
    },
    required: ['pluginIndex', 'paramIndex', 'value'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'fx_set_param';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
    if (!trackGate.ok) return trackGate.errorResult;
    const pluginGate = await requireTrackHasPlugin(trackGate.trackId, action);
    if (!pluginGate.ok) return pluginGate.errorResult;

    const pluginIndex = Number(params.pluginIndex);
    const paramIndex = Number(params.paramIndex);
    const value = Number(params.value);
    if (!Number.isInteger(pluginIndex) || pluginIndex < 0) {
      return {
        success: false,
        action,
        message: 'pluginIndex must be a non-negative integer',
        error: 'Invalid pluginIndex',
      };
    }
    if (!Number.isInteger(paramIndex) || paramIndex < 0) {
      return {
        success: false,
        action,
        message: 'paramIndex must be a non-negative integer',
        error: 'Invalid paramIndex',
      };
    }
    if (!Number.isFinite(value)) {
      return {
        success: false,
        action,
        message: 'value must be a finite number',
        error: 'Invalid value',
      };
    }

    try {
      const engine = await getSharedEngine();
      const result = await engine.setPluginParameter(
        trackGate.trackId,
        pluginIndex,
        paramIndex,
        value,
      );
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to set parameter',
          error: result.error || 'Unknown engine error',
        };
      }
      // Param tweaks change the plugin's raw state — re-capture the blob.
      const { refreshTrackExternalFxBlobSafe } = await import('../services/track-external-fx-service');
      await refreshTrackExternalFxBlobSafe(trackGate.trackId);
      return {
        success: true,
        action,
        message: `Set param ${paramIndex} on plugin ${pluginIndex} of '${trackGate.trackName}' to ${value}`,
        changes: {
          trackId: trackGate.trackId,
          pluginIndex,
          paramIndex,
          value,
        },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set parameter',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};


// -----------------------------------------------------------------------------
// fx_open_editor — pop the native editor window for a track FX insert
// (host showTrackExternalFxEditor parity): "open the reverb UI on the bass".
// -----------------------------------------------------------------------------

export const fx_open_editor: ToolDefinition = {
  name: 'fx_open_editor',
  deferLoading: true,
  cli: {
    command: 'fx open-editor',
    examples: [
      'sas run fx_open_editor -p track=Bass -p fx=reverb',
      'sas run fx_open_editor -p track="the lead" -p fx="the second delay"',
    ],
  },
  description: `Open the native editor window of a track FX insert on screen — "open the reverb UI on the bass". Navigation for the user's eyes/hands; you cannot see or drive the window.

WHEN TO USE: The user wants to tweak an effect by hand and asks you to take them there.
WHEN NOT TO USE: To change parameters yourself use fx_set_param / dsl_fx_set_param. For a track's INSTRUMENT editor use instrument_open_editor.
INPUTS: track="Bass" (track selector), fx="reverb" (FX selector — family, position like "the second delay", or bypassed/enabled state).
OUTPUTS: success → { changes: { track, fxName, fxIndex } }. Failure → clarification (ambiguous track/fx) / remediation (not found, engine failure).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track selector: display name, GUID, or engine track id.' },
      fx: { type: 'string', description: 'FX-instance selector: family ("reverb"), position ("the second delay"), or state ("the bypassed eq").' },
    },
    required: ['track', 'fx'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'fx_open_editor';
    const { requireProjectAsync, findFxBySelector } = await import('./lib/prerequisites');

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const fxGate = await findFxBySelector(
      String(params.track ?? ''),
      String(params.fx ?? ''),
      action,
    );
    if (!fxGate.ok) return fxGate.errorResult;
    const { trackId, trackName, fxName, fxIndex } = fxGate;

    try {
      const { showTrackExternalFxEditor } = await import('../services/track-external-fx-service');
      await showTrackExternalFxEditor(trackId, fxIndex);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const remediation = mkRemediation('engine_unreachable', {
        reason: `The engine could not open the editor: ${msg}`,
      });
      return {
        success: false,
        action,
        message: `Failed to open the ${fxName} editor on "${trackName}"`,
        error: msg,
        suggestion: remediationToSuggestion(remediation),
        remediation,
      };
    }
    return {
      success: true,
      action,
      message: `Opened the ${fxName} editor on "${trackName}"`,
      changes: { track: trackName, fxName, fxIndex },
    };
  },
};

export const fxRackTools: ToolDefinition[] = [
  fx_list_plugins,
  fx_list_params,
  fx_add_plugin,
  fx_remove_plugin,
  fx_move_plugin,
  fx_set_bypass,
  fx_set_param,
  fx_open_editor,
];
