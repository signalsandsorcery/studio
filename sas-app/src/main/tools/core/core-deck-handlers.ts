/**
 * Trial 1 round 3: the deck tools on a project of the engine core (deck_play, deck_stop, deck_stop_all). Tool = button,
 * as on the legacy engine: they run the same functions the Play / Stop / Stop all buttons run (runDeckPlay, stopDeck,
 * stopAllDecks), which fork to the core's deck wire (services/core-deck-play.ts) after the shared refusals (the
 * freeze, the render lock with its background yield, an in-flight scene render). The replies are the legacy tools'
 * (tools/deck-operations.ts); the events are the services' own (deck:play, deck:stop), as on the legacy engine.
 *
 * D-674: Deck B (loop-b) is retired: a loop-b call is refused with DECK_B_RETIRED before anything runs, and
 * deck_stop_all stops (and reports) loop-a only.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { mkRemediation } from '../../services/next-steps-engine';
import { playRefusalRemediation } from '../lib/play-takeover-remediation';
import { ALLOWED_SCENE_BARS } from '../../../music-engine/services/transition-bars';
import { deckBRetiredResult } from '../lib/deck-b-retired';
import { TEMPO_MAX_BPM, TEMPO_MIN_BPM, isTempoInRange, tempoRangeDetails, tempoRangeMessage } from '../../../shared/constants/tempo-range';

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

function deckIdOf(action: string, v: unknown): { ok: true; deckId: string } | { ok: false; fail: OperationResult } {
  if (v === 'loop-b') return { ok: false, fail: deckBRetiredResult(action) };
  if (v === 'loop-a') return { ok: true, deckId: v };
  const reason = `deckId must be "loop-a", got ${String(v)}`;
  return { ok: false, fail: { success: false, action, message: reason, error: reason, remediation: mkRemediation('validation_failed', { reason, fix: 'Pass deckId="loop-a".', retryable: false }) } };
}

const deckPlay: Handler = async (params) => {
  const action = 'deck_play';
  const id = deckIdOf(action, params.deckId);
  if (!id.ok) return id.fail;
  const { runDeckPlay } = await import('../../ipc-handlers/deck');
  const r = await runDeckPlay({ deckId: id.deckId });
  if (!r.success) {
    // S-675: the legacy tool's remediation (S-264c, S-333), and the core's playback handoff (ENGINE_BUSY_HANDOFF).
    const remediation = playRefusalRemediation(r.code);
    return { success: false, action, message: `Failed to play deck '${id.deckId}'${r.error ? `: ${r.error}` : ''}`, error: r.code ?? r.error ?? 'Unknown engine error', ...(remediation ? { remediation } : {}) };
  }
  return { success: true, action, message: `Started playback on '${id.deckId}'`, changes: { deckId: id.deckId, playing: true } };
};

const deckStop: Handler = async (params) => {
  const action = 'deck_stop';
  const id = deckIdOf(action, params.deckId);
  if (!id.ok) return id.fail;
  const { stopDeck } = await import('../../services/deck-stop-service');
  const r = await stopDeck(id.deckId, 'agent');
  if (!r.success) return { success: false, action, message: `Failed to stop deck '${id.deckId}'`, error: r.error || 'Unknown engine error' };
  return { success: true, action, message: r.warning ? `Stopped '${id.deckId}'. ${r.warning}` : `Stopped '${id.deckId}'`, changes: { deckId: id.deckId, playing: false } };
};

const deckStopAll: Handler = async () => {
  const action = 'deck_stop_all';
  const { stopDeck } = await import('../../services/deck-stop-service');
  const r = await stopDeck('loop-a', 'agent');
  if (!r.success) return { success: false, action, message: 'Failed to stop decks', error: r.error || 'Unknown engine error' };
  const stoppedDecks = ['loop-a'];
  return { success: true, action, message: r.warning ? `Stopped: ${stoppedDecks.join(', ')}. ${r.warning}` : `Stopped: ${stoppedDecks.join(', ')}`, changes: { stoppedDecks } };
};

/**
 * S-577 (D-475): `scene_activate` on a core project is what clicking a scene in the Scenes list does: loop-a's active
 * scene (the core's `scene.activate`, a session change with no undo step, and its loop length: coreDeckSetActiveScene,
 * the deck:setActiveScene path) and `scene:activated`, which makes the renderer select it on the left deck so the
 * panels follow it. The legacy tool also mutes every other scene; on a core project that would be a document write
 * the selection never makes, so it is not done (the reply says so).
 */
const sceneActivate: Handler = async (params) => {
  const action = 'scene_activate';
  const selector = typeof params.sceneId === 'string' ? params.sceneId.trim() : '';
  if (!selector) {
    const reason = 'sceneId is required (a scene id or name)';
    return { success: false, action, message: reason, error: 'validation_failed', remediation: mkRemediation('validation_failed', { reason, fix: 'Pass sceneId (scene_get_all lists them).', retryable: false }) };
  }
  const { findSceneBySelector } = await import('../lib/prerequisites');
  const s = await findSceneBySelector(selector, action);
  if (!s.ok) return s.errorResult;
  const sceneName = s.displayName ?? s.sceneName; // the resolver's own sceneName is the id
  const { coreDeckSetActiveScene } = await import('../../services/core-deck-play');
  const { shortId, traceSceneSwitchDecision } = await import('../../../audio-engine/scene-switch-trace');
  traceSceneSwitchDecision(`tool ${action} '${sceneName}' ${shortId(s.sceneId)}: loop-a's active scene through deck:setActiveScene's path`);
  const r = await coreDeckSetActiveScene({
    deckId: 'loop-a', contentId: s.sceneId, byTool: params.byPage !== true,
    ...(typeof params.playbackOwner === 'number' ? { playbackOwner: params.playbackOwner } : {}),
  });
  if (!r.success) return { success: false, action, message: `Could not select '${sceneName}' on loop-a${r.error ? `: ${r.error}` : ''}`, error: r.code ?? r.error ?? 'activate_failed' };
  // `scene.activate` is a session change with no seq: the held document keeps the old active scene until it is read
  // again, and the renderer's reload after this tool re-selects whatever it reads (s577-r1: it put Scene 1 back).
  // Re-read it before answering, as the default scene's seeding does (core-default-scene.ts).
  const { peekCoreDocumentStore } = await import('../../services/core-document-runtime');
  const store = peekCoreDocumentStore();
  if (store?.getDocument()) {
    try {
      await store.resync();
    } catch (err: unknown) {
      console.warn(`[scene_activate] re-read after scene.activate failed (the store catches up on its own): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  // s577-r2/r5b (open, renderer-side): the renderer follows this activation on the left deck, then its follow hook
  // (useDeckFollowsActiveScene) pulls the deck back to its project model's old active scene and sends that to the core
  // (deck:setActiveScene). Dropping the event does not avoid it (r5b); the fix belongs in the renderer.
  const { makeDomainEvent } = await import('../../../shared/types/domain-events');
  // S-921 (D-726): on a playing deck the audio switches at the end of the PLAYING scene's loop (its length, not the
  // target's); the reply says now or queued, and when.
  const { reportSceneSwitch } = await import('../../services/scene-queue-state');
  const sw = await reportSceneSwitch(s.sceneId);
  return {
    success: true,
    action,
    message: `'${sceneName}' is the active scene on loop-a; it plays ${sw.words} (other scenes are not muted on projects made with the new engine)`,
    changes: {
      activatedScene: sceneName,
      activatedId: s.sceneId,
      mutedCount: 0,
      mutedIds: [],
      switch: sw.timing,
      playingSceneId: sw.playingSceneId,
      queuedSceneId: sw.queuedSceneId,
      playingSceneBars: sw.playingSceneBars,
      queuedSceneBars: sw.queuedSceneBars,
      ...(sw.handover ? { handoverInBars: Math.round(sw.handover.barsRemaining * 100) / 100, handoverInSeconds: Math.round(sw.handover.secondsRemaining * 100) / 100 } : {}),
    },
    events: [makeDomainEvent('scene:activated', { sceneId: s.sceneId })],
  };
};

/** S-600: the legacy tools' parameter is `deck`; `deckId` is accepted too (the other deck tools' name). */
function toolDeckOf(action: string, params: Record<string, unknown>): { ok: true; deckId: string } | { ok: false; fail: OperationResult } {
  return deckIdOf(action, params.deck ?? params.deckId);
}

/**
 * S-600 (D-475, tool = button): `deck_set_loop_bars` on a core project runs what `deck:setLoopBars` runs there
 * (coreDeckSetLoopBars): the loop is the active scene's length, so its own length is a no-op and another one is the
 * scene's length change (scene:setBars' path).
 */
const deckSetLoopBars: Handler = async (params) => {
  const action = 'deck_set_loop_bars';
  const id = toolDeckOf(action, params);
  if (!id.ok) return id.fail;
  const bars = Number(params.bars);
  if (!ALLOWED_SCENE_BARS.some((b) => b === bars)) {
    const reason = `bars must be one of ${ALLOWED_SCENE_BARS.join(', ')} (got ${String(params.bars)}).`;
    return { success: false, action, message: 'Unsupported loop length', error: 'Invalid bars', remediation: mkRemediation('unsupported_value', { reason, fix: `Pick a loop length of ${ALLOWED_SCENE_BARS.join(', ')} bars.`, retryable: false }) };
  }
  const { coreDeckSetLoopBars } = await import('../../services/core-deck-play');
  const r = await coreDeckSetLoopBars({ deckId: id.deckId, bars });
  if (!r.success) {
    const reason = r.error ?? `The loop could not change to ${bars} bars`;
    return {
      success: false,
      action,
      message: `Failed to set loop bars on '${id.deckId}': ${reason}`,
      error: r.code ?? 'loop_bars_refused',
      remediation: mkRemediation('validation_failed', {
        reason,
        fix: 'Check the deck and the bars, then retry.',
        retryable: false,
      }),
    };
  }
  const cleared = r.chordProgressionCleared === true;
  const { makeDomainEvent } = await import('../../../shared/types/domain-events');
  // Set only when the length really changed (its own length and loop-b are no-ops).
  const changed = r.sceneId !== undefined && r.chordProgressionCleared !== undefined;
  return {
    success: true,
    action,
    message: `'${id.deckId}' loops ${bars} bars (the active scene's length on projects made with the new engine)${cleared ? '. Its chords were cleared for the new length; undo brings them back' : ''}`,
    changes: { deckId: id.deckId, bars, mode: 'scene-length', ...(r.sceneId ? { sceneId: r.sceneId } : {}), ...(changed ? { chordProgressionCleared: cleared } : {}) },
    ...(changed && r.sceneId ? { events: [makeDomainEvent('scene:bars-changed', { sceneId: r.sceneId, bars, ...(cleared ? { chordsCleared: true } : {}) })] } : {}),
  };
};

/**
 * S-600 (D-475): `deck_set_bpm` on a core project runs what `deck:setBPM` runs there (coreDeckSetBPM): one project
 * tempo, so the project's own tempo is a no-op and another one is the tempo change (the BPM lock, then project.setTempo).
 */
const deckSetBpm: Handler = async (params) => {
  const action = 'deck_set_bpm';
  const id = toolDeckOf(action, params);
  if (!id.ok) return id.fail;
  const bpm = Number(params.bpm);
  // The project's one range (shared/constants/tempo-range.ts): deck_set_bpm sets the project tempo.
  if (!isTempoInRange(bpm)) {
    const reason = tempoRangeMessage(params.bpm);
    return { success: false, action, message: 'BPM out of range', error: 'Invalid BPM', errorDetails: tempoRangeDetails(params.bpm), remediation: mkRemediation('validation_failed', { reason, fix: `Pick a BPM from ${TEMPO_MIN_BPM} to ${TEMPO_MAX_BPM}.`, retryable: false }) };
  }
  const { coreDeckSetBPM } = await import('../../services/core-deck-play');
  const r = await coreDeckSetBPM({ deckId: id.deckId, bpm });
  if (!r.success) {
    const reason = r.error ?? `The tempo could not change to ${bpm} BPM`;
    return {
      success: false,
      action,
      message: `Failed to set BPM on '${id.deckId}': ${reason}`,
      error: r.bpmLocked ? 'bpm_locked' : (r.code ?? 'bpm_refused'),
      remediation: mkRemediation(r.bpmLocked ? 'deck_busy' : 'validation_failed', { reason, fix: r.bpmLocked ? 'Tell the user the tempo is locked while the project has several scenes.' : 'Check the deck and the BPM, then retry.', retryable: false }),
    };
  }
  const { makeDomainEvent } = await import('../../../shared/types/domain-events');
  return {
    success: true,
    action,
    message: r.unchanged ? `'${id.deckId}' already runs at ${bpm} BPM (the project tempo)` : `Set the project tempo to ${bpm} BPM (both decks follow it on projects made with the new engine)`,
    changes: { deckId: id.deckId, bpm, ...(r.unchanged ? { unchanged: true } : {}) },
    ...(r.unchanged ? {} : { events: [makeDomainEvent('bpm:changed', { bpm })] }),
  };
};

/** The deck tools' core handlers (spread into CORE_TOOL_HANDLERS). */
export const CORE_DECK_TOOL_HANDLERS: Readonly<Record<string, Handler>> = {
  deck_play: deckPlay,
  deck_stop: deckStop,
  deck_stop_all: deckStopAll,
  // S-577 (D-475): selecting a scene (the Scenes list's click) on loop-a
  scene_activate: sceneActivate,
  // S-600 (D-475): the loop length and a deck's BPM (deck:setLoopBars / deck:setBPM's core paths)
  deck_set_loop_bars: deckSetLoopBars,
  deck_set_bpm: deckSetBpm,
};
