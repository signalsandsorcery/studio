/**
 * Transport Controls
 *
 * Play, stop, tempo via the legacy engine.
 * Migrated from src/mcp-server/dsl/tools/transport-controls.ts
 * (rewrote callLua -> EngineClient)
 */

import { TEMPO_MAX_BPM, TEMPO_MIN_BPM, isTempoInRange } from '../../shared/constants/tempo-range';
import { getSharedEngine } from '../../audio-engine/engine-client';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import {
  requireActiveScene,
  requireProjectAsync,
  requireSceneHasTracks,
  requireTransitionNotRendering,
} from './lib/prerequisites';
import { freezePlayGate } from './lib/freeze-play-gate';
import { playRefusalRemediation } from './lib/play-takeover-remediation';

export const dsl_play: ToolDefinition = {
  name: 'dsl_play',
  cli: {
    command: 'transport play',
    examples: [
      'sas transport play',
      'sas run dsl_play',
    ],
  },
  description: `Start transport playback of the active scene. Validates that a scene is active AND has tracks before starting (no silent-playback on empty scenes).

WHEN TO USE: User asks to start playing without specifying a deck ("play it", "go", "start", "let's hear it", "listen"). Also use immediately after compose_scene when the user implicitly wants to hear what was just created.
WHEN NOT TO USE: For deck-specific playback ("play loop-a") — dsl_play does NOT take a deckId. Call tool_search("deck play") and use deck_play instead. Deck B (loop-b, the performance deck) is retired. For looping just the verse, use scene_activate first then dsl_play. To stop playback, use dsl_stop (for the transport) or deck_stop (for a specific deck — also via tool_search).
INPUTS: No parameters.
OUTPUTS: success → { message: "Started playback" }. Failure → { suggestion } when no active scene (call scene_create / scene_activate) or scene has no tracks (call dsl_track_create / compose_scene).`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    const sceneCheck = requireActiveScene('dsl_play');
    if (!sceneCheck.ok) return sceneCheck.errorResult;
    const tracksCheck = await requireSceneHasTracks(sceneCheck.sceneId, 'dsl_play');
    if (!tracksCheck.ok) return tracksCheck.errorResult;
    // S-255 (D-104): a freeze operation blocks Play for its whole run — the typed, retryable refusal.
    // S-350: checked BEFORE the render lock, which a freeze holds while it renders each track — so a
    // freeze always answers FREEZE_IN_PROGRESS, as the Play buttons' runDeckPlay does.
    const freezeGate = freezePlayGate('transport_play');
    if (freezeGate) return freezeGate;
    // Stop-the-world rule: NO playback may start while a render holds the
    // global lock (same gate as deck_play). Without this, the primary agent
    // "play it" tool started the transport mid-render — and the suppressed
    // transport→deck bridge meant nothing ever learned it happened.
    const renderGate = await requireTransitionNotRendering('dsl_play');
    if (!renderGate.ok) return renderGate.errorResult;

    try {
      // S-111: exactly what the composer's Play button does (deck:play loop-a with the active
      // scene): loop-b stops (one shared output), bus mutes, the S-106 bus-FX handoff, the gates.
      const { runDeckPlay } = await import('../ipc-handlers/deck');
      const result = await runDeckPlay({ deckId: 'loop-a', contentId: sceneCheck.sceneId, contentType: 'scene' });
      if (!result.success) {
        const remediation = playRefusalRemediation(result.code); // S-264c, S-333
        return {
          success: false,
          action: 'transport_play',
          message: `Failed to start playback${result.error ? `: ${result.error}` : ''}`,
          error: result.code ?? result.error ?? 'Unknown error',
          ...(remediation ? { remediation } : {}),
        };
      }
      return { success: true, action: 'transport_play', message: 'Started playback' };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'transport_play', message: 'Failed to start playback', error: msg };
    }
  },
};

export const dsl_stop: ToolDefinition = {
  name: 'dsl_stop',
  cli: {
    command: 'transport stop',
    examples: [
      'sas transport stop',
      'sas run dsl_stop',
    ],
  },
  description: `Stop the COMPOSITION's playback — what the transport bar's Stop does: loop-a (the project's scenes) stops, its scene goes quiet, the main transport stops (a frozen plugin can load again after this), MIDI panic. Idempotent.
STOPS ONLY the composition — NOT the arrangement (arrangement_stop) and NOT loop-b's baked loop (deck_stop deckId=loop-b, or deck_stop_all for both decks).

WHEN TO USE: User asks to stop generic playback without specifying a deck ("stop", "pause", "hold on", "wait", "halt", "cease"). Also use before switching scenes abruptly if the user wants silence during the switch.
WHEN NOT TO USE: For deck-specific stops ("stop loop-a", "stop loop-b", "stop the performance deck") — these target a particular deck. Call tool_search("deck stop") and use deck_stop / deck_stop_all instead. For pause-resume semantics, the engine doesn't distinguish — stop rewinds to 0. There's no "pause" primitive. For muting without stopping the transport, use dsl_track_mute.
INPUTS: No parameters.
OUTPUTS: success → { message: "Stopped playback" }. Failure → { error } on engine communication issues.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    try {
      // S-192: the transport bar's Stop (tool = button) — the rule engine, the scene mute and MIDI
      // panic follow, not just the engine transport; then the transport, as this tool promises.
      const { stopDeck } = await import('../services/deck-stop-service');
      await stopDeck('loop-a', 'agent');
      const engine = await getSharedEngine();
      const result = await engine.transportStop();
      if (!result.ok) {
        return { success: false, action: 'transport_stop', message: 'Failed to stop playback', error: result.error || 'Unknown error' };
      }
      return { success: true, action: 'transport_stop', message: 'Stopped playback' };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'transport_stop', message: 'Failed to stop playback', error: msg };
    }
  },
};

export const dsl_set_tempo: ToolDefinition = {
  name: 'dsl_set_tempo',
  cli: {
    command: 'transport set-tempo',
    examples: [
      'sas transport set-tempo --bpm 128',
      'sas run dsl_set_tempo -p bpm=128',
    ],
  },
  description: `Set the project BPM. Emits a bpm:changed domain event so any listening track-level processor re-syncs.

WHEN TO USE: User asks for a specific tempo ("set it to 90 BPM", "make it 128"). Also use for directional changes ("slower" → pick a lower number relative to the current, queried via dsl_get_tempo_info).
WHEN NOT TO USE: For setting multiple musical-context fields at once (BPM + key + chords + genre), use set_musical_context — it's a single round-trip.
INPUTS: bpm=90 (number ${TEMPO_MIN_BPM}–${TEMPO_MAX_BPM}, required).
OUTPUTS: success → { changes: { old_tempo, new_tempo } } and emits bpm:changed. Failure → { suggestion } for out-of-range BPM, pointing at typical ranges.`,
  inputSchema: {
    type: 'object',
    properties: {
      bpm: {
        type: 'number',
        description: `Tempo in beats per minute (${TEMPO_MIN_BPM} to ${TEMPO_MAX_BPM})`,
      },
    },
    required: ['bpm'],
  },
  async handler(params): Promise<OperationResult> {
    const bpm = params.bpm as number;
    try {
      if (typeof bpm !== 'number' || !isTempoInRange(bpm)) {
        return {
          success: false,
          action: 'transport_set_tempo',
          message: `BPM must be between ${TEMPO_MIN_BPM} and ${TEMPO_MAX_BPM} (${bpm === undefined ? 'none was given' : `got ${String(bpm)}`})`,
          error: 'BPM out of range',
          suggestion: `Choose a BPM between ${TEMPO_MIN_BPM} and ${TEMPO_MAX_BPM}. Typical music sits in 60–180 BPM.`,
        };
      }
      const projectGate = await requireProjectAsync('dsl_set_tempo');
      if (!projectGate.ok) return projectGate.errorResult;
      const engine = await getSharedEngine();
      const getResult = await engine.transportGetBPM();
      const oldTempo = getResult.ok ? (getResult.data ?? 120) : 120;
      const setResult = await engine.transportSetBPM(bpm);
      if (!setResult.ok) {
        return { success: false, action: 'transport_set_tempo', message: 'Failed to set tempo', error: setResult.error || 'Unknown error' };
      }
      // projects.tempo was the retired music DB's (D-672), whose write threw and was swallowed; dsl_set_tempo is
      // core-routed on a core project, where the document keeps the tempo.
      return {
        success: true,
        action: 'transport_set_tempo',
        message: `Set tempo to ${bpm} BPM`,
        changes: { old_tempo: oldTempo, new_tempo: bpm },
        events: [makeDomainEvent('bpm:changed', { bpm })],
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'transport_set_tempo', message: 'Failed to set tempo', error: msg };
    }
  },
};

export const dsl_get_tempo_info: ToolDefinition = {
  name: 'dsl_get_tempo_info',
  // Verified read-only (2026-08-14 handler audit): no local state mutation.
  readOnly: true,
  cli: {
    command: 'transport tempo',
    examples: [
      'sas transport tempo',
      'sas --json transport tempo',
    ],
  },
  deferLoading: true,
  description: `Read the current project BPM from the engine (live value, not DB cache).

WHEN TO USE: User asks about tempo ("what BPM is this?", "how fast?"). Also use before calling dsl_set_tempo for relative changes ("a little faster").
WHEN NOT TO USE: For the full musical context (key + chords + genre + BPM), use get_musical_context — it's a single call that returns everything.
INPUTS: No parameters.
OUTPUTS: success → { changes: { bpm } }. Failure → { error } on engine communication issues.`,
  inputSchema: { type: 'object', properties: {}, required: [] },
  async handler(): Promise<OperationResult> {
    try {
      const engine = await getSharedEngine();
      const result = await engine.transportGetBPM();
      if (!result.ok) {
        return { success: false, action: 'get_tempo_info', message: 'Failed to get tempo', error: result.error || 'Unknown error' };
      }
      return {
        success: true,
        action: 'get_tempo_info',
        message: `Current tempo: ${result.data} BPM`,
        changes: { bpm: result.data },
      };
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      return { success: false, action: 'get_tempo_info', message: 'Failed to get tempo', error: msg };
    }
  },
};

export const transportTools: ToolDefinition[] = [
  dsl_play,
  dsl_stop,
  dsl_set_tempo,
  dsl_get_tempo_info,
];
