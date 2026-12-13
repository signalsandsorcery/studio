/**
 * FX Tools — Universal Domain Handle (Phase 1)
 *
 * Selector-driven FX-instance tools that mirror the UI's FX-rack actions
 * but accept human descriptions instead of opaque pluginIds:
 *
 *   "remove the reverb from the bass track"          → dsl_fx_remove
 *   "bypass the eq on the lead"                      → dsl_fx_set_bypass
 *   "set the wet on the bass delay to 0.3"           → dsl_fx_set_param
 *
 * Both legs (track, fx) flow through the EntityResolver so an ambiguous
 * selector returns a structured `clarification` envelope instead of
 * silently picking the wrong plugin. Compare to the existing
 * `fx_rack_*` family, which is id-only and expects the caller to know
 * the engine's plugin index.
 */

import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { findFxBySelector, requireProjectAsync } from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';

// ---------------------------------------------------------------------------
// dsl_fx_remove
// ---------------------------------------------------------------------------

export const dsl_fx_remove: ToolDefinition = {
  name: 'dsl_fx_remove',
  cli: {
    command: 'fx remove',
    examples: [
      'sas fx remove --track Bass --fx reverb',
      'sas run dsl_fx_remove -p track=Bass -p fx="second reverb"',
    ],
  },
  description: `Remove an FX plugin from a track's rack, selected by description ("reverb", "second delay") rather than opaque pluginId.

WHEN TO USE: User says "remove the reverb from the bass track", "take the delay off the lead", "get rid of the EQ on drums". The tool resolves BOTH the track and the FX plugin from human descriptions.
WHEN NOT TO USE: For toggling enable/disable, use dsl_fx_set_bypass. For tweaking a parameter, use dsl_fx_set_param. For loading new FX, use dsl_load_fx_chain. If the caller already knows the plugin's engine index, dsl_remove_plugin (fx-rack-tools) is the id-based path.
INPUTS: track="Bass" (selector), fx="reverb" (selector — accepts a family name like "reverb"/"delay"/"eq", a position-qualified phrase like "second reverb"/"last delay", or a substring of the plugin name).
OUTPUTS: success → { changes: { trackId, trackName, fxId, fxName, fxFamily, fxIndex } }. Failure → structured remediation: 'no_project_bound', 'track_not_found', 'clarification_needed' (when track or fx selector is ambiguous — payload includes the candidate list), 'validation_failed' (when no fx matches on this track), or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID).',
      },
      fx: {
        type: 'string',
        aliases: ['fxId', 'pluginId'],
        description:
          'FX selector — family name ("reverb"), position-qualified ("second delay"), plugin substring, or engine plugin id.',
      },
    },
    required: ['track', 'fx'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string', description: 'Engine track id' },
      trackName: { type: 'string', description: 'Resolved track display name' },
      fxId: { type: 'string', description: 'Engine plugin id that was removed' },
      fxName: { type: 'string', description: 'Plugin display name' },
      fxFamily: { type: 'string', description: 'Canonical family token (reverb / delay / …)' },
      fxIndex: { type: 'number', description: 'Position in the rack before removal' },
    },
    required: ['trackId', 'trackName', 'fxId', 'fxIndex'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_fx_remove';
    const trackSelector = String(params.track ?? '');
    const fxSelector = String(params.fx ?? '');

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const fxGate = await findFxBySelector(trackSelector, fxSelector, action);
    if (!fxGate.ok) return fxGate.errorResult;

    try {
      const engine = await getSharedEngine();
      const result = await engine.removePlugin(fxGate.trackId, fxGate.fxIndex);
      if (!result.ok) {
        const base = mkRemediation('engine_unreachable', {
          reason: `Engine rejected plugin remove on '${fxGate.trackName}': ${result.error ?? 'unknown'}.`,
        });
        return {
          success: false,
          action,
          message: 'Failed to remove plugin',
          error: result.error ?? 'engine error',
          remediation: base,
          suggestion: remediationToSuggestion(base),
        };
      }
      // Removing a plugin shifts later plugin indices — drop the cached
      // synth-parameter table (keyed trackId:pluginIndex) before anything
      // writes through a stale index.
      const { invalidateParamCache } = await import('../services/plugin-host-mixins/instrument');
      invalidateParamCache(fxGate.trackId);
      // Keep the durable external-FX blob honest (removed inserts must not
      // resurrect on the next reopen replay — track-external-fx-service.ts).
      const { refreshTrackExternalFxBlobSafe } = await import('../services/track-external-fx-service');
      await refreshTrackExternalFxBlobSafe(fxGate.trackId);
      return {
        success: true,
        action,
        message: `Removed ${fxGate.fxName} from "${fxGate.trackName}"`,
        changes: {
          trackId: fxGate.trackId,
          trackName: fxGate.trackName,
          fxId: fxGate.fxId,
          fxName: fxGate.fxName,
          fxFamily: fxGate.fxFamily ?? null,
          fxIndex: fxGate.fxIndex,
        },
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const base = mkRemediation('engine_unreachable', {
        reason: `Plugin removal threw: ${msg}`,
      });
      return {
        success: false,
        action,
        message: `Failed to remove plugin: ${msg}`,
        error: msg,
        remediation: base,
        suggestion: remediationToSuggestion(base),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// dsl_fx_set_bypass
// ---------------------------------------------------------------------------

export const dsl_fx_set_bypass: ToolDefinition = {
  name: 'dsl_fx_set_bypass',
  cli: {
    command: 'fx bypass',
    examples: [
      'sas fx bypass --track Bass --fx reverb --bypassed true',
      'sas run dsl_fx_set_bypass -p track=Lead -p fx=delay -p bypassed=false',
    ],
  },
  description: `Bypass (or un-bypass) an FX plugin on a track, selected by description.

WHEN TO USE: User says "bypass the reverb on bass", "turn off the delay on the lead", "enable the EQ on drums", "mute the chorus".
WHEN NOT TO USE: For removing the plugin entirely, use dsl_fx_remove. For changing a knob/value, use dsl_fx_set_param.
INPUTS: track="Bass" (selector), fx="reverb" (selector), bypassed=true|false.
OUTPUTS: success → { changes: { trackId, trackName, fxId, fxName, bypassed } }. Failure → 'no_project_bound', 'track_not_found', 'clarification_needed', 'validation_failed', or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', aliases: ['trackId'] },
      fx: { type: 'string', aliases: ['fxId', 'pluginId'] },
      bypassed: { type: 'boolean', description: 'true=bypassed (off), false=active (on)' },
    },
    required: ['track', 'fx', 'bypassed'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string' },
      trackName: { type: 'string' },
      fxId: { type: 'string' },
      fxName: { type: 'string' },
      bypassed: { type: 'boolean' },
    },
    required: ['trackId', 'fxId', 'bypassed'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_fx_set_bypass';
    const trackSelector = String(params.track ?? '');
    const fxSelector = String(params.fx ?? '');
    const bypassed = params.bypassed === true;

    if (typeof params.bypassed !== 'boolean') {
      const base = mkRemediation('validation_failed', {
        reason: '`bypassed` must be a boolean.',
      });
      return {
        success: false,
        action,
        message: '`bypassed` must be a boolean',
        error: 'Invalid input',
        remediation: base,
        suggestion: remediationToSuggestion(base),
      };
    }

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const fxGate = await findFxBySelector(trackSelector, fxSelector, action);
    if (!fxGate.ok) return fxGate.errorResult;

    try {
      const engine = await getSharedEngine();
      // setPluginEnabled is the engine surface; "enabled" is the inverse of
      // the bypassed input ("bypassed=true" → "enabled=false").
      const result = await engine.setPluginEnabled(
        fxGate.trackId,
        fxGate.fxIndex,
        !bypassed,
      );
      if (!result.ok) {
        const base = mkRemediation('engine_unreachable', {
          reason: `Engine rejected bypass on '${fxGate.trackName}': ${result.error ?? 'unknown'}.`,
        });
        return {
          success: false,
          action,
          message: 'Failed to set bypass',
          error: result.error ?? 'engine error',
          remediation: base,
          suggestion: remediationToSuggestion(base),
        };
      }
      // Persist the enabled flag into the external-FX blob (reopen replay).
      const { refreshTrackExternalFxBlobSafe } = await import('../services/track-external-fx-service');
      await refreshTrackExternalFxBlobSafe(fxGate.trackId);
      return {
        success: true,
        action,
        message: `${bypassed ? 'Bypassed' : 'Enabled'} ${fxGate.fxName} on "${fxGate.trackName}"`,
        changes: {
          trackId: fxGate.trackId,
          trackName: fxGate.trackName,
          fxId: fxGate.fxId,
          fxName: fxGate.fxName,
          fxIndex: fxGate.fxIndex,
          bypassed,
        },
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const base = mkRemediation('engine_unreachable', {
        reason: `Bypass call threw: ${msg}`,
      });
      return {
        success: false,
        action,
        message: `Failed to set bypass: ${msg}`,
        error: msg,
        remediation: base,
        suggestion: remediationToSuggestion(base),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// dsl_fx_set_param
// ---------------------------------------------------------------------------

export const dsl_fx_set_param: ToolDefinition = {
  name: 'dsl_fx_set_param',
  cli: {
    command: 'fx param',
    examples: [
      'sas fx param --track Bass --fx delay --param-name wet --value 0.3',
      'sas run dsl_fx_set_param -p track=Lead -p fx=reverb -p paramIndex=0 -p value=0.5',
    ],
  },
  description: `Set a single parameter on an FX plugin, by selector (track + fx descriptions) plus either paramIndex or paramName.

WHEN TO USE: User says "set the wet on the bass delay to 0.3", "turn the reverb size down to 0.5", "set parameter 3 on the lead's EQ to 0.7". Pair with listPluginParameters first when the user names the parameter and you don't already know its index.
WHEN NOT TO USE: For bypass/enable (use dsl_fx_set_bypass). For removing the plugin (use dsl_fx_remove).
INPUTS: track="Bass" (selector), fx="delay" (selector), value=0.3 (normalised 0..1 unless the plugin documents otherwise), AND either paramIndex=0 OR paramName="wet" (case-insensitive substring match against the plugin's parameter list).
OUTPUTS: success → { changes: { trackId, trackName, fxId, fxName, paramIndex, paramName, value } }. Failure → 'no_project_bound', 'track_not_found', 'clarification_needed', 'validation_failed' (paramName unmatched, value out of range), 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', aliases: ['trackId'] },
      fx: { type: 'string', aliases: ['fxId', 'pluginId'] },
      paramIndex: { type: 'number', description: '0-based parameter index. Preferred when known.' },
      paramName: {
        type: 'string',
        description:
          'Parameter name (case-insensitive substring match). Use when paramIndex is unknown.',
      },
      value: { type: 'number', description: 'New parameter value.' },
    },
    required: ['track', 'fx', 'value'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      trackId: { type: 'string' },
      trackName: { type: 'string' },
      fxId: { type: 'string' },
      fxName: { type: 'string' },
      paramIndex: { type: 'number' },
      paramName: { type: 'string' },
      value: { type: 'number' },
    },
    required: ['trackId', 'fxId', 'paramIndex', 'value'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_fx_set_param';
    const trackSelector = String(params.track ?? '');
    const fxSelector = String(params.fx ?? '');
    const paramIndexRaw = params.paramIndex;
    const paramNameRaw = params.paramName;
    const valueRaw = params.value;

    if (typeof valueRaw !== 'number' || !Number.isFinite(valueRaw)) {
      const base = mkRemediation('validation_failed', {
        reason: '`value` must be a finite number.',
      });
      return {
        success: false,
        action,
        message: '`value` must be a finite number',
        error: 'Invalid input',
        remediation: base,
        suggestion: remediationToSuggestion(base),
      };
    }
    const value = valueRaw;

    const hasIndex = typeof paramIndexRaw === 'number' && Number.isInteger(paramIndexRaw);
    const hasName = typeof paramNameRaw === 'string' && paramNameRaw.trim().length > 0;
    if (!hasIndex && !hasName) {
      const base = mkRemediation('validation_failed', {
        reason: 'Pass either `paramIndex` (integer) or `paramName` (string).',
      });
      return {
        success: false,
        action,
        message: 'paramIndex or paramName required',
        error: 'Invalid input',
        remediation: base,
        suggestion: remediationToSuggestion(base),
      };
    }

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const fxGate = await findFxBySelector(trackSelector, fxSelector, action);
    if (!fxGate.ok) return fxGate.errorResult;

    try {
      const engine = await getSharedEngine();

      let resolvedIndex = hasIndex ? (paramIndexRaw as number) : -1;
      let resolvedName: string | undefined = undefined;

      if (!hasIndex) {
        // Resolve paramName → paramIndex by listing the plugin's params.
        const listResult = await engine.listPluginParameters(
          fxGate.trackId,
          fxGate.fxIndex,
        );
        if (!listResult.ok || !listResult.data) {
          const base = mkRemediation('engine_unreachable', {
            reason: `Could not enumerate parameters on ${fxGate.fxName}: ${listResult.error ?? 'unknown'}.`,
          });
          return {
            success: false,
            action,
            message: 'Failed to enumerate plugin parameters',
            error: listResult.error ?? 'engine error',
            remediation: base,
            suggestion: remediationToSuggestion(base),
          };
        }
        const needle = (paramNameRaw as string).toLowerCase();
        const hit = listResult.data.find((p) =>
          (p.name ?? '').toLowerCase().includes(needle),
        );
        if (!hit) {
          const available = listResult.data.map((p) => p.name).filter(Boolean).join(', ');
          const base = mkRemediation('validation_failed', {
            reason: `Parameter '${paramNameRaw}' not found on ${fxGate.fxName}.`,
            fix: `Available parameters: ${available || '(none)'}.`,
          });
          return {
            success: false,
            action,
            message: `Parameter '${paramNameRaw}' not found on ${fxGate.fxName}`,
            error: 'Parameter not found',
            remediation: base,
            suggestion: remediationToSuggestion(base),
            changes: {
              availableParameters: listResult.data.map((p, i) => ({
                index: i,
                name: p.name ?? null,
              })),
            },
          };
        }
        resolvedIndex = listResult.data.indexOf(hit);
        resolvedName = hit.name;
      }

      const setResult = await engine.setPluginParameter(
        fxGate.trackId,
        fxGate.fxIndex,
        resolvedIndex,
        value,
      );
      if (!setResult.ok) {
        const base = mkRemediation('engine_unreachable', {
          reason: `Engine rejected parameter set: ${setResult.error ?? 'unknown'}.`,
        });
        return {
          success: false,
          action,
          message: 'Failed to set plugin parameter',
          error: setResult.error ?? 'engine error',
          remediation: base,
          suggestion: remediationToSuggestion(base),
        };
      }
      // Param tweaks change the plugin's raw state — re-capture the blob.
      const { refreshTrackExternalFxBlobSafe } = await import('../services/track-external-fx-service');
      await refreshTrackExternalFxBlobSafe(fxGate.trackId);
      return {
        success: true,
        action,
        message: `Set ${resolvedName ?? `param[${resolvedIndex}]`} on ${fxGate.fxName} = ${value}`,
        changes: {
          trackId: fxGate.trackId,
          trackName: fxGate.trackName,
          fxId: fxGate.fxId,
          fxName: fxGate.fxName,
          fxIndex: fxGate.fxIndex,
          paramIndex: resolvedIndex,
          paramName: resolvedName ?? null,
          value,
        },
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const base = mkRemediation('engine_unreachable', {
        reason: `setPluginParameter threw: ${msg}`,
      });
      return {
        success: false,
        action,
        message: `Failed to set plugin parameter: ${msg}`,
        error: msg,
        remediation: base,
        suggestion: remediationToSuggestion(base),
      };
    }
  },
};

export const fxTools: ToolDefinition[] = [
  dsl_fx_remove,
  dsl_fx_set_bypass,
  dsl_fx_set_param,
];
