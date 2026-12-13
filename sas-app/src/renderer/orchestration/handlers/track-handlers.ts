/**
 * UIOrchestrator track handlers.
 */

import type { Handler } from '../types';

export const handleTrackCreated: Handler<'track:created'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  // Open the relevant accordion based on the new track's kind.
  switch (event.payload.kind) {
    case 'synth':
      ctx.expandSection('synths');
      break;
    case 'audio':
      ctx.expandSection('audio');
      break;
    case 'sample':
      ctx.expandSection('samples');
      break;
  }
  ctx.focusTrack(event.payload.trackId, { pulse: true });
};

export const handleTrackDeleted: Handler<'track:deleted'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: 'info', title: 'Track deleted' });
};

export const handleTrackVolumeChanged: Handler<'track:volume-changed'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId);
};

export const handleTrackPanChanged: Handler<'track:pan-changed'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId);
};

export const handleTrackMuteChanged: Handler<'track:mute-changed'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId);
};

export const handleTrackSoloChanged: Handler<'track:solo-changed'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId);
};

export const handleTrackRenamed: Handler<'track:renamed'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId);
};

export const handleTrackInstrumentChanged: Handler<'track:instrument-changed'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId, { pulse: true });
};

export const handleTrackFxChanged: Handler<'track:fx-changed'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.pulseFx(event.payload.trackId, event.payload.category);
};

export const handleTrackFxChainLoaded: Handler<'track:fx-chain-loaded'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId, { pulse: true });
};

export const handleTrackMidiGenerated: Handler<'track:midi-generated'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId);
};

export const handleTrackMidiWritten: Handler<'track:midi-written'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId);
};
