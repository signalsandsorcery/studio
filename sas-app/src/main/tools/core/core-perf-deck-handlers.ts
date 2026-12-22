/**
 * S-642 (D-499, Steve: "Signals & Sorcery must be able to operate 100% headless for 100% of functionality"): the deck
 * tools on a project of the engine core: deck A's load, the global BPM, play_scene / dsl_play / dsl_stop / scene_queue.
 *
 * D-674: Deck B (the performance deck) is retired: its tools (the queue, the trim, render_to_performance) are gone, and
 * a loop-b call to the tools left here (deck_load_scene, deck_unload, play_scene deck="main") is refused with
 * DECK_B_RETIRED before anything runs (lib/deck-b-retired.ts).
 *
 * Tool = button, as on the legacy engine: a play runs `runDeckPlay` (the shared refusals: the freeze, the render lock, an
 * in-flight scene render), a stop runs `stopDeck`; both fork to the core's deck wire (services/core-deck-play.ts). The
 * replies are the legacy tools' (deck-load-tools.ts, deck-operations.ts, transport-controls.ts, workflows/play-scene.ts).
 * Nothing here reads or writes the music DB.
 *
 * deck_set_mute, deck_get_state and sas_deck_snapshot run their ONE handler body (lib/core-shared-route.ts): they send
 * only reads and session verbs the core serves in C++'s shapes (deck.mute / deck.unmute, deck.getState,
 * performanceDeck.getState).
 */

import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { findSceneBySelector, requireTransitionNotRendering } from '../lib/prerequisites';
import { freezePlayGate } from '../lib/freeze-play-gate';
import { playRefusalRemediation } from '../lib/play-takeover-remediation';
import { CORE_SHARED_HANDLER_TOOLS } from '../lib/core-shared-route';
import { deckBRetiredResult, refuseDeckB } from '../lib/deck-b-retired';
import { TEMPO_MAX_BPM, TEMPO_MIN_BPM, isTempoInRange, tempoRangeDetails, tempoRangeMessage } from '../../../shared/constants/tempo-range';

export type CorePerfDeckToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

const NOT_LOADED = 'The project document is not loaded yet.';

function notLoaded(action: string): OperationResult {
  return { success: false, action, message: NOT_LOADED, error: NOT_LOADED, suggestion: 'Retry in a moment; if it persists, reopen the project.' };
}

// ---------------------------------------------------------------------------------------------------------------
// deck_load_scene / deck_unload (deck-load-tools.ts)
// ---------------------------------------------------------------------------------------------------------------

const deckLoadScene: CorePerfDeckToolHandler = async (params) => {
  const action = 'deck_load_scene';
  const retired = refuseDeckB(action, params.deck);
  if (retired) return retired;
  if (!activeCoreDocument()) return notLoaded(action);
  const lockCheck = await requireTransitionNotRendering(action);
  if (!lockCheck.ok) return lockCheck.errorResult;
  const sceneCheck = await findSceneBySelector(String(params.scene ?? ''), action);
  if (!sceneCheck.ok) return sceneCheck.errorResult;
  const deckId = 'loop-a';
  const sceneId = sceneCheck.sceneId;
  const label = sceneCheck.displayName ?? sceneCheck.sceneName;
  const nextSteps = [{ description: `Play ${deckId}`, cli: `sas run deck_play -p deckId=${deckId}`, mcp: { tool: 'deck_play', args: { deckId } }, priority: 'primary' as const }];
  // On a core project deck A plays the project's scenes in place: its "load" selects the scene (no clone).
  const { coreDeckSetActiveScene } = await import('../../services/core-deck-play');
  const r = await coreDeckSetActiveScene({ deckId, contentId: sceneId });
  if (!r.success) {
    const remediation = mkRemediation('engine_unreachable', { retryable: true });
    return { success: false, action, message: `Failed to load scene '${label}' to ${deckId}: ${r.error ?? 'unknown'}`, error: r.code ?? r.error ?? 'load_failed', remediation };
  }
  return {
    success: true,
    action,
    message: `Scene '${label}' loaded on ${deckId} (it is deck A's active scene on projects made with the new engine)`,
    changes: { deckId, sceneId, sceneName: label, result: { success: true, selected: true } },
    events: [makeDomainEvent('deck:scene-loaded', { deckId, sceneId }), makeDomainEvent('scene:activated', { sceneId })],
    nextSteps,
  };
};

const deckUnload: CorePerfDeckToolHandler = async (params) => {
  const action = 'deck_unload';
  const retired = refuseDeckB(action, params.deck);
  if (retired) return retired;
  if (!activeCoreDocument()) return notLoaded(action);
  // Deck A holds no assignment on a core project (its load selects the scene in place): nothing to unload.
  const deckId = 'loop-a';
  const count = 0;
  return {
    success: true,
    action,
    message: `Unloaded ${count} assignment(s) from ${deckId}`,
    changes: { deckId, count },
    events: [makeDomainEvent('deck:queue-changed', { deckId, queued: null })],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// scene_queue
// ---------------------------------------------------------------------------------------------------------------

/** `scene_queue` is `scene_activate` today (scene-operations.ts); on a core project, the core scene_activate. */
const sceneQueue: CorePerfDeckToolHandler = async (params) => {
  const { CORE_DECK_TOOL_HANDLERS } = await import('./core-deck-handlers');
  const activate = CORE_DECK_TOOL_HANDLERS.scene_activate;
  if (!activate) return { success: false, action: 'scene_queue', message: 'scene_activate is not routed', error: 'unsupported_in_core_project' };
  return activate(params);
};

// ---------------------------------------------------------------------------------------------------------------
// The global BPM (deck-operations.ts)
// ---------------------------------------------------------------------------------------------------------------

/**
 * `deck_set_global_bpm` on a core project: one tempo (ADR 0003 D2; the decks follow it), so the deck BPM is the
 * project tempo, set through deck_set_bpm's core path (the BPM lock, then one project.setTempo).
 */
const deckSetGlobalBpm: CorePerfDeckToolHandler = async (params) => {
  const action = 'deck_set_global_bpm';
  if (!activeCoreDocument()) return notLoaded(action);
  const renderGate = await requireTransitionNotRendering(action);
  if (!renderGate.ok) return renderGate.errorResult;
  const bpm = Number(params.bpm);
  if (!isTempoInRange(bpm)) {
    const remediation = mkRemediation('validation_failed', {
      reason: tempoRangeMessage(params.bpm),
      fix: `Pick a BPM from ${TEMPO_MIN_BPM} to ${TEMPO_MAX_BPM}. Typical music sits in 60–180 BPM.`,
    });
    return { success: false, action, message: 'BPM out of range', error: 'Invalid BPM', errorDetails: tempoRangeDetails(params.bpm), remediation, suggestion: remediationToSuggestion(remediation) };
  }
  const { coreDeckSetBPM } = await import('../../services/core-deck-play');
  const r = await coreDeckSetBPM({ deckId: 'loop-a', bpm });
  if (!r.success) {
    const reason = r.error ?? `The tempo could not change to ${bpm} BPM`;
    return {
      success: false,
      action,
      message: 'Failed to set global BPM',
      error: r.bpmLocked ? 'bpm_locked' : (r.code ?? reason),
      remediation: mkRemediation(r.bpmLocked ? 'deck_busy' : 'validation_failed', {
        reason,
        fix: r.bpmLocked ? 'Tell the user the tempo is locked while the project has several scenes.' : 'Check the BPM, then retry.',
        retryable: false,
      }),
    };
  }
  return {
    success: true,
    action,
    message: r.unchanged ? `The decks already run at ${bpm} BPM (the project tempo)` : `Set deck global BPM to ${bpm} (the project tempo on projects made with the new engine)`,
    changes: { bpm, ...(r.unchanged ? { unchanged: true } : {}) },
    ...(r.unchanged ? {} : { events: [makeDomainEvent('bpm:changed', { bpm })] }),
  };
};

// ---------------------------------------------------------------------------------------------------------------
// The transport tools (transport-controls.ts, play_scene)
// ---------------------------------------------------------------------------------------------------------------

/** loop-a's active scene, else the first loop-a scene; its name and whether it has tracks. */
function activeLoopAScene(): { id: string; name: string; tracks: number } | null {
  const a = activeCoreDocument();
  if (!a) return null;
  const id = a.doc.session.decks['loop-a'].activeSceneId;
  const place = id ? findCoreScene(a.doc.project, id) : null;
  const scene = place?.scene ?? a.doc.project.decks.find((d) => d.id === 'loop-a')?.scenes[0] ?? null;
  return scene ? { id: scene.id, name: scene.name, tracks: scene.tracks.length } : null;
}

function noScene(action: string): OperationResult {
  const remediation = mkRemediation('no_active_scene', { fix: 'Create or select a scene first (scene_create, scene_activate).' });
  return { success: false, action, message: 'No active scene', error: 'No active scene', remediation, suggestion: remediationToSuggestion(remediation) };
}

function emptyScene(action: string, name: string): OperationResult {
  const remediation = mkRemediation('unsupported_value', { reason: `Scene '${name}' has no tracks.`, fix: 'Add tracks first (compose_scene, panel_create_track).', retryable: false });
  return { success: false, action, message: `Scene '${name}' has no tracks`, error: 'Scene has no tracks', remediation, suggestion: remediationToSuggestion(remediation) };
}

const dslPlay: CorePerfDeckToolHandler = async () => {
  const scene = activeLoopAScene();
  if (!scene) return activeCoreDocument() ? noScene('dsl_play') : notLoaded('dsl_play');
  if (scene.tracks === 0) return emptyScene('dsl_play', scene.name);
  const freezeGate = freezePlayGate('transport_play');
  if (freezeGate) return freezeGate;
  const renderGate = await requireTransitionNotRendering('dsl_play');
  if (!renderGate.ok) return renderGate.errorResult;
  const { runDeckPlay } = await import('../../ipc-handlers/deck');
  const result = await runDeckPlay({ deckId: 'loop-a', contentId: scene.id, contentType: 'scene' });
  if (!result.success) {
    const remediation = playRefusalRemediation(result.code);
    return { success: false, action: 'transport_play', message: `Failed to start playback${result.error ? `: ${result.error}` : ''}`, error: result.code ?? result.error ?? 'Unknown error', ...(remediation ? { remediation } : {}) };
  }
  return { success: true, action: 'transport_play', message: 'Started playback' };
};

const dslStop: CorePerfDeckToolHandler = async () => {
  // stopDeck's core path stops deck A and the transport (coreDeckStop: deck.stop, transport.stop)
  const { stopDeck } = await import('../../services/deck-stop-service');
  const r = await stopDeck('loop-a', 'agent');
  if (!r.success) return { success: false, action: 'transport_stop', message: 'Failed to stop playback', error: r.error || 'Unknown error' };
  return { success: true, action: 'transport_stop', message: r.warning ? `Stopped playback. ${r.warning}` : 'Stopped playback' };
};

/** The scene a play tool names (a selector), else loop-a's active scene. */
async function playTarget(action: string, selector: unknown): Promise<{ ok: true; id: string; name: string; tracks: number } | { ok: false; fail: OperationResult }> {
  if (typeof selector === 'string' && selector.trim() !== '') {
    const s = await findSceneBySelector(selector.trim(), action);
    if (!s.ok) return { ok: false, fail: s.errorResult };
    const a = activeCoreDocument();
    const place = a ? findCoreScene(a.doc.project, s.sceneId) : null;
    if (!place) return { ok: false, fail: notLoaded(action) };
    return { ok: true, id: place.scene.id, name: place.scene.name, tracks: place.scene.tracks.length };
  }
  const scene = activeLoopAScene();
  if (!scene) return { ok: false, fail: activeCoreDocument() ? noScene(action) : notLoaded(action) };
  return { ok: true, ...scene };
}

const playScene: CorePerfDeckToolHandler = async (params) => {
  const action = 'play_scene';
  // D-674: deck="main" was Deck B (render + play on loop-b): retired, refused before anything runs.
  if (params.deck === 'main') return deckBRetiredResult(action);
  const freezeGate = freezePlayGate(action);
  if (freezeGate) return freezeGate;
  const renderGate = await requireTransitionNotRendering(action);
  if (!renderGate.ok) return renderGate.errorResult;
  const t = await playTarget(action, params.sceneId ?? params.sceneName);
  if (!t.ok) return t.fail;
  if (t.tracks === 0) return emptyScene(action, t.name);
  const deck = 'preview';
  const { runDeckPlay } = await import('../../ipc-handlers/deck');
  const p = await runDeckPlay({ deckId: 'loop-a', contentId: t.id, contentType: 'scene' });
  if (!p.success) {
    const remediation = playRefusalRemediation(p.code);
    return { success: false, action, message: `Failed to play '${t.name}'${p.error ? `: ${p.error}` : ''}`, error: p.code ?? p.error ?? 'Unknown error', ...(remediation ? { remediation } : {}) };
  }
  return {
    success: true,
    action,
    message: `Playing scene '${t.name}'`,
    changes: { playing: true, sceneId: t.id, sceneName: t.name, deck },
    events: [makeDomainEvent('scene:activated', { sceneId: t.id }), makeDomainEvent('workflow:completed', { workflow: 'play_scene', success: true, childEventCount: 1, summary: `Playing scene '${t.name}'` })],
  };
};

// ---------------------------------------------------------------------------------------------------------------
// The shared handlers (lib/core-shared-route.ts)
// ---------------------------------------------------------------------------------------------------------------

/** deck_set_mute / deck_get_state / sas_deck_snapshot: their one handler body (lazy: deck-operations.ts loads late). */
function shared(name: string): CorePerfDeckToolHandler {
  return async (params: Record<string, unknown>): Promise<OperationResult> => {
    const { deckTools } = await import('../deck-operations');
    const tool: ToolDefinition | undefined = deckTools.find((t) => t.name === name);
    if (!tool || !CORE_SHARED_HANDLER_TOOLS.has(name)) {
      const remediation = mkRemediation('unsupported_value', { reason: `${name} has no shared handler.` });
      return { success: false, action: name, message: remediation.reason, error: 'unsupported_in_core_project', remediation };
    }
    return tool.handler(params);
  };
}

/** The S-642 deck tools' core handlers (spread into CORE_TOOL_HANDLERS). */
export const CORE_PERF_DECK_TOOL_HANDLERS: Readonly<Record<string, CorePerfDeckToolHandler>> = {
  deck_load_scene: deckLoadScene,
  deck_unload: deckUnload,
  scene_queue: sceneQueue,
  deck_set_global_bpm: deckSetGlobalBpm,
  dsl_play: dslPlay,
  dsl_stop: dslStop,
  play_scene: playScene,
  deck_set_mute: shared('deck_set_mute'),
  deck_get_state: shared('deck_get_state'),
  sas_deck_snapshot: shared('sas_deck_snapshot'),
};
