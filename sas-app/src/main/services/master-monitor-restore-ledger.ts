/**
 * Master Monitor restore ledger — which persisted monitor slots are NOT
 * faithfully live in the engine after a restore (S-043).
 *
 * `applyPersistedChain` rebuilds the engine's monitor chain from
 * electron-store. When a slot does not fully land, the next capture (drawer
 * close, editor close, a mutation) must not overwrite the saved slot with what
 * the engine happens to hold. The 2026-09-27 regression: VSX loaded late (the
 * app timed out, the engine finished), came up at its DEFAULTS, and any capture
 * would have written those defaults over Steve's room settings.
 *
 * Three kinds of slot, all matched STRUCTURALLY (chain index + pluginId):
 *   - protected:   loaded, but its saved state was never confirmed applied. A
 *                  capture keeps the saved state. It follows the plugin through
 *                  user inserts/removes/moves and ends only when the slot is
 *                  removed (or the next restore replaces the ledger).
 *   - absent:      the load truly failed (the engine answered without it). A
 *                  drawer-close capture keeps the entry at its persisted
 *                  position; a real user mutation retires it.
 *   - unconfirmed: the engine never answered inside the read-back window. The
 *                  first ANSWERED chain read settles it (masterMonitor.* RPCs
 *                  queue FIFO on the engine's message thread, so an answered
 *                  read ran after the load).
 *
 * Pure functions only; `master-monitor-service.ts` owns the module state.
 */

import type {
  MasterMonitorFxEntry,
  PersistedMasterMonitorFx,
} from '../../shared/types/master-monitor.types';

/** Live in the engine at `liveIndex`, but running without its saved state. */
export interface ProtectedMonitorSlot {
  liveIndex: number;
  slot: PersistedMasterMonitorFx;
}

/** Not in the engine chain: its load failed for real. */
export interface AbsentMonitorSlot {
  /** Index in the persisted chain the restore read. */
  persistedPosition: number;
  slot: PersistedMasterMonitorFx;
}

/** The engine never answered for this load; it may still land at `expectedIndex`. */
export interface UnconfirmedMonitorSlot {
  expectedIndex: number;
  persistedPosition: number;
  slot: PersistedMasterMonitorFx;
}

export interface MonitorRestoreLedger {
  protectedSlots: ProtectedMonitorSlot[];
  absent: AbsentMonitorSlot[];
  unconfirmed: UnconfirmedMonitorSlot[];
}

export const EMPTY_MONITOR_RESTORE_LEDGER: MonitorRestoreLedger = {
  protectedSlots: [],
  absent: [],
  unconfirmed: [],
};

/**
 * A chain mutation the USER made (drawer or agent tool). Indices are the
 * engine's: `load.index` is where the engine inserted the plugin.
 */
export type MasterMonitorMutation =
  | { op: 'load'; index: number }
  | { op: 'remove'; index: number }
  | { op: 'move'; fromIndex: number; toIndex: number }
  | { op: 'enable'; index: number };

/**
 * Where a slot that was at `index` sits after `mutation`, mirroring
 * MasterMonitorChain (insert shifts, remove shifts down, move = erase then
 * insert). Null when the mutation removed that very slot.
 */
export function remapIndexForMutation(index: number, mutation: MasterMonitorMutation): number | null {
  switch (mutation.op) {
    case 'load':
      return index >= mutation.index ? index + 1 : index;
    case 'remove':
      if (index === mutation.index) return null;
      return index > mutation.index ? index - 1 : index;
    case 'move': {
      const { fromIndex, toIndex } = mutation;
      if (index === fromIndex) return toIndex;
      const afterErase = index > fromIndex ? index - 1 : index;
      return afterErase >= toIndex ? afterErase + 1 : afterErase;
    }
    case 'enable':
      return index;
  }
}

/** Re-map tracked live indices through one user mutation. */
export function applyMutationToLedger(
  ledger: MonitorRestoreLedger,
  mutation: MasterMonitorMutation
): MonitorRestoreLedger {
  const protectedSlots: ProtectedMonitorSlot[] = [];
  for (const entry of ledger.protectedSlots) {
    const liveIndex = remapIndexForMutation(entry.liveIndex, mutation);
    if (liveIndex !== null) protectedSlots.push({ liveIndex, slot: entry.slot });
  }
  const unconfirmed: UnconfirmedMonitorSlot[] = [];
  for (const entry of ledger.unconfirmed) {
    const expectedIndex = remapIndexForMutation(entry.expectedIndex, mutation);
    if (expectedIndex !== null) unconfirmed.push({ ...entry, expectedIndex });
  }
  return { protectedSlots, absent: ledger.absent, unconfirmed };
}

/**
 * Resolve unconfirmed slots against a chain the engine ANSWERED. The plugin at
 * its expected index is the late load (protect its saved state); otherwise the
 * load never landed (absent).
 */
export function settleUnconfirmed(
  ledger: MonitorRestoreLedger,
  live: MasterMonitorFxEntry[]
): MonitorRestoreLedger {
  if (ledger.unconfirmed.length === 0) return ledger;
  const protectedSlots = [...ledger.protectedSlots];
  const absent = [...ledger.absent];
  for (const entry of ledger.unconfirmed) {
    const landed = live.some(
      (fx: MasterMonitorFxEntry): boolean =>
        fx.index === entry.expectedIndex && fx.pluginId === entry.slot.pluginId
    );
    if (!landed) {
      absent.push({ persistedPosition: entry.persistedPosition, slot: entry.slot });
    } else if (entry.slot.state) {
      protectedSlots.push({ liveIndex: entry.expectedIndex, slot: entry.slot });
    }
    // Landed without a saved state: nothing to protect.
  }
  return { protectedSlots, absent, unconfirmed: [] };
}

/**
 * Find each protected slot in the live chain: first by (index, pluginId), then
 * by a single unclaimed live entry with the same pluginId (an untracked shift).
 * A protected plugin no longer in the chain drops out. Null when a slot is
 * ambiguous (several unclaimed copies): the caller must not write.
 */
export function locateProtectedSlots(
  ledger: MonitorRestoreLedger,
  live: MasterMonitorFxEntry[]
): { byIndex: Map<number, PersistedMasterMonitorFx>; ledger: MonitorRestoreLedger } | null {
  const byIndex = new Map<number, PersistedMasterMonitorFx>();
  const pending: ProtectedMonitorSlot[] = [];

  for (const entry of ledger.protectedSlots) {
    const exact = live.find(
      (fx: MasterMonitorFxEntry): boolean =>
        fx.index === entry.liveIndex && fx.pluginId === entry.slot.pluginId
    );
    if (exact && !byIndex.has(exact.index)) {
      byIndex.set(exact.index, entry.slot);
    } else {
      pending.push(entry);
    }
  }

  for (const entry of pending) {
    const candidates = live.filter(
      (fx: MasterMonitorFxEntry): boolean =>
        fx.pluginId === entry.slot.pluginId && !byIndex.has(fx.index)
    );
    if (candidates.length > 1) return null;
    if (candidates.length === 1) byIndex.set(candidates[0].index, entry.slot);
  }

  const protectedSlots: ProtectedMonitorSlot[] = [...byIndex.entries()]
    .sort((a: [number, PersistedMasterMonitorFx], b: [number, PersistedMasterMonitorFx]): number => a[0] - b[0])
    .map(([liveIndex, slot]: [number, PersistedMasterMonitorFx]): ProtectedMonitorSlot => ({ liveIndex, slot }));

  return { byIndex, ledger: { ...ledger, protectedSlots } };
}

/**
 * The chain to persist: the live chain in engine order (a protected slot keeps
 * its SAVED state; the live bypass flag always wins, a toggle is a real user
 * action), with absent slots put back at their persisted positions.
 */
export function assemblePersistedChain(
  live: Array<{ entry: MasterMonitorFxEntry; state?: string }>,
  protectedByIndex: Map<number, PersistedMasterMonitorFx>,
  absent: AbsentMonitorSlot[]
): PersistedMasterMonitorFx[] {
  const fx: PersistedMasterMonitorFx[] = live.map(
    ({ entry, state }: { entry: MasterMonitorFxEntry; state?: string }): PersistedMasterMonitorFx => {
      const saved = protectedByIndex.get(entry.index);
      const kept = saved ? saved.state : state;
      return {
        pluginId: entry.pluginId,
        name: entry.name,
        enabled: entry.enabled,
        ...(kept ? { state: kept } : {}),
      };
    }
  );

  const ordered = [...absent].sort(
    (a: AbsentMonitorSlot, b: AbsentMonitorSlot): number => a.persistedPosition - b.persistedPosition
  );
  for (const entry of ordered) {
    fx.splice(Math.min(entry.persistedPosition, fx.length), 0, { ...entry.slot });
  }
  return fx;
}
