/**
 * S-631 (D-497 parity, D-499 headless): the plugin-parameter tools on a project of the engine core: `fx_list_params`,
 * `fx_set_param` (fx-rack-tools.ts) and `dsl_fx_set_param` (fx-tools.ts). The legacy handlers' replies, over the
 * core's parameter wire (services/core-plugin-params.ts): an External lists Dry Level, Wet Level, then its own
 * automatable parameters by the legacy engine's names; a built-in lists its table. Differences, on purpose:
 *   - no raw-state re-capture after a set (the legacy `refreshTrackExternalFxBlobSafe` writes the music DB): the core
 *     marks the slot moved and captures its state at the next save point itself;
 *   - `fx_set_param` lifts a freeze AFTER the set lands (S-578 R14, as every core sound edit), where the legacy tool
 *     unfroze first; `dsl_fx_set_param` lifts none, as on the legacy engine;
 *   - a slot that is not live answers the core's typed refusal: busy (retryable) or not available (not retryable).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { PluginParameterInfo } from '../../../audio-engine/bridge-interface';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene, findCoreTrack } from '../../services/core-document';
import { corePanelBusOf } from '../../services/core-host-methods';
import { coreParamEngine, coreParamFailure, pickParamBySubstring, type CoreParamFailure } from '../../services/core-plugin-params';
import { findFxBySelector, findTrackBySelector } from '../lib/prerequisites';
import { busContext } from './core-api-gap-handlers';

export type CorePluginParamToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

const NOT_LOADED = 'The project document is not loaded yet.';

function failure(action: string, message: string, f: CoreParamFailure): OperationResult {
  const remediation =
    f.kind === 'busy'
      ? mkRemediation('engine_unreachable', { reason: f.error, retryable: true })
      : f.kind === 'unavailable'
        ? mkRemediation('engine_feature_unavailable', { reason: f.error, retryable: false })
        : f.kind === 'refused'
          ? mkRemediation('validation_failed', { reason: f.error, fix: 'List the parameters first (fx_list_params) and pass an index it shows.', retryable: false })
          : mkRemediation('engine_unreachable', { reason: f.error, retryable: true });
  return { success: false, action, message: `${message}: ${f.error}`, error: f.reason ?? f.error, remediation, suggestion: remediationToSuggestion(remediation) };
}

function invalid(action: string, message: string, error: string): OperationResult {
  return { success: false, action, message, error };
}

/** The track (any track: the agent tools do not check panel ownership, as on the legacy engine) with a plugin. */
async function trackWithPlugin(action: string, selector: unknown): Promise<{ ok: true; trackId: string; trackName: string; slots: number } | { ok: false; fail: OperationResult }> {
  const a = activeCoreDocument();
  if (!a) return { ok: false, fail: { success: false, action, message: NOT_LOADED, error: NOT_LOADED } };
  const found = await findTrackBySelector(String(selector ?? ''), action);
  if (!found.ok) return { ok: false, fail: found.errorResult };
  const place = findCoreTrack(a.doc.project, found.trackId);
  if (!place) return { ok: false, fail: { success: false, action, message: `Track not found: ${String(selector)}`, error: 'track_not_found', remediation: mkRemediation('track_not_found') } };
  if (place.track.chain.length === 0) {
    const remediation = mkRemediation('validation_failed', { reason: `'${place.track.name}' has no plugin.`, fix: 'Load an instrument or an effect on it first.' });
    return { ok: false, fail: { success: false, action, message: `'${place.track.name}' has no plugin`, error: 'track_has_no_plugin', remediation, suggestion: remediationToSuggestion(remediation) } };
  }
  return { ok: true, trackId: place.track.id, trackName: place.track.name || found.trackName, slots: place.track.chain.length };
}

/** Where a parameter is: a slot of a track's chain, or with `panel` one of that panel's bus in the active scene. */
type ParamPlace = { ok: true; id: string; at: string; ids: Record<string, string>; bus: boolean } | { ok: false; fail: OperationResult };

async function paramPlace(action: string, params: Record<string, unknown>): Promise<ParamPlace> {
  if (params.panel === undefined) {
    const t = await trackWithPlugin(action, params.track);
    return t.ok ? { ok: true, id: t.trackId, at: `'${t.trackName}'`, ids: { trackId: t.trackId }, bus: false } : t;
  }
  if (typeof params.track === 'string' && params.track.trim()) return { ok: false, fail: invalid(action, 'Pass track or panel, not both', 'ambiguous_place') };
  const c = await busContext(action, params.panel);
  if (!c.ok) return c;
  const scene = findCoreScene(activeCoreDocument()!.doc.project, c.sceneId)!.scene;
  const { bus } = corePanelBusOf(scene, c.pluginId);
  if (!bus || bus.chain.length === 0) return { ok: false, fail: invalid(action, `The ${c.panel} bus has no effect`, 'bus_has_no_plugin') };
  return { ok: true, id: bus.id, at: `the ${c.panel} bus`, ids: { panel: c.panel, sceneId: c.sceneId }, bus: true };
}

const fxListParams: CorePluginParamToolHandler = async (params) => {
  const action = 'fx_list_params';
  const t = await paramPlace(action, params);
  if (!t.ok) return t.fail;
  const pluginIndex = Number(params.pluginIndex);
  if (!Number.isInteger(pluginIndex) || pluginIndex < 0) return invalid(action, 'pluginIndex must be a non-negative integer', 'Invalid pluginIndex');
  const r = await (await coreParamEngine()).listPluginParameters(t.id, pluginIndex);
  if (!r.ok) return failure(action, 'Failed to read plugin parameters', coreParamFailure(r));
  const list = r.data ?? [];
  return {
    success: true,
    action,
    message: `Plugin ${pluginIndex} on ${t.at} has ${list.length} parameter(s)`,
    changes: { ...t.ids, pluginIndex, parameters: list },
  };
};

const fxSetParam: CorePluginParamToolHandler = async (params) => {
  const action = 'fx_set_param';
  const t = await paramPlace(action, params);
  if (!t.ok) return t.fail;
  const pluginIndex = Number(params.pluginIndex);
  const paramIndex = Number(params.paramIndex);
  const value = Number(params.value);
  if (!Number.isInteger(pluginIndex) || pluginIndex < 0) return invalid(action, 'pluginIndex must be a non-negative integer', 'Invalid pluginIndex');
  if (!Number.isInteger(paramIndex) || paramIndex < 0) return invalid(action, 'paramIndex must be a non-negative integer', 'Invalid paramIndex');
  if (!Number.isFinite(value)) return invalid(action, 'value must be a finite number', 'Invalid value');
  const r = await (await coreParamEngine()).setPluginParameter(t.id, pluginIndex, paramIndex, value);
  if (!r.ok) return failure(action, 'Failed to set parameter', coreParamFailure(r));
  const warnings: string[] = [];
  if (!t.bus) try {
    const { liftCoreFreezeAfterEdit } = await import('../../services/core-track-freeze');
    await liftCoreFreezeAfterEdit(t.id, 'parameter change');
  } catch (err: unknown) {
    warnings.push(err instanceof Error ? err.message : String(err));
  }
  return {
    success: true,
    action,
    message: `Set param ${paramIndex} on plugin ${pluginIndex} of ${t.at} to ${value}`,
    changes: { ...t.ids, pluginIndex, paramIndex, value, ...(warnings.length > 0 ? { warnings } : {}) },
  };
};

const dslFxSetParam: CorePluginParamToolHandler = async (params) => {
  const action = 'dsl_fx_set_param';
  const valueRaw = params.value;
  if (typeof valueRaw !== 'number' || !Number.isFinite(valueRaw)) {
    const base = mkRemediation('validation_failed', { reason: '`value` must be a finite number.' });
    return { success: false, action, message: '`value` must be a finite number', error: 'Invalid input', remediation: base, suggestion: remediationToSuggestion(base) };
  }
  const hasIndex = typeof params.paramIndex === 'number' && Number.isInteger(params.paramIndex);
  const hasName = typeof params.paramName === 'string' && params.paramName.trim().length > 0;
  if (!hasIndex && !hasName) {
    const base = mkRemediation('validation_failed', { reason: 'Pass either `paramIndex` (integer) or `paramName` (string).' });
    return { success: false, action, message: 'paramIndex or paramName required', error: 'Invalid input', remediation: base, suggestion: remediationToSuggestion(base) };
  }
  if (!activeCoreDocument()) return { success: false, action, message: NOT_LOADED, error: NOT_LOADED };
  const fx = await findFxBySelector(String(params.track ?? ''), String(params.fx ?? ''), action);
  if (!fx.ok) return fx.errorResult;
  const engine = await coreParamEngine();
  let index = hasIndex ? (params.paramIndex as number) : -1;
  let name: string | undefined;
  if (!hasIndex) {
    const listed = await engine.listPluginParameters(fx.trackId, fx.fxIndex);
    if (!listed.ok || !listed.data) {
      const f = listed.ok ? { kind: 'engine' as const, error: 'no parameter list', retryable: true } : coreParamFailure(listed);
      return failure(action, 'Failed to enumerate plugin parameters', f);
    }
    const list: PluginParameterInfo[] = listed.data;
    const hit = pickParamBySubstring(list, params.paramName as string);
    if (hit < 0) {
      const available = list.map((p) => p.name).filter(Boolean).join(', ');
      const base = mkRemediation('validation_failed', { reason: `Parameter '${String(params.paramName)}' not found on ${fx.fxName}.`, fix: `Available parameters: ${available || '(none)'}.` });
      return {
        success: false,
        action,
        message: `Parameter '${String(params.paramName)}' not found on ${fx.fxName}`,
        error: 'Parameter not found',
        remediation: base,
        suggestion: remediationToSuggestion(base),
        changes: { availableParameters: list.map((p, i) => ({ index: i, name: p.name ?? null })) },
      };
    }
    index = hit;
    name = list[hit]?.name;
  }
  const set = await engine.setPluginParameter(fx.trackId, fx.fxIndex, index, valueRaw);
  if (!set.ok) return failure(action, 'Failed to set plugin parameter', coreParamFailure(set));
  return {
    success: true,
    action,
    message: `Set ${name ?? `param[${index}]`} on ${fx.fxName} = ${valueRaw}`,
    changes: { trackId: fx.trackId, trackName: fx.trackName, fxId: fx.fxId, fxName: fx.fxName, fxIndex: fx.fxIndex, paramIndex: index, paramName: name ?? null, value: valueRaw },
  };
};

/** The S-631 parameter tools' core handlers (spread into CORE_TOOL_HANDLERS). */
export const CORE_PLUGIN_PARAM_TOOL_HANDLERS: Readonly<Record<string, CorePluginParamToolHandler>> = {
  fx_list_params: fxListParams,
  fx_set_param: fxSetParam,
  dsl_fx_set_param: dslFxSetParam,
};
