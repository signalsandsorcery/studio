/**
 * Sound History Tools
 *
 * Agent parity with the drawer's "History" tab. Each generator track keeps a
 * per-track stack of the sounds it has had (synth presets, drum samples,
 * instrument zones), persisted to the SAME `plugin_data` key the renderer
 * `useSoundHistory` hook reads (`track:<dbId>:soundHistory`, scope='scene').
 *
 *   - dsl_sound_history  — list a track's sounds (read-only)
 *   - dsl_sound_restore  — re-apply an earlier sound (rollback / undo)
 *   - dsl_sound_favorite — ⭐ an entry so it survives the cap
 *   - dsl_import_sound   — copy a sound from another scene's track onto a track
 *                          here (sound only — no new track, no MIDI/FX)
 *   - dsl_saved_sound_*  — the user's own named sounds: list, save, apply, delete
 *
 * All are scene-scoped, default-visible, and synchronous (one fast apply;
 * no async-job wrapping). They mirror `dsl_shuffle_preset`'s gate stack
 * (requireProjectAsync + findTrackBySelector) so the AST prereq-graph walker
 * records their prerequisites, and reuse the shared sound-history store + apply
 * primitives so agent and UI stay byte-compatible.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent, type DomainEvent } from '../../shared/types/domain-events';
import type { RemediationCategory, Clarification } from '../../shared/types/tool-result';
import type { TrackSoundSnapshot } from '../../shared/types/plugin-sdk.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { PluginDataService } from '../services/plugin-data-service';
import { readHistory, setCursor, setFavorite } from '../services/sound-history-store';
import { applySoundDescriptor } from '../services/track-sound-apply';
import { requireProjectAsync, findTrackBySelector, findSceneBySelector } from './lib/prerequisites';
import {
  resolveTrackSoundContext,
  type SoundFamily,
} from './lib/track-sound-context';

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function fail(
  action: string,
  category: RemediationCategory,
  message: string,
  opts?: { error?: string; fix?: string; changes?: Record<string, unknown>; clarification?: Clarification },
): OperationResult {
  const remediation = mkRemediation(category, { reason: message, ...(opts?.fix ? { fix: opts.fix } : {}) });
  return {
    success: false,
    action,
    message,
    error: opts?.error ?? message,
    remediation,
    suggestion: remediationToSuggestion(remediation),
    ...(opts?.clarification ? { clarification: opts.clarification } : {}),
    ...(opts?.changes ? { changes: opts.changes } : {}),
  };
}

/** Synth history caps at 12 (Surge-state blobs are large); drum/instrument at 24. */
export function capForFamily(family: SoundFamily): number {
  return family === 'synth' ? 12 : 24;
}

/** Post-apply domain event: preset:loaded for synths, track:instrument-changed otherwise. */
function soundChangedEvent(family: SoundFamily, trackId: string, label: string): DomainEvent {
  return family === 'synth'
    ? makeDomainEvent('preset:loaded', { trackId, presetName: label })
    : makeDomainEvent('track:instrument-changed', { trackId, instrumentName: label });
}

/** Map a read-only TrackSoundSnapshot to the {descriptor,label} the store + apply expect. */
export function snapshotToEntry(snap: TrackSoundSnapshot): { descriptor: unknown; label: string } {
  switch (snap.kind) {
    case 'preset':
      // Carry stateType so the apply side restores via the matching setter
      // (raw for third-party instruments, ValueTree for Surge presets).
      return { descriptor: { state: snap.state, stateType: snap.stateType ?? 'valuetree', ...(snap.instrumentId ? { instrumentId: snap.instrumentId } : {}) }, label: snap.label };
    case 'sample':
      return { descriptor: snap.samplePath, label: snap.label };
    case 'instrument':
      return {
        descriptor: { displayName: snap.displayName, instrumentId: snap.instrumentId, zones: snap.zones },
        label: snap.label,
      };
  }
}

// ---------------------------------------------------------------------------
// dsl_sound_history — list a track's sounds (read-only)
// ---------------------------------------------------------------------------

export const dsl_sound_history: ToolDefinition = {
  name: 'dsl_sound_history',
  cli: {
    command: 'track sound-history',
    examples: ['sas track sound-history --track Bass', 'sas run dsl_sound_history -p track=Snare'],
  },
  description: `List the sound history of a track — every preset/sample it has had, which one is current, and which are ⭐ favorited. Read-only.

WHEN TO USE: User asks "what sounds have I tried on the bass?", "show the snare's history", or before rolling back so you know which entry to restore.
WHEN NOT TO USE: To change the sound (use dsl_shuffle_preset or dsl_sound_restore). For sample/audio (loop/stem) tracks — they have no sound history.
INPUTS: track="Bass" (name, GUID, or engine ID, required).
OUTPUTS: success → { changes: { track, family, cursor, entries:[{ index, label, favorite, current }] } }. Failure → 'no_project_bound', 'track_not_found'/'clarification_needed', or 'unsupported_value' (sample/audio track).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID).',
      },
    },
    required: ['track'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track name' },
      trackId: { type: 'string', description: 'Engine track id' },
      family: { type: 'string', description: 'synth | drum | instrument' },
      cursor: { type: 'number', description: 'Index of the currently-applied sound (-1 when empty)' },
      entries: { type: 'array', description: 'Ordered sounds: { index, label, favorite, current }' },
    },
    required: ['track', 'trackId', 'family', 'cursor', 'entries'],
  },
  scope: 'scene',
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_sound_history';
    const selector = String(params.track ?? '').trim();
    if (!selector) return fail(action, 'validation_failed', '`track` is required.');

    // Gate stack inlined (NOT behind a helper) so the AST prereq-graph walker
    // records project_bound + track_exists for each tool.
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(selector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const ctxResult = resolveTrackSoundContext(trackGate.trackId, trackGate.trackName, projectGate.project.id, action);
    if (!ctxResult.ok) return ctxResult.errorResult;
    const ctx = ctxResult.ctx;
    const projectId = projectGate.project.id;

    const pds = new PluginDataService(ctx.pluginId, projectId);
    const history = readHistory(pds, ctx.sceneId, ctx.dbId);
    const entries = history.entries.map((e, index) => ({
      index,
      label: e.label,
      favorite: !!e.favorite,
      current: index === history.cursor,
    }));

    const nextSteps =
      history.cursor > 0
        ? [
            {
              description: 'Roll back to the previous sound',
              cli: `sas run dsl_sound_restore -p track=${ctx.engineTrackId} -p undo=true`,
              mcp: { tool: 'dsl_sound_restore', args: { track: ctx.engineTrackId, undo: true } },
              priority: 'primary' as const,
            },
          ]
        : [
            {
              description: 'Try a new sound',
              cli: `sas run dsl_shuffle_preset -p track=${ctx.engineTrackId}`,
              mcp: { tool: 'dsl_shuffle_preset', args: { track: ctx.engineTrackId } },
              priority: 'primary' as const,
            },
          ];

    return {
      success: true,
      action,
      message:
        entries.length === 0
          ? `"${ctx.displayName}" has no sound history yet`
          : `"${ctx.displayName}" has ${entries.length} sound${entries.length === 1 ? '' : 's'} in history`,
      changes: {
        track: ctx.displayName,
        trackId: ctx.engineTrackId,
        family: ctx.family,
        cursor: history.cursor,
        entries,
      },
      nextSteps,
    };
  },
};

// ---------------------------------------------------------------------------
// dsl_sound_restore — re-apply an earlier sound (rollback / undo)
// ---------------------------------------------------------------------------

export const dsl_sound_restore: ToolDefinition = {
  name: 'dsl_sound_restore',
  cli: {
    command: 'track sound-restore',
    examples: [
      'sas track sound-restore --track Bass --undo',
      'sas run dsl_sound_restore -p track=Bass -p index=2',
    ],
  },
  description: `Restore a track to an earlier sound from its history — roll back a shuffle or jump to a specific past preset/sample. The MIDI is untouched; only the timbre changes.

WHEN TO USE: User says "go back to the previous bass sound", "undo that preset change", "restore the snare to the sound from before", or "use the 2nd sound in the history".
WHEN NOT TO USE: To pick a brand-new random sound (use dsl_shuffle_preset). For sample/audio (loop/stem) tracks. When the track has no history yet.
INPUTS: track="Bass" (required); index=2 (optional — restore that history entry) OR undo=true (optional — step back one sound, the default when no index is given).
NOTE: a drum restore loads the sample only; it does not re-run the drum panel's "fills follow the sound" step, so fills that borrow this track's sound keep their current sample.
OUTPUTS: success → { changes: { track, family, restoredIndex, restoredLabel, cursor, warnings? } } and emits preset:loaded / track:instrument-changed. Failure → 'no_project_bound', 'track_not_found'/'clarification_needed', 'unsupported_value' (no history / nothing earlier to undo), 'validation_failed' (index out of range), or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID).',
      },
      index: { type: 'number', description: 'History entry index to restore (from dsl_sound_history). Omit to step back one.' },
      undo: { type: 'boolean', description: 'Step back one sound. Implied when no index is given.' },
    },
    required: ['track'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track name' },
      trackId: { type: 'string', description: 'Engine track id' },
      family: { type: 'string', description: 'synth | drum | instrument' },
      restoredIndex: { type: 'number', description: 'History index now applied' },
      restoredLabel: { type: 'string', description: 'Name of the restored sound' },
      cursor: { type: 'number', description: 'New cursor (== restoredIndex)' },
    },
    required: ['track', 'trackId', 'family', 'restoredIndex', 'restoredLabel', 'cursor'],
  },
  scope: 'scene',
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_sound_restore';
    const selector = String(params.track ?? '').trim();
    if (!selector) return fail(action, 'validation_failed', '`track` is required.');

    // Gate stack inlined (NOT behind a helper) so the AST prereq-graph walker
    // records project_bound + track_exists for each tool.
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(selector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const ctxResult = resolveTrackSoundContext(trackGate.trackId, trackGate.trackName, projectGate.project.id, action);
    if (!ctxResult.ok) return ctxResult.errorResult;
    const ctx = ctxResult.ctx;
    const projectId = projectGate.project.id;

    const pds = new PluginDataService(ctx.pluginId, projectId);
    const history = readHistory(pds, ctx.sceneId, ctx.dbId);
    if (history.entries.length === 0) {
      return fail(action, 'unsupported_value', `"${ctx.displayName}" has no sound history yet.`, {
        fix: 'Shuffle a preset first (dsl_shuffle_preset), then you can roll back.',
      });
    }

    // Resolve the target index: explicit `index`, else step back one (`undo`).
    const hasIndex = typeof params.index === 'number';
    let target: number;
    if (hasIndex) {
      target = params.index as number;
      if (target < 0 || target >= history.entries.length) {
        return fail(action, 'validation_failed', `index ${target} is out of range (0..${history.entries.length - 1}).`, {
          fix: 'Call dsl_sound_history to see valid indices.',
        });
      }
    } else {
      if (history.cursor <= 0) {
        return fail(action, 'unsupported_value', `"${ctx.displayName}" is already on its earliest sound — nothing to undo.`, {
          fix: 'Use dsl_shuffle_preset to pick a new sound instead.',
        });
      }
      target = history.cursor - 1;
    }

    const entry = history.entries[target];

    // No-op when already current — report success without re-applying.
    if (target === history.cursor) {
      return {
        success: true,
        action,
        message: `"${ctx.displayName}" is already on "${entry.label}"`,
        changes: { track: ctx.displayName, trackId: ctx.engineTrackId, family: ctx.family, restoredIndex: target, restoredLabel: entry.label, cursor: target },
      };
    }

    const engine = await getSharedEngine();
    const applied = await applySoundDescriptor(engine, ctx.engineTrackId, ctx.family, entry.descriptor, {
      projectId,
      dbId: ctx.dbId,
      sceneId: ctx.sceneId,
      pluginId: ctx.pluginId,
      label: entry.label,
    });
    if (!applied.ok) {
      return fail(action, 'engine_unreachable', `Failed to restore "${entry.label}" on "${ctx.displayName}".`, {
        error: applied.error,
        fix: 'Check that the audio engine is running and retry.',
      });
    }

    setCursor(pds, ctx.sceneId, ctx.dbId, target);

    return {
      success: true,
      action,
      message: `Restored "${ctx.displayName}" → ${entry.label}`,
      changes: { track: ctx.displayName, trackId: ctx.engineTrackId, family: ctx.family, restoredIndex: target, restoredLabel: entry.label, cursor: target },
      events: [soundChangedEvent(ctx.family, ctx.engineTrackId, entry.label)],
      nextSteps: [
        {
          description: 'See the full sound history',
          cli: `sas run dsl_sound_history -p track=${ctx.engineTrackId}`,
          mcp: { tool: 'dsl_sound_history', args: { track: ctx.engineTrackId } },
          priority: 'secondary',
        },
        {
          description: 'Keep stepping back',
          cli: `sas run dsl_sound_restore -p track=${ctx.engineTrackId} -p undo=true`,
          mcp: { tool: 'dsl_sound_restore', args: { track: ctx.engineTrackId, undo: true } },
          priority: 'secondary',
        },
      ],
    };
  },
};

// ---------------------------------------------------------------------------
// dsl_sound_favorite — ⭐ a history entry so it survives the cap
// ---------------------------------------------------------------------------

export const dsl_sound_favorite: ToolDefinition = {
  name: 'dsl_sound_favorite',
  cli: {
    command: 'track sound-favorite',
    examples: [
      'sas track sound-favorite --track Bass --index 0',
      'sas run dsl_sound_favorite -p track=Bass -p index=2 -p favorite=true',
    ],
  },
  description: `Star (or un-star) a sound in a track's history so it is never evicted when the history fills up. Mirrors the ⭐ button on the drawer History tab.

WHEN TO USE: User says "favorite this bass sound", "keep that snare preset", "star the current sound so I don't lose it".
WHEN NOT TO USE: To apply or change a sound (use dsl_sound_restore / dsl_shuffle_preset). For sample/audio (loop/stem) tracks.
INPUTS: track="Bass" (required); index=0 (required — the history entry, from dsl_sound_history); favorite=true|false (optional — omit to toggle).
OUTPUTS: success → { changes: { track, index, favorite } }. Failure → 'no_project_bound', 'track_not_found'/'clarification_needed', 'unsupported_value' (sample/audio track), or 'validation_failed' (index out of range).`,
  inputSchema: {
    type: 'object',
    properties: {
      track: {
        type: 'string',
        aliases: ['trackId', 'trackGuid'],
        description: 'Track selector (name, GUID, or engine ID).',
      },
      index: { type: 'number', description: 'History entry index (from dsl_sound_history).' },
      favorite: { type: 'boolean', description: 'Set the favorite flag. Omit to toggle.' },
    },
    required: ['track', 'index'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track name' },
      trackId: { type: 'string', description: 'Engine track id' },
      index: { type: 'number', description: 'History index toggled' },
      favorite: { type: 'boolean', description: 'New favorite state' },
    },
    required: ['track', 'trackId', 'index', 'favorite'],
  },
  scope: 'scene',
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_sound_favorite';
    const selector = String(params.track ?? '').trim();
    if (!selector) return fail(action, 'validation_failed', '`track` is required.');
    if (typeof params.index !== 'number') return fail(action, 'validation_failed', '`index` (number) is required.');
    const index = params.index;
    const favorite = typeof params.favorite === 'boolean' ? params.favorite : undefined;

    // Gate stack inlined (NOT behind a helper) so the AST prereq-graph walker
    // records project_bound + track_exists for each tool.
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(selector, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const ctxResult = resolveTrackSoundContext(trackGate.trackId, trackGate.trackName, projectGate.project.id, action);
    if (!ctxResult.ok) return ctxResult.errorResult;
    const ctx = ctxResult.ctx;
    const projectId = projectGate.project.id;

    const pds = new PluginDataService(ctx.pluginId, projectId);
    const history = readHistory(pds, ctx.sceneId, ctx.dbId);
    if (index < 0 || index >= history.entries.length) {
      return fail(action, 'validation_failed', `index ${index} is out of range (0..${Math.max(0, history.entries.length - 1)}).`, {
        fix: history.entries.length === 0 ? 'This track has no sound history yet.' : 'Call dsl_sound_history to see valid indices.',
      });
    }

    const next = setFavorite(pds, ctx.sceneId, ctx.dbId, index, favorite);
    const isFavorite = !!next.entries[index]?.favorite;

    return {
      success: true,
      action,
      message: `${isFavorite ? 'Favorited' : 'Unfavorited'} "${next.entries[index]?.label ?? `entry ${index}`}" on "${ctx.displayName}"`,
      changes: { track: ctx.displayName, trackId: ctx.engineTrackId, index, favorite: isFavorite },
      nextSteps: [
        {
          description: 'See the full sound history',
          cli: `sas run dsl_sound_history -p track=${ctx.engineTrackId}`,
          mcp: { tool: 'dsl_sound_history', args: { track: ctx.engineTrackId } },
          priority: 'secondary',
        },
      ],
    };
  },
};

// ---------------------------------------------------------------------------
// dsl_import_sound — copy a sound from another scene's track onto a track here
// ---------------------------------------------------------------------------

export const dsl_import_sound: ToolDefinition = {
  name: 'dsl_import_sound',
  cli: {
    command: 'track import-sound',
    examples: [
      'sas run dsl_import_sound -p sourceSceneId=Verse -p sourceTrack=Bass -p targetTrack=Bass',
    ],
  },
  description: `Copy ONLY the sound (preset/sample/instrument) from a track in ANOTHER scene onto a track in the active scene. No new track is created and the MIDI/FX of the target are untouched — just its timbre changes. Unlike import_track_from_scene there is NO harmonic contract gate. Mirrors the drawer's "Import Sound".

WHEN TO USE: User says "use the bass sound from the verse on this bass", "give this synth the same preset as the chorus lead", "copy that kick's sound here".
WHEN NOT TO USE: To bring an entire part (MIDI + FX) across, use import_track_from_scene. Source and target must be the SAME family (synth↔synth, drum↔drum, instrument↔instrument).
INPUTS: sourceSceneId (required — scene to copy FROM; name or id), sourceTrack (required — track in that scene; name, role, or id), targetTrack (required — a track in the active scene to receive the sound).
OUTPUTS: success → { changes: { targetTrack, targetTrackId, family, label } } and emits preset:loaded / track:instrument-changed. Failure → 'no_project_bound', 'scene_not_found', 'track_not_found'/'clarification_needed', 'unsupported_value' (family mismatch / source has no sound), or 'engine_unreachable'.`,
  inputSchema: {
    type: 'object',
    properties: {
      sourceSceneId: { type: 'string', description: 'Scene to copy the sound FROM (name or id).' },
      sourceTrack: { type: 'string', description: 'Track in the source scene whose sound to copy (name, role, or id).' },
      targetTrack: {
        type: 'string',
        aliases: ['track'],
        description: 'Track in the active scene to receive the sound (name, GUID, or engine ID).',
      },
    },
    required: ['sourceSceneId', 'sourceTrack', 'targetTrack'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      targetTrack: { type: 'string', description: 'Target track name' },
      targetTrackId: { type: 'string', description: 'Target engine track id' },
      family: { type: 'string', description: 'synth | drum | instrument' },
      label: { type: 'string', description: 'Name of the copied sound' },
    },
    required: ['targetTrack', 'targetTrackId', 'family', 'label'],
  },
  scope: 'scene',
  async handler(params): Promise<OperationResult> {
    const action = 'dsl_import_sound';
    const sourceSel = String(params.sourceSceneId ?? '').trim();
    const sourceTrackSel = String(params.sourceTrack ?? '').trim();
    const targetSel = String(params.targetTrack ?? '').trim();
    if (!sourceSel) return fail(action, 'validation_failed', '`sourceSceneId` is required.');
    if (!sourceTrackSel) return fail(action, 'validation_failed', '`sourceTrack` is required.');
    if (!targetSel) return fail(action, 'validation_failed', '`targetTrack` is required.');

    // Target track (active scene) + its sound context. Gate stack inlined so
    // the AST prereq-graph walker records project_bound + track_exists.
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(targetSel, action);
    if (!trackGate.ok) return trackGate.errorResult;
    const targetCtx = resolveTrackSoundContext(trackGate.trackId, trackGate.trackName, projectGate.project.id, action);
    if (!targetCtx.ok) return targetCtx.errorResult;

    // Source scene.
    const sceneGate = await findSceneBySelector(sourceSel, action);
    if (!sceneGate.ok) return sceneGate.errorResult;
    const sourceDbSceneId = sceneGate.dbSceneId ?? sceneGate.sceneId;

    // The source track and its sound were the retired music DB's (D-672); dsl_import_sound is core-routed on a core
    // project.
    throw new LegacyDatabaseRetiredError(`${action}: ${sourceDbSceneId} / ${sourceTrackSel}`);
  },
};

// ---------------------------------------------------------------------------
// dsl_saved_sound_* — the user's own sounds, kept on this computer
// ---------------------------------------------------------------------------

const TRACK_INPUT = {
  type: 'string' as const,
  aliases: ['trackId', 'trackGuid'],
  description: 'Track selector (name, GUID, or engine ID).',
};
const SAVED_NAME = { type: 'string' as const, description: 'The name of the saved sound, exactly as listed.' };

export const dsl_saved_sound_list: ToolDefinition = {
  name: 'dsl_saved_sound_list',
  cli: { command: 'track saved-sounds', examples: ['sas track saved-sounds --track Bass'] },
  description: `List the sounds the user has saved by name for the panel this track belongs to. They are kept on this computer and shared by all projects.

WHEN TO USE: User asks "what sounds have I saved?", or before dsl_saved_sound_apply to see the exact names.
WHEN NOT TO USE: To see the sounds this one track has had (use dsl_sound_history).
INPUTS: track="Bass" (required).
OUTPUTS: success → { changes: { track, trackId, family, sounds: [{ name, instrument? }] } }. Failure → 'no_project_bound', 'track_not_found'/'clarification_needed', or 'unsupported_value' (sample/audio track).`,
  inputSchema: { type: 'object', properties: { track: TRACK_INPUT }, required: ['track'] },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track name' },
      trackId: { type: 'string', description: 'Track id' },
      family: { type: 'string', description: 'synth | drum | instrument' },
      sounds: { type: 'array', description: 'The saved sounds by name' },
    },
    required: ['track', 'trackId', 'family', 'sounds'],
  },
  readOnly: true,
  scope: 'scene',
  async handler(params): Promise<OperationResult> {
    const projectGate = await requireProjectAsync('dsl_saved_sound_list');
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? '').trim(), 'dsl_saved_sound_list');
    if (!trackGate.ok) return trackGate.errorResult;
    // The panels' presets are core-routed (core-sound-history-handlers.ts).
    throw new LegacyDatabaseRetiredError('dsl_saved_sound_list');
  },
};

export const dsl_saved_sound_save: ToolDefinition = {
  name: 'dsl_saved_sound_save',
  cli: { command: 'track save-sound', examples: ['sas track save-sound --track Bass --name "Warm sub"'] },
  description: `Save the sound a track has now (preset, drum sample or sampled instrument) under a name, to use again on other tracks and in other projects. The track and its notes are not changed.

WHEN TO USE: User says "save this sound", "keep this bass as Warm sub", "save as a preset".
WHEN NOT TO USE: To star a sound in one track's history (use dsl_sound_favorite).
INPUTS: track="Bass" (required); name="Warm sub" (required); replace=true (optional — needed when the name is already saved; the old sound is then gone for good).
OUTPUTS: success → { changes: { track, trackId, family, name, replaced } }. Failure → 'validation_failed' (the name is taken), 'unsupported_value' (the track has no sound yet), 'no_project_bound', or 'track_not_found'/'clarification_needed'.`,
  inputSchema: {
    type: 'object',
    properties: {
      track: TRACK_INPUT,
      name: { type: 'string', description: 'The name to save it under.' },
      replace: { type: 'boolean', description: 'Replace the saved sound that has this name. Ask the user first.' },
    },
    required: ['track', 'name'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track name' },
      trackId: { type: 'string', description: 'Track id' },
      family: { type: 'string', description: 'synth | drum | instrument' },
      name: { type: 'string', description: 'The name it is saved under' },
      replaced: { type: 'boolean', description: 'Whether a sound of that name was replaced' },
    },
    required: ['track', 'trackId', 'family', 'name', 'replaced'],
  },
  scope: 'scene',
  emits: [],
  emitsNone: 'a saved sound is a file of the app, not of the project; no view shows it',
  irreversible: true,
  irreversibleWhen: (params) => params.replace === true,
  async handler(params): Promise<OperationResult> {
    const projectGate = await requireProjectAsync('dsl_saved_sound_save');
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? '').trim(), 'dsl_saved_sound_save');
    if (!trackGate.ok) return trackGate.errorResult;
    // The panels' presets are core-routed (core-sound-history-handlers.ts).
    throw new LegacyDatabaseRetiredError('dsl_saved_sound_save');
  },
};

export const dsl_saved_sound_apply: ToolDefinition = {
  name: 'dsl_saved_sound_apply',
  cli: { command: 'track apply-sound', examples: ['sas track apply-sound --track Bass --name "Warm sub"'] },
  description: `Put a sound the user saved earlier on a track of the same panel. Only the sound changes: notes and effects stay. The sound is added to the track's history.

WHEN TO USE: User says "use my Warm sub here", "load the bass I saved".
WHEN NOT TO USE: To copy a sound from another scene's track (use dsl_import_sound) or go back to an earlier one (use dsl_sound_restore).
INPUTS: track="Bass" (required); name="Warm sub" (required — from dsl_saved_sound_list).
OUTPUTS: success → { changes: { track, trackId, family, name } } and emits preset:loaded / track:instrument-changed. Failure → 'validation_failed' (no such name), 'unsupported_value' (the track plays another instrument than the sound belongs to), 'no_project_bound', or 'track_not_found'/'clarification_needed'.`,
  inputSchema: { type: 'object', properties: { track: TRACK_INPUT, name: SAVED_NAME }, required: ['track', 'name'] },
  outputSchema: {
    type: 'object',
    properties: {
      track: { type: 'string', description: 'Track name' },
      trackId: { type: 'string', description: 'Track id' },
      family: { type: 'string', description: 'synth | drum | instrument' },
      name: { type: 'string', description: 'The saved sound' },
    },
    required: ['track', 'trackId', 'family', 'name'],
  },
  scope: 'scene',
  emits: ['preset:loaded', 'track:instrument-changed'],
  async handler(params): Promise<OperationResult> {
    const projectGate = await requireProjectAsync('dsl_saved_sound_apply');
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? '').trim(), 'dsl_saved_sound_apply');
    if (!trackGate.ok) return trackGate.errorResult;
    // The panels' presets are core-routed (core-sound-history-handlers.ts).
    throw new LegacyDatabaseRetiredError('dsl_saved_sound_apply');
  },
};

export const dsl_saved_sound_rename: ToolDefinition = {
  name: 'dsl_saved_sound_rename',
  cli: { command: 'track rename-saved-sound', examples: ['sas track rename-saved-sound --track Bass --name "Warm sub" --new-name "Dark sub"'] },
  description: `Give a sound the user saved another name. The sound itself, and the tracks that use it, stay as they are.

WHEN TO USE: User says "call my Warm sub Dark sub".
WHEN NOT TO USE: To rename a track (use dsl_track_rename).
INPUTS: track="Bass" (required — any track of the panel the sound was saved for); name="Warm sub" (required — from dsl_saved_sound_list); newName="Dark sub" (required).
OUTPUTS: success → { changes: { name, previousName, family } }. Failure → 'validation_failed' (no such name, or the new one is taken), 'no_project_bound', or 'track_not_found'/'clarification_needed'.`,
  inputSchema: {
    type: 'object',
    properties: { track: TRACK_INPUT, name: SAVED_NAME, newName: { type: 'string', description: 'The new name.' } },
    required: ['track', 'name', 'newName'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The name it has now' },
      previousName: { type: 'string', description: 'The name it had' },
      family: { type: 'string', description: 'synth | drum | instrument' },
    },
    required: ['name', 'previousName', 'family'],
  },
  scope: 'scene',
  emits: [],
  emitsNone: 'a saved sound is a file of the app, not of the project; no view shows it',
  async handler(params): Promise<OperationResult> {
    const projectGate = await requireProjectAsync('dsl_saved_sound_rename');
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? '').trim(), 'dsl_saved_sound_rename');
    if (!trackGate.ok) return trackGate.errorResult;
    // The panels' presets are core-routed (core-sound-history-handlers.ts).
    throw new LegacyDatabaseRetiredError('dsl_saved_sound_rename');
  },
};

export const dsl_saved_sound_delete: ToolDefinition = {
  name: 'dsl_saved_sound_delete',
  cli: { command: 'track delete-saved-sound', examples: ['sas track delete-saved-sound --track Bass --name "Warm sub"'] },
  description: `Delete a sound the user saved. It cannot be brought back; tracks that use it keep their sound.

WHEN TO USE: User says "delete my Warm sub sound".
WHEN NOT TO USE: To take a sound off a track (use dsl_sound_restore or dsl_shuffle_preset).
INPUTS: track="Bass" (required — any track of the panel the sound was saved for); name="Warm sub" (required — from dsl_saved_sound_list).
OUTPUTS: success → { changes: { name, family } }. Failure → 'validation_failed' (no such name), 'no_project_bound', or 'track_not_found'/'clarification_needed'.`,
  inputSchema: { type: 'object', properties: { track: TRACK_INPUT, name: SAVED_NAME }, required: ['track', 'name'] },
  outputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'The deleted sound' },
      family: { type: 'string', description: 'synth | drum | instrument' },
    },
    required: ['name', 'family'],
  },
  scope: 'scene',
  emits: [],
  emitsNone: 'a saved sound is a file of the app, not of the project; no view shows it',
  irreversible: true,
  async handler(params): Promise<OperationResult> {
    const projectGate = await requireProjectAsync('dsl_saved_sound_delete');
    if (!projectGate.ok) return projectGate.errorResult;
    const trackGate = await findTrackBySelector(String(params.track ?? '').trim(), 'dsl_saved_sound_delete');
    if (!trackGate.ok) return trackGate.errorResult;
    // The panels' presets are core-routed (core-sound-history-handlers.ts).
    throw new LegacyDatabaseRetiredError('dsl_saved_sound_delete');
  },
};

export const soundHistoryTools: ToolDefinition[] = [
  dsl_sound_history,
  dsl_sound_restore,
  dsl_sound_favorite,
  dsl_import_sound,
  dsl_saved_sound_list,
  dsl_saved_sound_save,
  dsl_saved_sound_apply,
  dsl_saved_sound_rename,
  dsl_saved_sound_delete,
];
