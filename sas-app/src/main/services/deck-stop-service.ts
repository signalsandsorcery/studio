/**
 * S-192 — ONE stop for a deck, and for all decks, shared by the UI (the deck:stop / deck:stopAll IPC)
 * and the agent tools (deck_stop / deck_stop_all): tool = button.
 *
 * sas-docs (10-02) found an agent's deck_stop did only engine.deckStop: the rule engine still
 * thought the deck played (the stuck play-button class), the scene stayed unmuted, no MIDI panic,
 * and the composition transport ran on — which also kept a frozen plugin from waking (S-164 waits
 * for that transport). These are the IPC handlers' bodies, lifted verbatim; the handlers call them.
 *
 * What a stop does NOT stop: the ARRANGEMENT (arrangement_stop / the arranger's Stop) — it has its
 * own transport in the engine.
 */
import { isCoreProjectOpen } from './core-project-state';
import { getEngineForTransport } from '../ipc-handlers/engine-access';
import { DomainEventBus } from './domain-event-bus';
import { makeDomainEvent, type Provenance } from '../../shared/types/domain-events';
import { getPlaybackRuleEngine } from './playback-rule-engine';
import type { DeckId } from '../../shared/types/deck.types';
import { DECK_B_RETIRED_CODE, DECK_B_RETIRED_MESSAGE } from '../tools/lib/deck-b-retired';

export interface DeckStopResult {
  success: boolean;
  error?: string;
  /** S-468 (R10): the stop worked but something the user can hear may not have (a refused MIDI panic). */
  warning?: string;
  /** DECK_B_RETIRED for loop-b or DECK_REQUEST_SUPERSEDED for a stale request. */
  code?: string;
}

/**
 * S-468 (L5 S0, R10): send the MIDI panic and READ the reply. A JSON-RPC refusal arrives as {ok:false}
 * (or {success:false}), never as a throw, so the old try/catch never fired and hung notes went unreported.
 * Returns the user-facing warning, or undefined when the panic was applied. Never throws.
 */
export async function sendMidiPanic(
  engine: { midiPanic(): Promise<{ ok: boolean; error?: string; data?: { success?: boolean } }> },
  where: string
): Promise<string | undefined> {
  let reason: string | undefined;
  try {
    const res = await engine.midiPanic();
    if (!res.ok) reason = res.error ?? 'engine error';
    else if (res.data?.success === false) reason = 'the engine did not reset the plugins';
  } catch (panicError) {
    reason = panicError instanceof Error ? panicError.message : String(panicError);
  }
  if (reason === undefined) return undefined;
  console.warn(`[DeckStop] ${where} - midi.panic failed (non-fatal): ${reason}`);
  return `The MIDI panic failed (${reason}): notes may hang. Press Stop again, or bypass the stuck instrument.`;
}

/**
 * Stop one deck the way the UI's Stop does: loop-a's deck clock + its scene muted + the transport
 * when no deck still plays, the rule engine / operation manager idle, MIDI panic, a deck:stop domain
 * event. Deck B (loop-b) is retired (D-674): refused with DECK_B_RETIRED before anything runs.
 */
export async function stopDeck(deckId: string, provenance: Provenance): Promise<DeckStopResult> {
  if (deckId === 'loop-b') return { success: false, error: DECK_B_RETIRED_MESSAGE, code: DECK_B_RETIRED_CODE };
  // Trial 1 r3: a core project stops on the core's deck wire (core-deck-play.ts).
  if (isCoreProjectOpen()) {
    const { coreDeckStop } = await import('./core-deck-play');
    const r = await coreDeckStop(deckId);
    if (r.success) DomainEventBus.getInstance().emit(makeDomainEvent('deck:stop', { deckId }, { provenance }));
    return {
      success: r.success,
      ...(r.code !== undefined ? { code: r.code } : {}),
      ...(r.error !== undefined ? { error: r.error } : {}),
      ...(r.warning !== undefined ? { warning: r.warning } : {}),
    };
  }
  try {
    console.log('[DeckStop] stop called - deckId:', deckId);
    const engine = await getEngineForTransport();

    // ========================================================================
    // loop-a: legacy-engine-based stop + muting
    // ========================================================================
    const result = await engine.deckStop(deckId);

    if (!result.ok) {
      console.error('[DeckStop] stop error:', result.error);
      // Even on engine error, force state machine to idle to prevent stuck state
      const ruleEngine = getPlaybackRuleEngine();
      ruleEngine.syncPlayingState(deckId as DeckId, false);
      const { getDeckOperationManager } = await import('./deck-operation-manager');
      getDeckOperationManager().forceIdle(deckId as DeckId);
      return { success: false, error: result.error };
    }

    // CRITICAL: Sync PlaybackRuleEngine state for non-loop-b decks.
    // Sync playing state to clear DeckOperationManager and prevent stuck button state.
    {
      const ruleEngine = getPlaybackRuleEngine();
      ruleEngine.syncPlayingState(deckId as DeckId, false);
    }

    // Update DeckOperationManager state
    {
      const { getDeckOperationManager } = await import('./deck-operation-manager');
      getDeckOperationManager().forceIdle(deckId as DeckId);
    }

    // ========================================================================
    // MUTE SCENE ON STOP: The deckStop only stops the deck clock.
    // If the transport is still running (for another deck), the scene's audio
    // tracks continue playing. We need to mute the scene to actually stop audio.
    // ========================================================================
    if (deckId === 'loop-a') {
      try {
        const ruleEngine = getPlaybackRuleEngine();
        const activeContent = ruleEngine.getActiveContent(deckId);

        if (activeContent?.contentId && activeContent.type === 'scene') {
          console.log(`[DeckStop] stop - Muting scene ${activeContent.contentId} on ${deckId}`);
          await engine.setSceneMute(activeContent.contentId, true);
        }
      } catch (muteError) {
        console.warn(`[DeckStop] stop - Failed to mute scene:`, muteError);
      }
    }

    // Check if any decks are still playing; if not, stop the transport
    let loopAPanicWarning: string | undefined;
    const listResult = await engine.deckList();
    if (listResult.ok && listResult.data) {
      const anyPlaying = listResult.data.decks.some(d => d.state.isPlaying);
      if (!anyPlaying) {
        console.log('[DeckStop] stop - no decks playing, stopping transport');
        const stopResult = await engine.transportStop();
        if (!stopResult.ok) {
          console.warn(`[DeckStop] stop - Failed to stop transport: ${stopResult.error}`);
        }

        // MIDI Panic: Reset all synth plugins to clear stuck notes (S-468: the reply is read)
        loopAPanicWarning = await sendMidiPanic(engine, 'stop');
      }
    }

    try {
      const { logMetricsEvent } = await import('./metrics-logger');
      logMetricsEvent('deck:stop', { deckId });
    } catch { /* metrics logging is best-effort */ }
    DomainEventBus.getInstance().emit(
      makeDomainEvent('deck:stop', { deckId }, { provenance })
    );
    return { success: true, ...(loopAPanicWarning ? { warning: loopAPanicWarning } : {}) };
  } catch (error) {
    console.error('[DeckStop] stop error:', error);
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/**
 * The UI's Stop All and the deck_stop_all tool (S-192: tool = button). Deck B (loop-b) is retired
 * (D-674), so stopping everything is loop-a's Stop: its clock, its scene muted, the transport (no
 * deck still plays), MIDI panic, one deck:stop event. Does NOT stop the arrangement.
 */
export async function stopAllDecks(provenance: Provenance): Promise<DeckStopResult> {
  return stopDeck('loop-a', provenance);
}
