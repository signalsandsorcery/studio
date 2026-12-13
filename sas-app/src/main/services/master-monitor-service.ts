/**
 * Master Monitor Service — persistence + rehydration for the global,
 * monitor-only output FX chain (SoundID Reference, Realphones, VSX, NX …).
 *
 * ---------------------------------------------------------------------------
 * WHY ELECTRON-STORE AND NOT THE DATABASE
 * ---------------------------------------------------------------------------
 * A monitor chain describes the SPEAKERS AND THE ROOM, not the song. Persisting
 * it per-project would mean opening a project on another machine drags along
 * somebody else's headphone correction — silently wrong in a way that is very
 * hard to notice by ear. So it lives in electron-store next to `audioRouting`,
 * which is already documented as "stored globally… matches physical hardware
 * setup". No migration; the project DB is untouched.
 *
 * ---------------------------------------------------------------------------
 * THE MONITOR-ONLY GUARANTEE
 * ---------------------------------------------------------------------------
 * The chain runs inside the engine's audio-device wrapper, downstream of the
 * device sum. Track freeze, per-layer stems, arrangement export and
 * Export-to-Ableton are all OFFLINE renders (`scene.renderOnly`) that write to
 * a file without opening the device, so they cannot pick it up. There is no
 * per-slot "print this" flag, by design.
 */

import { CoreOperationCancelledError } from './core-operation-guard';
import { monitorSession, inMonitorSession, monitorCall, monitorFxRefused, MonitorFxUnsupportedError, type MonitorSession } from './master-monitor-session';
import { store } from '../config-store';
import { getEngineForTransport } from '../ipc-handlers/engine-access';
import {
  EMPTY_MASTER_MONITOR_CHAIN,
  type MasterMonitorFxEntry,
  type PersistedMasterMonitorChain,
  type PersistedMasterMonitorFx,
} from '../../shared/types/master-monitor.types';
import {
  EMPTY_MONITOR_RESTORE_LEDGER,
  applyMutationToLedger,
  assemblePersistedChain,
  locateProtectedSlots,
  settleUnconfirmed,
  type MasterMonitorMutation,
  type MonitorRestoreLedger,
} from './master-monitor-restore-ledger';
import {
  normalizeAudioRoutingConfig,
  type AudioRoutingConfig,
} from '../../shared/types/audio-routing.types';

const STORE_KEY = 'masterMonitorChain';

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/** Read the persisted chain, falling back to empty on any shape mismatch. */
export function readPersistedChain(): PersistedMasterMonitorChain {
  try {
    const raw = store.get(STORE_KEY) as PersistedMasterMonitorChain | undefined;
    if (!raw || raw.version !== 1 || !Array.isArray(raw.fx)) {
      return { ...EMPTY_MASTER_MONITOR_CHAIN, fx: [] };
    }
    // Defensive: drop anything that is not a usable slot rather than letting a
    // corrupt entry abort the whole rehydration.
    const fx = raw.fx.filter(
      (entry): entry is PersistedMasterMonitorFx =>
        !!entry && typeof entry.pluginId === 'string' && entry.pluginId.length > 0
    );
    return { version: 1, fx };
  } catch {
    return { ...EMPTY_MASTER_MONITOR_CHAIN, fx: [] };
  }
}

export function writePersistedChain(chain: PersistedMasterMonitorChain): void {
  store.set(STORE_KEY, chain);
}

// ---------------------------------------------------------------------------
// Monitoring-pair derivation
// ---------------------------------------------------------------------------

/**
 * The stereo pair the user listens on, as 0-indexed channels. Everything
 * plays on the single routing `outputPair`, so the monitor chain corrects
 * that pair. Config pairs are 1-based; the engine wants 0-based.
 */
export function resolveMonitorChannels(config: AudioRoutingConfig | undefined): {
  left: number;
  right: number;
} {
  const fallback = { left: 0, right: 1 };
  if (!config) return fallback;

  const pair = config.outputPair;
  if (!pair || typeof pair.left !== 'number' || typeof pair.right !== 'number') {
    return fallback;
  }
  const left = pair.left - 1;
  const right = pair.right - 1;
  if (left < 0 || right < 0) return fallback;
  return { left, right };
}

/** Push the current routing config's output pair to the engine. Best-effort. */
export async function syncMonitorChannels(): Promise<void> {
  const session = monitorSession();
  if (!session) return;
  try {
    await inMonitorSession(session, async () => {
      const raw = store.get('audioRouting');
      const config = raw === undefined || raw === null ? undefined : normalizeAudioRoutingConfig(raw);
      const { left, right } = resolveMonitorChannels(config);
      const engine = await getEngineForTransport();
      await monitorCall(session, () => engine.setMasterMonitorChannels(left, right));
    });
  } catch {
    // Engine may not be up yet — the next apply/route change re-asserts.
  }
}

// ---------------------------------------------------------------------------
// Engine <-> store
// ---------------------------------------------------------------------------

/** How long a restore waits for the engine to answer a chain read-back. */
const READBACK_DEADLINE_MS = 90_000;
/** Pause between read-back attempts that got no answer. */
const READBACK_POLL_MS = 1_000;

export interface ApplyPersistedChainOptions {
  /** Read-back window after a failed/timed-out load (default 90 s). */
  readbackDeadlineMs?: number;
  /** Pause between unanswered read-backs (default 1 s). */
  readbackPollMs?: number;
}

export interface ApplyPersistedChainResult {
  /** Slots now live in the engine (including any listed in `stateUnapplied`). */
  restored: number;
  /** Slots NOT confirmed live; their persisted entries are kept (see the ledger). */
  missing: string[];
  available: boolean;
  /** Loaded, but the saved state could not be applied: running at defaults. */
  stateUnapplied?: string[];
  /** The engine never answered for these within the read-back window. */
  unconfirmed?: string[];
  /** The engine chain was already populated, so nothing was reloaded. */
  alreadyPopulated?: boolean;
}

/** Slots of the last restore that are not faithfully live (see the ledger module). */
let restoreLedger: MonitorRestoreLedger = EMPTY_MONITOR_RESTORE_LEDGER;
/** The restore in flight: concurrent callers share it, captures wait for it. */
let restoreInFlight: { key: object; promise: Promise<ApplyPersistedChainResult> } | null = null;
let ledgerSession: object | null = null;
function selectLedgerSession(session: MonitorSession): void {
  session.check();
  if (ledgerSession !== session.key) { restoreLedger = EMPTY_MONITOR_RESTORE_LEDGER; ledgerSession = session.key; }
}

type MonitorEngine = Awaited<ReturnType<typeof getEngineForTransport>>;

type SlotLoadOutcome =
  | { kind: 'loaded'; index: number }
  | { kind: 'absent' }
  | { kind: 'unconfirmed' };

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve: () => void) => setTimeout(resolve, ms));

/**
 * Read the engine's chain until it ANSWERS (or the deadline passes → null).
 * masterMonitor.* RPCs queue FIFO on the engine's message thread (they are not
 * in the stall fail-fast set), so an answered read ran after every earlier
 * request, including a load the transport already gave up on.
 */
async function readBackChain(
  engine: MonitorEngine,
  session: MonitorSession,
  options: ApplyPersistedChainOptions
): Promise<MasterMonitorFxEntry[] | null> {
  const deadline = Date.now() + (options.readbackDeadlineMs ?? READBACK_DEADLINE_MS);
  for (;;) {
    const listed = await monitorCall(session, () => engine.listMasterMonitorFx());
    if (listed.ok && listed.data) {
      return listed.data.available ? (listed.data.fx ?? []) : [];
    }
    if (Date.now() >= deadline) return null;
    await sleep(options.readbackPollMs ?? READBACK_POLL_MS);
  }
}

/**
 * Load one slot. A failed or timed-out load is NOT a missing plugin: the
 * engine's own chain decides (the 2026-09-27 VSX regression was a timeout the
 * engine went on to finish). Never re-issued: a second load would stack a copy.
 */
async function loadSlot(
  engine: MonitorEngine,
  session: MonitorSession,
  pluginId: string,
  expectedIndex: number,
  options: ApplyPersistedChainOptions
): Promise<SlotLoadOutcome> {
  const loaded = await monitorCall(session, () => engine.loadMasterMonitorFx(pluginId));
  if (loaded.ok && typeof loaded.data?.index === 'number') {
    return { kind: 'loaded', index: loaded.data.index };
  }

  const live = await readBackChain(engine, session, options);
  if (live === null) return { kind: 'unconfirmed' };
  const landed = live.find(
    (entry: MasterMonitorFxEntry): boolean =>
      entry.index === expectedIndex && entry.pluginId === pluginId
  );
  if (landed) {
    console.log(
      `[MasterMonitor] ${pluginId}: the load RPC failed (${loaded.error ?? 'no result'}) but the engine has it at index ${landed.index}; restoring its saved state`
    );
    return { kind: 'loaded', index: landed.index };
  }
  return { kind: 'absent' };
}

async function runRestore(session: MonitorSession, options: ApplyPersistedChainOptions): Promise<ApplyPersistedChainResult> {
  selectLedgerSession(session);
  const persisted = readPersistedChain();
  const engine = await getEngineForTransport();

  const status = await monitorCall(session, () => engine.getMasterMonitorStatus());
  if (!status.ok || !status.data) {
    // A failed probe says nothing about the chain: keep the ledger.
    return { restored: 0, missing: [], available: false };
  }
  if (!status.data.available) {
    // The engine's own answer: no chain this session, nothing to protect.
    restoreLedger = EMPTY_MONITOR_RESTORE_LEDGER;
    return { restored: 0, missing: [], available: false };
  }
  // Older cores meter the master but advertise every monitor FX method as EARLY. Keep the meter usable.
  if (!session.supportsFx) return { restored: 0, missing: [], available: true };
  if (status.data.fxCount > 0) {
    // Only an EMPTY engine chain rehydrates. Reloading a populated chain
    // re-instantiates every plugin (an audible gap, slow for convolution
    // room correction) and must never stack a second copy.
    return { restored: 0, missing: [], available: true, alreadyPopulated: true };
  }
  // Start from a known-empty chain so a re-apply cannot double-load.
  const cleared = await monitorCall(session, () => engine.clearMasterMonitorFx());
  if (!cleared.ok || cleared.data?.success === false) {
    // No confirmed empty baseline: do not stack loads or let a later snapshot discard saved entries.
    restoreLedger = { protectedSlots: [], unconfirmed: [], absent: persisted.fx.map((slot, persistedPosition) => ({ slot, persistedPosition })) };
    return { restored: 0, missing: [], available: false };
  }

  const ledger: MonitorRestoreLedger = { protectedSlots: [], absent: [], unconfirmed: [] };
  const missing: string[] = [];
  const stateUnapplied: string[] = [];
  const unconfirmed: string[] = [];
  let restored = 0;
  let nextIndex = 0;
  let engineUnresponsive = false;

  for (let position = 0; position < persisted.fx.length; position += 1) {
    const slot = persisted.fx[position];
    const label = slot.name || slot.pluginId;

    if (engineUnresponsive) {
      // Don't pile more loads onto an engine that stopped answering.
      ledger.absent.push({ persistedPosition: position, slot });
      missing.push(label);
      continue;
    }

    const outcome = await loadSlot(engine, session, slot.pluginId, nextIndex, options);
    if (outcome.kind === 'absent') {
      ledger.absent.push({ persistedPosition: position, slot });
      missing.push(label);
      continue;
    }
    if (outcome.kind === 'unconfirmed') {
      ledger.unconfirmed.push({ expectedIndex: nextIndex, persistedPosition: position, slot });
      missing.push(label);
      unconfirmed.push(label);
      engineUnresponsive = true;
      continue;
    }

    const index = outcome.index;
    nextIndex = index + 1;

    if (slot.state) {
      // Applied only once the load is confirmed. Anything short of a
      // confirmed success protects the saved state from the next capture:
      // the engine is running this plugin at its defaults.
      const applied = await monitorCall(session, () => engine.setMasterMonitorFxState(index, slot.state!));
      if (!applied.ok || applied.data?.success === false) {
        ledger.protectedSlots.push({ liveIndex: index, slot });
        stateUnapplied.push(label);
      }
    }
    if (slot.enabled === false) {
      await monitorCall(session, () => engine.setMasterMonitorFxEnabled(index, false));
    }
    restored += 1;
  }

  session.check();
  restoreLedger = ledger;
  await syncMonitorChannels();
  session.check();

  if (missing.length > 0) {
    console.warn(
      `[MasterMonitor] ${missing.length} plugin(s) could not be restored: ${missing.join(', ')} (saved entries kept)`
    );
  }
  if (stateUnapplied.length > 0) {
    console.warn(
      `[MasterMonitor] Saved state NOT applied for ${stateUnapplied.join(', ')} (running at defaults; the saved state is kept)`
    );
  }
  return {
    restored,
    missing,
    available: true,
    ...(stateUnapplied.length > 0 ? { stateUnapplied } : {}),
    ...(unconfirmed.length > 0 ? { unconfirmed } : {}),
  };
}

/**
 * Rebuild the engine's chain from what is persisted. Called when the monitor
 * strip finds the engine chain EMPTY (boot, an engine restart).
 *
 * Every slot's load is confirmed before its saved state is applied: a load the
 * transport timed out on is read back from the engine's own chain. Slots that
 * do not fully land are recorded so a later capture keeps their saved entry.
 * Concurrent callers share one restore; a populated chain is left alone.
 */
export function applyPersistedChain(
  options: ApplyPersistedChainOptions = {}
): Promise<ApplyPersistedChainResult> {
  const session = monitorSession();
  if (!session) return Promise.resolve({ restored: 0, missing: [], available: false });
  if (restoreInFlight?.key === session.key) return restoreInFlight.promise;
  const run = inMonitorSession(session, async (): Promise<ApplyPersistedChainResult> => {
    try { return await runRestore(session, options); }
    catch (error) {
      if (error instanceof MonitorFxUnsupportedError) return { restored: 0, missing: [], available: true };
      if (error instanceof CoreOperationCancelledError) return { restored: 0, missing: [], available: false };
      throw error;
    }
  });
  const pending = { key: session.key, promise: run };
  restoreInFlight = pending;
  void run.finally(() => { if (restoreInFlight === pending) restoreInFlight = null; }).catch(() => undefined);
  return run;
}

export interface CaptureChainOptions {
  /**
   * The user mutation that prompted this capture (drawer or agent tool).
   * Omitted = a snapshot (drawer / editor close): slots the restore could not
   * land keep their persisted entries.
   */
  mutation?: MasterMonitorMutation;
}

/**
 * Snapshot the engine's live chain (including each plugin's own state) into
 * electron-store. Called after every mutation and when an editor closes, so a
 * calibration profile picked in SoundID's UI survives a restart.
 *
 * It never writes a partial or lossy chain: it waits for an in-flight
 * restore, skips the write when the engine does not answer or a slot's state
 * cannot be read, keeps the SAVED state of a slot the restore could not apply
 * it to, and keeps a slot whose load failed until a real user mutation.
 */
export async function captureChainToStore(options: CaptureChainOptions = {}): Promise<void> {
  const session = monitorSession();
  if (!session || !session.supportsFx) return;
  try {
    await inMonitorSession(session, async () => {
      const pending = restoreInFlight;
      if (pending?.key === session.key) await pending.promise.catch((): undefined => undefined);
      session.check();
      // A restore may have discovered an unsupported chain despite an optimistic inventory.
      if (monitorFxRefused(session)) return;
      selectLedgerSession(session);

      const engine = await getEngineForTransport();
      const listed = await monitorCall(session, () => engine.listMasterMonitorFx());
      if (!listed.ok || !listed.data?.available) return;
      const entries: MasterMonitorFxEntry[] = listed.data.fx ?? [];

      let ledger = restoreLedger;
      if (options.mutation) ledger = applyMutationToLedger(ledger, options.mutation);
      ledger = settleUnconfirmed(ledger, entries);
      // A real user mutation retires slots the restore could not land.
      if (options.mutation) ledger = { ...ledger, absent: [] };

      const located = locateProtectedSlots(ledger, entries);
      if (!located) {
        restoreLedger = ledger;
        console.warn(
          '[MasterMonitor] Not saving the chain: a slot running without its saved state cannot be told apart from another copy of the same plugin'
        );
        return;
      }
      restoreLedger = located.ledger;

      const withState: Array<{ entry: MasterMonitorFxEntry; state?: string }> = [];
      for (const entry of entries) {
        if (located.byIndex.has(entry.index)) {
          withState.push({ entry });
          continue;
        }
        const stateResult = await monitorCall(session, () => engine.getMasterMonitorFxState(entry.index));
        if (!stateResult.ok) {
          console.warn(
            `[MasterMonitor] Not saving the chain: could not read the state of '${entry.name}' (${stateResult.error ?? 'unknown error'})`
          );
          return;
        }
        withState.push({ entry, state: stateResult.data?.state || undefined });
      }

      session.check();
      writePersistedChain({
        version: 1,
        fx: assemblePersistedChain(withState, located.byIndex, located.ledger.absent),
      });
    });
  } catch (error) {
    console.warn('[MasterMonitor] Failed to capture chain to store:', error);
  }
}
