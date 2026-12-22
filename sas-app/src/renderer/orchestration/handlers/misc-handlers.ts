/**
 * UIOrchestrator handlers for the remaining first-party domain events:
 * samples, projects, audio routing, plugins, performance stack.
 */

import type { Handler } from '../types';

// ── Samples ─────────────────────────────────────────────────────────────────

export const handleSampleImported: Handler<'sample:imported'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.expandSection('samples');
  ctx.toast({
    type: 'success',
    title: 'Samples imported',
    message: `${event.payload.sampleIds.length} sample${event.payload.sampleIds.length === 1 ? '' : 's'}`,
  });
};

export const handleSampleTrackCreated: Handler<'sample-track:created'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.expandSection('samples');
  ctx.focusTrack(event.payload.trackId, { pulse: true });
};

// ── Project ─────────────────────────────────────────────────────────────────

export const handleProjectCreated: Handler<'project:created'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: 'success', title: 'Project created', message: event.payload.name });
};

export const handleProjectSwitched: Handler<'project:switched'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: 'info', title: 'Project switched' });
  void event;
};

/**
 * S-485: a core project's document changed. No UI side effect here: LoopWorkstation reloads the project view on it
 * (a debounced reload), and a toast per edit would be noise.
 */
export const handleCoreDocumentChanged: Handler<'core:document-changed'> = (event) => {
  void event;
};

export const handleProjectSaved: Handler<'project:saved'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: 'success', title: 'Project saved' });
};

export const handleProjectExported: Handler<'project:exported'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({
    type: 'success',
    title: 'Project exported',
    message: event.payload.outputPath,
  });
};

export const handleProjectImported: Handler<'project:imported'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: 'success', title: 'Project imported' });
  void event;
};

/** S-704: an agent's project_close (the binding itself is cleared by the close's own binding broadcast). */
export const handleProjectClosed: Handler<'project:closed'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: event.payload.unsaved ? 'warning' : 'info', title: event.payload.unsaved ? 'Project closed without saving' : 'Project closed' });
};

export const handleProjectDeleted: Handler<'project:deleted'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  // Nothing is deleted: project_delete takes the project off the list and leaves its folder (and, when it is the
  // open project, leaves it open).
  ctx.toast({ type: 'info', title: 'Project removed from the list' });
};

// ── Audio routing ───────────────────────────────────────────────────────────

export const handleAudioRoutingApplied: Handler<'audio-routing:applied'> = (
  event,
  ctx
) => {
  if (event.provenance === 'user') return;
  ctx.expandSection('audio');
  const { left, right } = event.payload.outputPair;
  ctx.toast({
    type: 'info',
    title: 'Audio output',
    message: `Playing on channels ${left}-${right}`,
  });
};

// ── Plugins ─────────────────────────────────────────────────────────────────

export const handlePluginEnabled: Handler<'plugin:enabled'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: 'success', title: 'Plugin enabled', message: event.payload.pluginId });
};

export const handlePluginDisabled: Handler<'plugin:disabled'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.toast({ type: 'info', title: 'Plugin disabled', message: event.payload.pluginId });
};

export const handlePluginDataChanged: Handler<'plugin:data-changed'> = (
  _event,
  _ctx
) => {
  // No-op in the built-in registry — plugin UIs subscribe to their own
  // data-changed events directly.
};

// ── Preset ─────────────────────────────────────────────────────────────────

export const handlePresetLoaded: Handler<'preset:loaded'> = (event, ctx) => {
  if (event.provenance === 'user') return;
  ctx.focusTrack(event.payload.trackId, { pulse: true });
};
