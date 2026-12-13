/**
 * Per-key in-flight call deduplication.
 *
 * When two callers race to invoke the same expensive operation (keyed by
 * a string id), this helper promotes both to the SAME underlying promise:
 * the first call runs `compute()`, subsequent calls await its result and
 * receive the same value back.
 *
 * Used by the transition regenerate IPC handlers in `src/main/ipc.ts` to
 * collapse fast double-clicks of "Regenerate" into a single backend run —
 * before this, the second click would race past the renderer's button
 * disable into the singleton render lock, get rejected with
 * `ConcurrentTransitionRenderError`, and surface a confusing
 * "Render in progress" toast for a render the user just kicked off.
 *
 * Semantics:
 *   - The first caller for a given key runs `compute()`. Result is stored
 *     and returned.
 *   - Concurrent callers for the SAME key share the original promise.
 *     `deduper.dedupedFlag` is set on the followers' return value so the
 *     caller can distinguish a fresh run from a coalesced one.
 *   - The registry entry is removed once the promise settles (resolve or
 *     reject) — the next call after completion runs fresh.
 *   - Different keys do NOT share work; each gets its own slot.
 *   - Rejections propagate to all waiters identically.
 */

export interface DedupedCallTracker<TResult extends object> {
  /** Returns true if a call is currently in flight for `key`. */
  hasInFlight(key: string): boolean;
  /** Number of distinct keys with in-flight calls. */
  size(): number;
  /**
   * Run `compute()` for `key`, deduping concurrent calls. Followers
   * receive `{ ...originalResult, [dedupedFlag]: true }` so they can be
   * distinguished from the originator.
   */
  run(key: string, compute: () => Promise<TResult>): Promise<TResult>;
}

export function createInFlightDeduper<TResult extends object>(
  dedupedFlag: keyof TResult,
): DedupedCallTracker<TResult> {
  const inFlight = new Map<string, Promise<TResult>>();

  return {
    hasInFlight(key: string): boolean {
      return inFlight.has(key);
    },
    size(): number {
      return inFlight.size;
    },
    async run(key: string, compute: () => Promise<TResult>): Promise<TResult> {
      const existing = inFlight.get(key);
      if (existing) {
        const result = await existing;
        // Spread so we don't mutate the original — multiple followers
        // may all flag separately.
        return { ...result, [dedupedFlag]: true } as TResult;
      }
      const promise = (async (): Promise<TResult> => compute())();
      inFlight.set(key, promise);
      try {
        return await promise;
      } finally {
        inFlight.delete(key);
      }
    },
  };
}
