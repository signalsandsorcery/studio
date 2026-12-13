/**
 * S-296 (O0, D-137) — the master monitor's meter levels, OFF React state.
 *
 * The meter poll runs at ~30 Hz while a deck plays. It used to `setLevels` in useMasterMonitor, which lives
 * in LoopWorkstation — so every poll re-rendered the whole workstation (~30 React commits/s, the largest
 * Compose-playing screen cost with the timeline's repaints, S-283/S-295). Now the poll writes here, and only
 * the meter subscribes: it moves its bars directly (MasterLevelMeters), with no render anywhere.
 */
import type { MasterMonitorLevels } from '../../shared/types/master-monitor.types';

/** A live, subscribable source of meter levels. */
export interface MasterLevelsSource {
  /** The latest levels (never stale; reading never subscribes). */
  get(): MasterMonitorLevels;
  /** Called on every CHANGE (an equal reading is not a change). Returns the unsubscribe. */
  subscribe(listener: (levels: MasterMonitorLevels) => void): () => void;
}

export interface MasterLevelsStore extends MasterLevelsSource {
  set(next: MasterMonitorLevels): void;
}

function sameLevels(a: MasterMonitorLevels, b: MasterMonitorLevels): boolean {
  return a.leftDb === b.leftDb && a.rightDb === b.rightDb && a.active === b.active;
}

export function createMasterLevelsStore(initial: MasterMonitorLevels): MasterLevelsStore {
  let current = initial;
  const listeners = new Set<(levels: MasterMonitorLevels) => void>();
  return {
    get: (): MasterMonitorLevels => current,
    set: (next: MasterMonitorLevels): void => {
      if (sameLevels(current, next)) return;
      current = next;
      for (const listener of [...listeners]) listener(next);
    },
    subscribe: (listener: (levels: MasterMonitorLevels) => void): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}

/** A source that never changes — for a fixed reading (a static `levels` prop, tests). */
export function staticMasterLevels(levels: MasterMonitorLevels): MasterLevelsSource {
  return {
    get: (): MasterMonitorLevels => levels,
    subscribe: (): (() => void) => (): void => undefined,
  };
}
