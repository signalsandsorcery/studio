/**
 * S-533 (sas-engine-core ADR 0005 amendment S-533): the engine core's plugin host, headless (D-499). The core owns its
 * state (services/core-plugin-host.ts): `plugin_host_status` reads it (`plugin.getHostState`), `plugin_host_restart`
 * respawns it (`plugin.restartHost`; `force` to restart a running one, which the core otherwise refuses). On the C++
 * engine neither method exists: the status says `available: false` and the restart refuses `unsupported`.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { mkRemediation } from '../services/next-steps-engine';
import { getCorePluginHostStatus, lostChangesText, restartCorePluginHost } from '../services/core-plugin-host';
import { makeDomainEvent } from '../../shared/types/domain-events';

export const pluginHostStatus: ToolDefinition = {
  name: 'plugin_host_status',
  readOnly: true,
  cli: {
    command: 'plugin-host status',
    examples: ['sas plugin-host status', 'sas run plugin_host_status'],
  },
  description: `Read the state of the plugin host, the separate process that runs hosted plugins (VST3/AU) for the engine core: up, starting, restarting (backoff), or down, and when down why and whether a restart can help.

WHEN TO USE: Hosted plugins are silent or a render failed with "the plugin host is down"; before plugin_host_restart; when the user asks whether plugins are working, or why a plugin's last changes are gone.
WHEN NOT TO USE: For one plugin's own problems (a plugin not found, a state that cannot be read): those are the project's playback notices (project_get_status).
INPUTS: none.
OUTPUTS: success → { changes: { available, state, reason, pid, attempts, restartHelps, lostChanges, title, message } }. \`lostChanges\` lists the plugins whose last unsaved changes a crash cost since the project was opened: [ { plugin, track, slotId, count } ]; their saved settings are back. \`state\` is none | starting | up | backoff | down. When down, \`reason\` is crashLoop (restartHelps true) or incompatible / pairMismatch / usage (restartHelps false: say what \`message\` says helps instead). \`available\` false: this engine does not report it.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  outputSchema: {
    type: 'object',
    properties: {
      available: { type: 'boolean', description: 'False on an engine without plugin host state.' },
      state: { type: 'string', description: 'none | starting | up | backoff | down (unknown when not available).' },
      reason: { type: 'string', description: 'When down: crashLoop | incompatible | pairMismatch | usage (null otherwise).' },
      restartHelps: { type: 'boolean', description: 'Whether plugin_host_restart can bring it back.' },
      lostChanges: { type: 'array', description: 'Plugins that lost unsaved changes in a crash since the project was opened: { plugin, track, slotId, count }.' },
      message: { type: 'string', description: 'The words shown to the user (null when all is well).' },
    },
    required: ['available', 'state', 'restartHelps'],
  },
  async handler(): Promise<OperationResult> {
    const action = 'plugin_host_status';
    try {
      const v = await getCorePluginHostStatus();
      const said = !v.available
        ? 'This engine does not report a plugin host state'
        : v.message ?? `The plugin host is ${v.state}`;
      const lost = v.lostChanges.length > 0 ? `${said.replace(/\.$/, '')}. ${lostChangesText(v.lostChanges)}` : said;
      return { success: true, action, message: lost, changes: { ...v } };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, action, message: 'Could not read the plugin host state', error: msg, remediation: mkRemediation('engine_unreachable', { retryable: true }) };
    }
  },
};

export const pluginHostRestart: ToolDefinition = {
  name: 'plugin_host_restart',
  readOnly: false,
  emits: ['plugin-host:changed'],
  cli: {
    command: 'plugin-host restart',
    examples: ['sas plugin-host restart', 'sas plugin-host restart --force'],
  },
  description: `Restart the plugin host (the process that runs hosted VST3/AU plugins for the engine core). From "down" (it crashed repeatedly and was stopped) a restart brings hosted plugins back and un-bypasses any plugin that was set aside for crashing it.

WHEN TO USE: plugin_host_status says down with restartHelps true, and the user wants their plugins back.
WHEN NOT TO USE: When restartHelps is false (incompatible / pairMismatch / usage): a restart fails the same way; tell the user what the status message says helps. While the host is up or starting, only with force=true and the user's agreement: it stops every hosted plugin for a moment and fails renders in progress.
INPUTS: force (optional boolean, default false): restart a running host anyway.
OUTPUTS: success → { changes: { state, restartHelps, ... } } (state "starting": watch plugin_host_status for "up"). Refusals: error "plugin_host_running" (pass force=true), "no_plugin_host", "unsupported" (this engine), "busy" (retry).`,
  inputSchema: {
    type: 'object',
    properties: { force: { type: 'boolean', description: 'Restart even a running host (stops every hosted plugin for a moment).' } },
    required: [],
  },
  async handler(params: Record<string, unknown>): Promise<OperationResult> {
    const action = 'plugin_host_restart';
    try {
      const r = await restartCorePluginHost(params.force === true);
      if (r.ok) {
        return {
          success: true,
          action,
          message: 'The plugin host is restarting',
          changes: { ...r.view },
          events: [makeDomainEvent('plugin-host:changed', r.view)],
        };
      }
      const error = r.reason === 'running' ? 'plugin_host_running' : r.reason === 'no_host' ? 'no_plugin_host' : r.reason;
      return {
        success: false,
        action,
        message: r.message,
        error,
        remediation: mkRemediation('validation_failed', {
          reason: r.message,
          fix: r.reason === 'running' ? 'Pass force=true to restart a running host.' : r.reason === 'busy' ? 'Try again in a moment.' : 'See plugin_host_status.',
          retryable: r.reason === 'busy',
        }),
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, action, message: 'Could not restart the plugin host', error: msg, remediation: mkRemediation('engine_unreachable', { retryable: true }) };
    }
  },
};

export const pluginHostTools: ToolDefinition[] = [pluginHostStatus, pluginHostRestart];
