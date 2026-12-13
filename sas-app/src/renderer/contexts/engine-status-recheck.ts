/**
 * S-663: how soon the renderer reads the audio engine status again, by the status it last read.
 *
 * The regular poll is every 30 s. A status that is not settled is read again sooner, so an engine start or swap
 * that has finished shows as running within seconds, and a one-off miss does not hold "Connection Error" on screen
 * for half a minute. A real failure keeps answering 'error' on every re-read, so it keeps showing.
 */
import { useEffect, useState } from 'react';

/** The audio engine statuses the main process reports (`setup:check-audio-engine`). */
export type EngineStatusKind = 'checking' | 'running' | 'stopped' | 'error' | 'starting';

/** The quick re-read cadence for an unsettled status. */
export const ENGINE_STATUS_RECHECK_MS = 3000;

/** Null: settled ('running', 'stopped', or the first read still pending); the regular 30 s poll covers it. */
export function engineStatusRecheckDelayMs(status: EngineStatusKind): number | null {
  return status === 'starting' || status === 'error' ? ENGINE_STATUS_RECHECK_MS : null;
}

/** The fields a status read sets (ConnectionContext's AudioEngineStatus without the event-driven graphReady). */
export interface EngineStatusFields {
  status: EngineStatusKind;
  pid?: number;
  port?: number;
  version?: string;
  error?: string;
}

/** Red team NIT 2: does a read change what is shown? Equal reads keep the previous object (no re-render). */
export function sameEngineStatusFields(a: EngineStatusFields, b: EngineStatusFields): boolean {
  return a.status === b.status && a.pid === b.pid && a.port === b.port && a.version === b.version && a.error === b.error;
}

/**
 * The quick re-read chain. While `status` is unsettled, one timer at a time re-reads it; each finished read (or a
 * tick skipped because polling is suspended, red team NIT 1) bumps a counter that arms the next timer, so the chain
 * runs on even when the read returns the same fields and the state object does not change (NIT 2). A status change
 * re-runs the effect (the old timer is cleared: never two timers); a settled status ends the chain.
 */
export function useEngineStatusRecheck(
  status: EngineStatusKind,
  refresh: () => Promise<unknown>,
  suspendedRef: { readonly current: boolean },
): void {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const delayMs = engineStatusRecheckDelayMs(status);
    if (delayMs === null) return undefined;
    let cancelled = false;
    const rearm = (): void => {
      if (!cancelled) setTick((t: number): number => t + 1);
    };
    const timer = setTimeout((): void => {
      if (suspendedRef.current) {
        rearm();
        return;
      }
      void refresh().catch((): void => undefined).finally(rearm);
    }, delayMs);
    return (): void => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [status, tick, refresh, suspendedRef]);
}
