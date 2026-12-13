/**
 * Deck-load tools (Phase 4.5) — agent twins of the
 * `deck-assignment:load-*-to-deck` / `unload-deck` IPC handlers, sharing the
 * extracted `deck-load-service` flows (clone-to-deck for loop-a, cross-deck
 * mute rule).
 *
 * deck_load_* load content onto a deck NOW (the step before deck_play).
 *
 * D-674: Deck B (loop-b) is retired. A loop-b call is refused with
 * DECK_B_RETIRED before anything runs; the default deck is loop-a.
 */

import type {
  ToolDefinition,
  OperationResult,
} from '../../shared/types/tool-registry.types';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation } from '../services/next-steps-engine';
import {
  requireProjectAsync,
  requireTransitionNotRendering,
  findSceneBySelector,
} from './lib/prerequisites';
import { refuseDeckB } from './lib/deck-b-retired';
import type { DeckId } from '../../shared/types/deck.types';

/** D-674: loop-a is the only deck (loop-b is refused before anything runs). */
const LOOP_A: DeckId = 'loop-a';

export const deck_load_scene: ToolDefinition = {
  name: 'deck_load_scene',
  scope: 'project',
  deferLoading: true,
  emits: ['deck:scene-loaded'],
  cli: {
    command: 'deck load-scene',
    examples: ['sas deck load-scene "Chorus"', 'sas run deck_load_scene -p scene=Verse -p deck=loop-a'],
  },
  description: `Load a scene onto the scene deck (loop-a) NOW (clone-to-deck; the cross-deck mute rule is applied). Pairs with deck_play. Deck B (loop-b, the performance deck) is retired (D-674): a loop-b call is refused with DECK_B_RETIRED.

INPUTS: scene (selector, required), deck ('loop-a', default 'loop-a').
OUTPUTS: success → { changes: { deckId, sceneId, sceneName, result } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      scene: { type: 'string', description: 'Scene to load (name, id, or natural reference)' },
      deck: { type: 'string', enum: ['loop-a'], description: 'loop-a (Deck B is retired, D-674)' },
    },
    required: ['scene'],
  },
  async handler(params): Promise<OperationResult> {
    const retired = refuseDeckB('deck_load_scene', params.deck);
    if (retired) return retired;
    const projectCheck = await requireProjectAsync('deck_load_scene');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const lockCheck = await requireTransitionNotRendering('deck_load_scene');
    if (!lockCheck.ok) return lockCheck.errorResult;
    const sceneCheck = await findSceneBySelector(String(params.scene ?? ''), 'deck_load_scene');
    if (!sceneCheck.ok) return sceneCheck.errorResult;

    // S-346: the deck loader takes the DB scene id, exactly as the UI passes it. The selector's ENGINE id made the
    // loop-b record's clone id a real scene's id (deleted by the next unload) and missed the scene's bars, meter and
    // sample tracks, which are keyed by the DB id.
    let sceneId = sceneCheck.dbSceneId ?? null;
    if (!sceneId) {
      const { dbSceneIdFromAnyId } = await import('../services/scene-service');
      sceneId = dbSceneIdFromAnyId(sceneCheck.sceneId, projectCheck.project.id);
    }
    if (!sceneId) {
      return {
        success: false,
        action: 'deck_load_scene',
        message: `Scene '${sceneCheck.displayName ?? sceneCheck.sceneName}' is not a scene of this project`,
        error: 'Scene not found',
        remediation: mkRemediation('scene_not_found', {
          reason: `'${String(params.scene ?? '')}' resolved to an engine folder with no scene row in this project.`,
          fix: 'List the scenes and pick one by name.',
          cli: 'sas scene list',
          mcp: { tool: 'scene_get_all', args: {} },
        }),
      };
    }

    const deckId = LOOP_A;
    try {
      const { loadSceneToDeck } = await import('../services/deck-load-service');
      const result = await loadSceneToDeck(
        { deckId, sceneId },
        { emitEvents: false },
      );
      if (!result.success) {
        // Typed, permanent refusal: bussed scenes can't be flat-cloned to
        // loop-a (the clone would drop the panel bus and its summed FX).
        // Not an engine hiccup — steer the agent to direct playback instead.
        if (result.error === 'BUSSED_SCENE_CLONE_UNSUPPORTED') {
          return {
            success: false,
            action: 'deck_load_scene',
            message:
              `Scene '${sceneCheck.sceneName}' has a panel mix bus, which deck cloning cannot carry. ` +
              `Play the scene directly (scene_activate / transport_play).`,
            error: 'BUSSED_SCENE_CLONE_UNSUPPORTED',
            remediation: mkRemediation('unsupported_value', { retryable: false }),
          };
        }
        return {
          success: false,
          action: 'deck_load_scene',
          message: `Failed to load scene '${sceneCheck.sceneName}' to ${deckId}: ${result.error ?? 'unknown'}`,
          error: result.error ?? 'load_failed',
          remediation: mkRemediation('engine_unreachable', { retryable: true }),
        };
      }
      return {
        success: true,
        action: 'deck_load_scene',
        message: `Scene '${sceneCheck.sceneName}' loaded on ${deckId}`,
        changes: {
          deckId,
          sceneId,
          sceneName: sceneCheck.sceneName,
          result,
        },
        events: [
          makeDomainEvent('deck:scene-loaded', {
            deckId,
            sceneId,
            clonedSceneId:
              typeof result.clonedSceneId === 'string' ? result.clonedSceneId : undefined,
          }),
        ],
        nextSteps: [
          {
            description: `Play ${deckId}`,
            cli: `sas run deck_play -p deckId=${deckId}`,
            mcp: { tool: 'deck_play', args: { deckId } },
            priority: 'primary',
          },
        ],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'deck_load_scene',
        message: `Failed to load scene: ${msg}`,
        error: msg,
        remediation: mkRemediation('engine_unreachable', { retryable: true }),
      };
    }
  },
};

export const deck_unload: ToolDefinition = {
  name: 'deck_unload',
  scope: 'project',
  deferLoading: true,
  emits: ['deck:queue-changed'],
  cli: {
    command: 'deck unload',
    examples: ['sas run deck_unload -p deck=loop-a'],
  },
  description: `Unload a deck: deletes the cloned engine content (when present) and clears the deck's assignments. Mirrors the deck-assignment:unload-deck flow.

INPUTS: deck ('loop-a', default 'loop-a'; Deck B is retired, D-674: loop-b is refused with DECK_B_RETIRED).
OUTPUTS: success → { changes: { deckId, count } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      deck: { type: 'string', enum: ['loop-a'], description: 'loop-a (Deck B is retired, D-674)' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const retired = refuseDeckB('deck_unload', params.deck);
    if (retired) return retired;
    const projectCheck = await requireProjectAsync('deck_unload');
    if (!projectCheck.ok) return projectCheck.errorResult;
    const deckId = LOOP_A;
    try {
      // The deck's assignments were the retired music DB's (D-672): thrown inside the try, so the caught envelope is
      // unchanged. deck_unload is core-routed on a core project.
      throw new LegacyDatabaseRetiredError(`deck_unload: ${deckId} (${projectCheck.project.id})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        action: 'deck_unload',
        message: `Failed to unload ${deckId}: ${msg}`,
        error: msg,
        remediation: mkRemediation('engine_unreachable', { retryable: true }),
      };
    }
  },
};

export const deckLoadTools: ToolDefinition[] = [
  deck_load_scene,
  deck_unload,
];
