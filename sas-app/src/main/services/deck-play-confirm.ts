/**
 * S-165 — a Play is marked playing only while it is still the deck's live operation.
 *
 * The L1 live checks (10-02) once refused a freeze with "loop-a still playing after the stop request"
 * while nothing played: an agent's Play was still confirming (runDeckPlay polls the engine until
 * audio flows) when the UI's Stop landed. The Stop left the deck idle; the confirm then set the rule
 * engine's isPlaying back to true (its DeckOperationManager transition refused, but the rule engine
 * was synced first and unconditionally). Now the operation state is the gate: a superseded Play never
 * marks the deck playing, and the caller reports it stopped.
 */
import type { DeckId } from '../../shared/types/deck.types';

export interface DeckPlayConfirmDeps {
  opManager: { transitionToPlaying(deckId: DeckId): boolean };
  ruleEngine: { syncPlayingState(deckId: DeckId, isPlaying: boolean): void };
}

/** Mark `deckId` playing if its Play is still the live operation; false = a Stop superseded it. */
export function confirmDeckPlaying(deckId: DeckId, deps: DeckPlayConfirmDeps): boolean {
  if (!deps.opManager.transitionToPlaying(deckId)) return false;
  deps.ruleEngine.syncPlayingState(deckId, true);
  return true;
}
