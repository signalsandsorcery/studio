/**
 * master-monitor-restore-ledger — which persisted monitor slots are NOT
 * faithfully live in the engine after a restore (S-043).
 *
 * The ledger exists so a capture (drawer close, editor close, a user mutation)
 * can never overwrite a saved slot with what the engine happens to hold when the
 * restore did not fully land:
 *   - protected: loaded, but its SAVED state was never confirmed applied — the
 *     engine runs it at defaults, so a capture keeps the saved state;
 *   - absent: its load failed for real — a drawer-close capture keeps the entry,
 *     a real user mutation retires it;
 *   - unconfirmed: the engine never answered in time — resolved against the
 *     first answered chain read.
 */

import {
  EMPTY_MONITOR_RESTORE_LEDGER,
  applyMutationToLedger,
  assemblePersistedChain,
  locateProtectedSlots,
  remapIndexForMutation,
  settleUnconfirmed,
  type MonitorRestoreLedger,
} from '../master-monitor-restore-ledger';
import type {
  MasterMonitorFxEntry,
  PersistedMasterMonitorFx,
} from '../../../shared/types/master-monitor.types';

const VSX: PersistedMasterMonitorFx = {
  pluginId: 'VST3-VSX-37a2e9e-def77725',
  name: 'VSX',
  enabled: true,
  state: 'SAVED-VSX',
};
const SOUNDID: PersistedMasterMonitorFx = {
  pluginId: 'VST3-SoundID',
  name: 'SoundID',
  enabled: true,
  state: 'SAVED-SOUNDID',
};

const entry = (index: number, slot: PersistedMasterMonitorFx, enabled = true): MasterMonitorFxEntry => ({
  index,
  pluginId: slot.pluginId,
  name: slot.name,
  enabled,
});

const ledgerWith = (partial: Partial<MonitorRestoreLedger>): MonitorRestoreLedger => ({
  ...EMPTY_MONITOR_RESTORE_LEDGER,
  ...partial,
});

describe('remapIndexForMutation (engine chain semantics)', () => {
  test('an insert shifts the slots at and after it', () => {
    expect(remapIndexForMutation(0, { op: 'load', index: 0 })).toBe(1);
    expect(remapIndexForMutation(2, { op: 'load', index: 3 })).toBe(2);
  });

  test('a remove drops the removed slot and shifts the later ones down', () => {
    expect(remapIndexForMutation(1, { op: 'remove', index: 1 })).toBeNull();
    expect(remapIndexForMutation(3, { op: 'remove', index: 1 })).toBe(2);
    expect(remapIndexForMutation(0, { op: 'remove', index: 1 })).toBe(0);
  });

  test('a move is erase-then-insert, exactly like MasterMonitorChain::movePlugin', () => {
    // [a, b, c, d] move 0 → 2 → [b, c, a, d]
    expect(remapIndexForMutation(0, { op: 'move', fromIndex: 0, toIndex: 2 })).toBe(2);
    expect(remapIndexForMutation(1, { op: 'move', fromIndex: 0, toIndex: 2 })).toBe(0);
    expect(remapIndexForMutation(2, { op: 'move', fromIndex: 0, toIndex: 2 })).toBe(1);
    expect(remapIndexForMutation(3, { op: 'move', fromIndex: 0, toIndex: 2 })).toBe(3);
    // [a, b, c, d] move 3 → 1 → [a, d, b, c]
    expect(remapIndexForMutation(3, { op: 'move', fromIndex: 3, toIndex: 1 })).toBe(1);
    expect(remapIndexForMutation(1, { op: 'move', fromIndex: 3, toIndex: 1 })).toBe(2);
  });

  test('a bypass toggle moves nothing', () => {
    expect(remapIndexForMutation(2, { op: 'enable', index: 2 })).toBe(2);
  });
});

describe('applyMutationToLedger', () => {
  test('a protected slot follows its plugin through an insert before it', () => {
    const ledger = ledgerWith({ protectedSlots: [{ liveIndex: 0, slot: VSX }] });
    const next = applyMutationToLedger(ledger, { op: 'load', index: 0 });
    expect(next.protectedSlots).toEqual([{ liveIndex: 1, slot: VSX }]);
  });

  test('removing the protected slot itself ends its protection', () => {
    const ledger = ledgerWith({ protectedSlots: [{ liveIndex: 0, slot: VSX }] });
    expect(applyMutationToLedger(ledger, { op: 'remove', index: 0 }).protectedSlots).toEqual([]);
  });

  test('an unconfirmed slot’s expected index is remapped the same way', () => {
    const ledger = ledgerWith({
      unconfirmed: [{ expectedIndex: 0, persistedPosition: 0, slot: VSX }],
    });
    const next = applyMutationToLedger(ledger, { op: 'load', index: 0 });
    expect(next.unconfirmed).toEqual([{ expectedIndex: 1, persistedPosition: 0, slot: VSX }]);
  });
});

describe('settleUnconfirmed (against an ANSWERED chain read)', () => {
  test('the plugin at its expected index is the late load: its saved state is protected', () => {
    const ledger = ledgerWith({
      unconfirmed: [{ expectedIndex: 0, persistedPosition: 0, slot: VSX }],
    });
    const next = settleUnconfirmed(ledger, [entry(0, VSX)]);
    expect(next.unconfirmed).toEqual([]);
    expect(next.protectedSlots).toEqual([{ liveIndex: 0, slot: VSX }]);
    expect(next.absent).toEqual([]);
  });

  test('no plugin at the expected index: the load never landed, the slot is absent', () => {
    const ledger = ledgerWith({
      unconfirmed: [{ expectedIndex: 0, persistedPosition: 0, slot: VSX }],
    });
    const next = settleUnconfirmed(ledger, []);
    expect(next.unconfirmed).toEqual([]);
    expect(next.absent).toEqual([{ persistedPosition: 0, slot: VSX }]);
  });

  test('a late load of a slot saved WITHOUT state needs no protection', () => {
    const bare: PersistedMasterMonitorFx = { pluginId: 'VST3-NX', name: 'NX', enabled: true };
    const ledger = ledgerWith({
      unconfirmed: [{ expectedIndex: 0, persistedPosition: 0, slot: bare }],
    });
    const next = settleUnconfirmed(ledger, [entry(0, bare)]);
    expect(next.protectedSlots).toEqual([]);
    expect(next.absent).toEqual([]);
  });
});

describe('locateProtectedSlots', () => {
  test('matches on (index, pluginId)', () => {
    const ledger = ledgerWith({ protectedSlots: [{ liveIndex: 1, slot: VSX }] });
    const located = locateProtectedSlots(ledger, [entry(0, SOUNDID), entry(1, VSX)]);
    expect(located).not.toBeNull();
    expect(located?.byIndex.get(1)).toBe(VSX);
  });

  test('relocates by pluginId when an untracked mutation shifted the chain', () => {
    const ledger = ledgerWith({ protectedSlots: [{ liveIndex: 0, slot: VSX }] });
    const located = locateProtectedSlots(ledger, [entry(0, SOUNDID), entry(1, VSX)]);
    expect(located?.byIndex.get(1)).toBe(VSX);
    expect(located?.ledger.protectedSlots).toEqual([{ liveIndex: 1, slot: VSX }]);
  });

  test('a protected plugin no longer in the chain simply drops out', () => {
    const ledger = ledgerWith({ protectedSlots: [{ liveIndex: 0, slot: VSX }] });
    const located = locateProtectedSlots(ledger, [entry(0, SOUNDID)]);
    expect(located?.byIndex.size).toBe(0);
    expect(located?.ledger.protectedSlots).toEqual([]);
  });

  test('ambiguous (two unclaimed copies, neither at the tracked index) → null, so the caller writes nothing', () => {
    const ledger = ledgerWith({ protectedSlots: [{ liveIndex: 0, slot: VSX }] });
    expect(locateProtectedSlots(ledger, [entry(0, SOUNDID), entry(1, VSX), entry(2, VSX)])).toBeNull();
  });
});

describe('assemblePersistedChain', () => {
  test('a protected slot keeps its SAVED state, not the live defaults', () => {
    const fx = assemblePersistedChain(
      [{ entry: entry(0, VSX), state: 'LIVE-DEFAULTS' }],
      new Map([[0, VSX]]),
      []
    );
    expect(fx).toEqual([{ pluginId: VSX.pluginId, name: 'VSX', enabled: true, state: 'SAVED-VSX' }]);
  });

  test('the live bypass flag still wins for a protected slot (a real user toggle)', () => {
    const fx = assemblePersistedChain(
      [{ entry: entry(0, VSX, false), state: 'LIVE-DEFAULTS' }],
      new Map([[0, VSX]]),
      []
    );
    expect(fx[0]).toMatchObject({ enabled: false, state: 'SAVED-VSX' });
  });

  test('absent slots go back to their persisted positions', () => {
    const fx = assemblePersistedChain(
      [{ entry: entry(0, SOUNDID), state: 'LIVE-SOUNDID' }],
      new Map(),
      [{ persistedPosition: 0, slot: VSX }]
    );
    expect(fx.map((f: PersistedMasterMonitorFx) => f.name)).toEqual(['VSX', 'SoundID']);
    expect(fx[0]).toEqual(VSX);
  });

  test('a live slot with an empty state is written without a state field', () => {
    const fx = assemblePersistedChain([{ entry: entry(0, SOUNDID), state: '' }], new Map(), []);
    expect(fx).toEqual([{ pluginId: SOUNDID.pluginId, name: 'SoundID', enabled: true }]);
  });
});
