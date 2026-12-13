/**
 * play_scene — composite tool for starting scene playback.
 *
 * Section 5 of docs-ai-planning/ai-orchestration-design.md. Wraps transport
 * playback with all the prerequisite gates an agent would otherwise need
 * to navigate manually.
 *
 * v1 scope:
 *   - deck='preview' (default) — activates the scene + transport.play on
 *     the composition deck (loop-a).
 *   - deck='main' — Deck B (render + play on loop-b) is RETIRED (D-674):
 *     refused with DECK_B_RETIRED before anything runs.
 *
 * Prerequisites gated (Section 8 gate table):
 *   - project bound (projectBound)
 *   - active scene (activeSceneResolved — explicit or inferred)
 *   - scene has at least one track (sceneHasTracks)
 *   - all in-flight track loads settled (tracksLoaded)
 *   - engine CPU settled below the playback threshold (engineReady)
 *   - the legacy engine transport graph prepared (graphReady)
 *
 * Section 23.5 semantic envelope: response surfaces sceneName alongside id.
 */

import { WorkflowEngine, type WorkflowDefinition } from '../services/workflow-engine';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { getSharedEngine } from '../../audio-engine/engine-client';
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import { deckBRetiredResult } from '../tools/lib/deck-b-retired';
import { findSceneBySelector } from '../tools/lib/prerequisites';
import {
  allOf,
  projectBound,
  activeSceneResolved,
  sceneHasTracks,
  tracksLoaded,
  engineReady,
  graphReady,
} from './gates';

export interface PlaySceneInput {
  /** Scene name or engine id. Defaults to the active scene. */
  sceneName?: string;
  /** Which deck. 'preview' (default) = loop-a (composition); 'main' (Deck B) is retired (D-674) and refused. */
  deck?: 'preview' | 'main';
}

// -----------------------------------------------------------------------------
// Workflow definition
// -----------------------------------------------------------------------------

export const playSceneWorkflow: WorkflowDefinition = {
  id: 'play_scene',
  name: 'Play Scene',
  onError: 'abort',
  steps: [
    // 1. Gate: project bound + active scene exists (or explicit scene passed).
    //
    // Explicit-name resolution goes through `findSceneBySelector` (the
    // EntityResolver-backed prerequisite helper) so the agent gets:
    //   - fuzzy/word-boundary/substring matching on display_name AND on
    //     the engine name (which is the DB UUID by load convention);
    //   - a clarification envelope when multiple scenes are plausible
    //     candidates for the same selector;
    //   - an enriched `availableScenes` payload (genre, key, bars, etc.)
    //     on not_found so the agent can self-correct from a vague
    //     selector like "the disco scene" without us hardcoding a genre
    //     match into the resolver.
    //
    // No-name path (play the active scene) stays direct: `activeSceneId`
    // is the DB UUID we set, so `findSceneByAnySelector` is the cheap
    // path that doesn't require enumerating the engine scene list.
    {
      id: 'resolve_scene',
      gate: allOf(projectBound(), activeSceneResolved()),
      execute: async (ctx) => {
        const input = ctx.inputs as unknown as PlaySceneInput;
        const project = projectBindingService.getCurrentProject()!;

        if (input.sceneName) {
          const hit = await findSceneBySelector(input.sceneName, 'play_scene');
          if (!hit.ok) {
            // Carry the resolver's full failure envelope through. Workflow
            // failure path picks up `availableScenes` via stepOutputs and
            // re-shapes for the OperationResult.
            const err = hit.errorResult;
            const availableScenes = err.changes?.availableScenes as
              | ReadonlyArray<{ name: string }>
              | undefined;
            return {
              success: false,
              error: err.error ?? err.message ?? `Scene not found: '${input.sceneName}'`,
              data: {
                availableScenes: availableScenes ?? [],
                availableNames: availableScenes?.map((s) => s.name).join(', ') ?? '',
                clarification: err.clarification,
              },
              remediation: err.remediation,
            };
          }

          // engine.name (= dbSceneId by load convention) is the fallback
          // when the resolver hit didn't carry an explicit dbSceneId — e.g.
          // when listScenesInCurrentProject returned an empty enrichment
          // map (test mocks).
          const dbSceneId = hit.dbSceneId ?? hit.sceneName;
          return {
            success: true,
            data: {
              sceneId: hit.sceneId,
              sceneName: hit.displayName ?? hit.sceneName,
              dbSceneId,
            },
          };
        }

        // No explicit name — play the active scene. activeSceneId is a DB
        // UUID; resolve through the same path so the response carries the
        // user-facing display name and the engine sceneId.
        // The scene lookup read the retired music DB's rows (D-672): the binding service finds none, so the active
        // scene id stands for both.
        return {
          success: true,
          data: {
            sceneId: project.activeSceneId!,
            sceneName: project.activeSceneId!,
            dbSceneId: project.activeSceneId!,
          },
        };
      },
    },

    // 2. Gate: scene has at least one track
    {
      id: 'check_scene_has_tracks',
      gate: sceneHasTracks({ sceneIdFromStep: 'resolve_scene' }),
      execute: async (ctx) => {
        const sceneStep = ctx.stepOutputs.get('resolve_scene');
        const sceneId = sceneStep?.data?.sceneId as string;
        const engine = await getSharedEngine();
        const info = await engine.getSceneInfo(sceneId);
        const trackIds = info.ok ? info.data?.trackIds ?? [] : [];
        return { success: true, data: { trackCount: trackIds.length } };
      },
    },

    // 2.5 Generation readiness: every track must have MIDI before playback.
    // Without this, playback produces silence. Surfaces running async jobs
    // so the agent can wait_for_job rather than playing into the void.
    {
      id: 'check_tracks_have_midi',
      execute: async (ctx) => {
        const sceneStep = ctx.stepOutputs.get('resolve_scene');
        const sceneId = sceneStep?.data?.sceneId as string;
        const { checkSceneMidiReadiness } = await import('./midi-readiness-check');
        return checkSceneMidiReadiness({ sceneId, toolName: 'play_scene' });
      },
    },

    // 3. Gate: wait for any in-flight track loads to settle so playback
    // doesn't race track creation. No execute body — the gate + its
    // autoResolve do all the work.
    {
      id: 'tracks_loaded_gate',
      gate: tracksLoaded(),
      execute: async () => ({ success: true }),
    },

    // 4. Gate: audio engine CPU low enough for clean playback.
    {
      id: 'engine_ready_gate',
      gate: engineReady(),
      execute: async () => ({ success: true }),
    },

    // 5. Gate: the legacy engine transport graph prepared.
    {
      id: 'graph_ready_gate',
      gate: graphReady(),
      execute: async () => ({ success: true }),
    },

    // 6. Activate the target scene (mute others + switch DB active scene).
    //
    // setSceneMute takes engine sceneIds (numeric); switchActiveScene takes
    // a DB UUID. Pre-fix this passed `sceneName` (the engine's name field,
    // which happens to equal the DB UUID today by load-time convention) —
    // fragile and meaningless once the resolver returns user-facing display
    // names. Now we explicitly carry `dbSceneId` from resolve_scene.
    {
      id: 'activate_scene',
      execute: async (ctx) => {
        const sceneStep = ctx.stepOutputs.get('resolve_scene');
        const sceneId = sceneStep?.data?.sceneId as string;

        const engine = await getSharedEngine();
        const listResult = await engine.getSceneList();
        if (listResult.ok && listResult.data) {
          for (const scene of listResult.data) {
            await engine.setSceneMute(scene.id, scene.id !== sceneId);
          }
        }
        // The DB's active scene was the retired music DB's (D-672): the switch answered false and changed nothing.
        return {
          success: true,
          events: [makeDomainEvent('scene:activated', { sceneId })],
        };
      },
    },

    // 4. Play — the composer Play button's path (S-111): loop-a with the scene, so loop-b stops
    //    (one shared output), the rule engine mutes / unmutes, the S-106 bus-FX handoff runs.
    {
      id: 'transport_play',
      execute: async (ctx) => {
        const dbSceneId = ctx.stepOutputs.get('resolve_scene')?.data?.dbSceneId as string | undefined;
        const { runDeckPlay } = await import('../ipc-handlers/deck');
        const result = await runDeckPlay({ deckId: 'loop-a', ...(dbSceneId ? { contentId: dbSceneId, contentType: 'scene' as const } : {}) });
        if (!result.success) {
          // S-333: the refusal code rides along — the facade turns a busy engine into a retry-later remediation.
          return { success: false, error: result.error ?? 'loop-a play failed', data: { code: result.code } };
        }
        return { success: true };
      },
    },
  ],
};

// -----------------------------------------------------------------------------
// Facade
// -----------------------------------------------------------------------------

export async function runPlayScene(input: PlaySceneInput): Promise<OperationResult> {
  // D-674: deck='main' was Deck B (render + play on loop-b): retired, refused before anything runs.
  if (input.deck === 'main') return deckBRetiredResult('play_scene');
  // Stop-the-world rule: refuse while a render holds the global lock — this
  // workflow flips setSceneMute on EVERY scene and starts the transport,
  // both of which corrupt an in-flight lock-held render's world.
  // S-255 (D-104): a freeze operation blocks Play for its whole run — the typed, retryable refusal.
  // S-350: before the render lock, which a freeze holds while it renders each track.
  const { freezePlayGate } = await import('../tools/lib/freeze-play-gate');
  const freezeGate = freezePlayGate('play_scene');
  if (freezeGate) return freezeGate;
  const { requireTransitionNotRendering } = await import('../tools/lib/prerequisites');
  const renderGate = await requireTransitionNotRendering('play_scene');
  if (!renderGate.ok) return renderGate.errorResult;

  const engine = new WorkflowEngine();
  const raw = await engine.execute(playSceneWorkflow, input as unknown as Record<string, unknown>);

  if (raw.success) {
    const sceneStep = (raw.changes?.steps as Record<string, { data?: Record<string, unknown> }>)
      ?.resolve_scene;
    const summary = `Playing scene '${sceneStep?.data?.sceneName ?? 'active'}'`;
    const childEvents = raw.events ?? [];
    return {
      success: true,
      action: 'play_scene',
      message: summary,
      changes: {
        playing: true,
        sceneId: sceneStep?.data?.sceneId,
        sceneName: sceneStep?.data?.sceneName,
        deck: input.deck ?? 'preview',
      },
      events: [
        ...childEvents,
        makeDomainEvent('workflow:completed', {
          workflow: 'play_scene',
          success: true,
          childEventCount: childEvents.length,
          summary,
        }),
      ],
    };
  }

  const failedStep = raw.changes?.failedStep as string | undefined;
  const stepOutputs = (raw.changes?.steps as Record<string, { data?: Record<string, unknown>; error?: string }>) ?? {};
  const reason = stepOutputs[failedStep ?? '']?.error ?? raw.error ?? 'unknown failure';

  let suggestion: string | undefined;
  const availableNames = stepOutputs.resolve_scene?.data?.availableNames as string | undefined;

  if (reason.includes('No project bound')) {
    suggestion =
      'Call create_project (sas run create_project -p name="My Set") to make and bind a fresh project, then retry play_scene.';
  } else if (reason.includes('No active scene')) {
    suggestion = 'Call scene_create or scene_activate first, or pass sceneName explicitly.';
  } else if (reason.includes('Scene not found') && availableNames) {
    suggestion = `Check the scene name. Available scenes: ${availableNames}.`;
  } else if (reason.includes('Scene has no tracks')) {
    suggestion = 'Add tracks with dsl_track_create, add_instrument, or compose_scene before playing.';
  }

  // S-333: a Play refused because audio renders (or a plugin loads) is busy, not broken — say so, typed.
  const playCode = stepOutputs.transport_play?.data?.code;
  const { playRefusalRemediation } = await import('../tools/lib/play-takeover-remediation');
  const playRemediation = failedStep === 'transport_play' && typeof playCode === 'string' ? playRefusalRemediation(playCode) : undefined;

  return {
    success: false,
    action: 'play_scene',
    message: `play_scene failed at step '${failedStep ?? 'unknown'}'`,
    error: reason.startsWith('No project bound')
      ? 'No project bound'
      : reason.startsWith('No active scene')
      ? 'No active scene'
      : reason,
    suggestion: suggestion ?? (playRemediation ? playRemediation.fix : undefined),
    ...(playRemediation ? { remediation: playRemediation } : {}),
    changes: { failedStep, ...(raw.changes ?? {}) },
    events: [
      makeDomainEvent('workflow:completed', {
        workflow: 'play_scene',
        success: false,
        childEventCount: raw.events?.length ?? 0,
        summary: `Failed at step '${failedStep ?? 'unknown'}'`,
      }),
    ],
  };
}
