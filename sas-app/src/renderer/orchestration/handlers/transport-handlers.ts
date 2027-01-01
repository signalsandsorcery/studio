/**
 * UIOrchestrator transport / deck handlers.
 */

import type { Handler } from '../types';

export const handleBpmChanged: Handler<'bpm:changed'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({
    type: 'info',
    title: 'Tempo',
    message: `${Number(event.payload.bpm.toFixed(2))} BPM`,
  });
};

export const handleTransportPlay: Handler<'transport:play'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: 'info', title: 'Playing' });
};

export const handleTransportStop: Handler<'transport:stop'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: 'info', title: 'Stopped' });
};

export const handleDeckSceneLoaded: Handler<'deck:scene-loaded'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  // D-674: Deck B (loop-b) is retired; the main process refuses it, so a loop-b event moves nothing.
  if (event.payload.deckId === 'loop-b') return;
  ctx.selectSceneOnLeftDeck(event.payload.sceneId);
};

export const handleDeckPlay: Handler<'deck:play'> = (event, ctx) => {
  // The page's own button plays the scene it shows. A panel's Play may name another one: the page goes there, or
  // the musician edits a scene that is not the one heard.
  if (event.payload.fromPage) return;
  // D-674: Deck B (loop-b) is retired; a loop-b event moves nothing.
  if (event.payload.sceneId && event.payload.deckId !== 'loop-b') {
    // Held, so that a scene chosen just before does not take the deck back.
    if (ctx.followActivatedSceneOnLeftDeck) ctx.followActivatedSceneOnLeftDeck(event.payload.sceneId);
    else ctx.selectSceneOnLeftDeck(event.payload.sceneId);
  }
};

export const handleDeckStop: Handler<'deck:stop'> = (_event, _ctx) => {
  // No UI navigation on stop — the existing engine listener already
  // updates the play/stop indicator on the deck.
};

export const handleDeckStateChanged: Handler<'deck:state-changed'> = (
  _event,
  _ctx
) => {
  // Engine already pushes state-change events via a different IPC channel
  // and the DeckContext picks them up. The orchestrator stays out of the
  // way here so we don't double-fire side effects.
};
