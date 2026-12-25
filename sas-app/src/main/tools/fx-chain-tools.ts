/**
 * FX Chain Tools
 *
 * Tools for loading and managing FX Chain presets.
 * Migrated from src/mcp-server/dsl/tools/fx-chain-tools.ts
 * Rewritten to use EngineClient instead of callLua bridge.
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { findTrackBySelector } from './lib/prerequisites';
import { startAsyncJob } from '../services/async-job-helper';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

function expandHomePath(filePath: string): string {
  if (filePath.startsWith('~/') || filePath === '~') {
    return path.join(os.homedir(), filePath.slice(1));
  }
  return filePath;
}

export const dsl_load_fx_chain: ToolDefinition = {
  name: 'dsl_load_fx_chain',
  deferLoading: true,
  cli: {
    command: 'fx load',
    examples: [
      'sas fx load --track-id Bass --chain-path reverb-hall',
      'sas run dsl_load_fx_chain -p trackId=Bass -p chainPath=reverb-hall',
    ],
  },
  description: `Load a .RfxChain preset file onto a track: the effect the file is named after is added (the file's name picks the effect; its contents are not parsed, so one effect per call).

WHEN TO USE: User points at a specific .RfxChain file they want on a track ("load this FX chain onto drums"). Also used internally by dsl_get_random_fx_chain and rack_apply_random_fx.
WHEN NOT TO USE: For adding a single plugin by id, use fx_add_plugin. For a random curated chain, use rack_apply_random_fx.
INPUTS: track="Drums" (name or engine id, required), chainPath="~/FXChains/MyChain.RfxChain" (tilde-expanded, required), clearExisting=false (optional boolean — takes the track's effects away first; its instrument stays).
OUTPUTS: success → { changes: { track, preset, clearExisting } }. Failure → { suggestion, changes.availableTracks } (bad track) or { suggestion } pointing at the path format (file missing).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', aliases: ['trackId', 'trackGuid'], description: 'Track selector (name, ID, or index; also accepts `trackId` / `trackGuid` from `sas track list`)' },
      chainPath: { type: 'string', description: 'Path to the .RfxChain file' },
      clearExisting: { type: 'boolean', description: 'Clear existing FX before loading chain (default: false)' },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this load depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['track', 'chainPath'],
  },
  async handler(params): Promise<OperationResult> {
    const track = params.track as string;
    const clearExisting = (params.clearExisting as boolean) ?? false;
    const chainPath = expandHomePath(params.chainPath as string);

    // (1) Sync track-resolution gate.
    const trackCheck = await findTrackBySelector(track, 'load_fx_chain');
    if (!trackCheck.ok) return trackCheck.errorResult;

    // (2) Sync filesystem check — fail fast.
    if (!fs.existsSync(chainPath)) {
      return {
        success: false,
        action: 'load_fx_chain',
        message: `FX Chain file not found: ${chainPath}`,
        error: 'File does not exist',
        suggestion: 'Check the chainPath. Paths starting with ~/ are expanded to the home directory.',
      };
    }

    // (3) Queue the async work.
    const project = projectBindingService.getCurrentProject();
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'dsl_load_fx_chain',
        metadata: {
          projectId: project?.id,
          trackId: trackCheck.trackId,
          trackName: trackCheck.trackName,
          chainPath,
          clearExisting,
        },
        etaSeconds: { min: 1, max: 8 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'FX chain load',
        dependsOn,
      },
      async (reportProgress) => {
        try {
          const engine = await getSharedEngine();

          // S-468: the RESOLVED engine id (the raw selector, e.g. a display name, used to go to the engine).
          const engineTrackId = trackCheck.trackId;

          // If clearExisting, remove all plugins from the track first.
          // S-468 R9 (L5 audit §2 row 23): a failed list or remove ABORTS before the load. It used to
          // skip the clear and stack the new chain on the old one, then report success.
          if (clearExisting) {
            reportProgress(15, 'Clearing existing FX…');
            const pluginList = await engine.getPluginList(engineTrackId);
            if (!pluginList.ok || !Array.isArray(pluginList.data)) {
              return {
                ok: false,
                error:
                  `Could not read the plugin chain of ${trackCheck.trackName} to clear it ` +
                  `(${pluginList.error ?? 'no plugin list in the reply'}); nothing was removed or loaded`,
              };
            }
            // Remove plugins in reverse order to avoid index shifting
            let removed = 0;
            for (let i = pluginList.data.length - 1; i >= 0; i--) {
              const removeResult = await engine.removePlugin(engineTrackId, i);
              const refused =
                !removeResult.ok ||
                (removeResult.data !== null &&
                  typeof removeResult.data === 'object' &&
                  (removeResult.data as { success?: unknown }).success === false);
              if (refused) {
                if (removed > 0) {
                  const { invalidateParamCache } = await import('../services/plugin-host-mixins/instrument');
                  invalidateParamCache(engineTrackId);
                }
                return {
                  ok: false,
                  error:
                    `Could not remove plugin ${i} from ${trackCheck.trackName} while clearing its chain ` +
                    `(${removeResult.error ?? 'the engine answered success:false'}); ${removed} of ` +
                    `${pluginList.data.length} removed, the new chain was NOT loaded`,
                };
              }
              removed++;
            }
            // The whole chain is gone — any cached synth-parameter table
            // for this track (keyed trackId:pluginIndex) is meaningless.
            const { invalidateParamCache } = await import('../services/plugin-host-mixins/instrument');
            invalidateParamCache(engineTrackId);
          }

          // Extract plugin name from the RfxChain filename and attempt to load
          reportProgress(60, 'Loading FX chain plugin…');
          const presetName = path.basename(chainPath, '.RfxChain');
          const loadResult = await engine.loadPlugin(engineTrackId, presetName);

          if (!loadResult.ok) {
            return {
              ok: false,
              error: `Failed to load FX chain: ${chainPath}: ${loadResult.error || 'Unknown error'}`,
            };
          }

          reportProgress(100, 'FX chain loaded');
          return {
            ok: true,
            data: {
              success: true,
              action: 'load_fx_chain',
              message: `Loaded FX chain: ${presetName}`,
              changes: { track, chainFile: chainPath, presetName, fxCount: 1 },
            },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { ok: false, error: `Failed to load FX chain: ${msg}` };
        }
      },
    );
  },
};

export const dsl_get_random_fx_chain: ToolDefinition = {
  name: 'dsl_get_random_fx_chain',
  deferLoading: true,
  cli: {
    command: 'fx random',
    examples: [
      'sas fx random --category-path "<a path from sas fx categories>"',
      'sas run dsl_get_random_fx_chain -p categoryPath="<a path from sas fx categories>"',
    ],
  },
  description: `Pick a random .RfxChain preset file from a preset-map category. Returns the file path; the caller (usually rack_apply_random_fx) then loads it.

WHEN TO USE: Rarely called by agents directly — exists primarily for the rack_apply_random_fx internal flow. Useful if you want to inspect what would be loaded without actually loading it.
WHEN NOT TO USE: To load a random preset, use rack_apply_random_fx instead (single call). For a specific preset by name or path, use dsl_load_fx_chain.
INPUTS: categoryPath (required: a folder with chain files, as in the effects that dsl_get_preset_categories answers with). excludePreset (optional): the name of one not to pick.
OUTPUTS: success → { changes: { filePath, fileName, presetName, totalFiles, availableFiles } }; filePath is what dsl_load_fx_chain takes as chainPath. Failure → { error } when the folder is empty or is not there.`,
  inputSchema: {
    type: 'object',
    properties: {
      categoryPath: { type: 'string', description: 'Full path to the category directory (supports ~ expansion)' },
      excludePreset: { type: 'string', description: 'Preset name to exclude from selection (optional)' },
    },
    required: ['categoryPath'],
  },
  async handler(params): Promise<OperationResult> {
    const excludePreset = params.excludePreset as string | undefined;
    const categoryPath = expandHomePath(params.categoryPath as string);

    try {
      if (!fs.existsSync(categoryPath)) {
        return { success: false, action: 'get_random_fx_chain', message: `Directory not found: ${categoryPath}`, error: 'Directory does not exist' };
      }
      const stats = fs.statSync(categoryPath);
      if (!stats.isDirectory()) {
        return { success: false, action: 'get_random_fx_chain', message: `Path is not a directory: ${categoryPath}`, error: 'Not a directory' };
      }

      const allFiles = fs.readdirSync(categoryPath).filter((f: string) => f.endsWith('.RfxChain'));
      if (allFiles.length === 0) {
        return { success: false, action: 'get_random_fx_chain', message: `No RfxChain files found in ${categoryPath}`, error: 'No RfxChain files' };
      }

      let availableFiles = allFiles;
      if (excludePreset) {
        const excludeFileName = excludePreset.endsWith('.RfxChain') ? excludePreset : `${excludePreset}.RfxChain`;
        availableFiles = allFiles.filter((f: string) => f !== excludeFileName);
        if (availableFiles.length === 0) availableFiles = allFiles;
      }

      const randomIndex = Math.floor(Math.random() * availableFiles.length);
      const selectedFile = availableFiles[randomIndex];
      const fullPath = path.join(categoryPath, selectedFile);
      const presetName = path.basename(selectedFile, '.RfxChain');

      return {
        success: true,
        action: 'get_random_fx_chain',
        message: `Selected random preset: ${presetName}`,
        changes: { filePath: fullPath, fileName: selectedFile, presetName, totalFiles: allFiles.length, availableFiles: availableFiles.length },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'get_random_fx_chain', message: 'Failed to get random FX chain', error: msg };
    }
  },
};

export const dsl_get_preset_categories: ToolDefinition = {
  name: 'dsl_get_preset_categories',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'fx categories',
    examples: [
      'sas fx categories',
      'sas --json fx categories',
    ],
  },
  description: `List what the preset map (SAS_Preset_Map) has: the categories of its instrument presets, and the folders with effect chains that rack_apply_random_fx and dsl_get_random_fx_chain pick from.

WHEN TO USE: Before calling rack_apply_random_fx or dsl_get_random_fx_chain when you're unsure which categories are installed. Also useful for answering "what instrument types are available?" from the user.
WHEN NOT TO USE: For preset NAMES within a category, this tool doesn't expose that; call dsl_get_random_fx_chain (which picks one and returns its path). For synth presets inside Surge XT, use shuffle_preset. For Surge XT SYNTH preset names/categories use dsl_list_presets + dsl_set_preset instead (a DIFFERENT preset universe).
INPUTS: No parameters.
OUTPUTS: success → { changes: { categories: [...names], count, effects: [{ category, path }] } }. Without a preset map on this computer both lists are empty.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    try {
      // Import from the shared services location
      const { rfxChainPresetService } = await import('../../services/rfxchain-preset-service') as { rfxChainPresetService: { getAllUniqueCategories(): string[] } };
      const categories = rfxChainPresetService.getAllUniqueCategories();
      const effects = (await import('./rack-operations')).effectChainFolders();
      return {
        success: true,
        action: 'get_preset_categories',
        message: `Found ${categories.length} preset categories and ${effects.length} folders with effect chains`,
        changes: { categories, count: categories.length, effects },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'get_preset_categories', message: 'Failed to get preset categories', error: msg };
    }
  },
};

export const fxChainTools: ToolDefinition[] = [
  dsl_load_fx_chain,
  dsl_get_random_fx_chain,
  dsl_get_preset_categories,
];
