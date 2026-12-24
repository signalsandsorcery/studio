/**
 * Deck operations — agent-facing CRUD/control for the two playback decks.
 *
 * Decks (per CLAUDE.md "Deck Playback Rules"):
 *   - LOOP-A: composition deck — plays the project's scenes live. One
 *     scene OR one transition at a time.
 *   - LOOP-B: the baked loop deck (SimpleLoopPlayer) is RETIRED (D-674): every
 *     tool here answers a loop-b call with DECK_B_RETIRED before anything runs
 *     (lib/deck-b-retired.ts).
 *
 * This module ships the *thin*, deck-explicit surface — play/stop/mute/
 * BPM/state. Heavy load operations (load_scene_to_deck, load_transition_to_deck)
 * remain in src/main/setup-handlers.ts because they involve cross-deck
 * mute coordination and clone+render orchestration that's not appropriate
 * to duplicate. Phase 2 ships the simple controls; Phase 2.1 (out of scope
 * for this initial pass) will refactor the heavy load ops behind tool
 * wrappers once the simple surface is exercised by Errantry.
 */

import { getSharedEngine } from '../../audio-engine/engine-client';
import type {
  OperationResult,
  ToolDefinition,
} from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { playRefusalRemediation } from './lib/play-takeover-remediation';
import {
  requireProjectAsync,
  requireTransitionNotRendering,
} from './lib/prerequisites';
import { freezePlayGate } from './lib/freeze-play-gate';
import { refuseDeckB } from './lib/deck-b-retired';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { syncDeckLoopBarsToScene } from '../ipc-handlers/loop-bars-sync';
import { ALLOWED_SCENE_BARS } from '../services/scene-service';
import { TEMPO_MAX_BPM, TEMPO_MIN_BPM } from '../../shared/constants/tempo-range';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// D-674: loop-b (Deck B) is retired; refuseDeckB answers it before validation.
const VALID_DECK_IDS = ['loop-a'] as const;
type DeckId = (typeof VALID_DECK_IDS)[number];

function validateDeckId(
  raw: unknown,
  action: string
): { ok: true; deckId: DeckId } | { ok: false; errorResult: OperationResult } {
  const candidate = String(raw ?? '');
  if (!VALID_DECK_IDS.includes(candidate as DeckId)) {
    const remediation = mkRemediation('validation_failed', {
      reason: `Invalid deckId='${candidate}'. Allowed: ${VALID_DECK_IDS.join(', ')}.`,
      fix: 'Pass deckId="loop-a".',
    });
    return {
      ok: false,
      errorResult: {
        success: false,
        action,
        message: 'Invalid deckId',
        error: 'Invalid deckId',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      },
    };
  }
  return { ok: true, deckId: candidate as DeckId };
}

// ---------------------------------------------------------------------------
// deck_play
// ---------------------------------------------------------------------------

export const deck_play: ToolDefinition = {
  name: 'deck_play',
  cli: {
    command: 'deck play',
    examples: [
      'sas deck_play --deck-id loop-a',
      'sas deck play --deck-id loop-a',
    ],
  },
  description: `Start playback on the scene deck (loop-a). Distinct from dsl_play (which targets the active scene's transport).

WHEN TO USE: User asks to play the deck ("play loop A", "start the deck").
WHEN NOT TO USE: To play the active scene through the default transport, use dsl_play. Deck B (loop-b, the performance deck) is retired: a loop-b call is refused with DECK_B_RETIRED.
INPUTS: deckId="loop-a" (required).
OUTPUTS: success → { changes: { deckId, playing: true }, events: [deck:playing] }. Failure → DECK_B_RETIRED for loop-b, mkRemediation('validation_failed') for bad deckId, transition_render_in_progress when the lock is held.
PREREQUISITES: project_bound, transition_not_rendering.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      deckId: {
        type: 'string',
        description: 'Deck identifier (loop-a; Deck B is retired)',
        enum: [...VALID_DECK_IDS],
      },
    },
    required: ['deckId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'deck_play';
    const retired = refuseDeckB(action, params.deckId);
    if (retired) return retired;
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-255 (D-104): a freeze operation blocks Play for its whole run — the typed, retryable refusal.
    // S-350: before the render lock, which a freeze holds while it renders each track.
    const freezeGate = freezePlayGate(action);
    if (freezeGate) return freezeGate;
    const renderGate = await requireTransitionNotRendering(action);
    if (!renderGate.ok) return renderGate.errorResult;
    const idCheck = validateDeckId(params.deckId, action);
    if (!idCheck.ok) return idCheck.errorResult;

    try {
      // S-111: the Play buttons' path — deck exclusivity + bus mutes (prepareForPlayback), the
      // S-106 bus-FX handoff, the readiness / loading gates — never engine.deckPlay directly.
      const { runDeckPlay } = await import('../ipc-handlers/deck');
      const result = await runDeckPlay({ deckId: idCheck.deckId });
      if (!result.success) {
        const remediation = playRefusalRemediation(result.code); // S-264c, S-333
        return {
          success: false,
          action,
          message: `Failed to play deck '${idCheck.deckId}'${result.error ? `: ${result.error}` : ''}`,
          error: result.code ?? result.error ?? 'Unknown engine error',
          ...(remediation ? { remediation } : {}),
        };
      }
      return {
        success: true,
        action,
        message: `Started playback on '${idCheck.deckId}'`,
        changes: { deckId: idCheck.deckId, playing: true },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to play deck',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// deck_stop
// ---------------------------------------------------------------------------

export const deck_stop: ToolDefinition = {
  name: 'deck_stop',
  cli: {
    command: 'deck stop',
    examples: [
      'sas deck_stop --deck-id loop-a',
      'sas deck stop --deck-id loop-a',
    ],
  },
  description: `Stop one deck exactly like the UI's Stop. Idempotent — works whether the deck is playing or already stopped.

STOPS: loop-a → its clock, its scene muted, the main transport when no deck still plays (a frozen plugin can load again), MIDI panic. NOT the arrangement (arrangement_stop). Deck B (loop-b) is retired: a loop-b call is refused with DECK_B_RETIRED.

WHEN TO USE: User asks to stop a specific deck. For "stop everything", use deck_stop_all instead.
WHEN NOT TO USE: To stop the project transport entirely, use dsl_stop.
INPUTS: deckId="loop-a" (required).
OUTPUTS: success → { changes: { deckId, playing: false }, events: [deck:stopped] }. Failure → { error } on engine communication issues.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      deckId: {
        type: 'string',
        description: 'Deck identifier (loop-a; Deck B is retired)',
        enum: [...VALID_DECK_IDS],
      },
    },
    required: ['deckId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'deck_stop';
    const retired = refuseDeckB(action, params.deckId);
    if (retired) return retired;
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const idCheck = validateDeckId(params.deckId, action);
    if (!idCheck.ok) return idCheck.errorResult;

    try {
      // S-192: the UI's own Stop (tool = button) — the deck, its scene muted, the transport when no
      // deck still plays, the rule engine idle, MIDI panic.
      const { stopDeck } = await import('../services/deck-stop-service');
      const result = await stopDeck(idCheck.deckId, 'agent');
      if (!result.success) {
        return {
          success: false,
          action,
          message: `Failed to stop deck '${idCheck.deckId}'`,
          error: result.error || 'Unknown engine error',
        };
      }
      return {
        success: true,
        action,
        // S-468 (R10): a refused MIDI panic is said, not swallowed.
        message: result.warning ? `Stopped '${idCheck.deckId}'. ${result.warning}` : `Stopped '${idCheck.deckId}'`,
        changes: { deckId: idCheck.deckId, playing: false },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to stop deck',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// deck_stop_all
// ---------------------------------------------------------------------------

export const deck_stop_all: ToolDefinition = {
  name: 'deck_stop_all',
  cli: {
    command: 'deck stop-all',
    examples: ['sas deck_stop_all', 'sas deck stop-all'],
  },
  description: `Stop the scene deck (loop-a) like the UI's Stop: its clock, its scene muted, the main transport, MIDI panic. Deck B (loop-b) is retired and is neither stopped nor reported. Idempotent and safe regardless of current state. Does NOT stop the arrangement — for total silence also call arrangement_stop.

WHEN TO USE: User asks to halt all playback ("stop everything", "kill it", "panic" — plus arrangement_stop if the arrangement plays). Also a good first step when something is producing unexpected sound and the user wants silence before investigating.
WHEN NOT TO USE: When you specifically want to stop one deck — use deck_stop with deckId.
INPUTS: none.
OUTPUTS: success → { changes: { stoppedDecks: ['loop-a'] } }.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const action = 'deck_stop_all';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    try {
      // D-674: Deck B is retired, so stop-all is loop-a's Stop (S-192: the UI's own Stop — the deck,
      // its scene muted, the transport when no deck still plays, the rule engine idle, MIDI panic).
      const { stopAllDecks } = await import('../services/deck-stop-service');
      const result = await stopAllDecks('agent');
      if (!result.success) {
        return { success: false, action, message: 'Failed to stop decks', error: result.error || 'Unknown engine error' };
      }
      const stoppedDecks = ['loop-a'];
      return {
        success: true,
        action,
        message: result.warning ? `Stopped: ${stoppedDecks.join(', ')}. ${result.warning}` : `Stopped: ${stoppedDecks.join(', ')}`,
        changes: { stoppedDecks },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to stop decks',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// deck_set_mute
// ---------------------------------------------------------------------------

export const deck_set_mute: ToolDefinition = {
  name: 'deck_set_mute',
  cli: {
    command: 'deck set-mute',
    examples: [
      'sas deck_set_mute --deck-id loop-a --muted',
      'sas deck_set_mute --deck-id loop-a --muted false',
    ],
  },
  description: `Mute or unmute a specific deck. Affects the audio routing layer — the deck keeps playing, but its output is silent.

WHEN TO USE: User asks to silence the deck ("mute loop A") without stopping playback. Useful for switching scenes without an audible click.
WHEN NOT TO USE: To stop a deck entirely, use deck_stop. To mute a single track within a scene, use dsl_track_mute. Deck B (loop-b) is retired: refused with DECK_B_RETIRED.
INPUTS: deckId="loop-a" (required); muted=true|false (required).
OUTPUTS: success → { changes: { deckId, muted } }. Failure → { error } on engine miss.
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      deckId: {
        type: 'string',
        description: 'Deck identifier (loop-a; Deck B is retired)',
        enum: [...VALID_DECK_IDS],
      },
      muted: {
        type: 'boolean',
        description: 'true to mute, false to unmute',
      },
    },
    required: ['deckId', 'muted'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'deck_set_mute';
    const retired = refuseDeckB(action, params.deckId);
    if (retired) return retired;
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const idCheck = validateDeckId(params.deckId, action);
    if (!idCheck.ok) return idCheck.errorResult;
    if (typeof params.muted !== 'boolean') {
      return {
        success: false,
        action,
        message: 'muted must be a boolean',
        error: 'Invalid muted',
      };
    }

    try {
      const engine = await getSharedEngine();
      type DeckUnmuteCapable = {
        deckUnmute?: (deckId: string) => Promise<{ ok: boolean; error?: string }>;
      };
      const deckUnmuteFn = (engine as unknown as DeckUnmuteCapable).deckUnmute;
      const result = params.muted
        ? await engine.deckMute(idCheck.deckId)
        : deckUnmuteFn
          ? await deckUnmuteFn.call(engine, idCheck.deckId)
          : { ok: false, error: 'deckUnmute not available on this engine build' };
      if (!result.ok) {
        return {
          success: false,
          action,
          message: `Failed to ${params.muted ? 'mute' : 'unmute'} '${idCheck.deckId}'`,
          error: result.error || 'Unknown engine error',
        };
      }
      return {
        success: true,
        action,
        message: `${params.muted ? 'Muted' : 'Unmuted'} '${idCheck.deckId}'`,
        changes: { deckId: idCheck.deckId, muted: params.muted },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set deck mute',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// deck_set_global_bpm
// ---------------------------------------------------------------------------

export const deck_set_global_bpm: ToolDefinition = {
  name: 'deck_set_global_bpm',
  cli: {
    command: 'deck set-global-bpm',
    examples: ['sas deck_set_global_bpm --bpm 128'],
  },
  description: `Set the global BPM the decks sync to. This is distinct from the project tempo (which dsl_set_tempo controls) — the deck-side BPM lives in the engine's global clock and affects loop sync on the deck.

WHEN TO USE: User asks to retempo the deck output ("sync everything to 120", "match the deck at 128"). Most users want dsl_set_tempo instead — use this only when explicitly asked about deck-level sync.
WHEN NOT TO USE: For the project tempo, use dsl_set_tempo. For per-scene tempo overrides (which don't exist; tempo is project-global), set the project tempo instead.
INPUTS: bpm=<number> (${TEMPO_MIN_BPM}–${TEMPO_MAX_BPM}, required).
OUTPUTS: success → { changes: { bpm } }.
PREREQUISITES: project_bound, transition_not_rendering.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      bpm: { type: 'number', description: `BPM (${TEMPO_MIN_BPM}–${TEMPO_MAX_BPM})` },
    },
    required: ['bpm'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'deck_set_global_bpm';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const renderGate = await requireTransitionNotRendering(action);
    if (!renderGate.ok) return renderGate.errorResult;

    const bpm = Number(params.bpm);
    if (!Number.isFinite(bpm) || bpm < 20 || bpm > 960) {
      const remediation = mkRemediation('validation_failed', {
        reason: `BPM must be between 20 and 960 (got ${params.bpm}).`,
        fix: 'Pick a BPM between 20 and 960. Typical music sits in 60–180 BPM.',
      });
      return {
        success: false,
        action,
        message: 'BPM out of range',
        error: 'Invalid BPM',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    try {
      const engine = await getSharedEngine();
      const result = await engine.deckSetGlobalBPM(bpm);
      if (!result.ok) {
        return {
          success: false,
          action,
          message: 'Failed to set global BPM',
          error: result.error || 'Unknown engine error',
        };
      }
      return {
        success: true,
        action,
        message: `Set deck global BPM to ${bpm}`,
        changes: { bpm },
        events: [makeDomainEvent('bpm:changed', { bpm })],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set deck global BPM',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

/** S-921 (D-726): loop-a's playing scene and its queued scene (a switch waits for the end of the playing scene's loop). */
interface SceneQueueFields {
  playingSceneId: string | null;
  queuedSceneId: string | null;
  playingSceneBars: number | null;
  queuedSceneBars: number | null;
}

async function sceneQueueFields(): Promise<SceneQueueFields> {
  const { getSceneQueueSnapshot } = await import('../services/scene-queue-state');
  const q = getSceneQueueSnapshot();
  return { playingSceneId: q.playingSceneId, queuedSceneId: q.queuedSceneId, playingSceneBars: q.playingSceneBars, queuedSceneBars: q.queuedSceneBars };
}

// ---------------------------------------------------------------------------
// deck_get_state
// ---------------------------------------------------------------------------

export const deck_get_state: ToolDefinition = {
  name: 'deck_get_state',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  deferLoading: true,
  cli: {
    command: 'deck state',
    examples: [
      'sas deck_get_state --deck-id loop-a',
      'sas deck state --deck-id loop-a',
    ],
  },
  description: `Read the live state of a specific deck (assigned scene/transition, playing flag, mute flag, loop bars).

WHEN TO USE: Before mutating a deck, when the agent needs to know what's loaded ("is loop A playing?"). Useful as the first step in a "swap the active scene" flow.
WHEN NOT TO USE: For project-wide state, use sas_inspect_project — it returns scenes/tracks/musical_context plus deck assignments. Deck B (loop-b) is retired: refused with DECK_B_RETIRED.
INPUTS: deckId="loop-a" (required).
OUTPUTS: success → { changes: { deckId, state, playingSceneId, queuedSceneId, playingSceneBars, queuedSceneBars } }. state.state holds what is heard at this moment: isPlaying, phase (0 to 1 of the loop), currentBar and currentBeat (from 1) and loopCount (how often the loop has come round), with bpm, meter, loopBars and isMuted. playingSceneId is the scene the audio plays; queuedSceneId the one it switches to at the end of the playing scene's loop (null when nothing is queued or the deck is stopped).
PREREQUISITES: project_bound.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {
      deckId: {
        type: 'string',
        description: 'Deck identifier (loop-a; Deck B is retired)',
        enum: [...VALID_DECK_IDS],
      },
    },
    required: ['deckId'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'deck_get_state';
    const retired = refuseDeckB(action, params.deckId);
    if (retired) return retired;
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const idCheck = validateDeckId(params.deckId, action);
    if (!idCheck.ok) return idCheck.errorResult;

    try {
      const engine = await getSharedEngine();
      type DeckStateCapable = {
        deckGetState?: (deckId: string) => Promise<{
          ok: boolean;
          data?: Record<string, unknown>;
          error?: string;
        }>;
      };
      const result = (engine as unknown as DeckStateCapable).deckGetState
        ? await (engine as unknown as DeckStateCapable).deckGetState!(idCheck.deckId)
        : { ok: false, error: 'deckGetState not available on this engine build' };
      if (!result.ok) {
        return {
          success: false,
          action,
          message: `Failed to read state of '${idCheck.deckId}'`,
          error: result.error || 'Unknown engine error',
        };
      }
      return {
        success: true,
        action,
        message: `Read state of '${idCheck.deckId}'`,
        changes: { deckId: idCheck.deckId, state: result.data ?? null, ...(await sceneQueueFields()) },
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to read deck state',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// sas_deck_snapshot
// ---------------------------------------------------------------------------

/**
 * Single-call snapshot of the deck.
 *
 * Why a separate tool (vs. `deck_get_state`):
 *   - Always-on surface: this lives without `deferLoading`, so an agent
 *     can poll it without a `tool_search` round-trip.
 *
 * D-674: Deck B (loop-b) is retired, so the snapshot reports loop-a only.
 * A failed read reports `state: null, error: <reason>` rather than a
 * blanket failure.
 */
export const sas_deck_snapshot: ToolDefinition = {
  name: 'sas_deck_snapshot',
  cli: {
    command: 'deck snapshot',
    examples: [
      'sas deck snapshot',
      'sas --json deck snapshot',
    ],
  },
  description: `Single-call snapshot of the scene deck (loop-a). Deck B (loop-b, the performance deck) is retired and is not reported.

WHEN TO USE: "what's playing right now?", "is the deck on?". Cheap (one engine RPC).
WHEN NOT TO USE: For project-wide state, use sas_inspect_project.
INPUTS: none.
OUTPUTS: { changes: { loopA: { state, error?, playingSceneId, queuedSceneId, playingSceneBars, queuedSceneBars } } }: the scene playing, and the one queued for the end of its loop (null when none). A failed read doesn't fail the call — it surfaces as null state + error so the agent can recover.`,
  scope: 'project',
  inputSchema: {
    type: 'object',
    properties: {},
    required: [],
  },
  async handler(): Promise<OperationResult> {
    const action = 'sas_deck_snapshot';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;

    type DeckSnapshotEntry = { state: Record<string, unknown> | null; error?: string } & SceneQueueFields;
    type DeckStateCapable = {
      deckGetState?: (deckId: string) => Promise<{
        ok: boolean;
        data?: Record<string, unknown>;
        error?: string;
      }>;
    };

    let engine: Awaited<ReturnType<typeof getSharedEngine>>;
    try {
      engine = await getSharedEngine();
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Audio engine unreachable',
        error: err instanceof Error ? err.message : String(err),
        suggestion: 'Run `sas engine status` to check the audio engine.',
      };
    }

    const loopAPromise: Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> =
      (engine as unknown as DeckStateCapable).deckGetState
        ? (engine as unknown as DeckStateCapable).deckGetState!('loop-a')
        : Promise.resolve({ ok: false, error: 'deckGetState not available on this engine build' });
    const loopAResult = await loopAPromise;

    const queue = await sceneQueueFields();
    const loopA: DeckSnapshotEntry = loopAResult.ok
      ? { state: (loopAResult.data as Record<string, unknown> | undefined) ?? null, ...queue }
      : { state: null, error: loopAResult.error || 'unknown engine error', ...queue };

    return {
      success: true,
      action,
      message: `Deck snapshot: loop-a=${loopA.error ? 'error' : 'ok'}`,
      changes: { loopA },
    };
  },
};

// ---------------------------------------------------------------------------
// deck_set_bpm (Phase 3)
// ---------------------------------------------------------------------------

/** deck_set_bpm sets the project tempo, so its range is the project's (shared/constants/tempo-range.ts owns it). */
const DECK_BPM_MIN = TEMPO_MIN_BPM;
const DECK_BPM_MAX = TEMPO_MAX_BPM;

export const deck_set_bpm: ToolDefinition = {
  name: 'deck_set_bpm',
  scope: 'project',
  deferLoading: true,
  emits: ['bpm:changed'],
  cli: {
    command: 'deck set-bpm',
    examples: [
      'sas deck_set_bpm --deck loop-a --bpm 128',
      'sas run deck_set_bpm -p deck=loop-a -p bpm=120',
    ],
  },
  description: `Set the BPM of the scene deck (loop-a). Distinct from deck_set_global_bpm (the deck clock, BPM-lock validated) and dsl_set_tempo (the project tempo). Deck B (loop-b) is retired: refused with DECK_B_RETIRED.

WHEN TO USE: User explicitly asks to retempo the deck ("run loop A at 132").
WHEN NOT TO USE: Most tempo asks mean the project tempo (dsl_set_tempo) or the deck-global clock (deck_set_global_bpm). Per-deck BPM is a niche control — when scenes/transitions exist the engine typically locks BPM to keep renders consistent, and this call is refused (deck_busy).
INPUTS: deck="loop-a" (required); bpm=<number> (${DECK_BPM_MIN}–${DECK_BPM_MAX}, required).
OUTPUTS: success → { changes: { deckId, bpm }, events: [bpm:changed] }. Out-of-range bpm → validation_failed. Engine refusal (BPM lock / deck busy) → deck_busy remediation with nextSteps → deck_set_global_bpm.
PREREQUISITES: project_bound.`,
  inputSchema: {
    type: 'object',
    properties: {
      deck: {
        type: 'string',
        description: 'Deck identifier (loop-a; Deck B is retired)',
        enum: [...VALID_DECK_IDS],
      },
      bpm: {
        type: 'number',
        description: `BPM (${DECK_BPM_MIN}–${DECK_BPM_MAX})`,
      },
    },
    required: ['deck', 'bpm'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'deck_set_bpm';
    const retired = refuseDeckB(action, params.deck);
    if (retired) return retired;
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const idCheck = validateDeckId(params.deck, action);
    if (!idCheck.ok) return idCheck.errorResult;

    const bpm = Number(params.bpm);
    if (!Number.isFinite(bpm) || bpm < DECK_BPM_MIN || bpm > DECK_BPM_MAX) {
      const remediation = mkRemediation('validation_failed', {
        reason: `BPM must be between ${DECK_BPM_MIN} and ${DECK_BPM_MAX} (got ${String(params.bpm)}).`,
        fix: `Pick a BPM between ${DECK_BPM_MIN} and ${DECK_BPM_MAX}.`,
      });
      return {
        success: false,
        action,
        message: 'BPM out of range',
        error: 'Invalid BPM',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    try {
      const engine = await getSharedEngine();
      const result = await engine.deckSetBPM(idCheck.deckId, bpm);
      if (!result.ok) {
        // Engine-side refusal — typically the BPM lock (scenes/transitions
        // exist and renders would drift) or the deck is mid-operation.
        const remediation = mkRemediation('deck_busy', {
          reason: `The engine refused the per-deck BPM change on '${idCheck.deckId}': ${result.error || 'BPM locked or deck busy'}.`,
          fix: 'Set the shared deck clock via deck_set_global_bpm instead (it validates the BPM lock and keeps both decks consistent).',
          cli: `sas run deck_set_global_bpm -p bpm=${bpm}`,
          mcp: { tool: 'deck_set_global_bpm', args: { bpm } },
        });
        return {
          success: false,
          action,
          message: `Failed to set BPM on '${idCheck.deckId}'`,
          error: result.error || 'BPM locked or deck busy',
          remediation,
          suggestion: remediationToSuggestion(remediation),
          nextSteps: [
            {
              description: 'Set the global deck BPM instead (both decks, BPM-lock aware)',
              cli: `sas run deck_set_global_bpm -p bpm=${bpm}`,
              mcp: { tool: 'deck_set_global_bpm', args: { bpm } },
              priority: 'primary',
            },
          ],
        };
      }
      return {
        success: true,
        action,
        message: `Set '${idCheck.deckId}' BPM to ${bpm}`,
        changes: { deckId: idCheck.deckId, bpm },
        events: [makeDomainEvent('bpm:changed', { bpm })],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set deck BPM',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

// ---------------------------------------------------------------------------
// deck_set_loop_bars (Phase 3)
// ---------------------------------------------------------------------------

export const deck_set_loop_bars: ToolDefinition = {
  name: 'deck_set_loop_bars',
  scope: 'project',
  deferLoading: true,
  emits: ['deck:loop-bars-changed'],
  cli: {
    command: 'deck set-loop-bars',
    examples: [
      'sas deck_set_loop_bars --deck loop-a --bars 8',
      'sas run deck_set_loop_bars -p deck=loop-a -p bars=16',
    ],
  },
  description: `Set a deck's loop length in bars (2, 4, 8, or 16 — the same domain as scene lengths). WARNING: resizing the loop of a deck that is currently PLAYING audibly jumps the playback position; prefer changing it while the deck is stopped.

Sets the deck's loop bars AND resizes the transport loop range via the shared loop-bars sync (what the UI's deck loop-length selector drives), so audio loops over the full new length.

WHEN TO USE: User asks to change how many bars a deck loops ("loop 8 bars on deck A").
WHEN NOT TO USE: To change a SCENE's bar length (persisted, affects chords/MIDI domain) use scene_set_bars — it also syncs the deck for you when that scene is live.
INPUTS: deck="loop-a" (required; Deck B is retired: loop-b is refused with DECK_B_RETIRED); bars=2|4|8|16 (required).
OUTPUTS: success → { changes: { deckId, bars, mode }, events: [deck:loop-bars-changed] }. Invalid bars → unsupported_value listing the allowed lengths.
PREREQUISITES: project_bound.`,
  inputSchema: {
    type: 'object',
    properties: {
      deck: {
        type: 'string',
        description: 'Deck identifier (loop-a; Deck B is retired)',
        enum: [...VALID_DECK_IDS],
      },
      bars: {
        type: 'number',
        description: 'Loop length in bars (2, 4, 8, or 16)',
        enum: [...ALLOWED_SCENE_BARS],
      },
    },
    required: ['deck', 'bars'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'deck_set_loop_bars';
    const retired = refuseDeckB(action, params.deck);
    if (retired) return retired;
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const idCheck = validateDeckId(params.deck, action);
    if (!idCheck.ok) return idCheck.errorResult;

    const bars = Number(params.bars);
    if (!ALLOWED_SCENE_BARS.includes(bars)) {
      const remediation = mkRemediation('unsupported_value', {
        reason: `bars must be one of ${ALLOWED_SCENE_BARS.join(', ')} (got ${String(params.bars)}).`,
        fix: `Pick a loop length of ${ALLOWED_SCENE_BARS.join(', ')} bars.`,
      });
      return {
        success: false,
        action,
        message: 'Unsupported loop length',
        error: 'Invalid bars',
        remediation,
        suggestion: remediationToSuggestion(remediation),
      };
    }

    try {
      const engine = await getSharedEngine();

      // The deck clock path (what the UI's deck loop-length selector drives): deck loop bars, then the transport
      // loop range resized via the shared loop-bars sync. (The retired engine's clip-launcher loop bars,
      // clipLauncher.setLoopBars, is not served by the engine core.)
      const result = await engine.deckSetLoopBars(idCheck.deckId, bars);
      if (!result.ok) {
        return {
          success: false,
          action,
          message: `Failed to set loop bars on '${idCheck.deckId}'`,
          error: result.error || 'Unknown engine error',
        };
      }
      // Same shared sync scene:setBars / deck:setActiveScene use: resizes
      // the transport loop range to the new bar count (best-effort).
      await syncDeckLoopBarsToScene(engine, idCheck.deckId, bars, {
        resizeTransport: true,
      });

      return {
        success: true,
        action,
        message: `Set '${idCheck.deckId}' loop length to ${bars} bars`,
        changes: {
          deckId: idCheck.deckId,
          bars,
          mode: 'deck-clock',
        },
        events: [
          makeDomainEvent('deck:loop-bars-changed', {
            deckId: idCheck.deckId,
            bars,
          }),
        ],
      };
    } catch (err) {
      return {
        success: false,
        action,
        message: 'Failed to set deck loop bars',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

export const deckTools: ToolDefinition[] = [
  deck_play,
  deck_stop,
  deck_stop_all,
  deck_set_mute,
  deck_set_global_bpm,
  deck_get_state,
  sas_deck_snapshot,
  deck_set_bpm,
  deck_set_loop_bars,
];
