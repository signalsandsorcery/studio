/**
 * The arrangement editor's gutter meters (S-331): a `LevelsStore` the shared ArrangerTimeline reads in an
 * animation frame, so a level tick never re-renders the pane. Before, each throttled tick (~11/s while the
 * arrangement played) was a React render of the pane and every timeline row.
 */
import type { TrackId } from '@signalsandsorcery/arranger-contract';
import type { LevelsStore } from '@signalsandsorcery/arranger-ui';

export interface ArrangementLevelsStore extends LevelsStore {
  /** Replace the levels, per layer (track id) 0..1; a layer missing from `next` shows no meter. Listeners hear only a real change. */
  set(next: Record<string, number>): void;
}

function sameLevels(a: Record<string, number>, b: Record<string, number>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k: string): boolean => b[k] === a[k]);
}

export function createLevelsStore(): ArrangementLevelsStore {
  let current: Record<string, number> = {};
  const listeners = new Set<() => void>();
  return {
    // The keys are the contract's track ids (a branded string): the same ids the timeline's rows carry.
    get: (): Partial<Record<TrackId, number>> => current as Partial<Record<TrackId, number>>,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    set(next: Record<string, number>): void {
      if (sameLevels(current, next)) return;
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}
