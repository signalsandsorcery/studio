/**
 * Typed `changes` discriminated union for OperationResult.
 *
 * Tool handlers return `changes: ToolChanges | ToolChanges[]` to declare
 * — in machine-readable form — what they mutated. The UIOrchestrator can
 * use this for granular UI updates without parsing free-form `data`.
 *
 * For most tools `changes` mirrors `events`, but they're separate concerns:
 *   - `events` is the pub/sub payload sent over IPC + SSE (UIOrchestrator
 *     reacts to these).
 *   - `changes` is the per-call summary that callers (CLI, scripts) can
 *     introspect synchronously to know exactly what happened.
 *
 * New tools should populate both. Existing tools may keep free-form
 * `Record<string, unknown>` in `changes` during migration; the registry
 * accepts either via the `OperationResult.changes` widening.
 */

import type { FxCategory, TrackKind } from './domain-events';

export type ToolChanges =
  | { kind: 'scene.created'; sceneId: string; name: string }
  | { kind: 'scene.deleted'; sceneId: string }
  | { kind: 'scene.activated'; sceneId: string }
  | { kind: 'scene.queued'; sceneId: string }
  | { kind: 'scene.muted'; sceneId: string; muted: boolean }
  | { kind: 'scene.bars'; sceneId: string; bars: number }
  | { kind: 'scene.musical-context'; sceneId: string; key?: string; chords?: string[]; genre?: string }
  | { kind: 'track.created'; sceneId: string; trackId: string; engineTrackId?: string; role?: string; displayName: string; trackKind: TrackKind }
  | { kind: 'track.deleted'; trackId: string; sceneId?: string }
  | { kind: 'track.scene-changed'; trackId: string; fromSceneId?: string; toSceneId: string }
  | { kind: 'track.volume'; trackId: string; volume: number }
  | { kind: 'track.pan'; trackId: string; pan: number }
  | { kind: 'track.mute'; trackId: string; muted: boolean }
  | { kind: 'track.solo'; trackId: string; soloed: boolean }
  | { kind: 'track.renamed'; trackId: string; displayName: string }
  | { kind: 'track.fx'; trackId: string; category: FxCategory; enabled: boolean; preset?: number; dryWet?: number }
  | { kind: 'track.fx-chain-loaded'; trackId: string; chainPath: string }
  | { kind: 'track.instrument'; trackId: string; instrumentName: string }
  | { kind: 'track.midi-written'; trackId: string; clipId?: string; noteCount: number }
  | { kind: 'track.midi-generated'; trackId: string; clipId?: string; noteCount: number }
  | { kind: 'transition.created'; transitionId: string; fromSceneId: string; toSceneId: string }
  | { kind: 'transition.regenerated'; transitionId: string; planVersion: number }
  | { kind: 'transition.deleted'; transitionId: string }
  | { kind: 'transport.bpm'; bpm: number }
  | { kind: 'transport.play'; deckId?: string }
  | { kind: 'transport.stop'; deckId?: string }
  | { kind: 'deck.scene-loaded'; deckId: string; sceneId: string; clonedSceneId?: string }
  | { kind: 'deck.transition-loaded'; deckId: string; transitionId: string; clonedTransitionId?: string }
  | { kind: 'deck.play'; deckId: string }
  | { kind: 'deck.stop'; deckId: string }
  | { kind: 'samples.imported'; sampleIds: string[] }
  | { kind: 'sample-track.created'; trackId: string; sampleId: string }
  | { kind: 'project.switched'; projectId: string }
  | { kind: 'project.saved'; projectId: string }
  | { kind: 'project.exported'; projectId: string; outputPath: string }
  | { kind: 'project.imported'; projectId: string; sourcePath: string }
  | { kind: 'audio-routing.applied'; outputPair: { left: number; right: number } }
  | { kind: 'plugin.enabled'; pluginId: string }
  | { kind: 'plugin.disabled'; pluginId: string }
  | { kind: 'plugin.data-changed'; pluginId: string; scope: 'project' | 'scene' | 'global'; scopeId?: string; key: string }
  | { kind: 'workflow.completed'; workflow: string; success: boolean; childEventCount: number; summary?: string };

export type ToolChangeKind = ToolChanges['kind'];

/** Type guard — narrow a free-form `changes` value to a typed entry */
export function isToolChange(value: unknown): value is ToolChanges {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { kind?: unknown }).kind === 'string'
  );
}

/** Coerce a free-form `OperationResult.changes` field to a typed array */
export function toToolChangeArray(
  changes: unknown
): ToolChanges[] {
  if (!changes) return [];
  if (Array.isArray(changes)) return changes.filter(isToolChange);
  if (isToolChange(changes)) return [changes];
  return [];
}
