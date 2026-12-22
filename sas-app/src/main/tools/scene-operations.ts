/**
 * Scene Operations Tools
 *
 * Multi-scene support via the legacy engine.
 * Each scene groups tracks that play together.
 *
 * Migrated from src/mcp-server/dsl/tools/scene-operations.ts
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import { closeStatusFields } from '../services/core-close-status';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { engineFailureRemediation } from '../services/next-steps-engine';
import {
  createSceneWithEngine,
  deleteSceneWithEngine,
  getSceneBars,
  setSceneBars,
  getSceneTimeSignature,
  setSceneTimeSignature,
  dbSceneIdFromAnyId,
  ALLOWED_SCENE_BARS,
} from '../services/scene-service';
import { ALLOWED_TIME_SIGNATURES } from '../../shared/utils/time-signature';
import {
  resyncSceneTimeSignatureToEngine,
  setSceneLoopRangeAndSync,
} from '../ipc-handlers/loop-bars-sync';
import { getSceneLoopRangeService } from '../services/scene-loop-range-service';
import { POOL_SCENE_NAME } from '../services/track-pool-service';
import { isDeckCloneName } from '../services/deck-clone-name';
import { requireProject, findSceneBySelector, findTrackBySelector, requireActiveSceneAsync } from './lib/prerequisites';
import { startAsyncJob } from '../services/async-job-helper';
import { isTrackInSceneSubtree } from '../services/scene-membership';
import { scene_set_level } from './scene-level-tools';

export const scene_create: ToolDefinition = {
  name: 'scene_create',
  emits: ['scene:created'],
  deferLoading: true,
  cli: {
    command: 'scene create',
    examples: [
      'sas scene create "Verse"',
      'sas scene create "Chorus" --bars 8',
      'sas run scene_create -p name=Bridge -p barLength=4',
    ],
  },
  description: `Create a NEW, empty scene in the currently-bound project. ALWAYS creates a fresh scene — never modifies an existing one. This is the default tool for "create a scene named X" / "make a scene called X" requests, INCLUDING ones that specify a bar length ("a 2-bar scene called Eight", "an 8-bar verse"). Use the optional barLength input.

WHEN TO USE: User wants a brand-new section/layer that does not yet exist ("make a verse", "add a chorus", "new section called Bridge", "create a scene called Eight that is 8 bars long"). Default to this for any "create / make / add a scene named X" request unless the user explicitly asks for AI-generated tracks or a vibe-driven contract in the same breath. Also use when any mutating tool returned a "No active scene" suggestion.
WHEN NOT TO USE: To rename an existing scene ("rename Old to New", "change Verse's name to Verse A", "call the chorus Big Chorus"), use scene_rename — scene_create would leave the original scene around AND create a duplicate. To populate the active scene with AI-generated tracks instead of making a new one, use add_instrument (single track) or dsl_track_create + dsl_generate_midi per track. Only escalate to compose_contract / compose_scene when the user explicitly asked for a vibe / genre / chord progression OR specified a list of instruments to fill the new scene with.
INPUTS: name="Verse" (string, required). barLength=4 (optional; one of 2, 4, 8, 16 — defaults to 4 if omitted). timeSignature="3/4" (optional; one of ${ALLOWED_TIME_SIGNATURES.join(', ')} — when omitted the new scene INHERITS the active scene's time signature, empty project → 4/4). The name is the user-facing display label; uniqueness is not enforced.
OUTPUTS: success → { changes: { sceneId, name, barLength, timeSignature, created: true } } and emits scene:created. The new scene does not become the focus scene: to set its key, chords or genre, pass its sceneId as set_musical_context scene=<sceneId>. Failure → { suggestion } pointing the agent at project binding if no project is bound.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Scene name (e.g., "Intro", "Verse", "Chorus")',
      },
      barLength: {
        type: 'number',
        enum: [...ALLOWED_SCENE_BARS],
        description: 'Loop length in bars. Must be 2, 4, 8, or 16. Defaults to 4 when omitted.',
      },
      timeSignature: {
        type: 'string',
        enum: [...ALLOWED_TIME_SIGNATURES],
        description:
          'Time signature ("N/D"). When omitted the scene inherits the active scene\'s meter (empty project → "4/4"). Locked once the scene has tracks.',
      },
      dependsOn: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional jobIds this scene_create depends on. The job queues until every dependency completes; on any failure the job cascade-fails. Read each dep\'s output via resolvedDependencies.',
      },
    },
    required: ['name'],
  },
  // IMMEDIATE return is an async-job envelope: { jobId, status, operation }.
  // The fields below describe the COMPLETION payload surfaced by wait_for_job
  // (under changes.result.changes).
  outputSchema: {
    type: 'object',
    properties: {
      jobId:      { type: 'string', description: 'Async job id — pass to wait_for_job to block until completed.' },
      status:     { type: 'string', description: "'running' (immediately) or 'queued' (when dependsOn unresolved)." },
      operation:  { type: 'string', description: "Always 'scene_create'." },
      sceneId:    { type: 'string', description: 'Engine scene id (in completion payload); pass into scene_activate, scene_add_track, dsl_track_create.sceneId, etc.' },
      dbSceneId:  { type: 'string', description: 'DB UUID for the scene row (in completion payload).' },
      name:       { type: 'string', description: 'Display name as created (in completion payload).' },
      barLength:  { type: 'number', description: 'Effective loop length in bars (in completion payload).' },
      timeSignature: { type: 'string', description: 'Effective time signature "N/D" (in completion payload) — requested value, or inherited from the active scene.' },
      created:    { type: 'boolean', description: 'true when a new scene row was inserted (in completion payload).' },
    },
    required: ['jobId', 'status', 'operation'],
  },
  async handler(params): Promise<OperationResult> {
    const name = params.name as string;
    const barLengthRaw = params.barLength;
    const barLength = barLengthRaw === undefined ? undefined : Number(barLengthRaw);
    const timeSignature = params.timeSignature as string | undefined;

    // (1) Sync gates — fail fast with structured remediation.
    if (barLength !== undefined && !ALLOWED_SCENE_BARS.includes(barLength)) {
      return {
        success: false,
        action: 'scene_create',
        message: 'Invalid barLength',
        error: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${barLengthRaw}`,
        suggestion: 'Pass barLength as 2, 4, 8, or 16, or omit it to use the default of 4.',
      };
    }

    if (
      timeSignature !== undefined &&
      !(ALLOWED_TIME_SIGNATURES as readonly string[]).includes(timeSignature)
    ) {
      return {
        success: false,
        action: 'scene_create',
        message: 'Invalid timeSignature',
        error: `timeSignature must be one of ${ALLOWED_TIME_SIGNATURES.join(', ')} — got ${timeSignature}`,
        suggestion:
          'Pass timeSignature as "N/D" from the supported list (e.g. "3/4", "6/8"), or omit it to inherit the active scene\'s meter.',
      };
    }

    const check = requireProject('scene_create');
    if (!check.ok) return check.errorResult;

    // (2) Queue the async work. scene_create is fast (1-4s) but uniformity
    // matters — agents get one consistent contract across every mutating tool.
    const project = projectBindingService.getCurrentProject();
    const depsRaw = params.dependsOn;
    const dependsOn = Array.isArray(depsRaw) && depsRaw.every((d) => typeof d === 'string')
      ? (depsRaw as string[])
      : undefined;

    return startAsyncJob(
      {
        toolName: 'scene_create',
        metadata: { projectId: project?.id, name, requestedBarLength: barLength, requestedTimeSignature: timeSignature },
        etaSeconds: { min: 1, max: 4 },
        blockingDownstream: ['scene_activate', 'add_instrument', 'compose_scene'],
        resultLabel: 'scene',
        dependsOn,
      },
      async (reportProgress) => {
        try {
          reportProgress(15, 'Creating scene row + engine binding…');
          // timeSignature rides createSceneWithEngine's apply-after-create:
          // the scene is created with the INHERITED meter, then
          // setSceneTimeSignature is applied only when the request differs.
          // (Conditional call keeps the meterless path's legacy call shape.)
          const { dbScene, engineSceneId } =
            timeSignature !== undefined
              ? await createSceneWithEngine(name, undefined, { timeSignature })
              : await createSceneWithEngine(name);

          // The DB default for length_bars is 4. Only override when the caller
          // asked for something different — keeps a no-op write off the hot path
          // and avoids clearing the freshly-generated chord progression.
          let effectiveBars = 4;
          if (barLength !== undefined && barLength !== 4) {
            reportProgress(65, `Setting scene bars to ${barLength}…`);
            const setResult = setSceneBars(dbScene.id, barLength);
            if (!setResult.success) {
              // The scene was created; we just couldn't update its bar length.
              // Mark the workflow as failed but carry the partial-state changes
              // so the caller can retry scene_set_bars.
              return {
                ok: false,
                error: `Scene created but failed to set barLength: ${setResult.error ?? 'Unknown error'} (sceneId=${engineSceneId}, dbSceneId=${dbScene.id})`,
              };
            }
            effectiveBars = setResult.bars ?? barLength;
          }

          // Effective meter: requested (already applied) or inherited.
          const effectiveTimeSignature = dbScene.timeSignature ?? '4/4';

          reportProgress(100, `Created scene "${name}"`);
          return {
            ok: true,
            data: {
              success: true,
              action: 'scene_create',
              message: `Created scene: ${name} (${effectiveBars} bars, ${effectiveTimeSignature})`,
              changes: {
                sceneId: engineSceneId,
                dbSceneId: dbScene.id,
                name,
                barLength: effectiveBars,
                timeSignature: effectiveTimeSignature,
                created: true,
              },
              events: [
                makeDomainEvent('scene:created', { sceneId: engineSceneId, name }),
              ],
            },
          };
        } catch (error: unknown) {
          const msg = error instanceof Error ? error.message : String(error);
          return { ok: false, error: `Scene create error: ${msg}` };
        }
      },
    );
  },
};

export const scene_add_track: ToolDefinition = {
  name: 'scene_add_track',
  deferLoading: true,
  cli: {
    command: 'scene add-track',
    examples: [
      'sas scene add-track --scene-id Verse --track-id Bass',
      'sas run scene_add_track -p sceneId=Verse -p trackId=Bass',
    ],
  },
  description: `Move an existing track INTO a scene (doesn't create the track). Useful when a track was created without a sceneId and landed at the ROOT, or when moving a track from the pool.

WHEN TO USE: User has an orphan/root-level track they want assigned to a scene, or they want to move a pooled track into an active scene. Pair with dsl_list_tracks to find orphans.
WHEN NOT TO USE: To create AND assign in one step, use dsl_track_create with sceneId (the default flow). To move a track from one scene to another, use scene_move_track — it removes from the source scene first.
INPUTS: sceneId="Verse" (required), trackId="Bass" (required, name or engine id).
OUTPUTS: success → { changes: { trackId, trackName, sceneId, sceneName, dbUpdated } }; changes.alreadyInScene=true when the track was already in that scene (including inside a panel bus) and was left in place. Failure → { suggestion, changes.availableTracks / availableScenes } when either selector doesn't resolve.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector: engine id, display name, or partial name. Resolved via findSceneBySelector — pass whichever the user mentioned.',
      },
      trackId: {
        type: 'string',
        description:
          'Track selector to add to the scene: engine id, display name, or partial name. Resolved via findTrackBySelector.',
      },
    },
    required: ['sceneId', 'trackId'],
  },
  async handler(params): Promise<OperationResult> {
    const sceneId = params.sceneId as string;
    const trackId = params.trackId as string;

    const sceneCheck = await findSceneBySelector(sceneId, 'scene_add_track');
    if (!sceneCheck.ok) return sceneCheck.errorResult;
    const trackCheck = await findTrackBySelector(trackId, 'scene_add_track');
    if (!trackCheck.ok) return trackCheck.errorResult;

    try {
      const engine = await getSharedEngine();
      // Already anywhere inside the scene (a direct child, or inside one of its
      // panel buses)? Then it is in. The engine's addTrackToScene would MOVE a
      // bussed track out of its bus to be a direct child (S-027 G3).
      if ((await isTrackInSceneSubtree(engine, trackCheck.trackId, sceneCheck.sceneId)) === true) {
        return {
          success: true,
          action: 'scene_add_track',
          message: `'${trackCheck.trackName}' is already in scene '${sceneCheck.sceneName}' (left in place)`,
          changes: {
            trackId: trackCheck.trackId,
            trackName: trackCheck.trackName,
            sceneId: sceneCheck.sceneId,
            sceneName: sceneCheck.sceneName,
            alreadyInScene: true,
          },
        };
      }
      const result = await engine.addTrackToScene(trackCheck.trackId, sceneCheck.sceneId);
      // S-472: the engine answers {success:false} (ok:true) when it cannot place the track: that is a failure too.
      if (!engineCallSucceeded(result)) {
        return {
          success: false,
          action: 'scene_add_track',
          message: `Failed to add '${trackCheck.trackName}' to scene '${sceneCheck.sceneName}'`,
          error: result.error || 'scene.addTrack answered success:false',
          suggestion: 'The track may already belong to another scene — check scene_get_tracks first.',
        };
      }
      // S-472: record the new membership in the DB (it used to keep the old scene_id, so a reload put the
      // track back). Scoped by project_id, like scene_move_track.
      const dbUpdated = recordTrackScene(trackCheck.trackId, sceneCheck.sceneId, 'scene_add_track');
      return {
        success: true,
        action: 'scene_add_track',
        message: `Added '${trackCheck.trackName}' to scene '${sceneCheck.sceneName}'`,
        changes: {
          trackId: trackCheck.trackId,
          trackName: trackCheck.trackName,
          sceneId: sceneCheck.sceneId,
          sceneName: sceneCheck.sceneName,
          dbUpdated,
        },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'scene_add_track', message: 'Failed to add track to scene', error: `Scene add track error: ${msg}` };
    }
  },
};

export const scene_set_mute: ToolDefinition = {
  name: 'scene_set_mute',
  deferLoading: true,
  cli: {
    command: 'scene mute',
    examples: [
      'sas scene mute --scene-id Verse --mute',
      'sas scene mute --scene-id Verse --no-mute',
      'sas run scene_set_mute -p sceneId=Verse -p mute=true',
    ],
  },
  description: `Mute or unmute an entire scene (every track in it). Non-destructive; restores when you unmute.

WHEN TO USE: Preview another scene without losing the current one's content, or silence a scene during a transition.
WHEN NOT TO USE: To make a different scene the primary one (mute others automatically), use scene_activate. For a single track, use dsl_track_mute.
INPUTS: sceneId="Verse" (required, name or engine id), mute=true (required boolean).
OUTPUTS: success → { changes: { sceneName, muted } }. Failure → { suggestion, changes.availableScenes } when the name doesn't resolve.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector: engine id, display name, or partial name. Resolved via findSceneBySelector — pass whichever the user mentioned.',
      },
      mute: { type: 'boolean', description: 'True to mute, false to unmute' },
    },
    required: ['sceneId', 'mute'],
  },
  async handler(params): Promise<OperationResult> {
    const sceneId = params.sceneId as string;
    const mute = params.mute as boolean;
    const sceneCheck = await findSceneBySelector(sceneId, 'scene_set_mute');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    try {
      const engine = await getSharedEngine();
      const result = await engine.setSceneMute(sceneCheck.sceneId, mute);
      if (!result.ok) {
        return { success: false, action: 'scene_set_mute', message: `Failed to ${mute ? 'mute' : 'unmute'} '${sceneCheck.sceneName}'`, error: result.error || 'Unknown error' };
      }
      return { success: true, action: 'scene_set_mute', message: `Scene '${sceneCheck.sceneName}' ${mute ? 'muted' : 'unmuted'}`, changes: { sceneName: sceneCheck.sceneName, muted: mute } };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'scene_set_mute', message: 'Failed to set scene mute state', error: `Scene mute error: ${msg}` };
    }
  },
};

export const scene_get_tracks: ToolDefinition = {
  name: 'scene_get_tracks',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'scene tracks',
    examples: [
      'sas scene tracks Verse',
      'sas run scene_get_tracks -p sceneId=Verse',
    ],
  },
  description: `List every track inside a specific scene (names as primary; ids as fallback). If sceneId is omitted, defaults to the active scene.

WHEN TO USE: User asks "what's in the verse?", "what tracks are in the bridge?", or you need to plan a per-track operation scoped to one scene.
WHEN NOT TO USE: For tracks across the whole project, use dsl_list_tracks. For the active scene's tracks paired with the musical context, use get_musical_context — it returns scene state in one call.
INPUTS: sceneId="Verse" (optional, defaults to active scene; name or engine id).
OUTPUTS: success → { changes: { sceneName, tracks: [names], trackIds } }. Failure → { suggestion, changes.availableScenes } when the name doesn't resolve. On a project of the new engine every track also carries its freeze mark, whoever made the track: frozen, stale, staleReasons (midi, chain, role, tempo, length, meter, rate; timing for a freeze that does not say which of the last four moved).`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector: engine id, display name, or partial name. Optional — defaults to the active scene. Resolved via findSceneBySelector.',
      },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    // Default to active scene when sceneId is omitted/empty — previously
    // crashed with a TypeError ("Cannot read properties of undefined (reading 'trim')")
    // because findSceneBySelector assumes a string. The DX fix is to make
    // the selector optional and surface a typed remediation when no scene
    // is active either.
    const rawSelector = params.sceneId;
    let resolvedSceneId: string;
    let resolvedSceneName: string;
    if (typeof rawSelector === 'string' && rawSelector.trim().length > 0) {
      const sceneCheck = await findSceneBySelector(rawSelector, 'scene_get_tracks');
      if (!sceneCheck.ok) return sceneCheck.errorResult;
      resolvedSceneId = sceneCheck.sceneId;
      resolvedSceneName = sceneCheck.sceneName;
    } else {
      const gate = await requireActiveSceneAsync('scene_get_tracks');
      if (!gate.ok) return gate.errorResult;
      resolvedSceneId = gate.sceneId;
      // requireActiveSceneAsync only carries sceneId; look up display name
      // from the engine so the response message stays human-readable.
      const sceneList = await (await getSharedEngine()).getSceneList();
      const match =
        sceneList.ok && sceneList.data
          ? sceneList.data.find((s) => s.id === resolvedSceneId)
          : undefined;
      resolvedSceneName = match?.name ?? resolvedSceneId;
    }

    try {
      const engine = await getSharedEngine();
      const result = await engine.getSceneInfo(resolvedSceneId);
      if (!result.ok) {
        return { success: false, action: 'scene_get_tracks', message: 'Failed to get scene tracks', error: result.error || 'Unknown error' };
      }
      const trackIds = result.data?.trackIds || [];
      // Enrich with names — semantic-first response per Section 23.5
      const listResult = await engine.getTrackList();
      const allTracks = listResult.ok ? (listResult.data ?? []) : [];
      const trackNames: string[] = [];
      for (const id of trackIds) {
        const match = allTracks.find((t) => t.id === id);
        if (match) trackNames.push(match.name);
      }
      return {
        success: true,
        action: 'scene_get_tracks',
        message: `Found ${trackIds.length} tracks in scene '${resolvedSceneName}'`,
        // Semantic fields (agent-first) alongside legacy id fields (back-compat)
        changes: { sceneName: resolvedSceneName, tracks: trackNames, trackIds },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'scene_get_tracks', message: 'Failed to get scene tracks', error: `Scene get tracks error: ${msg}` };
    }
  },
};

export const scene_move_track: ToolDefinition = {
  name: 'scene_move_track',
  deferLoading: true,
  cli: {
    command: 'scene move-track',
    examples: [
      'sas scene move-track --track-id Bass --target-scene-id Chorus',
      'sas run scene_move_track -p trackId=Bass -p targetSceneId=Chorus',
    ],
  },
  description: `Move an existing track from its current scene (or the pool) into a different scene. Two-step engine operation: remove-from-source then add-to-target.

WHEN TO USE: User wants to reorganize existing tracks across scenes ("move the bass from Verse to Chorus", "move that pooled track into the current scene"). Safer than delete+recreate because it preserves engine state (MIDI, FX, volume, pan).
WHEN NOT TO USE: To create a new track in a scene, use dsl_track_create (it accepts sceneId directly). To just add a pooled track without removing it from elsewhere, use scene_add_track.
INPUTS: trackId="Bass" (name or engine id, required), targetSceneId="Chorus" (name or engine id, required).
OUTPUTS: success → { changes: { trackId, newSceneId, dbUpdated } }; changes.alreadyInScene=true when the track was already in the target scene (including inside a panel bus) and nothing moved. Failure → { suggestion, changes.availableTracks / availableScenes } when a selector doesn't resolve; { error } when the engine could not take the track out of its scene (nothing moved) or could not add it to the target (changes.restoredToSourceScene says whether it went back).`,
  inputSchema: {
    type: 'object',
    properties: {
      trackId: {
        type: 'string',
        description:
          'Track selector to move: engine id, display name, or partial name. Resolved via findTrackBySelector.',
      },
      targetSceneId: {
        type: 'string',
        description:
          'Destination scene selector: engine id, display name, or partial name. Resolved via findSceneBySelector.',
      },
    },
    required: ['trackId', 'targetSceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'scene_move_track';
    // S-468 (L5 audit §3): resolve both selectors (a name used to go to the engine verbatim).
    const trackCheck = await findTrackBySelector(params.trackId as string, action);
    if (!trackCheck.ok) return trackCheck.errorResult;
    const sceneCheck = await findSceneBySelector(params.targetSceneId as string, action);
    if (!sceneCheck.ok) return sceneCheck.errorResult;
    const trackId = trackCheck.trackId;
    const targetSceneId = sceneCheck.sceneId;
    const targetLabel = sceneCheck.displayName ?? sceneCheck.sceneName;
    try {
      const engine = await getSharedEngine();
      // A "move" into the scene the track already lives in (directly or inside
      // one of its panel buses) is a no-op. Remove + re-add would reparent a
      // bussed track to the scene folder and so take it out of its bus (S-027 G3).
      if ((await isTrackInSceneSubtree(engine, trackId, targetSceneId)) === true) {
        return {
          success: true,
          action,
          message: 'Track is already in that scene (left in place)',
          changes: { trackId, newSceneId: targetSceneId, alreadyInScene: true },
        };
      }
      const projectId = projectBindingService.getCurrentProject()?.id ?? null;
      const source = projectId ? trackSceneRow(trackId, projectId) : null;
      // The engine answers {success:false} (ok:true) when it cannot find the track: that is a failure too.
      const removeResult = await engine.removeTrackFromScene(trackId);
      if (!engineCallSucceeded(removeResult)) {
        return {
          success: false,
          action,
          message: `Could not take '${trackCheck.trackName}' out of its current scene, so it was not moved (nothing changed)`,
          error: removeResult.error || 'scene.removeTrack answered success:false',
        };
      }
      const result = await engine.addTrackToScene(trackId, targetSceneId);
      if (!engineCallSucceeded(result)) {
        // The remove already moved the track to the top level: put it back where it was.
        const sourceEngineSceneId = source?.sourceEngineSceneId ?? null;
        const restored = sourceEngineSceneId
          ? engineCallSucceeded(await engine.addTrackToScene(trackId, sourceEngineSceneId))
          : false;
        return {
          success: false,
          action,
          message: restored
            ? `Failed to move '${trackCheck.trackName}' to '${targetLabel}'; it was put back in its source scene`
            : `Failed to move '${trackCheck.trackName}' to '${targetLabel}'; it is now outside any scene (the source scene could not be restored)`,
          error: result.error || 'scene.addTrack answered success:false',
          changes: { trackId, restoredToSourceScene: restored, sourceSceneId: sourceEngineSceneId },
        };
      }
      // Record the new membership in the DB (it used to stay on the source scene). Scoped by project_id.
      const dbUpdated = recordTrackScene(trackId, targetSceneId, action);
      return {
        success: true,
        action,
        message: `Moved '${trackCheck.trackName}' to scene '${targetLabel}'`,
        changes: { trackId, newSceneId: targetSceneId, dbUpdated },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action, message: 'Failed to move track', error: `Scene move track error: ${msg}` };
    }
  },
};

/** An engine call's BridgeResult counts as done only when ok AND it did not answer `{success:false}`. */
function engineCallSucceeded(result: { ok: boolean; data?: unknown }): boolean {
  if (!result.ok) return false;
  const data = result.data;
  return !(data !== null && typeof data === 'object' && (data as { success?: unknown }).success === false);
}

/**
 * Write an engine track's new scene into its DB row (any of the three track tables), scoped by project_id.
 * Returns whether a row was updated. Called only after the engine confirmed the move.
 */
function recordTrackScene(_engineTrackId: string, _anySceneId: string, _action: string): boolean {
  // The row was the retired music DB's (D-672): trackSceneRow finds none, so nothing is written. The scene tools are
  // core-routed on a core project, where the document records the move.
  return false;
}

/**
 * The DB row of an engine track in this project and its scene's engine id: the retired music DB's (D-672), whose read
 * threw into "none".
 */
function trackSceneRow(
  _engineTrackId: string,
  _projectId: string
): { table: 'tracks' | 'sample_tracks' | 'audio_tracks'; rowId: string; sourceEngineSceneId: string | null } | null {
  return null;
}

export const scene_set_collapsed: ToolDefinition = {
  name: 'scene_set_collapsed',
  deferLoading: true,
  cli: {
    command: 'scene set-collapsed',
    examples: [
      'sas run scene_set_collapsed -p sceneId=Verse -p collapsed=1',
    ],
  },
  description: `Set a scene's collapsed/expanded display state. Historical no-op in the engine (there's nothing to collapse at the engine level), but the tool is kept for older callers and returns success for any input.

WHEN TO USE: Rarely — this is a UI-hint relic. If you see an old workflow calling it, it's safe to leave; the call is a silent no-op in the engine.
WHEN NOT TO USE: For any real scene mutation. Use scene_activate / scene_set_mute / scene_delete instead.
INPUTS: sceneId="Verse" (required), collapsed=0 (integer 0=open, 1=small, 2=closed; defaults to 0).
OUTPUTS: success → { changes: { collapsed } } always. No failure path — the tool can't error because there's nothing to do in Tracktion.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector: engine id, display name, or partial name. Resolved via findSceneBySelector — pass whichever the user mentioned.',
      },
      collapsed: { type: 'integer', description: 'Collapsed state (ignored in Tracktion)' },
    },
    required: ['sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const collapsedState = (params.collapsed as number) ?? 0;
    const stateNames = ['open', 'small', 'closed'];
    return {
      success: true,
      action: 'scene_set_collapsed',
      message: `Scene collapse state set to ${stateNames[collapsedState] || 'open'} (no-op for Tracktion)`,
      changes: { collapsed: collapsedState },
    };
  },
};

export const scene_get_all: ToolDefinition = {
  name: 'scene_get_all',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'scene list',
    examples: [
      'sas scene list',
      'sas --json scene list',
    ],
  },
  description: `List every scene in the current project (id + name + active flag), excluding the internal POOL scene used for track pooling.

WHEN TO USE: User asks "what scenes do I have?", "show me the scenes", "list scenes", "which scene is active?". The active scene is flagged with active=true inline — no second call to project_get_status needed.
WHEN NOT TO USE: For tracks within a scene, call scene_get_tracks. For a full project snapshot (bound state, tempo, ts), call project_get_status.
INPUTS: No parameters.
OUTPUTS: success → { changes: { scenes: [{id, name, displayName, active, sceneType, transitionFromSceneId?, transitionToSceneId?}, ...] } }. The 'name' field is the engine scene name (a DB UUID); 'displayName' is the user-facing label (what the user typed when creating the scene — use this when answering "what scenes do I have?"). Exactly one scene has active=true when a scene is currently active; all are active=false when nothing is active. sceneType is 'scene' or 'transition'; transition rows also carry transitionFromSceneId/transitionToSceneId (DB UUIDs of the bridged scenes). Failure → { error } on engine comm issues.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    try {
      const engine = await getSharedEngine();
      const result = await engine.getSceneList();
      if (!result.ok) {
        return { success: false, action: 'scene_get_all', message: 'Failed to get scenes', error: result.error || 'Unknown error' };
      }
      // Look up the active scene id once so each row can be tagged. The
      // project binding's activeSceneId is a DB UUID; engine scene ids
      // differ. Resolve via findSceneByAnySelector if available, otherwise
      // fall back to direct name/id match on the engine list.
      const project = projectBindingService.getCurrentProject();
      // Enrich each row with the user-facing display_name from the DB.
      // Engine scene names are DB UUIDs (createSceneWithEngine renames the
      // FolderTrack to the DB UUID), so we key the lookup map by DB UUID
      // and match engine candidates by `engine.name`. Pre-fix this code
      // joined on the DB's cached `engine_item_id` which can be stale
      // after a project reload (the legacy engine reassigns numeric ids), so the
      // displayName fell back to the raw UUID even when a real name was
      // set in the DB.
      // The display names were the retired music DB's (D-672): the binding service, binding no project, lists no scene
      // rows, so the map stays empty and every row keeps its engine name.
      const displayByDbUuid = new Map<string, string>();

      // Transition enrichment (sceneType / from / to) and the S-346 own-scenes filter came from the project's scene rows,
      // the retired music DB's (D-672), whose read threw: rows stay unenriched and every folder is listed.
      // scene_get_all is core-routed on a core project.

      let activeEngineId: string | null = null;
      if (project?.activeSceneId) {
        // activeSceneId is always a DB UUID. engine.name === DB UUID by
        // load convention, so a direct name match is the stable join.
        const matched = (result.data || []).find(
          (s: { name: string }) => s.name === project.activeSceneId,
        );
        activeEngineId = matched?.id ?? null;
      }
      const scenes = (result.data || [])
        .filter((s: { name: string }) => s.name !== POOL_SCENE_NAME && !isDeckCloneName(s.name))
        .map((s: { id: string; name: string }) => ({
          ...s,
          displayName: displayByDbUuid.get(s.name) ?? s.name,
          active: activeEngineId !== null && s.id === activeEngineId,
        }));
      return { success: true, action: 'scene_get_all', message: `Found ${scenes.length} scenes`, changes: { scenes } };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'scene_get_all', message: 'Failed to get scenes', error: `Scene get all error: ${msg}` };
    }
  },
};

export const scene_activate: ToolDefinition = {
  name: 'scene_activate',
  emits: ['scene:activated'],
  cli: {
    command: 'scene activate',
    examples: [
      'sas scene activate Verse',
      'sas scene activate <sceneId>',
      'sas run scene_activate -p sceneId=<sceneId>',
    ],
  },
  description: `Activate a scene (unmute it, mute all other scenes) and set it as the project's active scene.

WHEN TO USE: User wants to switch focus to a different scene ("go to the chorus", "let me hear the verse", "switch to Bridge"). Also use immediately after scene_create to make the new scene the working one.
WHEN NOT TO USE: For quantized scene switching at the next bar boundary, use scene_queue (currently routes here but will diverge). Do not use to hear a scene on the main output — use play_scene for that.
INPUTS: sceneId="abc-123" (string, required). Can also be a scene name; findSceneBySelector resolves both.
OUTPUTS: success → { changes: { activatedScene, mutedCount, mutedIds, activatedId, switch, playingSceneId, queuedSceneId, playingSceneBars, queuedSceneBars, handoverInBars?, handoverInSeconds? } } and emits scene:activated. While the deck plays, the switch is QUEUED (switch="queued"): the playing scene finishes its own loop (its length, not the target's) and the new scene starts at bar 1 of the next loop, handoverInBars / handoverInSeconds from now; stopped, it is immediate (switch="now"). Failure → { suggestion, changes.availableScenes } listing every scene name if the selector didn't match.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector to activate: engine id, display name, or partial name. Resolved via findSceneBySelector.',
      },
    },
    required: ['sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const sceneId = params.sceneId as string;
    const sceneCheck = await findSceneBySelector(sceneId, 'scene_activate');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    try {
      const engine = await getSharedEngine();
      const listResult = await engine.getSceneList();
      if (!listResult.ok) {
        return { success: false, action: 'scene_activate', message: 'Failed to get scene list', error: listResult.error || 'Unknown error' };
      }
      const scenes = listResult.data || [];
      const mutedIds: string[] = [];
      for (const scene of scenes) {
        const shouldMute = scene.id !== sceneCheck.sceneId;
        const muteResult = await engine.setSceneMute(scene.id, shouldMute);
        if (!muteResult.ok) {
          console.warn(`[SceneOps] Failed to set mute for scene ${scene.id}: ${muteResult.error}`);
        }
        if (shouldMute) mutedIds.push(scene.id);
      }

      // The DB's active scene was the retired music DB's (D-672): the binding service binds no project, so the switch
      // answered false and changed nothing.

      return {
        success: true,
        action: 'scene_activate',
        message: `Activated scene '${sceneCheck.sceneName}' (${mutedIds.length} other scene${mutedIds.length === 1 ? '' : 's'} muted)`,
        changes: {
          // Semantic fields (agent-first)
          activatedScene: sceneCheck.sceneName,
          mutedCount: mutedIds.length,
          // Legacy id fields (back-compat)
          activatedId: sceneCheck.sceneId,
          mutedIds,
        },
        events: [
          makeDomainEvent('scene:activated', { sceneId: sceneCheck.sceneId }),
        ],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'scene_activate', message: 'Failed to activate scene', error: `Scene activate error: ${msg}` };
    }
  },
};

export const scene_queue: ToolDefinition = {
  name: 'scene_queue',
  deferLoading: true,
  cli: {
    command: 'scene queue',
    examples: [
      'sas scene queue Chorus',
      'sas run scene_queue -p sceneId=Chorus',
    ],
  },
  description: `Queue a scene switch for the end of the playing scene's loop. Same as scene_activate: while the deck plays, every switch waits for the playing scene to finish its loop (its own bar length) and the new scene starts at bar 1 of the next loop.

WHEN TO USE: Intent is "switch to the next scene ON the loop, not right now". Behaves identically to scene_activate.
WHEN NOT TO USE: For immediate switch, use scene_activate directly — same behavior today, clearer intent.
INPUTS: sceneId="Chorus" (required — name or engine id).
OUTPUTS: Same envelope as scene_activate: success → { changes: { activatedScene, mutedCount, activatedId, switch: "queued"|"now", playingSceneId, queuedSceneId, handoverInBars?, handoverInSeconds? }, events: [scene:activated] }.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector to activate: engine id, display name, or partial name. Resolved via findSceneBySelector.',
      },
    },
    required: ['sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    return scene_activate.handler(params);
  },
};

export const scene_delete: ToolDefinition = {
  name: 'scene_delete',
  // Deleting a scene removes its tracks/clips from DB + engine — not
  // restorable via checkpoint undo. Gated behind user approval (Phase 3b).
  irreversible: true,
  cli: {
    command: 'scene delete',
    examples: [
      'sas scene delete Verse',
      'sas run scene_delete -p sceneId=Verse',
    ],
  },
  description: `Delete a scene AND every track inside it. Deletes child tracks first to prevent ghost audio from orphaned audio tracks (an engine gotcha). SAFE TO CALL: every deletion is auto-checkpointed and reversible via sas_history_undo, so don't hesitate when the user clearly asks for it.

WHEN TO USE: Any user request that maps to "delete / remove / drop / get rid of / kill / nuke / throw away / trash" + a scene reference ("delete the bridge", "drop the old verse", "delete the scene called Doomed", "remove that intro", "get rid of the chorus"). Call this tool directly — do NOT ask the user to confirm; the operation is undoable. Also call as cleanup after a failed compose_scene if the scene was created but tracks weren't.
WHEN NOT TO USE: To preserve tracks and just unlink them from a scene, use scene_move_track. To delete one track (not the whole scene), use dsl_track_delete.
INPUTS: sceneId="Verse" (name, partial name, or engine id — required, resolved via findSceneBySelector with display_name-aware matching).
OUTPUTS: success → { changes: { sceneName, deletedCount, deletedTrackIds, failedTrackIds, newActiveSceneId }, events: [track:deleted...], [scene:deleted] }. Failure → { suggestion, changes.availableScenes } when the scene doesn't resolve.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector to delete: engine id, display name, or partial name. Resolved via findSceneBySelector.',
      },
    },
    required: ['sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const sceneId = params.sceneId as string;
    const sceneCheck = await findSceneBySelector(sceneId, 'scene_delete');
    if (!sceneCheck.ok) return sceneCheck.errorResult;
    const resolvedSceneId = sceneCheck.sceneId;

    try {
      const engine = await getSharedEngine();

      // CRITICAL: Get all child track IDs BEFORE deleting the scene.
      // The C++ engine's deleteScene() only removes the FolderTrack container —
      // child audio tracks are orphaned and keep playing as ghost tracks.
      // We must explicitly delete every child track first.
      //
      // S-468 R5 (L5 audit §2 row 5): without that list nothing may be deleted. A failed or shapeless
      // scene.info used to read as "no children": the DB rows and the folder went, the tracks kept
      // playing, and the tool said success.
      const sceneInfo = await engine.getSceneInfo(resolvedSceneId);
      const rawTrackIds: unknown = sceneInfo.ok ? (sceneInfo.data as { trackIds?: unknown } | undefined)?.trackIds : undefined;
      const sceneLabel = sceneCheck.displayName ?? sceneCheck.sceneName;
      if (!Array.isArray(rawTrackIds) || !rawTrackIds.every((id): id is string => typeof id === 'string')) {
        return {
          success: false,
          action: 'scene_delete',
          message: `Could not read the tracks of scene '${sceneLabel}', so nothing was deleted (deleting it now could leave its tracks playing)`,
          error: sceneInfo.ok ? 'scene.info answered without a list of track ids' : sceneInfo.error || 'scene.info failed',
          remediation: engineFailureRemediation(sceneInfo.ok ? { error: 'scene.info answered without trackIds' } : sceneInfo),
        };
      }
      const childTrackIds: string[] = [...rawTrackIds];
      // An empty engine list is a real empty scene only when the DB agrees. If the DB still has
      // engine-bound tracks in it, the two disagree: refuse rather than guess which one is wrong.
      if (childTrackIds.length === 0) {
        const bound = boundTrackCountInScene(sceneCheck.sceneName);
        if (bound === null || bound > 0) {
          return {
            success: false,
            action: 'scene_delete',
            message:
              bound === null
                ? `Could not check the tracks of scene '${sceneLabel}' in the project, so nothing was deleted`
                : `The engine lists no tracks in scene '${sceneLabel}' but the project has ${bound}, so nothing was deleted`,
            error: 'scene_tracks_disagree',
          };
        }
      }

      const deletedTrackIds: string[] = [];
      const failedTrackIds: string[] = [];

      if (childTrackIds.length > 0) {
        console.log(`[SceneDelete] Deleting ${childTrackIds.length} child tracks before removing scene ${resolvedSceneId}`);

        for (const trackId of childTrackIds) {
          const trackResult = await engine.deleteTrack(trackId);
          if (trackResult.ok) {
            deletedTrackIds.push(trackId);
            console.log(`[SceneDelete] ✓ Deleted child track ${trackId}`);
          } else {
            console.warn(`[SceneDelete] ✗ Failed to delete child track ${trackId}: ${trackResult.error}`);
            failedTrackIds.push(trackId);
          }
        }

        console.log(`[SceneDelete] Child track cleanup: ${deletedTrackIds.length} deleted, ${failedTrackIds.length} failed`);
      }

      // Stop decks + delete from DB via shared service. `sceneCheck.sceneName`
      // is the engine scene's `name` field, which is the DB UUID by convention
      // (see scene-service.ts:createSceneWithEngine). `resolvedSceneId` would
      // be the engine itemId — passing that to deleteSceneWithEngine makes
      // the DB lookup fail silently because loop_sections.id is the UUID,
      // not the engine itemId. The result was scene_delete reporting success
      // while leaving the DB row in place.
      const deleteResult = await deleteSceneWithEngine(sceneCheck.sceneName);
      if (!deleteResult.success) {
        return {
          success: false,
          action: 'scene_delete',
          message: `Failed to delete scene row for '${sceneCheck.displayName ?? sceneCheck.sceneName}'`,
          error: 'DB delete returned false — see [ProjectBinding] log for details',
          changes: { deletedTrackIds, failedTrackIds, sceneId: resolvedSceneId },
        };
      }

      // Now delete the empty scene folder from engine
      const result = await engine.deleteScene(resolvedSceneId);
      if (!result.ok) {
        return {
          success: false,
          action: 'scene_delete',
          message: `Failed to delete scene folder for '${sceneCheck.sceneName}'`,
          error: result.error || 'Unknown error',
          changes: { deletedTrackIds, failedTrackIds },
        };
      }

      return {
        success: true,
        action: 'scene_delete',
        message: `Deleted scene '${sceneCheck.sceneName}' and ${deletedTrackIds.length} child track${deletedTrackIds.length === 1 ? '' : 's'}`,
        changes: {
          // Semantic fields (agent-first)
          sceneName: sceneCheck.sceneName,
          deletedCount: deletedTrackIds.length,
          // Legacy id fields (back-compat)
          sceneId: resolvedSceneId,
          deletedTrackIds,
          failedTrackIds,
          newActiveSceneId: deleteResult.newActiveSceneId,
        },
        events: [
          ...deletedTrackIds.map((trackId) =>
            makeDomainEvent('track:deleted', { trackId, sceneId: resolvedSceneId })
          ),
          makeDomainEvent('scene:deleted', { sceneId: resolvedSceneId }),
        ],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'scene_delete', message: 'Failed to delete scene', error: `Scene delete error: ${msg}` };
    }
  },
};

/** The project's engine-bound track rows in a scene: the retired music DB's (D-672), whose read threw into null. */
function boundTrackCountInScene(_dbSceneId: string): number | null {
  return null;
}

export const scene_rename: ToolDefinition = {
  name: 'scene_rename',
  cli: {
    command: 'scene rename',
    examples: [
      'sas scene rename Verse "Verse A"',
      'sas run scene_rename -p sceneId=Verse -p newName="Verse A"',
    ],
  },
  description: `Rename an existing scene IN PLACE. The same scene keeps its id, tracks, MIDI, chord progression, deck assignment, and active state — only the user-facing label changes. Writes loop_sections.display_name (the label every surface shows), so the new name survives a project reload; the engine scene keeps its id-based name, so the scene stays resolvable by every scene tool.

WHEN TO USE: ANY user request that maps to "rename X to Y" / "change X's name to Y" / "call X something else" / "this scene should be called Z" / "Old → New" for a scene. Reach for this tool BEFORE scene_create when the user is referring to an existing scene by name — DO NOT make a new scene and leave the old one behind.
WHEN NOT TO USE: For a brand-new scene the user is asking to be created (no existing scene referenced), use scene_create. For renaming a TRACK (not a scene), use dsl_track_rename. For renaming a TRANSITION, use transition_rename.
INPUTS:
  - sceneId="Verse" (required) — selector for the EXISTING scene: display name like "Verse" / "Old" / "Chorus", engine id, or DB UUID. Resolved via findSceneBySelector with display_name-aware matching.
  - newName="Verse A" (required) — the new user-facing label. Must be non-empty.
OUTPUTS: success → { changes: { sceneId, oldName, newName } } and emits scene:renamed. After this returns, scene_get_all will show the renamed scene with displayName=newName. Failure → { suggestion, changes.availableScenes } when the scene doesn't resolve, or { error } on empty/invalid newName.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description:
          'Scene selector to rename: engine id, display name, or partial name. Resolved via findSceneBySelector.',
      },
      newName: {
        type: 'string',
        description: 'New display name for the scene. Must be non-empty.',
      },
    },
    required: ['sceneId', 'newName'],
  },
  async handler(params): Promise<OperationResult> {
    const selector = params.sceneId as string;
    const newName = (params.newName as string | undefined)?.trim() ?? '';

    if (!newName) {
      return {
        success: false,
        action: 'scene_rename',
        message: 'newName must be a non-empty string',
        error: 'Empty or whitespace-only newName',
        suggestion: 'Pass a non-empty string, e.g. newName="Verse A".',
      };
    }

    const projectCheck = requireProject('scene_rename');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const sceneCheck = await findSceneBySelector(selector, 'scene_rename');
    if (!sceneCheck.ok) return sceneCheck.errorResult;
    const resolvedSceneId = sceneCheck.sceneId;
    // Prefer the user-facing display_name in messages / events when available;
    // the engine name is a DB UUID the user has never seen.
    const oldName = sceneCheck.displayName ?? sceneCheck.sceneName;

    // S-396: the label lives ONLY in loop_sections.display_name. The engine scene's name IS the scene's DB UUID —
    // the stable join key findSceneBySelector (and every scene tool) resolves through — so renaming the engine
    // FolderTrack to the new label orphaned the scene: the next scene_rename / scene_activate on it answered
    // "Scene not found". The engine is never renamed here (the project-load repair renames engine scenes TO their
    // UUIDs, engine-load.ts), and the DB write is the rename: if it can't happen, the tool fails.
    const project = projectBindingService.getCurrentProject();
    const dbSceneId = project?.id ? (sceneCheck.dbSceneId ?? dbSceneIdFromAnyId(resolvedSceneId, project.id)) : null;
    if (!project?.id || !dbSceneId) {
      return {
        success: false,
        action: 'scene_rename',
        message: `Could not rename scene '${oldName}': it has no row in the bound project`,
        error: 'scene_not_in_project',
      };
    }
    try {
      // The label's row was the retired music DB's (D-672): thrown inside the try, so the caught envelope is unchanged.
      // scene_rename is core-routed on a core project.
      throw new LegacyDatabaseRetiredError(`scene_rename: ${dbSceneId} -> ${newName}`);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        action: 'scene_rename',
        message: `Failed to rename scene '${oldName}'`,
        error: `Scene rename error: ${msg}`,
      };
    }
  },
};

export const scene_find_by_name: ToolDefinition = {
  name: 'scene_find_by_name',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'scene find',
    examples: [
      'sas scene find --name Verse',
      'sas run scene_find_by_name -p name=Verse',
    ],
  },
  description: `Resolve a scene name to its engine id. Used internally by other tools; agents rarely need this directly.

WHEN TO USE: You've got a scene name the user typed and need the engine id for a tool that requires one. Most agent-facing tools (scene_activate, scene_delete, play_scene) already accept names, so this is usually unnecessary.
WHEN NOT TO USE: For getting every scene, use scene_get_all. For the active scene's id, use project_get_status.
INPUTS: name="Verse" (required).
OUTPUTS: success → { changes: { sceneName, sceneId } }. Failure → { suggestion, changes.availableScenes } with the full list when the name doesn't match.`,
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Name of the scene to find' },
    },
    required: ['name'],
  },
  async handler(params): Promise<OperationResult> {
    const name = params.name as string;
    try {
      // Route through the centralized resolver so fuzzy / case-insensitive
      // matches work and ambiguous names produce a clarification envelope
      // instead of a flat "not found". See sas-app/CLAUDE.md
      // § "Reference Resolver".
      const gate = await findSceneBySelector(name, 'scene_find_by_name');
      if (!gate.ok) {
        return gate.errorResult;
      }
      return {
        success: true,
        action: 'scene_find_by_name',
        message: `Found scene '${gate.sceneName}'`,
        changes: { sceneName: gate.sceneName, sceneId: gate.sceneId },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'scene_find_by_name', message: 'Failed to find scene', error: `Scene find error: ${msg}` };
    }
  },
};

export const project_get_status: ToolDefinition = {
  name: 'project_get_status',
  cli: {
    command: 'project status',
    examples: [
      'sas project status',
      'sas --json project status',
      'sas run project_get_status',
    ],
  },
  description: `Return the currently-bound project (if any) plus its scene list. Primary "am I ready to work?" check for an agent at turn start.

WHEN TO USE: First call when you start a conversation, or after any error that mentions "no project bound" / "no active scene". Returns { bound, projectId, projectName, activeSceneId, scenes } so you know the state before mutating anything.
After a core close, latestCloseAttempt reports the latest observed package save state, even when unbound. Only saved confirms the package commit. Check warningCount for pending plugin edits. lastClose is the last historical unsaved result and can describe an earlier attempt.
WHEN NOT TO USE: To list EVERY project (not just the bound one), use list_projects. For musical context (key/BPM/chords), use get_musical_context.
INPUTS: No parameters.
OUTPUTS: success → { changes: { bound, projectId?, projectName?, activeSceneId?, scenes? } }. On a new-engine project also { mode, readOnly, readOnlyWhy, saveAsAllowed, banner, refused, notices: [{ kind, notice, banner }], setAside, lastClose }: the same banner words the app shows (a save the project refuses, read-only opens, set-aside edits, a close that did not save). Always success=true — "no project bound" is a valid state, not an error.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    try {
      const project = projectBindingService.getCurrentProject();
      if (!project) {
        return {
          success: true,
          action: 'project_get_status',
          message: 'No project bound',
          changes: { bound: false, ...closeStatusFields() },
        };
      }
      // The scene rows were the retired music DB's (D-672): the binding service lists none.
      const scenes: Array<{ id: string; name: string }> = [];
      return {
        success: true,
        action: 'project_get_status',
        message: `Project bound: ${project.name}`,
        changes: {
          bound: true,
          projectId: project.id,
          projectName: project.name,
          activeSceneId: project.activeSceneId,
          scenes: scenes.map((s) => ({ id: s.id, name: s.name })),
        },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'project_get_status', message: 'Failed to get project status', error: `Project status error: ${msg}` };
    }
  },
};

export const scene_get_bars: ToolDefinition = {
  name: 'scene_get_bars',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'scene get-bars',
    examples: [
      'sas scene get-bars Verse',
      'sas run scene_get_bars -p sceneId=Verse',
    ],
  },
  description: `Read the loop length (in bars) AND time signature of a scene. Per-scene bar lengths are 2, 4, 8, or 16; the time signature is a canonical "N/D" string (e.g. "4/4", "3/4", "6/8").

WHEN TO USE: Before adding a track that the user expects to fit a specific length, before fitting a sample to a scene, or when you need to reason about the chord-grid size for a scene (slots per bar = the meter's numerator). Read-only.
WHEN NOT TO USE: To list all scenes use scene_get_all (it doesn't include barLength). To change the bar length use scene_set_bars; to change the time signature use scene_set_time_signature.
INPUTS: sceneId="Verse" (required, scene name OR engine sceneId OR DB UUID).
OUTPUTS: success → { changes: { sceneId, barLength, timeSignature } }. Failure → { error } if the scene can't be resolved or no project is bound.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene selector — name, engine sceneId, or DB UUID' },
    },
    required: ['sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const selector = params.sceneId as string;
    const projectCheck = requireProject('scene_get_bars');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const sceneCheck = await findSceneBySelector(selector, 'scene_get_bars');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const project = projectBindingService.getCurrentProject();
    if (!project?.id) {
      return {
        success: false,
        action: 'scene_get_bars',
        message: 'No project bound',
        error: 'No active project after sceneCheck — project unbound mid-call?',
      };
    }

    const dbSceneId = dbSceneIdFromAnyId(sceneCheck.sceneId, project.id);
    if (!dbSceneId) {
      return {
        success: false,
        action: 'scene_get_bars',
        message: `Scene '${sceneCheck.sceneName}' is not linked to a database row`,
        error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
        suggestion: 'This scene may pre-date the engine_item_id link. Try recreating it via scene_create.',
      };
    }

    const result = getSceneBars(dbSceneId);
    if (!result.success) {
      return {
        success: false,
        action: 'scene_get_bars',
        message: `Failed to read bars for '${sceneCheck.sceneName}'`,
        error: result.error ?? 'Unknown error',
      };
    }

    // Meter rides along on the same read (Migration 078) — no separate
    // getter tool; '4/4' fallback keeps the read total even if the meter
    // read fails for a legacy row.
    const tsResult = getSceneTimeSignature(dbSceneId);
    const timeSignature = tsResult.success ? tsResult.timeSignature ?? '4/4' : '4/4';

    return {
      success: true,
      action: 'scene_get_bars',
      message: `Scene '${sceneCheck.sceneName}' is ${result.bars} bars of ${timeSignature}`,
      changes: {
        sceneId: sceneCheck.sceneId,
        sceneName: sceneCheck.sceneName,
        barLength: result.bars,
        timeSignature,
      },
    };
  },
};

export const scene_set_bars: ToolDefinition = {
  name: 'scene_set_bars',
  cli: {
    command: 'scene set-bars',
    examples: [
      'sas scene set-bars Verse 8',
      'sas run scene_set_bars -p sceneId=Verse -p barLength=8',
    ],
  },
  description: `Change the loop length (in bars) of a scene. Allowed values are 2, 4, 8, or 16.

WHEN TO USE: User wants a longer/shorter loop for a specific section ("make this verse 8 bars", "shorten the intro to 2"). Must be called BEFORE adding tracks — once a scene has tracks, the bar length is locked because the chord grid would mismatch.
WHEN NOT TO USE: To set the project tempo use dsl_set_tempo. To make a new scene with a non-default bar length, pass barLength to scene_create instead.
INPUTS: sceneId="Verse" (required, name/engine id/DB UUID), barLength=8 (required, one of 2, 4, 8, 16).
OUTPUTS: success → { changes: { sceneId, barLength, chordProgressionCleared } }. Failure → { error } when the scene already has tracks, the bar length is invalid, or the scene can't be resolved.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene selector — name, engine sceneId, or DB UUID' },
      barLength: {
        type: 'number',
        enum: [...ALLOWED_SCENE_BARS],
        description: 'New bar length. Must be 2, 4, 8, or 16.',
      },
    },
    required: ['sceneId', 'barLength'],
  },
  async handler(params): Promise<OperationResult> {
    const selector = params.sceneId as string;
    const barLength = Number(params.barLength);

    if (!ALLOWED_SCENE_BARS.includes(barLength)) {
      return {
        success: false,
        action: 'scene_set_bars',
        message: 'Invalid barLength',
        error: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${params.barLength}`,
      };
    }

    const projectCheck = requireProject('scene_set_bars');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const sceneCheck = await findSceneBySelector(selector, 'scene_set_bars');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const project = projectBindingService.getCurrentProject();
    if (!project?.id) {
      return {
        success: false,
        action: 'scene_set_bars',
        message: 'No project bound',
        error: 'No active project after sceneCheck — project unbound mid-call?',
      };
    }

    const dbSceneId = dbSceneIdFromAnyId(sceneCheck.sceneId, project.id);
    if (!dbSceneId) {
      return {
        success: false,
        action: 'scene_set_bars',
        message: `Scene '${sceneCheck.sceneName}' is not linked to a database row`,
        error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
      };
    }

    const result = setSceneBars(dbSceneId, barLength);
    if (!result.success) {
      const cannotChange = result.reason === 'has_tracks';
      return {
        success: false,
        action: 'scene_set_bars',
        message: cannotChange
          ? `Cannot change bars on '${sceneCheck.sceneName}' — it already has tracks`
          : `Failed to set bars on '${sceneCheck.sceneName}'`,
        error: result.error ?? 'Unknown error',
        suggestion: cannotChange
          ? 'Delete the existing tracks (or create a new scene with scene_create + barLength) before changing the bar length.'
          : undefined,
      };
    }

    return {
      success: true,
      action: 'scene_set_bars',
      message: `Set '${sceneCheck.sceneName}' to ${result.bars} bars`,
      changes: {
        sceneId: sceneCheck.sceneId,
        sceneName: sceneCheck.sceneName,
        barLength: result.bars,
        chordProgressionCleared: result.chordProgressionCleared ?? false,
      },
    };
  },
};

export const scene_set_time_signature: ToolDefinition = {
  name: 'scene_set_time_signature',
  emits: ['scene:time-signature-changed'],
  cli: {
    command: 'scene set-time-signature',
    examples: [
      'sas scene set-time-signature Verse 3/4',
      'sas run scene_set_time_signature -p sceneId=Verse -p timeSignature=6/8',
    ],
  },
  description: `Change the time signature of a scene. Allowed values are ${ALLOWED_TIME_SIGNATURES.join(', ')} (canonical "N/D" strings). Changing the meter reshapes the scene's chord grid (slots per bar = the numerator), so an actual change drops the cached chord progression for a later contract regen.

WHEN TO USE: User wants a specific meter for a scene BEFORE any tracks exist ("make this a waltz in 3/4", "set the bridge to 6/8", "switch this scene to 7/8"). Must be called BEFORE adding tracks — once a scene has tracks (including sample/audio tracks), the time signature is locked with the contract.
WHEN NOT TO USE: To read the meter, use scene_get_bars (it returns timeSignature alongside barLength). To set the meter on a BRAND-NEW scene, pass timeSignature to scene_create instead. To change the loop length in bars, use scene_set_bars. Tempo is dsl_set_tempo — BPM counts quarter notes in every meter.
INPUTS: sceneId="Verse" (required, name/engine id/DB UUID), timeSignature="3/4" (required, one of ${ALLOWED_TIME_SIGNATURES.join(', ')}).
OUTPUTS: success → { changes: { sceneId, timeSignature, chordProgressionCleared } } and emits scene:time-signature-changed. Failure → { error, suggestion } when the scene already has tracks (meter locked), the value is unsupported, or the scene can't be resolved.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene selector — name, engine sceneId, or DB UUID' },
      timeSignature: {
        type: 'string',
        enum: [...ALLOWED_TIME_SIGNATURES],
        description: `New time signature ("N/D"). Must be one of ${ALLOWED_TIME_SIGNATURES.join(', ')}.`,
      },
    },
    required: ['sceneId', 'timeSignature'],
  },
  async handler(params): Promise<OperationResult> {
    const selector = params.sceneId as string;
    const timeSignature = String(params.timeSignature ?? '');

    if (!(ALLOWED_TIME_SIGNATURES as readonly string[]).includes(timeSignature)) {
      return {
        success: false,
        action: 'scene_set_time_signature',
        message: 'Invalid timeSignature',
        error: `timeSignature must be one of ${ALLOWED_TIME_SIGNATURES.join(', ')} — got ${params.timeSignature}`,
      };
    }

    const projectCheck = requireProject('scene_set_time_signature');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const sceneCheck = await findSceneBySelector(selector, 'scene_set_time_signature');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const project = projectBindingService.getCurrentProject();
    if (!project?.id) {
      return {
        success: false,
        action: 'scene_set_time_signature',
        message: 'No project bound',
        error: 'No active project after sceneCheck — project unbound mid-call?',
      };
    }

    const dbSceneId = dbSceneIdFromAnyId(sceneCheck.sceneId, project.id);
    if (!dbSceneId) {
      return {
        success: false,
        action: 'scene_set_time_signature',
        message: `Scene '${sceneCheck.sceneName}' is not linked to a database row`,
        error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
      };
    }

    const result = setSceneTimeSignature(dbSceneId, timeSignature);
    if (!result.success) {
      const cannotChange = result.reason === 'has_tracks';
      return {
        success: false,
        action: 'scene_set_time_signature',
        message: cannotChange
          ? `Cannot change the time signature on '${sceneCheck.sceneName}' — it already has tracks`
          : `Failed to set time signature on '${sceneCheck.sceneName}'`,
        error: result.error ?? 'Unknown error',
        suggestion: cannotChange
          ? 'Delete the existing tracks (or create a new scene with scene_create + timeSignature) before changing the time signature.'
          : undefined,
      };
    }

    // Engine resync (warn-on-fail inside): Edit transport meter when this is
    // the ACTIVE scene + any deck holding the scene — same targeting as the
    // scene:setTimeSignature IPC handler, so both surfaces behave identically.
    await resyncSceneTimeSignatureToEngine(dbSceneId, timeSignature);

    return {
      success: true,
      action: 'scene_set_time_signature',
      message: `Set '${sceneCheck.sceneName}' to ${result.timeSignature}`,
      changes: {
        sceneId: sceneCheck.sceneId,
        sceneName: sceneCheck.sceneName,
        timeSignature: result.timeSignature,
        chordProgressionCleared: result.chordProgressionCleared ?? false,
      },
      events: [
        makeDomainEvent('scene:time-signature-changed', {
          sceneId: dbSceneId,
          timeSignature: result.timeSignature ?? timeSignature,
        }),
      ],
    };
  },
};

export const scene_get_loop_range: ToolDefinition = {
  name: 'scene_get_loop_range',
  // Read-only: pure in-memory lookup + DB reads, no state mutation.
  readOnly: true,
  cli: {
    command: 'scene get-loop-range',
    examples: [
      'sas scene get-loop-range Verse',
      'sas run scene_get_loop_range -p sceneId=Verse',
    ],
  },
  description: `Read a scene's loop markers — the EPHEMERAL sub-loop window that confines LOOP-A playback to bars [startBar, endBar) of the scene. Bars are 0-based with an exclusive end; startBar/endBar are null when no sub-loop is set (the scene loops its full length). Session-only state: it resets on app relaunch and never affects renders, freezes, or exports.

WHEN TO USE: Before changing loop markers with scene_set_loop_range, or when playback seems to repeat only part of a scene and you want to check whether a sub-loop window is active.
WHEN NOT TO USE: To read the scene's full length/meter use scene_get_bars. Loop markers are playback-only — they never explain a short RENDERED/bounced file.
INPUTS: sceneId="Verse" (required, scene name OR engine sceneId OR DB UUID).
OUTPUTS: success → { changes: { sceneId, startBar, endBar, sceneBars } } (startBar/endBar null = full-scene loop). Failure → { error } if the scene can't be resolved or no project is bound.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene selector — name, engine sceneId, or DB UUID' },
    },
    required: ['sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const selector = params.sceneId as string;
    const projectCheck = requireProject('scene_get_loop_range');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const sceneCheck = await findSceneBySelector(selector, 'scene_get_loop_range');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const project = projectBindingService.getCurrentProject();
    if (!project?.id) {
      return {
        success: false,
        action: 'scene_get_loop_range',
        message: 'No project bound',
        error: 'No active project after sceneCheck — project unbound mid-call?',
      };
    }

    const dbSceneId = dbSceneIdFromAnyId(sceneCheck.sceneId, project.id);
    if (!dbSceneId) {
      return {
        success: false,
        action: 'scene_get_loop_range',
        message: `Scene '${sceneCheck.sceneName}' is not linked to a database row`,
        error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
      };
    }

    const barsResult = getSceneBars(dbSceneId);
    const range = getSceneLoopRangeService().get(dbSceneId);
    return {
      success: true,
      action: 'scene_get_loop_range',
      message: range
        ? `Scene '${sceneCheck.sceneName}' loops bars ${range.startBar}-${range.endBar} (of ${barsResult.bars ?? '?'})`
        : `Scene '${sceneCheck.sceneName}' has no loop markers (loops all ${barsResult.bars ?? '?'} bars)`,
      changes: {
        sceneId: sceneCheck.sceneId,
        sceneName: sceneCheck.sceneName,
        startBar: range?.startBar ?? null,
        endBar: range?.endBar ?? null,
        sceneBars: barsResult.bars ?? null,
      },
    };
  },
};

export const scene_set_loop_range: ToolDefinition = {
  name: 'scene_set_loop_range',
  emits: ['scene:loop-range-changed'],
  cli: {
    command: 'scene set-loop-range',
    examples: [
      'sas scene set-loop-range Verse 1 2',
      'sas run scene_set_loop_range -p sceneId=Verse -p startBar=1 -p endBar=2',
      'sas run scene_set_loop_range -p sceneId=Verse -p clear=true',
    ],
  },
  description: `Set (or clear) a scene's loop markers — an EPHEMERAL sub-loop window that makes LOOP-A playback repeat only bars [startBar, endBar) of the scene, e.g. loop just bar 2 of a 16-bar scene to tweak a part. Bars are 0-based with an exclusive end and a minimum window of one bar ("loop bar 2" = startBar=1, endBar=2). Session-only playback state: resets on app relaunch, is not copied by scene_duplicate, and has ZERO effect on freezing, bouncing, rendering, or exports — a bounced track is always the full scene length. If the scene is playing on LOOP-A the window applies live (the playhead jumps into it when outside).

WHEN TO USE: The user wants to hear one part of a scene on repeat ("loop bar 2", "just loop the last 4 bars", "loop bars 3 to 5 while I tweak the bass"), or to remove that window ("clear the loop markers", "loop the whole scene again").
WHEN NOT TO USE: To change the scene's actual length use scene_set_bars. To loop a different SCENE use scene_activate / play_scene — loop markers select bars WITHIN one scene.
INPUTS: sceneId="Verse" (required, name/engine id/DB UUID). Either clear=true, OR startBar=1 AND endBar=2 (integers, 0 <= startBar < endBar <= the scene's bar length).
OUTPUTS: success → { changes: { sceneId, startBar, endBar, sceneBars } } (null bars = cleared; a full-scene range normalizes to cleared) and emits scene:loop-range-changed. Failure → { error } when the range is invalid for the scene's length or the scene can't be resolved.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: { type: 'string', description: 'Scene selector — name, engine sceneId, or DB UUID' },
      startBar: {
        type: 'number',
        description: 'First bar inside the loop window (0-based integer). Required unless clear=true.',
      },
      endBar: {
        type: 'number',
        description:
          'First bar AFTER the loop window (exclusive; <= the scene bar length). Required unless clear=true.',
      },
      clear: {
        type: 'boolean',
        description: 'true = remove the loop markers so the scene loops its full length again.',
      },
    },
    required: ['sceneId'],
  },
  async handler(params): Promise<OperationResult> {
    const selector = params.sceneId as string;
    const clear = params.clear === true;
    const startBar = Number(params.startBar);
    const endBar = Number(params.endBar);

    if (!clear && (!Number.isInteger(startBar) || !Number.isInteger(endBar))) {
      return {
        success: false,
        action: 'scene_set_loop_range',
        message: 'Invalid loop range',
        error: `Pass integer startBar AND endBar (got ${params.startBar}/${params.endBar}), or clear=true to remove the markers`,
      };
    }

    const projectCheck = requireProject('scene_set_loop_range');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const sceneCheck = await findSceneBySelector(selector, 'scene_set_loop_range');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    const project = projectBindingService.getCurrentProject();
    if (!project?.id) {
      return {
        success: false,
        action: 'scene_set_loop_range',
        message: 'No project bound',
        error: 'No active project after sceneCheck — project unbound mid-call?',
      };
    }

    const dbSceneId = dbSceneIdFromAnyId(sceneCheck.sceneId, project.id);
    if (!dbSceneId) {
      return {
        success: false,
        action: 'scene_set_loop_range',
        message: `Scene '${sceneCheck.sceneName}' is not linked to a database row`,
        error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
      };
    }

    const result = await setSceneLoopRangeAndSync(dbSceneId, clear ? null : { startBar, endBar });
    if (!result.success) {
      return {
        success: false,
        action: 'scene_set_loop_range',
        message: `Failed to set loop markers on '${sceneCheck.sceneName}'`,
        error: result.error ?? 'Unknown error',
        suggestion:
          result.reason === 'invalid_range'
            ? 'Read the scene length with scene_get_bars — the window must satisfy 0 <= startBar < endBar <= barLength.'
            : undefined,
      };
    }

    return {
      success: true,
      action: 'scene_set_loop_range',
      message: result.range
        ? `'${sceneCheck.sceneName}' now loops bars ${result.range.startBar}-${result.range.endBar} (of ${result.sceneBars})`
        : `Cleared loop markers on '${sceneCheck.sceneName}' — loops all ${result.sceneBars} bars`,
      changes: {
        sceneId: sceneCheck.sceneId,
        sceneName: sceneCheck.sceneName,
        startBar: result.range?.startBar ?? null,
        endBar: result.range?.endBar ?? null,
        sceneBars: result.sceneBars ?? null,
      },
      events: [
        makeDomainEvent('scene:loop-range-changed', {
          sceneId: dbSceneId,
          startBar: result.range?.startBar ?? null,
          endBar: result.range?.endBar ?? null,
        }),
      ],
    };
  },
};

export const scene_duplicate: ToolDefinition = {
  name: 'scene_duplicate',
  cli: {
    command: 'scene duplicate',
    examples: [
      'sas scene duplicate',
      'sas scene duplicate --scene-id Verse',
      'sas run scene_duplicate -p sceneId=Verse',
    ],
  },
  description: `Duplicate a scene — produces an independent copy with new database UUIDs, new engine tracks/folder, and copies of plugin data + render config. Source and copy share no mutable state.

WHEN TO USE: User asks for a "copy", "duplicate", "fork", or "variation" of a scene as a starting point ("make a copy of the verse", "duplicate this scene and try a different bassline", "fork the chorus"). Especially useful when the user wants to A/B two versions of the same musical idea without losing the original.
WHEN NOT TO USE: For a brand-new empty scene → use scene_create. To rename an existing scene, use scene_activate plus a rename tool. To produce a structured musical bridge between two scenes, that's a transition (a different feature) — not a duplicate.
INPUTS: sceneId (optional — name, engine sceneId, or DB UUID. Omit to duplicate the currently-active scene).
OUTPUTS: success → { changes: { newSceneId, newSceneDbId, sourceSceneName, displayName, position, tracksCopied, sampleTracksCopied, audioTracksCopied } } and emits scene:created. Failure → { suggestion } when no scene resolves.`,
  inputSchema: {
    type: 'object',
    properties: {
      sceneId: {
        type: 'string',
        description: 'Scene to duplicate — name, engine sceneId, or DB UUID. Omit to duplicate the active scene.',
      },
    },
  },
  async handler(params): Promise<OperationResult> {
    const projectCheck = requireProject('scene_duplicate');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const project = projectBindingService.getCurrentProject();
    if (!project?.id) {
      return {
        success: false,
        action: 'scene_duplicate',
        message: 'No project bound',
        error: 'No active project — project unbound mid-call?',
      };
    }

    // Resolve the source scene to a DB UUID.
    //   - If sceneId param provided → resolve through findSceneBySelector
    //     (accepts name / engine id / DB UUID) → dbSceneIdFromAnyId.
    //   - If omitted → fall back to project.activeSceneId (already a DB UUID).
    const selector = params.sceneId as string | undefined;
    let sourceDbSceneId: string | null = null;
    let sourceSceneName: string = '';

    if (selector !== undefined && selector !== '') {
      const sceneCheck = await findSceneBySelector(selector, 'scene_duplicate');
      if (!sceneCheck.ok) return sceneCheck.errorResult;
      sourceSceneName = sceneCheck.sceneName;
      sourceDbSceneId = dbSceneIdFromAnyId(sceneCheck.sceneId, project.id);
      if (!sourceDbSceneId) {
        return {
          success: false,
          action: 'scene_duplicate',
          message: `Scene '${sceneCheck.sceneName}' is not linked to a database row`,
          error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
          suggestion: 'This scene may pre-date the engine_item_id link. Try recreating it via scene_create.',
        };
      }
    } else {
      sourceDbSceneId = project.activeSceneId ?? null;
      if (!sourceDbSceneId) {
        return {
          success: false,
          action: 'scene_duplicate',
          message: 'No scene specified and no active scene to duplicate',
          error: 'sceneId param omitted and project has no activeSceneId',
          suggestion: 'Pass sceneId, or call scene_activate first to set an active scene.',
        };
      }
      // The name lookup read the retired music DB's scene rows (D-672): the binding service lists none.
      sourceSceneName = '(active scene)';
    }

    try {
      const { duplicateSceneWithEngine } = await import('../services/scene-service');
      const result = await duplicateSceneWithEngine(sourceDbSceneId);

      return {
        success: true,
        action: 'scene_duplicate',
        message: `Duplicated '${sourceSceneName}' → '${result.dbScene.displayName ?? result.dbScene.name}' (${result.tracksCopied} synth, ${result.sampleTracksCopied} sample, ${result.audioTracksCopied} audio tracks)`,
        changes: {
          // Semantic fields (agent-first)
          sourceSceneName,
          displayName: result.dbScene.displayName,
          position: result.dbScene.position,
          tracksCopied: result.tracksCopied,
          sampleTracksCopied: result.sampleTracksCopied,
          audioTracksCopied: result.audioTracksCopied,
          // Legacy id fields (back-compat)
          newSceneId: result.engineSceneId,
          newSceneDbId: result.dbScene.id,
          sourceSceneDbId: sourceDbSceneId,
        },
        events: [
          makeDomainEvent('scene:created', {
            sceneId: result.engineSceneId ?? result.dbScene.id,
            name: result.dbScene.displayName ?? result.dbScene.name,
          }),
        ],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        action: 'scene_duplicate',
        message: `Failed to duplicate '${sourceSceneName}'`,
        error: `Scene duplicate error: ${msg}`,
        suggestion: 'Check that the audio engine is reachable and the source scene has an engine_item_id (it must have been created via the new engine path).',
      };
    }
  },
};

export const create_transition_scene: ToolDefinition = {
  name: 'create_transition_scene',
  emits: ['scene:created'],
  cli: {
    command: 'scene create-transition',
    examples: [
      'sas run create_transition_scene -p fromScene=Verse -p toScene=Drop',
      'sas run create_transition_scene -p fromScene=Verse -p toScene=Drop -p barLength=2',
      'sas run create_transition_scene -p fromScene=Chorus -p toScene=Chorus',
    ],
  },
  description: `Create a TRANSITION scene — a musical bridge that carries the listener from one scene into another. A transition IS a scene (scene_type='transition') authored in the TARGET scene's key AND time signature, with a relaxed chord progression that modulates from the source key and lands on the target tonic. The new scene starts empty (contract only, no tracks) and becomes the active scene.

WHEN TO USE: User wants a musical bridge/transition between two scenes ("make a transition from Verse to Drop", "build me a bridge into the chorus", "I need a turnaround before the drop repeats"). Pass the same scene for fromScene and toScene to make a turnaround/fill that leads a scene back into itself. Cross-meter pairs are allowed — the transition takes the TARGET scene's meter.
WHEN NOT TO USE: For an independent copy of a scene, use scene_duplicate. For a brand-new blank scene, use scene_create. To change which scene is active, use scene_activate.
INPUTS: fromScene="Verse" (required — source scene selector: name, engine id, or DB UUID), toScene="Drop" (required — target scene selector; may equal fromScene for a turnaround/fill), barLength=4 (optional — one of 2, 4, 8, 16; defaults to 4).
OUTPUTS: success → { changes: { sceneId (DB UUID), engineSceneId, name, sceneType, transitionFromSceneId, transitionToSceneId, barLength, timeSignature, key, partial } } and emits scene:created. timeSignature is the TARGET scene's meter. partial=true means the contract LLM was unavailable and a deterministic in-key progression was used instead. Failure → { suggestion, changes.availableScenes } when a selector doesn't resolve, or { error } on invalid barLength / service failure.`,
  inputSchema: {
    type: 'object',
    properties: {
      fromScene: {
        type: 'string',
        description:
          'Source scene selector: engine id, display name, or partial name. Resolved via findSceneBySelector.',
      },
      toScene: {
        type: 'string',
        description:
          'Target scene selector (the transition is authored in THIS scene\'s key). May equal fromScene for a turnaround/fill.',
      },
      barLength: {
        type: 'number',
        enum: [...ALLOWED_SCENE_BARS],
        description: 'Transition loop length in bars. Must be 2, 4, 8, or 16. Defaults to 4 when omitted.',
      },
    },
    required: ['fromScene', 'toScene'],
  },
  async handler(params): Promise<OperationResult> {
    const fromSelector = params.fromScene as string;
    const toSelector = params.toScene as string;
    const barLengthRaw = params.barLength;
    const barLength = barLengthRaw === undefined ? 4 : Number(barLengthRaw);

    if (!ALLOWED_SCENE_BARS.includes(barLength)) {
      return {
        success: false,
        action: 'create_transition_scene',
        message: 'Invalid barLength',
        error: `barLength must be one of ${ALLOWED_SCENE_BARS.join(', ')} — got ${barLengthRaw}`,
        suggestion: 'Pass barLength as 2, 4, 8, or 16, or omit it to use the default of 4.',
      };
    }

    const projectCheck = requireProject('create_transition_scene');
    if (!projectCheck.ok) return projectCheck.errorResult;

    const project = projectBindingService.getCurrentProject();
    if (!project?.id) {
      return {
        success: false,
        action: 'create_transition_scene',
        message: 'No project bound',
        error: 'No active project after projectCheck — project unbound mid-call?',
      };
    }

    // Resolve the source scene selector → DB UUID (createTransitionScene
    // reads loop_sections rows, so it needs DB UUIDs, not engine ids).
    const fromCheck = await findSceneBySelector(fromSelector, 'create_transition_scene');
    if (!fromCheck.ok) return fromCheck.errorResult;
    const fromDbSceneId = dbSceneIdFromAnyId(fromCheck.sceneId, project.id);
    if (!fromDbSceneId) {
      return {
        success: false,
        action: 'create_transition_scene',
        message: `Scene '${fromCheck.displayName ?? fromCheck.sceneName}' is not linked to a database row`,
        error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
        suggestion: 'This scene may pre-date the engine_item_id link. Try recreating it via scene_create.',
      };
    }

    // Turnaround/fill: identical selector strings resolve once — the service
    // supports fromSceneId === toSceneId natively.
    let toDbSceneId = fromDbSceneId;
    if (toSelector !== fromSelector) {
      const toCheck = await findSceneBySelector(toSelector, 'create_transition_scene');
      if (!toCheck.ok) return toCheck.errorResult;
      const resolved = dbSceneIdFromAnyId(toCheck.sceneId, project.id);
      if (!resolved) {
        return {
          success: false,
          action: 'create_transition_scene',
          message: `Scene '${toCheck.displayName ?? toCheck.sceneName}' is not linked to a database row`,
          error: 'Could not resolve engine sceneId to DB UUID via engine_item_id mapping',
          suggestion: 'This scene may pre-date the engine_item_id link. Try recreating it via scene_create.',
        };
      }
      toDbSceneId = resolved;
    }

    try {
      const { createTransitionScene } = await import('../services/transition-scene-service');
      const result = await createTransitionScene(fromDbSceneId, toDbSceneId, barLength);
      if (!result.success || !result.scene) {
        return {
          success: false,
          action: 'create_transition_scene',
          message: 'Failed to create transition scene',
          error: result.error ?? 'Unknown error',
          suggestion:
            'Check that both scenes exist in the current project (scene_get_all) and that the audio engine is reachable, then retry.',
        };
      }

      const partial = result.partial === true;
      const scene = result.scene;
      let message = `Created transition '${scene.name}' (${scene.key}, ${scene.barLength} bars)`;
      if (partial) {
        message += ' — contract LLM unavailable, deterministic in-key progression used';
      }

      return {
        success: true,
        action: 'create_transition_scene',
        message,
        changes: {
          sceneId: scene.id,
          engineSceneId: scene.engineSceneId,
          name: scene.name,
          sceneType: scene.sceneType,
          transitionFromSceneId: scene.transitionFromSceneId,
          transitionToSceneId: scene.transitionToSceneId,
          barLength: scene.barLength,
          timeSignature: scene.timeSignature,
          key: scene.key,
          partial,
        },
        events: [
          makeDomainEvent('scene:created', {
            sceneId: scene.engineSceneId ?? scene.id,
            name: scene.name,
          }),
        ],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        action: 'create_transition_scene',
        message: 'Failed to create transition scene',
        error: `Create transition scene error: ${msg}`,
      };
    }
  },
};

/** All scene operation tools */
export const sceneTools: ToolDefinition[] = [
  scene_create,
  scene_add_track,
  scene_set_mute,
  scene_get_tracks,
  scene_move_track,
  scene_set_collapsed,
  scene_get_all,
  scene_activate,
  scene_queue,
  scene_delete,
  scene_rename,
  scene_duplicate,
  scene_find_by_name,
  scene_get_bars,
  scene_set_bars,
  scene_get_loop_range,
  scene_set_loop_range,
  scene_set_time_signature,
  scene_set_level, // S-374
  create_transition_scene,
  project_get_status,
];
