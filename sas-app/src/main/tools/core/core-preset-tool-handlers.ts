/**
 * S-639 B3 (D-499 headless parity): a synth track's Surge XT preset on a project of the engine core:
 * `dsl_shuffle_preset` and `dsl_set_preset` (preset-tools.ts). The legacy replies (the same progress steps, words and
 * next steps), through the owning panel's routed host methods (core-panel-route.ts): `shufflePreset`,
 * `loadSynthPlugin`, `setPluginState`, `getSceneData` / `setSceneData`. `dsl_list_presets` reads the preset library
 * of the machine only, so it runs as it is (tool-core-classification.ts).
 *
 * Differences, on purpose:
 *   - no music-DB read or write (D-488): the legacy read `tracks.role / midi_data / preset_state / prompt` and wrote
 *     `tracks.preset_state` plus a sound-history row. On a core project the slot's state IS the durable sound (saved
 *     with the package), the role, prompt and notes come from the document and the panel's data (as the panel's own
 *     shuffle reads them), and the preset's name rides the panel's `track:<id>:presetName` / `presetCategory`, which
 *     is where the previous preset name is read from;
 *   - `dsl_shuffle_preset` is the panel's own shuffle (its semantic pick, its category from the role and notes, its
 *     three attempts); a track with no role draws from the `synth` category instead of being refused;
 *   - an instrument that is not the default Surge XT is refused in words (Surge presets do not apply to it); a track
 *     with no instrument gets Surge XT first, as the legacy did;
 *   - the panel's ownership rule: a track no panel owns is refused in words (S-497).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { ShufflePresetResult } from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { findCoreTrack } from '../../services/core-document';
import { startAsyncJob } from '../../services/async-job-helper';
import { findTrackBySelector } from '../lib/prerequisites';
import { coreDocOr, coreOwnedTrack, hostErrorText, invokeOwnerHost } from './core-panel-route';

export type CorePresetToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

const SURGE = 'Surge XT';

function dependsOnOf(params: Record<string, unknown>): string[] | undefined {
  const raw = params.dependsOn;
  return Array.isArray(raw) && raw.every((d) => typeof d === 'string') ? (raw as string[]) : undefined;
}

/** The scene a core track is in (the panel's data scope), or null. */
function sceneOf(trackId: string): string | null {
  const d = coreDocOr('preset');
  if (!d.ok) return null;
  return findCoreTrack(d.doc.project, trackId)?.scene.id ?? null;
}

/** The panel's record of the track's current preset name (what the legacy read from `tracks.preset_state`). */
async function previousPresetName(owner: string, trackId: string): Promise<string | undefined> {
  const sceneId = sceneOf(trackId);
  if (!sceneId) return undefined;
  try {
    const v = await invokeOwnerHost<unknown>(owner, 'getSceneData', [sceneId, `track:${trackId}:presetName`]);
    return typeof v === 'string' && v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

const dslShufflePreset: CorePresetToolHandler = async (params) => {
  const action = 'shuffle_preset';
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
  if (!trackGate.ok) return trackGate.errorResult;
  const { trackId: engineTrackId, trackName } = trackGate;
  const owned = coreOwnedTrack(action, engineTrackId);
  if (!owned.ok) return owned.fail;
  const dependsOn = dependsOnOf(params);
  return startAsyncJob(
    {
      toolName: 'dsl_shuffle_preset',
      metadata: { trackId: engineTrackId, trackName },
      etaSeconds: { min: 1, max: 5 },
      blockingDownstream: ['play_scene'],
      resultLabel: 'preset shuffle',
      dependsOn,
    },
    async (reportProgress) => {
      reportProgress(10, 'Reading current preset state…');
      const previous = await previousPresetName(owned.owner, engineTrackId);
      reportProgress(25, 'Picking new preset…');
      let picked: ShufflePresetResult;
      try {
        const { invalidateParamCache } = await import('../../services/plugin-host-mixins/instrument');
        invalidateParamCache(engineTrackId); // the new patch moves every value
        picked = await invokeOwnerHost<ShufflePresetResult>(owned.owner, 'shufflePreset', [engineTrackId, previous ? [previous] : []]);
      } catch (err: unknown) {
        return { ok: false, error: `Failed to shuffle preset: ${hostErrorText(err)}` };
      }
      reportProgress(100, 'Preset shuffled');
      return {
        ok: true,
        data: {
          success: true,
          action,
          message: `Shuffled preset on "${trackName}" → ${picked.presetName} (${picked.presetCategory})`,
          changes: {
            track: trackName,
            trackId: engineTrackId,
            presetName: picked.presetName,
            presetCategory: picked.presetCategory,
            previousPresetName: previous,
          },
          events: [makeDomainEvent('preset:loaded', { trackId: engineTrackId, presetName: picked.presetName })],
          nextSteps: [
            {
              description: "Try another preset if you don't like this one",
              cli: `sas run dsl_shuffle_preset -p track=${engineTrackId}`,
              mcp: { tool: 'dsl_shuffle_preset', args: { track: engineTrackId } },
              priority: 'primary',
            },
            {
              description: 'Add effects on top of the new preset',
              cli: `sas run rack_apply_random_fx -p trackId=${engineTrackId}`,
              mcp: { tool: 'rack_apply_random_fx', args: { trackId: engineTrackId } },
              priority: 'secondary',
            },
          ],
        },
      };
    }
  );
};

const dslSetPreset: CorePresetToolHandler = async (params) => {
  const action = 'set_preset';
  const presetInput = String(params.preset ?? '');
  const categoryInput = typeof params.category === 'string' && params.category.length > 0 ? params.category : undefined;
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const trackGate = await findTrackBySelector(String(params.track ?? ''), action);
  if (!trackGate.ok) return trackGate.errorResult;
  const { trackId: engineTrackId, trackName } = trackGate;
  const owned = coreOwnedTrack(action, engineTrackId);
  if (!owned.ok) return owned.fail;

  const { EnginePresetService } = await import('../../../music-engine/services/engine-preset-service');
  const { resolvePresetSelection, presetSelectionRefusal } = await import('../preset-tools');
  const presetService = new EnginePresetService();
  const selection = await resolvePresetSelection(presetService, presetInput, categoryInput);
  if (selection.status !== 'resolved') return presetSelectionRefusal(action, selection, presetInput, categoryInput, engineTrackId);
  const resolvedName = selection.name;
  const resolvedCategory = selection.category;

  return startAsyncJob(
    {
      toolName: 'dsl_set_preset',
      metadata: { trackId: engineTrackId, trackName, presetName: resolvedName },
      etaSeconds: { min: 1, max: 5 },
      blockingDownstream: ['play_scene'],
      resultLabel: 'preset change',
      dependsOn: dependsOnOf(params),
    },
    async (reportProgress) => {
      reportProgress(10, 'Reading current preset state…');
      const previous = await previousPresetName(owned.owner, engineTrackId);
      reportProgress(25, `Loading preset "${resolvedName}"…`);
      const preset = await presetService.getPreset(resolvedCategory, resolvedName);
      if (!preset) {
        return {
          ok: false,
          error: `Preset "${resolvedName}" is listed in the manifest but its category file "${resolvedCategory}" could not be loaded. Verify the Surge XT preset library staging under resources/.`,
        };
      }
      const category = preset.category ?? resolvedCategory;

      reportProgress(45, 'Loading Surge XT…');
      const { coreTrackInstrumentKind } = await import('../../services/core-plugin-hosting');
      const inst = await coreTrackInstrumentKind(engineTrackId);
      if (inst.kind === 'other') {
        return {
          ok: false,
          error: `Surge XT presets apply to the default Surge XT synth. "${trackName}" plays "${inst.name}", whose patches are changed in the plugin's own editor; nothing was changed.`,
        };
      }
      const loadedSurge = inst.kind === 'none';
      try {
        if (loadedSurge) await invokeOwnerHost<void>(owned.owner, 'loadSynthPlugin', [engineTrackId, SURGE]);
      } catch (err: unknown) {
        return { ok: false, error: `Failed to load Surge XT on "${trackName}": ${hostErrorText(err).replace(/\.$/, '')}.` };
      }

      reportProgress(70, 'Applying preset state…');
      const { invalidateParamCache } = await import('../../services/plugin-host-mixins/instrument');
      invalidateParamCache(engineTrackId); // the new patch moves every value
      try {
        await invokeOwnerHost<void>(owned.owner, 'setPluginState', [engineTrackId, 0, preset.state]);
      } catch (err: unknown) {
        const why = hostErrorText(err).replace(/\.$/, '');
        // red team B3 NIT: the load above is a change the user keeps; say so
        if (loadedSurge) return { ok: false, error: `Surge XT was loaded on "${trackName}"; its preset was not applied: ${why}.` };
        return { ok: false, error: `Surge XT rejected the preset state for "${trackName}": ${why}.` };
      }

      reportProgress(90, 'Persisting preset state…');
      const sceneId = sceneOf(engineTrackId);
      if (sceneId) {
        try {
          await invokeOwnerHost<void>(owned.owner, 'setSceneData', [sceneId, `track:${engineTrackId}:presetName`, preset.name]);
          await invokeOwnerHost<void>(owned.owner, 'setSceneData', [sceneId, `track:${engineTrackId}:presetCategory`, category]);
        } catch (err: unknown) {
          // as the legacy's preset_state persist: the sound is applied, only its label was not kept
          console.warn(`[set_preset] Recording the preset name failed (non-fatal): ${hostErrorText(err)}`);
        }
      }

      reportProgress(100, 'Preset set');
      return {
        ok: true,
        data: {
          success: true,
          action,
          message: `Set preset on "${trackName}" → ${preset.name} (${category})`,
          changes: { track: trackName, trackId: engineTrackId, presetName: preset.name, presetCategory: category, previousPresetName: previous },
          events: [makeDomainEvent('preset:loaded', { trackId: engineTrackId, presetName: preset.name })],
          nextSteps: [
            {
              description: 'Browse other presets if this one is not quite right',
              cli: `sas run dsl_list_presets -p category="${category}"`,
              mcp: { tool: 'dsl_list_presets', args: { category } },
              priority: 'primary',
            },
            {
              description: 'Add effects on top of the new preset',
              cli: `sas run rack_apply_random_fx -p trackId=${engineTrackId}`,
              mcp: { tool: 'rack_apply_random_fx', args: { trackId: engineTrackId } },
              priority: 'secondary',
            },
          ],
        },
      };
    }
  );
};

/** The S-639 B3 preset tools' core handlers (spread into CORE_TOOL_HANDLERS). */
export const CORE_PRESET_TOOL_HANDLERS: Readonly<Record<string, CorePresetToolHandler>> = {
  dsl_shuffle_preset: dslShufflePreset,
  dsl_set_preset: dslSetPreset,
};
