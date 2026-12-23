/**
 * A track's volume, pan, mute and solo as Undo steps on Web, as on Desktop. A step holds the one value that moved, so
 * Undo puts that back and leaves everything else on the track as it is.
 */
import type { BrowserPluginStateStore, BrowserPluginTrack } from './browserPluginState';

type MixField = 'volume' | 'pan' | 'muted' | 'soloed';

export interface TrackMixStep {
  pluginId: string;
  sceneId: string;
  trackId: string;
  field: MixField;
  before: number | boolean;
  after: number | boolean;
}

const EDITS: ReadonlyMap<string, { field: MixField; label: string }> = new Map([
  ['setTrackVolume', { field: 'volume', label: 'Change track volume' }],
  ['setTrackPan', { field: 'pan', label: 'Change track pan' }],
  ['setTrackMute', { field: 'muted', label: 'Mute track' }],
  ['setTrackSolo', { field: 'soloed', label: 'Solo track' }],
] as const);

const valueOf = (track: BrowserPluginTrack, field: MixField): number | boolean =>
  track[field] ?? (field === 'pan' ? 0 : false);

const find = (store: BrowserPluginStateStore, trackId: unknown): BrowserPluginTrack | undefined =>
  store.listAllTracks().find((track) => track.id === trackId);

/** The value a mix call is about to change, or null for any other call. */
export function beforeTrackMix(store: BrowserPluginStateStore, method: string, trackId: unknown): TrackMixStep | null {
  const edit = EDITS.get(method);
  const track = edit && find(store, trackId);
  if (!edit || !track) return null;
  const value = valueOf(track, edit.field);
  return { pluginId: track.pluginId, sceneId: track.sceneId, trackId: track.id, field: edit.field, before: value, after: value };
}

/** The step with the value the call left, and what it is called. */
export function afterTrackMix(store: BrowserPluginStateStore, method: string, was: TrackMixStep): { label: string; step: TrackMixStep } | null {
  const edit = EDITS.get(method);
  const track = find(store, was.trackId);
  return edit && track ? { label: edit.label, step: { ...was, after: valueOf(track, was.field) } } : null;
}

export const sameTrackMix = (a: TrackMixStep, b: TrackMixStep): boolean => a.trackId === b.trackId && a.field === b.field;

/** Put one side of a step back. False when the track is gone. */
export function putTrackMix(store: BrowserPluginStateStore, step: TrackMixStep, side: 'before' | 'after'): boolean {
  return Boolean(store.updateTrack(step.pluginId, step.trackId, { [step.field]: step[side] }, step.sceneId));
}
