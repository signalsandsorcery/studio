/**
 * S-254 (S-256 §2) — a read-through cache for `getPanelBusState`.
 *
 * Every panel refreshes its bus strip when it adopts its scene, and each `getPanelBusState` (re)realizes
 * the bus through the engine (`ensurePanelBus`: listPanelBuses, the realize checks, routing) — RPCs that
 * queue behind renders and saves on the engine's message thread. A read whose inputs are all unchanged
 * since the last realize answers from here instead.
 *
 * The answer is reused only when EVERY input matches what it was computed from (the key):
 *   - the project, the scene, the panel;
 *   - the panelBus blob and the disengaged flag as stored — so every writer that goes through plugin
 *     data is seen: this or any other panel's bus calls, undo / redo, imports, the arrangement's
 *     bus FX copy-back;
 *   - the panel's bus members (its owned tracks' engine ids) — a new or re-linked track must be routed;
 *   - the host's realize guard for the scene (the folder it realized) — cleared on a re-adopt;
 *   - the bus generation, bumped by every bus mutation on ANY host (engine-only changes included: FX
 *     load / remove / enable / move, editor windows, sidechain / motion pushes, a realize retry) and by
 *     engine events that change buses or reload the project (panelBusChanged, projectLoaded, …).
 * Anything else misses and realizes as before. Only a realized engaged state, or an inert one, is
 * stored — never the "engine unavailable" fallback, nor a state with a route still being retried (the
 * strip's self-heal): those must realize again on the next read.
 */
import type { PanelBusState } from '../../shared/types/plugin-sdk.types';

/** Engine events after which no cached bus state may be trusted. */
export const PANEL_BUS_INVALIDATING_EVENTS: ReadonlySet<string> = new Set([
  'panelBusChanged',
  'projectLoaded',
  'scenesCleared',
  'sceneCreated',
  'sceneDeleted',
  'sceneDuplicated',
  'sceneTrackAdded',
  'sceneTrackRemoved',
  'trackCopiedToScene',
]);

interface Entry {
  key: string;
  state: PanelBusState;
}

const entries = new Map<string, Entry>();
let generation = 0;

export function panelBusCacheGeneration(): number {
  return generation;
}

/** A bus changed somewhere (or may have): forget every cached state. */
export function invalidatePanelBusCache(_reason: string): void {
  generation += 1;
  entries.clear();
}

/** Route an engine event: bus-changing ones invalidate. */
export function panelBusCacheOnEngineEvent(eventName: string): void {
  if (PANEL_BUS_INVALIDATING_EVENTS.has(eventName)) invalidatePanelBusCache(eventName);
}

export function panelBusCacheSlot(pluginId: string, projectId: string | null, sceneId: string): string {
  return `${pluginId}\u0000${projectId ?? ''}\u0000${sceneId}`;
}

/** The cached state for this slot, when it was computed from exactly `key` (a copy). */
export function readPanelBusCache(slot: string, key: string): PanelBusState | null {
  const hit = entries.get(slot);
  if (!hit || hit.key !== key) return null;
  return { ...hit.state, fx: hit.state.fx.map((f) => ({ ...f })) };
}

export function writePanelBusCache(slot: string, key: string, state: PanelBusState): void {
  entries.set(slot, { key, state: { ...state, fx: state.fx.map((f) => ({ ...f })) } });
}

export function resetPanelBusCacheForTests(): void {
  entries.clear();
  generation = 0;
}
