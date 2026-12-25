/**
 * S-639 B1 (D-499 headless parity): a track's effects by description on a project of the engine core:
 * `dsl_fx_remove`, `dsl_fx_set_bypass` (fx-tools.ts), `dsl_load_fx_chain` (fx-chain-tools.ts) and
 * `rack_apply_random_fx` (rack-operations.ts). The legacy replies, through the owning panel's routed host methods
 * (core-panel-route.ts): `removePlugin`, `setTrackExternalFxEnabled`, `loadTrackExternalFx`.
 *
 * Differences, on purpose:
 *   - no raw-state re-capture into the music DB after an edit (the legacy `refreshTrackExternalFxBlobSafe`): the core
 *     holds the chain and captures a moved slot itself (D-488);
 *   - `dsl_fx_set_bypass` switches an External effect (the panel's `setTrackExternalFxEnabled`, as the panel's own
 *     bypass does); a slot that is not an effect is refused in the host's words;
 *   - the panel's ownership rule: a track no panel owns is refused in words (S-497).
 * `dsl_get_random_fx_chain` reads a folder of the machine only, so it runs as it is (tool-core-classification.ts).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { findFxBySelector, findTrackBySelector } from '../lib/prerequisites';
import { startAsyncJob } from '../../services/async-job-helper';
import { coreDocOr, coreOwnedTrack, hostErrorText, invokeOwnerHost } from './core-panel-route';

export type CoreFxToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

function engineFail(action: string, message: string, reason: string): OperationResult {
  const base = mkRemediation('engine_unreachable', { reason });
  return { success: false, action, message, error: reason, remediation: base, suggestion: remediationToSuggestion(base) };
}

const dslFxRemove: CoreFxToolHandler = async (params) => {
  const action = 'dsl_fx_remove';
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const fx = await findFxBySelector(String(params.track ?? ''), String(params.fx ?? ''), action);
  if (!fx.ok) return fx.errorResult;
  const owned = coreOwnedTrack(action, fx.trackId);
  if (!owned.ok) return owned.fail;
  try {
    // the legacy removes the slot at its index whatever it holds (engine.removePlugin): the panel's removePlugin
    await invokeOwnerHost<void>(owned.owner, 'removePlugin', [fx.trackId, fx.fxIndex]);
  } catch (err: unknown) {
    return engineFail(action, 'Failed to remove plugin', `The new engine refused the plugin remove on '${fx.trackName}': ${hostErrorText(err)}.`);
  }
  const { invalidateParamCache } = await import('../../services/plugin-host-mixins/instrument');
  invalidateParamCache(fx.trackId);
  return {
    success: true,
    action,
    message: `Removed ${fx.fxName} from "${fx.trackName}"`,
    changes: { trackId: fx.trackId, trackName: fx.trackName, fxId: fx.fxId, fxName: fx.fxName, fxFamily: fx.fxFamily ?? null, fxIndex: fx.fxIndex },
  };
};

const dslFxSetBypass: CoreFxToolHandler = async (params) => {
  const action = 'dsl_fx_set_bypass';
  if (typeof params.bypassed !== 'boolean') {
    const base = mkRemediation('validation_failed', { reason: '`bypassed` must be a boolean.' });
    return { success: false, action, message: '`bypassed` must be a boolean', error: 'Invalid input', remediation: base, suggestion: remediationToSuggestion(base) };
  }
  const bypassed = params.bypassed;
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const fx = await findFxBySelector(String(params.track ?? ''), String(params.fx ?? ''), action);
  if (!fx.ok) return fx.errorResult;
  const owned = coreOwnedTrack(action, fx.trackId);
  if (!owned.ok) return owned.fail;
  try {
    await invokeOwnerHost<void>(owned.owner, 'setTrackExternalFxEnabled', [fx.trackId, fx.fxIndex, !bypassed]);
  } catch (err: unknown) {
    return engineFail(action, 'Failed to set bypass', `The new engine refused the bypass on '${fx.trackName}': ${hostErrorText(err)}.`);
  }
  return {
    success: true,
    action,
    message: `${bypassed ? 'Bypassed' : 'Enabled'} ${fx.fxName} on "${fx.trackName}"`,
    changes: { trackId: fx.trackId, trackName: fx.trackName, fxId: fx.fxId, fxName: fx.fxName, fxIndex: fx.fxIndex, bypassed },
  };
};

/**
 * The C++ engine's `plugin.load {pluginName}` looks a plugin up by NAME (the legacy tools pass the chain file's base
 * name); the core's load takes the scan's id. So a name the scan lists as an effect (its id exactly, else its name
 * case-insensitively) becomes that effect's pluginId. Several effects of one name resolve deterministically: VST3, then
 * AU, then any other format, then the lowest pluginId (red team B1 NIT). A name the scan lists only as an instrument,
 * or not at all, is refused in words before any host call.
 */
export async function fxIdForName(name: string): Promise<{ ok: true; pluginId: string } | { ok: false; error: string }> {
  const { pluginScanCache } = await import('../../services/plugin-scan-cache');
  const fx = await pluginScanCache.getAvailableFx();
  const byId = fx.find((d) => d.pluginId === name);
  if (byId) return { ok: true, pluginId: byId.pluginId };
  const lowered = name.toLowerCase();
  const rank = (t: string): number => (t === 'vst3' ? 0 : t === 'au' ? 1 : 2);
  const hits = fx
    .filter((d) => d.name.toLowerCase() === lowered)
    .sort((a, b) => rank(a.type) - rank(b.type) || (a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0));
  if (hits.length > 0) return { ok: true, pluginId: hits[0].pluginId };
  const instrument = await pluginScanCache.getInstrumentByName(name).catch(() => undefined);
  if (instrument) return { ok: false, error: `'${name}' is an instrument, not an effect; set it with rack_set_instrument` };
  return { ok: false, error: `no installed effect is named '${name}' (sas run fx_list_plugins lists the installed effects)` };
}

function expandHomePath(filePath: string): string {
  if (filePath.startsWith('~/') || filePath === '~') return path.join(os.homedir(), filePath.slice(1));
  return filePath;
}

/**
 * `dsl_load_fx_chain` on a core project: the legacy recipe (clear the effects from the chain's end when asked, then load the
 * plugin the chain file is named after), each step the owning panel's host method, as an async job.
 */
const dslLoadFxChain: CoreFxToolHandler = async (params) => {
  const track = String(params.track ?? '');
  const clearExisting = params.clearExisting === true;
  const chainPath = expandHomePath(String(params.chainPath ?? ''));
  const d = coreDocOr('load_fx_chain');
  if (!d.ok) return d.fail;
  const trackCheck = await findTrackBySelector(track, 'load_fx_chain');
  if (!trackCheck.ok) return trackCheck.errorResult;
  if (!fs.existsSync(chainPath)) {
    return { success: false, action: 'load_fx_chain', message: `FX Chain file not found: ${chainPath}`, error: 'File does not exist', suggestion: 'Check the chainPath. Paths starting with ~/ are expanded to the home directory.' };
  }
  const owned = coreOwnedTrack('load_fx_chain', trackCheck.trackId);
  if (!owned.ok) return owned.fail;
  const depsRaw = params.dependsOn;
  const dependsOn = Array.isArray(depsRaw) && depsRaw.every((x) => typeof x === 'string') ? (depsRaw as string[]) : undefined;
  return startAsyncJob(
    {
      toolName: 'dsl_load_fx_chain',
      metadata: { trackId: trackCheck.trackId, trackName: trackCheck.trackName, chainPath, clearExisting },
      etaSeconds: { min: 1, max: 8 },
      blockingDownstream: ['play_scene'],
      resultLabel: 'FX chain load',
      ...(dependsOn ? { dependsOn } : {}),
    },
    async (reportProgress) => {
      const { invalidateParamCache } = await import('../../services/plugin-host-mixins/instrument');
      // resolved BEFORE the clear, so an unknown name removes nothing (red team B1 NIT)
      const presetName = path.basename(chainPath, '.RfxChain');
      let resolved: Awaited<ReturnType<typeof fxIdForName>>;
      try {
        resolved = await fxIdForName(presetName);
      } catch (err: unknown) {
        // a scan-cache failure (red team B3 NIT): the same sentence, nothing touched
        resolved = { ok: false, error: `the plugin scan could not be read (${hostErrorText(err)})` };
      }
      // #617 (D-872): an effect this machine does not have is said so plainly, never skipped
      if (!resolved.ok) return { ok: false, error: `The effect '${presetName}' isn't available: ${resolved.error}; nothing was removed or loaded` };
      if (clearExisting) {
        reportProgress(15, 'Clearing existing FX…');
        const now = coreOwnedTrack('load_fx_chain', trackCheck.trackId);
        if (!now.ok) return { ok: false, error: `Could not read the plugin chain of ${trackCheck.trackName} to clear it; nothing was removed or loaded` };
        // The instrument stays: without it the track would be silent, whatever effect it gets.
        const instruments = await (await import('../../services/core-plugin-hosting')).instrumentsIn(d.doc, now.track);
        const effects = now.track.chain.flatMap((_, i) => (instruments.includes(i) ? [] : [i])).reverse();
        const total = effects.length;
        let removed = 0;
        for (const i of effects) {
          try {
            await invokeOwnerHost<void>(owned.owner, 'removePlugin', [trackCheck.trackId, i]);
          } catch (err: unknown) {
            if (removed > 0) invalidateParamCache(trackCheck.trackId);
            return {
              ok: false,
              error: `Could not remove plugin ${i} from ${trackCheck.trackName} while clearing its chain (${hostErrorText(err)}); ${removed} of ${total} removed, the new chain was NOT loaded`,
            };
          }
          removed++;
        }
        invalidateParamCache(trackCheck.trackId);
      }
      reportProgress(60, 'Loading FX chain plugin…');
      try {
        await invokeOwnerHost(owned.owner, 'loadTrackExternalFx', [trackCheck.trackId, resolved.pluginId]);
      } catch (err: unknown) {
        return { ok: false, error: `Failed to load FX chain: ${chainPath}: ${hostErrorText(err)}` };
      }
      reportProgress(100, 'FX chain loaded');
      return {
        ok: true,
        data: { success: true, action: 'load_fx_chain', message: `Loaded FX chain: ${presetName}`, changes: { track, chainFile: chainPath, presetName, fxCount: 1 } },
      };
    }
  );
};

/** `rack_apply_random_fx` on a core project: one random preset per category, each loaded as an effect by the panel. */
const rackApplyRandomFx: CoreFxToolHandler = async (params) => {
  const action = 'rack_apply_random_fx';
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  let trackId = typeof params.trackGuid === 'string' && params.trackGuid !== '' ? params.trackGuid : undefined;
  if (!trackId && typeof params.trackIndex === 'number') {
    // the legacy index is the engine's track list order: the document's track order on a core project
    const { coreTracks } = await import('../../services/core-document');
    trackId = coreTracks(d.doc.project)[params.trackIndex]?.track.id;
  }
  if (!trackId) return { success: false, action, message: 'Track identifier required', error: 'Either trackGuid or trackIndex must be provided' };
  if (!coreTrackExists(d.doc, trackId)) {
    const found = await findTrackBySelector(trackId, action);
    if (!found.ok) return found.errorResult;
    trackId = found.trackId;
  }
  const owned = coreOwnedTrack(action, trackId);
  if (!owned.ok) return owned.fail;
  const { getRandomPresetFromCategory } = await import('../rack-operations');
  const loadedFx: string[] = [];
  // #617 (D-872): every pick that did not load is named in the reply, never skipped in silence: "isn't available" when
  // no installed effect has its name (the preset map's REAPER/Cockos effects on the core engine), else the refusal.
  const notLoaded: Array<{ category: string; effect: string; available: boolean; reason: string }> = [];
  for (const category of ['EQ', 'Distortion', 'Delay', 'Reverb', 'Compressor']) {
    const presetPath = await getRandomPresetFromCategory(category);
    if (!presetPath) continue;
    const fxName = path.basename(presetPath, '.RfxChain');
    let resolved: Awaited<ReturnType<typeof fxIdForName>>;
    try {
      resolved = await fxIdForName(fxName);
    } catch (err: unknown) {
      resolved = { ok: false, error: `the plugin scan could not be read (${hostErrorText(err)})` };
    }
    if (!resolved.ok) {
      notLoaded.push({ category, effect: fxName, available: false, reason: resolved.error });
      console.warn(`[CoreFx] rack_apply_random_fx: ${category} (${fxName}) isn't available: ${resolved.error}`);
      continue;
    }
    try {
      await invokeOwnerHost(owned.owner, 'loadTrackExternalFx', [trackId, resolved.pluginId]);
      loadedFx.push(`${category}: ${fxName}`);
    } catch (err: unknown) {
      notLoaded.push({ category, effect: fxName, available: true, reason: hostErrorText(err) });
      console.warn(`[CoreFx] rack_apply_random_fx: ${category} (${fxName}) was not loaded: ${hostErrorText(err)}`);
    }
  }
  const said = notLoaded.map((n) => (n.available ? `${n.category} '${n.effect}' couldn't be loaded (${n.reason})` : `${n.category} '${n.effect}' isn't available on this machine`));
  const changes = { trackId, loadedFx, fxCount: loadedFx.length, ...(notLoaded.length ? { notLoaded } : {}) };
  if (loadedFx.length === 0 && notLoaded.length > 0) {
    return {
      success: false,
      action,
      message: `No random effect could be added: ${said.join('; ')}`,
      error: notLoaded.every((n) => !n.available) ? 'FX_NOT_AVAILABLE' : 'FX_NOT_LOADED',
      suggestion: 'The preset map names effects this machine does not have (or that did not load); add an installed effect with fx_add_plugin (fx_list_plugins lists them).',
      changes,
    };
  }
  return {
    success: true,
    action,
    message: `Applied random FX presets (${loadedFx.length} loaded)${said.length ? `; ${said.join('; ')}` : ''}`,
    changes,
  };
};

function coreTrackExists(doc: import('../../services/core-document').CoreDocument, id: string): boolean {
  return doc.project.decks.some((deck) => deck.scenes.some((s) => s.tracks.some((t) => t.id === id)));
}

/** The S-639 B1 effect tools' core handlers (spread into CORE_TOOL_HANDLERS). */
export const CORE_FX_TOOL_HANDLERS: Readonly<Record<string, CoreFxToolHandler>> = {
  dsl_fx_remove: dslFxRemove,
  dsl_fx_set_bypass: dslFxSetBypass,
  dsl_load_fx_chain: dslLoadFxChain,
  rack_apply_random_fx: rackApplyRandomFx,
};
