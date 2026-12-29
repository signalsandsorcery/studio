/**
 * Preset Tools
 *
 * Headless preset browse, apply, shuffle (random + acoustic-similarity), and
 * cross-project Favorites / Hide-from-Shuffle / User-Preset CRUD over the
 * built-in 3,369-preset Simulacrum library across all 24 unified Signals & Sorcery
 * instrument categories.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { findTrackBySelector, requireProjectAsync } from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import {
  SimulacrumPresetService,
  simulacrumPresetService,
  type SimulacrumPresetSelection,
} from '../../music-engine/services/simulacrum-preset-service';
import { startAsyncJob } from '../services/async-job-helper';

export const dsl_shuffle_preset: ToolDefinition = {
  name: 'dsl_shuffle_preset',
  cli: {
    command: 'track shuffle-preset',
    examples: [
      'sas track shuffle-preset --track Snare',
      'sas run dsl_shuffle_preset -p track=Bass -p mode=similar',
    ],
  },
  description: `Shuffle the built-in Simulacrum preset on a synth track without touching its MIDI clip. Supports both uniform random shuffle and pinned-anchor acoustic-similarity shuffle (mode="similar").

WHEN TO USE: User says "change the sound of the snare", "try a different bass preset", "give me something similar to this lead tone", "I don't like this synth, give me another one". The MIDI stays — only the instrument timbre changes.
WHEN NOT TO USE: For changing the MIDI pattern itself (use dsl_generate_midi). For adding effects on top of the existing preset (use rack_apply_random_fx or fx_add_plugin). For sample tracks or external third-party VST3 instruments (whose patches are changed in their own plugin editor).
INPUTS: track="Snare" (name, GUID, or engine ID, required); mode="random" | "similar" (optional); category="Basses" (optional); description="warm sub bass" (optional).
OUTPUTS: success → { changes: { track, trackId, presetName, presetCategory } } and emits preset:loaded. Failure → structured remediation: 'no_project_bound' if no project is loaded; 'track_not_found' or 'clarification_needed' if the selector doesn't resolve cleanly; 'unsupported_value' if the track hosts an external VST3.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID; also accepts `trackId` / `trackGuid` from `sas track list`)',
      },
      mode: {
        type: 'string',
        enum: ['random', 'similar'],
        description: 'Shuffle strategy: "random" (default) or "similar" (pinned-anchor acoustic cousin search)',
      },
      category: {
        type: 'string',
        description: 'Optional unified preset category override (e.g. "Basses", "Pads", "Keys", "Synths")',
      },
      description: {
        type: 'string',
        description: 'Optional timbre description hint for category selection',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this preset shuffle depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['track'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'The track name that was shuffled' },
      trackId: { type: 'string', description: 'Engine track id' },
      presetName: { type: 'string', description: 'New preset badge name now applied' },
      presetCategory: { type: 'string', description: 'Unified preset category used (e.g. Basses)' },
      previousPresetName: { type: 'string', description: 'The preset that was replaced (if known)' },
    },
    required: ['track', 'trackId', 'presetName', 'presetCategory'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'shuffle_preset';
    const trackSelector = params.track as string;

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const trackGate = await findTrackBySelector(trackSelector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    const depsRaw = params.dependsOn;
    const dependsOn =
      Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
        ? (depsRaw as string[])
        : undefined;

    return startAsyncJob(
      {
        toolName: 'dsl_shuffle_preset',
        metadata: {
          projectId: projectGate.project.id,
          trackId: engineTrackId,
          trackName,
        },
        etaSeconds: { min: 1, max: 5 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'preset shuffle',
        dependsOn,
      },
      async (reportProgress) => {
        try {
          reportProgress(10, 'Reading current preset state…');
          throw new LegacyDatabaseRetiredError(`dsl_shuffle_preset: ${trackName}`);
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { ok: false, error: `Failed to shuffle preset: ${msg}` };
        }
      },
    );
  },
};

export interface PresetRef {
  id?: string;
  name: string;
  badgeName?: string;
  category: string;
}

export type PresetSelection =
  | { status: 'resolved'; id?: string; name: string; badgeName?: string; category: string }
  | { status: 'ambiguous'; matches: PresetRef[] }
  | { status: 'not_found'; categories: string[] }
  | { status: 'unavailable'; error: string };

/**
 * Resolve a preset name or stable ID (`simulacrum:sim_...`, `sim_...`, `user-preset:...`,
 * or display name) against `SimulacrumPresetService`.
 */
export async function resolvePresetSelection(
  service: Pick<SimulacrumPresetService, 'resolvePresetSelection'>,
  presetName: string,
  category?: string,
): Promise<PresetSelection> {
  const sel: SimulacrumPresetSelection = await service.resolvePresetSelection(presetName, category);
  if (sel.status === 'resolved') {
    return {
      status: 'resolved',
      id: sel.preset.id,
      name: sel.preset.name,
      badgeName: sel.preset.badgeName,
      category: sel.preset.category,
    };
  }
  return sel;
}

export function presetSelectionRefusal(
  action: string,
  selection: Exclude<PresetSelection, { status: 'resolved' }>,
  presetInput: string,
  categoryInput: string | undefined,
  engineTrackId: string,
): OperationResult {
  if (selection.status === 'unavailable') {
    const remediation = mkRemediation('unsupported_value', {
      reason: `Simulacrum preset library is unavailable: ${selection.error}`,
      fix: 'Verify the Simulacrum preset library is staged under resources/presets/Simulacrum/.',
    });
    return {
      success: false,
      action,
      message: 'Simulacrum preset library unavailable',
      error: selection.error,
      remediation,
      suggestion: remediationToSuggestion(remediation),
    };
  }

  if (selection.status === 'not_found') {
    const remediation = mkRemediation('unsupported_value', {
      reason: categoryInput
        ? `No preset matching '${presetInput}' exists in category '${categoryInput}'.`
        : `No Simulacrum preset matches '${presetInput}'.`,
      fix: 'Browse the installed presets and retry with a listed name or preset id.',
      cli: `sas run dsl_list_presets -p search="${presetInput}"`,
      mcp: { tool: 'dsl_list_presets', args: { search: presetInput } },
    });
    return {
      success: false,
      action,
      message: `Preset not found: '${presetInput}'`,
      error: 'Preset not found',
      remediation,
      suggestion: remediationToSuggestion(remediation),
      changes: { availableCategories: selection.categories },
      nextSteps: [
        {
          description: 'List installed presets (filter by search/category)',
          cli: `sas run dsl_list_presets -p search="${presetInput}"`,
          mcp: { tool: 'dsl_list_presets', args: { search: presetInput } },
          priority: 'primary',
        },
      ],
    };
  }

  const MAX_OPTIONS = 10;
  const options = selection.matches.slice(0, MAX_OPTIONS).map((m) => ({
    label: m.badgeName ?? `${m.name} (${m.category})`,
    detail: `category=${m.category}${m.id ? ` id=${m.id}` : ''}`,
    cli: `sas run dsl_set_preset -p track=${engineTrackId} -p preset="${m.id ?? m.name}" -p category="${m.category}"`,
    mcp: { tool: 'dsl_set_preset', args: { track: engineTrackId, preset: m.id ?? m.name, category: m.category } },
  }));
  const clarification = {
    question: `Which preset did you mean by "${presetInput}"?`,
    context: `${selection.matches.length} presets match.`,
    options,
  };
  const remediation = mkRemediation('clarification_needed', {
    reason: `'${presetInput}' matches ${selection.matches.length} presets.`,
    fix: 'Pick one of the offered options (pass category or preset id to disambiguate).',
  });
  return {
    success: false,
    action,
    message: clarification.question,
    error: 'Clarification required',
    remediation,
    clarification,
    suggestion: 'Pick one of the listed presets and retry with its category or preset id.',
    changes: {
      candidates: selection.matches.map((m) => ({
        ...(m.id ? { id: m.id } : {}),
        name: m.name,
        category: m.category,
      })),
    },
  };
}

export const dsl_set_preset: ToolDefinition = {
  name: 'dsl_set_preset',
  emits: ['preset:loaded'],
  cli: {
    command: 'track set-preset',
    examples: [
      'sas track set-preset --track Lead --preset "Temple" --category Guitars',
      'sas run dsl_set_preset -p track=Bass -p preset="simulacrum:sim_b8ce1fc84591e758"',
    ],
  },
  description: `Apply a SPECIFIC Simulacrum preset by name or preset ID to a synth track, leaving its MIDI untouched. The deliberate sibling of dsl_shuffle_preset (random/similar pick) — use this when the user names the sound.

WHEN TO USE: User asks for a preset by name or ID ("put Temple on the lead", "use simulacrum:sim_... on bass"), or after browsing with dsl_list_presets.
WHEN NOT TO USE: For "something different / surprise me" (dsl_shuffle_preset). For drum samples (dsl_set_drum_kit). For external VST3 plugins (change patches in the plugin's own editor).
INPUTS: track="Lead" (selector, required); preset="Temple" or "simulacrum:sim_..." (required — case-insensitive, substring accepted when unambiguous); category="Guitars" (optional — restricts lookup to one of the 24 unified categories).
OUTPUTS: success → { changes: { track, trackId, presetId, presetName, presetCategory, previousPresetName } } and emits preset:loaded. Failure → 'unsupported_value' with a dsl_list_presets pointer when no preset matches; 'clarification_needed' when several match.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID; also accepts `trackId` / `trackGuid` from `sas track list`)',
      },
      preset: {
        type: 'string',
        aliases: ['presetName', 'name', 'presetId'],
        description: 'Preset name or stable preset ID (e.g. simulacrum:sim_... or user-preset:...)',
      },
      category: {
        type: 'string',
        description: 'Optional unified preset category (one of the 24 official categories — see dsl_list_presets)',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this preset change depends on. The job queues until every dependency completes; on any failure the job cascade-fails.',
      },
    },
    required: ['track', 'preset'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'The track name the preset was applied to' },
      trackId: { type: 'string', description: 'Engine track id' },
      presetId: { type: 'string', description: 'Stable Simulacrum preset ID' },
      presetName: { type: 'string', description: 'Preset name now applied' },
      presetCategory: { type: 'string', description: 'Unified category the preset came from' },
      previousPresetName: { type: 'string', description: 'The preset that was replaced (if known)' },
    },
    required: ['track', 'trackId', 'presetName', 'presetCategory'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'set_preset';
    const trackSelector = params.track as string;
    const presetInput = params.preset as string;
    const categoryInput =
      typeof params.category === 'string' && params.category.length > 0
        ? (params.category as string)
        : undefined;

    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const trackGate = await findTrackBySelector(trackSelector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    const selection = await resolvePresetSelection(simulacrumPresetService, presetInput, categoryInput);
    if (selection.status !== 'resolved') {
      return presetSelectionRefusal(action, selection, presetInput, categoryInput, engineTrackId);
    }

    const depsRaw = params.dependsOn;
    const dependsOn =
      Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
        ? (depsRaw as string[])
        : undefined;

    return startAsyncJob(
      {
        toolName: 'dsl_set_preset',
        metadata: {
          projectId: projectGate.project.id,
          trackId: engineTrackId,
          trackName,
          presetName: selection.name,
        },
        etaSeconds: { min: 1, max: 5 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'preset change',
        dependsOn,
      },
      async (reportProgress) => {
        try {
          reportProgress(10, 'Reading current preset state…');
          throw new LegacyDatabaseRetiredError(`dsl_set_preset: ${trackName}`);
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { ok: false, error: `Failed to set preset: ${msg}` };
        }
      },
    );
  },
};

export const dsl_list_presets: ToolDefinition = {
  name: 'dsl_list_presets',
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'preset list',
    examples: [
      'sas preset list --search warm',
      'sas run dsl_list_presets -p category=Basses -p limit=20',
    ],
  },
  description: `List the installed built-in Simulacrum synth presets across the 24 unified Signals & Sorcery categories so a specific one can be applied with dsl_set_preset. Read-only.

WHEN TO USE: Before dsl_set_preset when the user's preset name doesn't resolve, or to answer "what bass presets are there?". Filter with category, search, favoritesOnly, or userOnly.
WHEN NOT TO USE: For FX-chain categories — dsl_get_preset_categories lists FX directories, not synth sounds. To apply a random or similar preset, dsl_shuffle_preset needs no browsing.
INPUTS: category="Basses" (optional), search="warm" (optional case-insensitive filter), favoritesOnly=false (optional), userOnly=false (optional), limit=50 (optional).
OUTPUTS: success → { changes: { categories: [...], presets: [{ id, name, badgeName, category, role, isFavorite, isHidden, isUserPreset }], total, truncated? } }. Failure → 'unsupported_value' when the preset library is missing or the category doesn't exist.`,
  inputSchema: {
    type: 'object',
    properties: {
      category: { type: 'string', description: 'Restrict to one unified preset category (case-insensitive)' },
      search: { type: 'string', description: 'Case-insensitive substring filter on preset names or IDs' },
      favoritesOnly: { type: 'boolean', description: 'Only return starred favorite presets' },
      userOnly: { type: 'boolean', description: 'Only return saved user presets' },
      limit: { type: 'number', description: 'Max presets returned (default 50)' },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      categories: { type: 'array', description: 'All 24 unified preset categories' },
      presets: { type: 'array', description: 'Matching presets as { id, name, badgeName, category }' },
      total: { type: 'number', description: 'Total matches before the limit was applied' },
      truncated: { type: 'boolean', description: 'true when total exceeded limit' },
    },
    required: ['categories', 'presets', 'total'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'list_presets';
    const categoryInput =
      typeof params.category === 'string' && params.category.length > 0
        ? (params.category as string)
        : undefined;
    const search =
      typeof params.search === 'string' && params.search.length > 0
        ? (params.search as string)
        : undefined;
    const favoritesOnly = params.favoritesOnly === true;
    const userOnly = params.userOnly === true;
    const limitRaw = params.limit;
    const limit =
      typeof limitRaw === 'number' && Number.isFinite(limitRaw) && limitRaw > 0
        ? Math.floor(limitRaw)
        : 50;

    let categories: string[];
    try {
      categories = await simulacrumPresetService.getCategories();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const remediation = mkRemediation('unsupported_value', {
        reason: `Simulacrum preset library is unavailable: ${msg}`,
        fix: 'Verify the Simulacrum preset library is staged under resources/presets/Simulacrum/.',
      });
      return {
        success: false,
        action,
        message: 'Simulacrum preset library unavailable',
        error: msg,
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    if (categoryInput) {
      const stripped = categoryInput.trim().replace(/-(Low|Hi|Mid)$/i, '');
      const lower = stripped.toLowerCase();
      const canonical =
        lower === 'my presets' || lower === 'favorites'
          ? stripped
          : categories.find(
              (c) =>
                c.toLowerCase() === categoryInput.trim().toLowerCase() ||
                c.replace(/-(Low|Hi|Mid)$/i, '').toLowerCase() === lower,
            );
      if (!canonical) {
        const remediation = mkRemediation('unsupported_value', {
          reason: `Unknown preset category '${categoryInput}'.`,
          fix: `Pick one of: ${categories.join(', ')}.`,
        });
        return {
          success: false,
          action,
          message: `Unknown preset category: '${categoryInput}'`,
          error: 'Unknown category',
          remediation,
          suggestion: remediationToSuggestion(remediation),
          changes: { categories },
        };
      }
    }

    const matches = await simulacrumPresetService.listPresets({
      category: categoryInput ?? null,
      search: search ?? null,
      favoritesOnly,
      userOnly,
    });

    const total = matches.length;
    const truncated = total > limit;
    const presets = matches.slice(0, limit).map((p) => ({
      id: p.id,
      name: p.name,
      badgeName: p.badgeName,
      category: p.category,
      role: p.role,
      isFavorite: p.isFavorite,
      isHidden: p.isHidden,
      isUserPreset: p.isUserPreset,
    }));

    return {
      success: true,
      action,
      message: truncated
        ? `Found ${total} presets (showing first ${limit})`
        : `Found ${total} presets across ${categories.length} categories`,
      changes: {
        categories,
        presets,
        total,
        ...(truncated ? { truncated: true } : {}),
      },
      nextSteps:
        presets.length > 0
          ? [
              {
                description: 'Apply one of these presets to a track',
                cli: `sas run dsl_set_preset -p track=<track> -p preset="${presets[0]!.id}" -p category="${presets[0]!.category}"`,
                mcp: {
                  tool: 'dsl_set_preset',
                  args: { preset: presets[0]!.id, category: presets[0]!.category },
                },
                priority: 'primary',
              },
            ]
          : undefined,
    };
  },
};

export const dsl_preset_prefs: ToolDefinition = {
  name: 'dsl_preset_prefs',
  deferLoading: true,
  cli: {
    command: 'preset prefs',
    examples: [
      'sas preset prefs --action get',
      'sas run dsl_preset_prefs -p action=toggle_favorite -p presetId="simulacrum:sim_b8ce1fc84591e758"',
      'sas run dsl_preset_prefs -p action=save_user_preset -p name="My Warm Bass" -p sourcePresetId="simulacrum:sim_b8ce1fc84591e758" -p category=Basses',
    ],
  },
  description: `Read or update cross-project Simulacrum synth preset preferences: ★ Favorites, Hide from Shuffle, Reset Hidden, and User Preset CRUD (save, rename, delete).

WHEN TO USE: User or UI stars/unstars a favorite preset across projects, hides an unwanted preset from shuffle, resets hidden presets, or saves/renames/deletes a custom user preset.
WHEN NOT TO USE: To apply a preset onto a track in the open project (use dsl_set_preset or dsl_shuffle_preset). For per-track session sound history (use dsl_sound_history / dsl_sound_favorite).
INPUTS: action="get" | "include_sha_map" | "toggle_favorite" | "set_favorite" | "toggle_hidden" | "set_hidden" | "reset_hidden" | "save_user_preset" | "rename_user_preset" | "delete_user_preset" (required); presetId, value, name, sourcePresetId, category, role, patchJson as applicable.
OUTPUTS: success → { changes: { favorites, favoriteSummaries, hidden, hiddenCount, userPresets, shaMap?, updated? } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: [
          'get',
          'include_sha_map',
          'toggle_favorite',
          'set_favorite',
          'toggle_hidden',
          'set_hidden',
          'reset_hidden',
          'save_user_preset',
          'rename_user_preset',
          'delete_user_preset',
        ],
        description: 'Preference or user-preset operation to perform',
      },
      presetId: {
        type: 'string',
        description: 'Target preset ID (e.g. simulacrum:sim_... or user-preset:...)',
      },
      value: {
        type: 'boolean',
        description: 'Boolean target state for set_favorite / set_hidden',
      },
      name: {
        type: 'string',
        description: 'Display name for save_user_preset or rename_user_preset',
      },
      sourcePresetId: {
        type: 'string',
        description: 'Base preset ID for save_user_preset',
      },
      category: {
        type: 'string',
        description: 'Optional category for save_user_preset or rename_user_preset',
      },
      role: {
        type: 'string',
        description: 'Optional role for save_user_preset',
      },
      patchJson: {
        type: 'string',
        description: 'Optional custom PatchSpec JSON string for save_user_preset',
      },
    },
    required: ['action'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      favorites: { type: 'array', description: 'Starred favorite preset IDs' },
      favoriteSummaries: { type: 'array', description: 'Hydrated favorite descriptors' },
      hidden: { type: 'array', description: 'Hidden preset IDs excluded from shuffle' },
      hiddenCount: { type: 'number', description: 'Number of hidden presets' },
      userPresets: { type: 'array', description: 'Saved user preset records' },
    },
    required: ['favorites', 'hidden', 'hiddenCount', 'userPresets'],
  },
  async handler(params): Promise<OperationResult> {
    const op = String(params.action ?? 'get');
    try {
      let updated: unknown = undefined;
      switch (op) {
        case 'get':
        case 'include_sha_map':
          break;
        case 'toggle_favorite':
          updated = simulacrumPresetService.toggleFavorite(String(params.presetId ?? ''));
          break;
        case 'set_favorite':
          updated = simulacrumPresetService.setFavorite(
            String(params.presetId ?? ''),
            Boolean(params.value),
          );
          break;
        case 'toggle_hidden':
          updated = simulacrumPresetService.toggleHidden(String(params.presetId ?? ''));
          break;
        case 'set_hidden':
          updated = simulacrumPresetService.setHidden(
            String(params.presetId ?? ''),
            Boolean(params.value),
          );
          break;
        case 'reset_hidden':
          simulacrumPresetService.clearHidden();
          updated = true;
          break;
        case 'save_user_preset':
          updated = await simulacrumPresetService.saveUserPreset({
            name: String(params.name ?? ''),
            sourcePresetId: String(params.sourcePresetId ?? params.presetId ?? ''),
            ...(typeof params.category === 'string' ? { category: params.category } : {}),
            ...(typeof params.role === 'string' ? { role: params.role } : {}),
            ...(typeof params.patchJson === 'string' ? { patchJson: params.patchJson } : {}),
          });
          break;
        case 'rename_user_preset':
          updated = simulacrumPresetService.renameUserPreset(String(params.presetId ?? ''), {
            ...(typeof params.name === 'string' ? { name: params.name } : {}),
            ...(typeof params.category === 'string' ? { category: params.category } : {}),
          });
          break;
        case 'delete_user_preset':
          updated = simulacrumPresetService.deleteUserPreset(String(params.presetId ?? ''));
          break;
        default:
          return {
            success: false,
            action: 'preset_prefs',
            message: `Unsupported preset_prefs action '${op}'`,
            error: `Unsupported action: ${op}`,
          };
      }

      const favorites = simulacrumPresetService.listFavoriteIds();
      const hidden = simulacrumPresetService.listHiddenIds();
      const userPresets = simulacrumPresetService.listUserPresets();
      const favoriteSummaries = await simulacrumPresetService.listFavoriteSummaries().catch(() => []);
      const shaMap =
        op === 'include_sha_map' ? simulacrumPresetService.getSha256ToPresetIdMapSync() : undefined;

      return {
        success: true,
        action: 'preset_prefs',
        message: `Preset preferences (${op}): ${favorites.length} favorites, ${hidden.length} hidden, ${userPresets.length} user presets`,
        changes: {
          favorites,
          favoriteSummaries,
          hidden,
          hiddenCount: hidden.length,
          userPresets,
          ...(shaMap ? { shaMap } : {}),
          ...(updated !== undefined ? { updated } : {}),
        },
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'preset_prefs',
        message: `Preset preferences failed: ${msg}`,
        error: msg,
      };
    }
  },
};

export const presetTools: ToolDefinition[] = [
  dsl_shuffle_preset,
  dsl_set_preset,
  dsl_list_presets,
  dsl_preset_prefs,
];
