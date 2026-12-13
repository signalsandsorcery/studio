/**
 * Preset Tools
 *
 * dsl_shuffle_preset mirrors the UI's "shuffle preset" button
 * (`TrackInput.tsx:556`): picks a random Surge XT preset from the track's
 * role-derived category and applies it via `engine.setPluginState`, leaving
 * the MIDI clip untouched. dsl_set_preset (Phase 2) is its deliberate
 * sibling — same gate stack + shared `applySurgePreset` apply block, but the
 * preset is chosen BY NAME (resolved against the manifest, with
 * clarification on ambiguity). dsl_list_presets is the read-only browse
 * surface feeding dsl_set_preset.
 *
 * Keeps the consent gate model: these are normal music-domain tools, no
 * `requireConsent()` — they operate inside the audio engine, not on the
 * user's filesystem.
 */

import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { findTrackBySelector, requireProjectAsync } from './lib/prerequisites';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { EnginePresetService } from '../../music-engine/services/engine-preset-service';
import { startAsyncJob } from '../services/async-job-helper';

export const dsl_shuffle_preset: ToolDefinition = {
  name: 'dsl_shuffle_preset',
  cli: {
    command: 'track shuffle-preset',
    examples: [
      'sas track shuffle-preset --track Snare',
      'sas run dsl_shuffle_preset -p track=Bass',
    ],
  },
  description: `Shuffle (randomise) the Surge XT preset on a synth track without touching its MIDI clip. Equivalent to clicking the 🎲 button on the track row in the UI.

WHEN TO USE: User says "change the sound of the snare", "try a different bass preset", "shuffle the lead's tone", "I don't like this synth, give me another one". The MIDI stays — only the instrument timbre changes.
WHEN NOT TO USE: For changing the MIDI pattern itself (use dsl_generate_midi). For adding effects on top of the existing preset (use rack_apply_random_fx or fx_add_plugin). For sample tracks — this tool only affects synth tracks (those with a Surge XT plugin loaded). For audio tracks (use process_audio when available).
INPUTS: track="Snare" (name, GUID, or engine ID, required).
OUTPUTS: success → { changes: { track, presetName, presetCategory } } and emits preset:loaded. Failure → structured remediation: 'no_project_bound' if no project is loaded; 'track_not_found' or 'clarification_needed' if the selector doesn't resolve cleanly; 'unsupported_value' if the track has no role; 'engine_unreachable' if Surge XT can't be loaded or the preset can't be applied.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID; also accepts `trackId` / `trackGuid` from `sas track list`)',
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
      presetName: { type: 'string', description: 'New preset name now applied' },
      presetCategory: { type: 'string', description: 'Preset category used (e.g. basses-low)' },
      previousPresetName: { type: 'string', description: 'The preset that was replaced (if known)' },
    },
    required: ['track', 'trackId', 'presetName', 'presetCategory'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'shuffle_preset';
    const trackSelector = params.track as string;

    // (1) Sync prereq gates — same shape as every other mutating tool.
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const trackGate = await findTrackBySelector(trackSelector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    // (2) Queue the async work.
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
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
          // The track's row was the retired music DB's (D-672): thrown inside the try, so the caught envelope is
          // unchanged. The tool is core-routed on a core project.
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
  name: string;
  category: string;
}

export type PresetSelection =
  | { status: 'resolved'; name: string; category: string }
  | { status: 'ambiguous'; matches: PresetRef[] }
  | { status: 'not_found'; categories: string[] }
  | { status: 'unavailable'; error: string };

/**
 * Resolve a preset NAME (optionally category-qualified) against the Surge XT
 * manifest. With a category: exact lookup inside that category. Without:
 * scan every category — case-insensitive exact match first, then substring.
 */
export async function resolvePresetSelection(
  service: EnginePresetService,
  presetName: string,
  category?: string,
): Promise<PresetSelection> {
  let categories: string[];
  try {
    categories = await service.getCategories();
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return { status: 'unavailable', error: msg };
  }

  if (category) {
    const canonical =
      categories.find((c) => c.toLowerCase() === category.toLowerCase()) ?? category;
    let names: string[] = [];
    try {
      names = await service.getPresetsForCategory(canonical);
    } catch {
      names = [];
    }
    const exact = names.find((n) => n === presetName);
    if (exact) return { status: 'resolved', name: exact, category: canonical };
    return { status: 'not_found', categories };
  }

  const all: PresetRef[] = [];
  for (const cat of categories) {
    try {
      const names = await service.getPresetsForCategory(cat);
      for (const name of names) all.push({ name, category: cat });
    } catch {
      /* skip unreadable categories */
    }
  }

  const lowered = presetName.toLowerCase();
  const ciExact = all.filter((p) => p.name.toLowerCase() === lowered);
  if (ciExact.length === 1) return { status: 'resolved', name: ciExact[0].name, category: ciExact[0].category };
  if (ciExact.length > 1) return { status: 'ambiguous', matches: ciExact };

  const substr = all.filter((p) => p.name.toLowerCase().includes(lowered));
  if (substr.length === 1) return { status: 'resolved', name: substr[0].name, category: substr[0].category };
  if (substr.length > 1) return { status: 'ambiguous', matches: substr };

  return { status: 'not_found', categories };
}

/**
 * dsl_set_preset's reply for a selection that did not resolve to one preset (unavailable / not found / ambiguous). Shared with the core-project handler (S-639 B3, core-preset-tool-handlers.ts), so both
 * answer in the same words.
 */
export function presetSelectionRefusal(
  action: string,
  selection: Exclude<PresetSelection, { status: 'resolved' }>,
  presetInput: string,
  categoryInput: string | undefined,
  engineTrackId: string,
): OperationResult {
  if (selection.status === 'unavailable') {
    const remediation = mkRemediation('unsupported_value', {
      reason: `Surge XT preset library is unavailable: ${selection.error}`,
      fix: 'Verify the Surge XT preset library is staged under resources/ (reinstall if missing).',
    });
    return {
      success: false,
      action,
      message: 'Surge XT preset library unavailable',
      error: selection.error,
      remediation,
      suggestion: remediationToSuggestion(remediation),
    };
  }

  if (selection.status === 'not_found') {
    const remediation = mkRemediation('unsupported_value', {
      reason: categoryInput
        ? `No preset named '${presetInput}' exists in category '${categoryInput}' (exact match required when a category is given).`
        : `No Surge XT preset matches '${presetInput}'.`,
      fix: 'Browse the installed presets and retry with a listed name.',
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

  // ambiguous: several presets match
  const MAX_OPTIONS = 10;
  const options = selection.matches.slice(0, MAX_OPTIONS).map((m) => ({
    label: `${m.name} (${m.category})`,
    detail: `category=${m.category}`,
    cli: `sas run dsl_set_preset -p track=${engineTrackId} -p preset="${m.name}" -p category="${m.category}"`,
    mcp: { tool: 'dsl_set_preset', args: { track: engineTrackId, preset: m.name, category: m.category } },
  }));
  const clarification = {
    question: `Which preset did you mean by "${presetInput}"?`,
    context: `${selection.matches.length} presets match.`,
    options,
  };
  const remediation = mkRemediation('clarification_needed', {
    reason: `'${presetInput}' matches ${selection.matches.length} presets.`,
    fix: 'Pick one of the offered options (pass category to disambiguate).',
  });
  return {
    success: false,
    action,
    message: clarification.question,
    error: 'Clarification required',
    remediation,
    clarification,
    suggestion: 'Pick one of the listed presets and retry with its category.',
    changes: {
      candidates: selection.matches.map((m) => ({ name: m.name, category: m.category })),
    },
  };
}

export const dsl_set_preset: ToolDefinition = {
  name: 'dsl_set_preset',
  emits: ['preset:loaded'],
  cli: {
    command: 'track set-preset',
    examples: [
      'sas track set-preset --track Lead --preset "Warm Keys"',
      'sas run dsl_set_preset -p track=Bass -p preset="Deep Sub" -p category=Basses-Low',
    ],
  },
  description: `Apply a SPECIFIC Surge XT preset by name to a synth track, leaving its MIDI untouched. The deliberate sibling of dsl_shuffle_preset (random pick) — use this when the user names the sound.

WHEN TO USE: User asks for a preset by name ("put Warm Keys on the lead", "use the Deep Sub preset on bass"), or after browsing with dsl_list_presets.
WHEN NOT TO USE: For "something different / surprise me" (dsl_shuffle_preset). For drum samples (dsl_set_drum_kit). These are Surge XT SYNTH presets — NOT the SAS_Preset_Map FX-chain categories that dsl_get_preset_categories lists.
INPUTS: track="Lead" (selector, required); preset="Warm Keys" (preset name, required — case-insensitive, substring accepted when unambiguous); category="Keys" (optional — exact name lookup inside that category only).
OUTPUTS: success → { changes: { track, trackId, presetName, presetCategory, previousPresetName } } and emits preset:loaded. Failure → 'unsupported_value' with a dsl_list_presets pointer when no preset matches; 'clarification_needed' listing "name (category)" options when several match; 'no_project_bound' / 'track_not_found' / 'engine_unreachable' as usual.`,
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
        aliases: ['presetName', 'name'],
        description: 'Preset name (case-insensitive; substring ok when it matches exactly one preset)',
      },
      category: {
        type: 'string',
        description: 'Optional preset category — restricts the lookup to an exact name match inside it (see dsl_list_presets)',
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
      presetName: { type: 'string', description: 'Preset name now applied (canonical casing)' },
      presetCategory: { type: 'string', description: 'Category the preset came from' },
      previousPresetName: { type: 'string', description: 'The preset that was replaced (if known)' },
    },
    required: ['track', 'trackId', 'presetName', 'presetCategory'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'set_preset';
    const trackSelector = params.track as string;
    const presetInput = params.preset as string;
    const categoryInput = typeof params.category === 'string' && params.category.length > 0
      ? (params.category as string)
      : undefined;

    // (1) Sync prereq gates — same shape as dsl_shuffle_preset.
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    const trackGate = await findTrackBySelector(trackSelector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const { trackId: engineTrackId, trackName } = trackGate;

    // (2) Resolve the preset name SYNCHRONOUSLY so bad names fail with a
    //     structured envelope instead of a queued job.
    const presetService = new EnginePresetService();
    const selection = await resolvePresetSelection(presetService, presetInput, categoryInput);

    if (selection.status !== 'resolved') {
      return presetSelectionRefusal(action, selection, presetInput, categoryInput, engineTrackId);
    }

    const resolvedName = selection.name;

    // (3) Queue the async apply (Surge load can take seconds — same job shape
    //     as dsl_shuffle_preset).
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'dsl_set_preset',
        metadata: {
          projectId: projectGate.project.id,
          trackId: engineTrackId,
          trackName,
          presetName: resolvedName,
        },
        etaSeconds: { min: 1, max: 5 },
        blockingDownstream: ['play_scene'],
        resultLabel: 'preset change',
        dependsOn,
      },
      async (reportProgress) => {
        try {
          reportProgress(10, 'Reading current preset state…');
          // The track's row was the retired music DB's (D-672): thrown inside the try, so the caught envelope is
          // unchanged. The tool is core-routed on a core project.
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
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'preset list',
    examples: [
      'sas preset list --search warm',
      'sas run dsl_list_presets -p category=Basses-Low -p limit=20',
    ],
  },
  description: `List the installed Surge XT SYNTH presets (names + categories) so a specific one can be applied with dsl_set_preset. Read-only.

WHEN TO USE: Before dsl_set_preset when the user's preset name doesn't resolve, or to answer "what bass presets are there?". Filter with category and/or search.
WHEN NOT TO USE: For FX-chain categories — dsl_get_preset_categories lists the SAS_Preset_Map FX directories, which are a DIFFERENT thing (track effect chains, not synth sounds). To apply a random preset, dsl_shuffle_preset needs no browsing.
INPUTS: category="Basses-Low" (optional), search="warm" (optional case-insensitive name filter), limit=50 (optional, max returned presets).
OUTPUTS: success → { changes: { categories: [...], presets: [{ name, category }], total, truncated? } }. Failure → 'unsupported_value' when the preset library is missing or the category doesn't exist.`,
  inputSchema: {
    type: 'object',
    properties: {
      category: { type: 'string', description: 'Restrict to one preset category (case-insensitive)' },
      search: { type: 'string', description: 'Case-insensitive substring filter on preset names' },
      limit: { type: 'number', description: 'Max presets returned (default 50)' },
    },
    required: [],
  },
  outputSchema: {
    type: 'object',
    properties: {
      categories: { type: 'array', description: 'All installed preset categories' },
      presets: { type: 'array', description: 'Matching presets as { name, category }' },
      total: { type: 'number', description: 'Total matches before the limit was applied' },
      truncated: { type: 'boolean', description: 'true when total exceeded limit' },
    },
    required: ['categories', 'presets', 'total'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'list_presets';
    const categoryInput = typeof params.category === 'string' && params.category.length > 0
      ? (params.category as string)
      : undefined;
    const search = typeof params.search === 'string' && params.search.length > 0
      ? (params.search as string).toLowerCase()
      : undefined;
    const limitRaw = params.limit;
    const limit = typeof limitRaw === 'number' && Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.floor(limitRaw)
      : 50;

    const presetService = new EnginePresetService();
    let categories: string[];
    try {
      categories = await presetService.getCategories();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      const remediation = mkRemediation('unsupported_value', {
        reason: `Surge XT preset library is unavailable: ${msg}`,
        fix: 'Verify the Surge XT preset library is staged under resources/ (reinstall if missing).',
      });
      return {
        success: false,
        action,
        message: 'Surge XT preset library unavailable',
        error: msg,
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    let scanCategories = categories;
    if (categoryInput) {
      const canonical = categories.find((c) => c.toLowerCase() === categoryInput.toLowerCase());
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
      scanCategories = [canonical];
    }

    const matches: PresetRef[] = [];
    for (const cat of scanCategories) {
      try {
        const names = await presetService.getPresetsForCategory(cat);
        for (const name of names) {
          if (search && !name.toLowerCase().includes(search)) continue;
          matches.push({ name, category: cat });
        }
      } catch {
        /* skip unreadable categories */
      }
    }

    const total = matches.length;
    const truncated = total > limit;
    const presets = matches.slice(0, limit);

    return {
      success: true,
      action,
      message: truncated
        ? `Found ${total} presets (showing first ${limit}) across ${scanCategories.length} categor${scanCategories.length === 1 ? 'y' : 'ies'}`
        : `Found ${total} presets across ${scanCategories.length} categor${scanCategories.length === 1 ? 'y' : 'ies'}`,
      changes: {
        categories,
        presets,
        total,
        ...(truncated ? { truncated: true } : {}),
      },
      nextSteps: presets.length > 0
        ? [
            {
              description: 'Apply one of these presets to a track',
              cli: `sas run dsl_set_preset -p track=<track> -p preset="${presets[0].name}" -p category="${presets[0].category}"`,
              mcp: { tool: 'dsl_set_preset', args: { preset: presets[0].name, category: presets[0].category } },
              priority: 'primary',
            },
          ]
        : undefined,
    };
  },
};

export const presetTools: ToolDefinition[] = [dsl_shuffle_preset, dsl_set_preset, dsl_list_presets];
