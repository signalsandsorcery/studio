export interface WhenQuiet {
  /** Something changed. */
  changed(reason: string): void;
  stop(): void;
}

/**
 * Runs `run` once for many changes: `quietMs` after the last one, but no later than `atMostMs` after the first. An agent
 * that works for a minute without a pause would otherwise hold the page back for that minute. Two runs never overlap:
 * what changes during one is read by the next, which waits for it, so a slow run is not started over and over.
 */
export function whenQuiet(run: (reason: string) => Promise<unknown>, quietMs = 500, atMostMs = 1_000): WhenQuiet {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let first: number | undefined;
  let last = '';
  let running = false, stopped = false;
  const arm = (): void => {
    if (first === undefined || running || stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      first = undefined;
      running = true;
      void run(last).catch((error: unknown) => console.error(`[whenQuiet] after ${last}:`, error)).finally(() => {
        running = false;
        if (first !== undefined) first = Date.now();
        arm();
      });
    }, Math.max(0, Math.min(quietMs, first + atMostMs - Date.now())));
  };
  return {
    changed(reason) { last = reason; first ??= Date.now(); arm(); },
    stop() { stopped = true; clearTimeout(timer); },
  };
}
