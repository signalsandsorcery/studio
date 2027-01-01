/**
 * useMasterMonitor — state for the global, MONITOR-ONLY output FX chain.
 *
 * Owns the chain list, the FX picker's plugin list, and the pre-chain stereo
 * meter poll. Mirrors the SDK's `useTrackExternalFx`/`usePanelBus` shape so the
 * markup in `MasterStrip`/`MasterFxDrawer` reads like the rest of the app's FX
 * surfaces.
 *
 * Meter cadence: ~30Hz while a deck is playing, ~2Hz while only the arrangement
 * plays (its editor has its own meters), and NOTHING otherwise — nothing
 * playing, the strip off screen (its row collapsed), or the window hidden
 * (S-228, D-095: the old idle 2Hz poll ran all session long). A permanent 30Hz
 * renderer→main→engine round-trip was previously the dominant idle-overhead
 * source in this app — do not "simplify" this into an ungated interval.
 *
 * Levels live OFF React state (S-296): the poll writes a small store (`levelSource`) that only the meter
 * subscribes to, so a 30 Hz poll re-renders nothing — before, every poll re-rendered LoopWorkstation.
 *
 * Availability SELF-HEALS (S-043). On 2026-09-27 a ~31 s engine stall at boot
 * (VSX falling back from the plugin sandbox) timed out the one chain read this
 * hook made, and the strip hid until the next mount: Steve lost the button his
 * VSX lives behind. Now:
 *   - a FAILED probe/read (`retryable`, or a thrown invoke) is never taken as
 *     "unavailable": only the engine's own answer hides the strip;
 *   - a failed probe re-probes on a bounded backoff (1/2/4/8/15 s), and every
 *     engine `projectLoaded` re-probes with a fresh budget (the S-019
 *     usePanelBus recovery shape);
 *   - a chain-changed engine event (`masterMonitorChanged`, any source, incl. a
 *     load that finished late) re-reads the chain;
 *   - a failed chain read keeps a strip that getStatus said was available.
 * Only an EMPTY engine chain is rehydrated (main enforces that too, and shares
 * one restore between concurrent callers), so a re-probe can never double-load.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  MasterMonitorFxEntry,
  MasterMonitorLevels,
} from '../../shared/types/master-monitor.types';
import { MASTER_MONITOR_LEVEL_FLOOR_DB } from '../../shared/types/master-monitor.types';
import type { InstrumentDescriptor } from '../../shared/types/plugin-sdk.types';
import { isArrangementPlaying, onArrangementPlayingChange } from '../services/compose-activity';
import { createMasterLevelsStore, type MasterLevelsSource, type MasterLevelsStore } from './master-levels-store';

/** ~30Hz while playing — smooth enough to read transients. */
const ACTIVE_POLL_MS = 33;
/** ~2Hz while only the arrangement plays (the cadence it always had). */
const ARRANGEMENT_POLL_MS = 500;

/** Re-probe backoff after a failed probe; once spent, the next engine event re-arms it. */
export const MASTER_MONITOR_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 15000];
/** Settle after an engine event (a project load fires several) before re-probing. */
export const MASTER_MONITOR_SIGNAL_SETTLE_MS = 500;
/** Coalesce chain-changed events (a restore fires a clear plus one per load). */
const CHANGE_DEBOUNCE_MS = 250;
/** While the plug-ins are scanned, their list is asked for again this often. */
const FX_LIST_AGAIN_MS = 2000;

type ProbeOutcome = 'ready' | 'unavailable' | 'failed';

/**
 * Subscribe without trusting the bridge: a missing event API (an older
 * preload, a test harness) must cost the self-heal, never the strip.
 */
function subscribeSafely(register: () => (() => void) | undefined): () => void {
  try {
    const off = register();
    return typeof off === 'function' ? off : (): void => undefined;
  } catch {
    return (): void => undefined;
  }
}

const FLOOR: MasterMonitorLevels = {
  leftDb: MASTER_MONITOR_LEVEL_FLOOR_DB,
  rightDb: MASTER_MONITOR_LEVEL_FLOOR_DB,
  active: false,
};

export interface UseMasterMonitorOptions {
  /** True while any deck is playing — drives the meter poll cadence. */
  playing: boolean;
  /** S-228: false while the strip is off screen (its row collapsed): no meter poll. Default true. */
  visible?: boolean;
}

/** S-228: the window is visible (a hidden window polls nothing). */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState<boolean>(typeof document === 'undefined' || !document.hidden);
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const update = (): void => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  return visible;
}

/** S-228: the arrangement owns playback (compose-activity, set by the arrangement editor). */
export function useArrangementPlaying(): boolean {
  const [playing, setPlaying] = useState<boolean>(isArrangementPlaying());
  useEffect(() => {
    setPlaying(isArrangementPlaying());
    return onArrangementPlayingChange(setPlaying);
  }, []);
  return playing;
}

export interface UseMasterMonitorResult {
  /**
   * False when the ENGINE says it has no monitor chain (or before the first
   * answer). A failed probe never sets it: the hook re-probes instead.
   */
  available: boolean;
  fx: MasterMonitorFxEntry[];
  /**
   * The latest levels, read LIVE (a getter on the store: it never subscribes anything to a render).
   * To draw a meter, subscribe to `levelSource` instead (S-296).
   */
  readonly levels: MasterMonitorLevels;
  /** S-296: the meter's live source — the poll writes it, the meter subscribes; no React state involved. */
  levelSource: MasterLevelsSource;
  availableFx: InstrumentDescriptor[];
  fxLoading: boolean;
  /** Non-fatal message from the last mutation (e.g. a plugin that failed to load). */
  lastError: string | null;
  reload: () => Promise<void>;
  refreshAvailableFx: () => void;
  addFx: (pluginId: string) => void;
  removeFx: (index: number) => void;
  moveFx: (fromIndex: number, toIndex: number) => void;
  setFxEnabled: (index: number, enabled: boolean) => void;
  showFxEditor: (index: number) => void;
  /** Persist whatever a plugin's own editor changed. Call when the drawer closes. */
  captureState: () => void;
}

export function useMasterMonitor({ playing, visible = true }: UseMasterMonitorOptions): UseMasterMonitorResult {
  const [available, setAvailable] = useState(false);
  const [fx, setFx] = useState<MasterMonitorFxEntry[]>([]);
  // S-296: levels are NOT React state — one store per hook instance, written by the poll below.
  const levelStoreRef = useRef<MasterLevelsStore | null>(null);
  if (levelStoreRef.current === null) levelStoreRef.current = createMasterLevelsStore(FLOOR);
  const levelStore = levelStoreRef.current;
  const [availableFx, setAvailableFx] = useState<InstrumentDescriptor[]>([]);
  const [fxLoading, setFxLoading] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  const availableRef = useRef(false);
  const mountedRef = useRef(true);
  /** Set by the mount effect: schedule a re-probe after a failed read. */
  const scheduleRetryRef = useRef<() => void>(() => undefined);

  const setAvailability = useCallback((next: boolean): void => {
    availableRef.current = next;
    setAvailable(next);
  }, []);

  /**
   * Read the chain. True when the engine ANSWERED (it may say the chain is
   * gone). False when the read itself failed: the strip and the last list stay.
   */
  const readChain = useCallback(async (): Promise<boolean> => {
    let result: Awaited<ReturnType<typeof window.electronAPI.masterMonitor.listFx>>;
    try {
      result = await window.electronAPI.masterMonitor.listFx();
    } catch {
      return false;
    }
    if (!mountedRef.current) return true;
    if (result.retryable === true) return false;
    if (!result.available) {
      setAvailability(false);
      setFx([]);
      return true;
    }
    setAvailability(true);
    setFx(result.fx ?? []);
    return true;
  }, [setAvailability]);

  const reload = useCallback(async (): Promise<void> => {
    const answered = await readChain();
    if (!answered) scheduleRetryRef.current();
  }, [readChain]);

  /**
   * One availability probe. Rehydrates the persisted chain only into an EMPTY
   * engine chain: reloading a populated one would tear down and re-instantiate
   * every plugin (an audible gap, slow for convolution room correction).
   */
  const probe = useCallback(async (): Promise<ProbeOutcome> => {
    let status: Awaited<ReturnType<typeof window.electronAPI.masterMonitor.getStatus>>;
    try {
      status = await window.electronAPI.masterMonitor.getStatus();
    } catch {
      return 'failed';
    }
    if (!mountedRef.current) return 'ready';
    if (status.retryable === true) return 'failed';
    if (!status.available) {
      setAvailability(false);
      setFx([]);
      return 'unavailable';
    }
    setAvailability(true);

    if (status.fxCount === 0) {
      let applied: Awaited<ReturnType<typeof window.electronAPI.masterMonitor.applyPersisted>>;
      try {
        applied = await window.electronAPI.masterMonitor.applyPersisted();
      } catch {
        return 'failed';
      }
      if (!mountedRef.current) return 'ready';
      // The restore did not run (its own engine probe failed): try again.
      if (!applied.available) return 'failed';
    }
    return (await readChain()) ? 'ready' : 'failed';
  }, [readChain, setAvailability]);

  // Probe on mount, then keep availability honest: bounded backoff after a
  // failed probe, a fresh budget on every engine project load, and a chain
  // re-read whenever the engine reports the chain changed.
  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let changeTimer: ReturnType<typeof setTimeout> | null = null;
    let running = false;
    let rerun = false;

    const arm = (delayMs: number): void => {
      if (timer) clearTimeout(timer);
      timer = setTimeout((): void => {
        timer = null;
        void run();
      }, delayMs);
    };

    const scheduleRetry = (): void => {
      if (disposed || timer) return; // one pending attempt at a time
      if (attempt >= MASTER_MONITOR_RETRY_DELAYS_MS.length) return; // wait for an engine event
      arm(MASTER_MONITOR_RETRY_DELAYS_MS[attempt]);
      attempt += 1;
    };

    // Never two probes at once: a request during a probe re-runs it after.
    const run = async (): Promise<void> => {
      if (disposed) return;
      if (running) {
        rerun = true;
        return;
      }
      running = true;
      let outcome: ProbeOutcome = 'failed';
      try {
        do {
          rerun = false;
          outcome = await probe();
        } while (rerun && !disposed);
      } finally {
        running = false;
      }
      if (disposed) return;
      if (outcome === 'failed') {
        scheduleRetry();
      } else {
        attempt = 0;
      }
    };

    /** An engine event: fresh budget, short settle, then probe. */
    const signal = (): void => {
      if (disposed) return;
      attempt = 0;
      arm(MASTER_MONITOR_SIGNAL_SETTLE_MS);
    };

    scheduleRetryRef.current = scheduleRetry;
    void run();

    /** The engine changed the chain (any source, incl. a load that finished late). */
    const onChainChanged = (): void => {
      if (disposed) return;
      if (!availableRef.current) {
        // A chain we believed absent just changed: re-probe.
        signal();
        return;
      }
      if (changeTimer) clearTimeout(changeTimer);
      changeTimer = setTimeout((): void => {
        changeTimer = null;
        void reload();
      }, CHANGE_DEBOUNCE_MS);
    };

    const offProjectLoaded = subscribeSafely(() =>
      window.electronAPI.engine.onProjectLoaded((): void => signal())
    );
    const offChanged = subscribeSafely(() =>
      window.electronAPI.masterMonitor.onChanged(onChainChanged)
    );

    return () => {
      disposed = true;
      mountedRef.current = false;
      scheduleRetryRef.current = () => undefined;
      if (timer) clearTimeout(timer);
      if (changeTimer) clearTimeout(changeTimer);
      offProjectLoaded();
      offChanged();
    };
  }, [probe, reload]);

  // FX picker list — loaded once the strip is known to be usable. The first scan of a computer's plug-ins may still run
  // then: it is asked for again until that is done.
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    let again: ReturnType<typeof setTimeout> | undefined;
    const load = async (): Promise<void> => {
      setFxLoading(true);
      let notReady = false;
      try {
        const result = await window.electronAPI.masterMonitor.listAvailableFx();
        notReady = result.notReady === true;
        if (!cancelled) setAvailableFx(result.fx ?? []);
      } catch {
        if (!cancelled) setAvailableFx([]);
      }
      if (cancelled) return;
      if (notReady) again = setTimeout(() => void load(), FX_LIST_AGAIN_MS);
      else setFxLoading(false);
    };
    void load();
    return () => {
      cancelled = true;
      clearTimeout(again);
    };
  }, [available]);

  const refreshAvailableFx = useCallback((): void => {
    void (async () => {
      setFxLoading(true);
      try {
        const result = await window.electronAPI.masterMonitor.rescanAvailableFx();
        setAvailableFx(result.fx ?? []);
      } catch {
        /* keep the previous list — a failed rescan should not empty the picker */
      } finally {
        setFxLoading(false);
      }
    })();
  }, []);

  // Meter poll. Recursive setTimeout (not setInterval) so a slow engine round
  // trip can never queue up behind itself. S-228: runs only while something
  // plays AND the meter can be seen; otherwise the meter rests at the floor.
  const documentVisible = useDocumentVisible();
  const arrangementPlaying = useArrangementPlaying();
  const pollMs = !available || !visible || !documentVisible ? null : playing ? ACTIVE_POLL_MS : arrangementPlaying ? ARRANGEMENT_POLL_MS : null;
  useEffect(() => {
    if (pollMs === null) {
      levelStore.set(FLOOR);
      return undefined;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const tick = async (): Promise<void> => {
      if (stopped) return;
      try {
        const next = await window.electronAPI.masterMonitor.getLevels();
        if (!stopped) levelStore.set(next);
      } catch {
        if (!stopped) levelStore.set(FLOOR);
      }
      if (!stopped) {
        timer = setTimeout(tick, pollMs);
      }
    };
    void tick();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [pollMs, levelStore]);

  /**
   * Every mutation re-reads the chain afterwards. Indices are positional and
   * shift on remove/reorder, so the engine's list is the only trustworthy
   * source — never patch local state optimistically here.
   */
  const mutate = useCallback(
    (fn: () => Promise<{ success: boolean; error?: string }>): void => {
      void (async () => {
        try {
          const result = await fn();
          setLastError(result.success ? null : (result.error ?? 'Operation failed'));
        } catch (error) {
          setLastError(error instanceof Error ? error.message : String(error));
        }
        await reload();
      })();
    },
    [reload]
  );

  const addFx = useCallback(
    (pluginId: string): void => {
      mutate(() => window.electronAPI.masterMonitor.loadFx(pluginId));
    },
    [mutate]
  );

  const removeFx = useCallback(
    (index: number): void => {
      mutate(() => window.electronAPI.masterMonitor.removeFx(index));
    },
    [mutate]
  );

  const moveFx = useCallback(
    (fromIndex: number, toIndex: number): void => {
      mutate(() => window.electronAPI.masterMonitor.moveFx(fromIndex, toIndex));
    },
    [mutate]
  );

  const setFxEnabled = useCallback(
    (index: number, enabled: boolean): void => {
      mutate(() => window.electronAPI.masterMonitor.setFxEnabled(index, enabled));
    },
    [mutate]
  );

  const showFxEditor = useCallback((index: number): void => {
    void (async () => {
      try {
        const result = await window.electronAPI.masterMonitor.showFxEditor(index);
        setLastError(result.success ? null : (result.error ?? 'The window of this effect did not open.'));
      } catch (error) {
        setLastError(error instanceof Error ? error.message : String(error));
      }
    })();
  }, []);

  const captureState = useCallback((): void => {
    if (!availableRef.current) return;
    void window.electronAPI.masterMonitor.captureState().catch(() => {
      /* best-effort persistence */
    });
  }, []);

  return {
    available,
    fx,
    get levels(): MasterMonitorLevels {
      return levelStore.get();
    },
    levelSource: levelStore,
    availableFx,
    fxLoading,
    lastError,
    reload,
    refreshAvailableFx,
    addFx,
    removeFx,
    moveFx,
    setFxEnabled,
    showFxEditor,
    captureState,
  };
}
