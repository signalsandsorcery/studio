/**
 * Headless parity for synth track Simulacrum presets on core projects:
 * `dsl_shuffle_preset` and `dsl_set_preset` (preset-tools.ts), routed through
 * the owning panel's host methods (`shufflePreset`, `loadSynthPlugin`,
 * `setRawPluginState`, `getSceneData` / `setSceneData`).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { ShufflePresetResult } from '../../../shared/types/plugin-sdk.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { findCoreTrack } from '../../services/core-document';
import { DEFAULT_SYNTH } from '../../services/core-plugin-hosting';
import { startAsyncJob } from '../../services/async-job-helper';
import { findTrackBySelector } from '../lib/prerequisites';
import { coreDocOr, coreOwnedTrack, hostErrorText, invokeOwnerHost } from './core-panel-route';
import { recordSynthChange, synthSoundNow } from './core-sound-history-handlers';

export type CorePresetToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

function dependsOnOf(params: Record<string, unknown>): string[] | undefined {
  const raw = params.dependsOn;
  return Array.isArray(raw) && raw.every((d) => typeof d === 'string') ? (raw as string[]) : undefined;
}

function sceneOf(trackId: string): string | null {
  const d = coreDocOr('preset');
  if (!d.ok) return null;
  return findCoreTrack(d.doc.project, trackId)?.scene.id ?? null;
}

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
  const mode = params.mode === 'similar' ? 'similar' : params.mode === 'random' ? 'random' : undefined;
  const category = typeof params.category === 'string' && params.category.trim() ? params.category.trim() : undefined;
  const description = typeof params.description === 'string' && params.description.trim() ? params.description.trim() : undefined;
  const hasOptions = mode !== undefined || category !== undefined || description !== undefined;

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
      const before = { sound: await synthSoundNow(owned.owner, engineTrackId), label: previous };
      reportProgress(25, 'Picking new preset…');
      let picked: ShufflePresetResult;
      try {
        const { invalidateParamCache } = await import('../../services/plugin-host-mixins/instrument');
        invalidateParamCache(engineTrackId);
        const shuffleArgs: unknown[] = hasOptions
          ? [
              engineTrackId,
              previous ? [previous] : [],
              {
                ...(mode ? { mode } : {}),
                ...(category ? { category } : {}),
                ...(description ? { description } : {}),
              },
            ]
          : [engineTrackId, previous ? [previous] : []];
        picked = await invokeOwnerHost<ShufflePresetResult>(owned.owner, 'shufflePreset', shuffleArgs);
      } catch (err: unknown) {
        return { ok: false, error: `Failed to shuffle preset: ${hostErrorText(err)}` };
      }
      await recordSynthChange(action, engineTrackId, before, picked.presetName);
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
    },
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

  const { simulacrumPresetService } = await import('../../../music-engine/services/simulacrum-preset-service');
  const { resolvePresetSelection, presetSelectionRefusal } = await import('../preset-tools');
  const selection = await resolvePresetSelection(simulacrumPresetService, presetInput, categoryInput);
  if (selection.status !== 'resolved') return presetSelectionRefusal(action, selection, presetInput, categoryInput, engineTrackId);
  const resolvedId = selection.id;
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
      const preset = resolvedId
        ? await simulacrumPresetService.loadPresetById(resolvedId)
        : await simulacrumPresetService.getPreset(resolvedCategory, resolvedName);
      if (!preset) {
        return {
          ok: false,
          error: `Preset "${resolvedName}" is listed in the manifest but its patch file could not be loaded. Verify Simulacrum preset staging under resources/presets/Simulacrum/.`,
        };
      }
      const category = preset.category ?? resolvedCategory;
      const displayLabel = preset.badgeName ?? preset.name;

      reportProgress(45, `Loading ${DEFAULT_SYNTH}…`);
      const { coreTrackInstrumentKind } = await import('../../services/core-plugin-hosting');
      const inst = await coreTrackInstrumentKind(engineTrackId);
      if (inst.kind === 'other') {
        return {
          ok: false,
          error: `${DEFAULT_SYNTH} presets apply to the built-in ${DEFAULT_SYNTH} synth. "${trackName}" plays "${inst.name}", whose patches are changed in the plugin's own editor; nothing was changed.`,
        };
      }
      const loadedSynth = inst.kind === 'none';
      try {
        if (loadedSynth) await invokeOwnerHost<void>(owned.owner, 'loadSynthPlugin', [engineTrackId, DEFAULT_SYNTH]);
      } catch (err: unknown) {
        return { ok: false, error: `Failed to load ${DEFAULT_SYNTH} on "${trackName}": ${hostErrorText(err).replace(/\.$/, '')}.` };
      }

      const before = { sound: loadedSynth ? null : await synthSoundNow(owned.owner, engineTrackId), label: previous };
      reportProgress(70, 'Applying preset state…');
      const { invalidateParamCache } = await import('../../services/plugin-host-mixins/instrument');
      invalidateParamCache(engineTrackId);
      try {
        await invokeOwnerHost<void>(owned.owner, 'setRawPluginState', [engineTrackId, 0, preset.stateBase64 ?? preset.state]);
      } catch (err: unknown) {
        const why = hostErrorText(err).replace(/\.$/, '');
        if (loadedSynth) return { ok: false, error: `${DEFAULT_SYNTH} was loaded on "${trackName}"; its preset was not applied: ${why}.` };
        return { ok: false, error: `${DEFAULT_SYNTH} rejected the preset state for "${trackName}": ${why}.` };
      }

      reportProgress(90, 'Persisting preset state…');
      const sceneId = sceneOf(engineTrackId);
      if (sceneId) {
        try {
          if (preset.id) {
            await invokeOwnerHost<void>(owned.owner, 'setSceneData', [sceneId, `track:${engineTrackId}:presetId`, preset.id]);
          }
          await invokeOwnerHost<void>(owned.owner, 'setSceneData', [sceneId, `track:${engineTrackId}:presetName`, displayLabel]);
          await invokeOwnerHost<void>(owned.owner, 'setSceneData', [sceneId, `track:${engineTrackId}:presetCategory`, category]);
        } catch (err: unknown) {
          console.warn(`[set_preset] Recording the preset name failed (non-fatal): ${hostErrorText(err)}`);
        }
      }

      await recordSynthChange(action, engineTrackId, before, displayLabel);
      reportProgress(100, 'Preset set');
      return {
        ok: true,
        data: {
          success: true,
          action,
          message: `Set preset on "${trackName}" → ${displayLabel} (${category})`,
          changes: {
            track: trackName,
            trackId: engineTrackId,
            ...(preset.id ? { presetId: preset.id } : {}),
            presetName: displayLabel,
            presetCategory: category,
            previousPresetName: previous,
          },
          events: [makeDomainEvent('preset:loaded', { trackId: engineTrackId, presetName: displayLabel })],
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
    },
  );
};

export const CORE_PRESET_TOOL_HANDLERS: Readonly<Record<string, CorePresetToolHandler>> = {
  dsl_shuffle_preset: dslShufflePreset,
  dsl_set_preset: dslSetPreset,
};
