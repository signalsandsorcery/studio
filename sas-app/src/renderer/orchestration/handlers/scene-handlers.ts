/**
 * UIOrchestrator scene handlers.
 *
 * Each handler maps a single `scene:*` domain event to UI side-effects
 * (deck navigation, accordion expansion, toast). Handlers are pure-ish:
 * they invoke the context APIs but never touch engine/DB state.
 */

import type { Handler } from '../types';

export const handleSceneCreated: Handler<'scene:created'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.selectSceneOnLeftDeck(event.payload.sceneId);
  ctx.expandSection('scenes');
  ctx.focusScene(event.payload.sceneId);
  ctx.toast({
    type: 'success',
    title: 'Scene created',
    message: event.payload.name,
  });
};

export const handleSceneActivated: Handler<'scene:activated'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  // S-577: an activation, so the project's active scene will follow: hold the deck there until it does (a created
  // scene, above, is only focused: the deck keeps following the project as before)
  if (ctx.followActivatedSceneOnLeftDeck) ctx.followActivatedSceneOnLeftDeck(event.payload.sceneId);
  else ctx.selectSceneOnLeftDeck(event.payload.sceneId);
  ctx.expandSection('scenes');
};

export const handleSceneDeleted: Handler<'scene:deleted'> = (event, ctx) => {
  // Always run, regardless of provenance — stale focus must be cleared
  // even if the deletion was user-initiated.
  if (ctx.getLeftDeckSceneId() === event.payload.sceneId) {
    ctx.selectSceneOnLeftDeck('');
  }
  if (event.provenance !== 'user') {
    ctx.toast({ type: 'info', title: 'Scene deleted' });
  }
};

export const handleSceneQueued: Handler<'scene:queued'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  // Queue indication only — the scene becomes active when the bar boundary fires.
  ctx.toast({ type: 'info', title: 'Scene queued' });
};

export const handleSceneMuteChanged: Handler<'scene:mute-changed'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({
    type: 'info',
    title: event.payload.muted ? 'Scene muted' : 'Scene unmuted',
  });
};

export const handleSceneLevelChanged: Handler<'scene:level-changed'> = (event, ctx) => {
  // D-167: only an agent's own set says so; the user's, "Match scene levels" (every scene at once)
  // and a refresh (the engine, a synced web edit) just move the card's fader.
  if (event.provenance !== 'agent') return;
  const db = event.payload.levelDb;
  ctx.toast({
    type: 'info',
    title: 'Scene level',
    message: db === 0 ? '0 dB' : `${db > 0 ? '+' : ''}${db.toFixed(1)} dB`,
  });
};

/** What the musician reads when a new scene length cleared the chords. */
export const CHORDS_CLEARED = 'Chords cleared for the new length. Undo brings them back.';

export const handleSceneBarsChanged: Handler<'scene:bars-changed'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({
    type: 'info',
    title: 'Scene length',
    message: `${event.payload.bars} bars${event.payload.chordsCleared ? `. ${CHORDS_CLEARED}` : ''}`,
  });
};

export const handleSceneTimeSignatureChanged: Handler<'scene:time-signature-changed'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.toast({
    type: 'info',
    title: 'Time signature',
    message: event.payload.timeSignature,
  });
};

export const handleSceneMusicalContextChanged: Handler<
  'scene:musical-context-changed'
> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.expandSection('chords');
};

export const handleTrackSceneChanged: Handler<'track:scene-changed'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  // The agent moved a track between scenes. Navigate to the destination
  // so the user sees where the track went.
  ctx.selectSceneOnLeftDeck(event.payload.toSceneId);
  ctx.focusTrack(event.payload.trackId, { pulse: true });
};
