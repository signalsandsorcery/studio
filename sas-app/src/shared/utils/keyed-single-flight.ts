/**
 * Keyed single-flight (in-flight coalescer). Electron-free + framework-free so it
 * unit-tests trivially and works in the renderer.
 *
 * Used to collapse the renderer's `synth-track:load-to-engine` re-trigger storm:
 * multiple React effects (deferred-load, mount/scene-change, mutation reload) can
 * all fire a load for the SAME scene near-simultaneously. Routing them through one
 * coalescer means concurrent calls for a key share a SINGLE in-flight operation
 * (and its result) instead of each kicking off a full engine reload — which also
 * shrinks the window for the projectLoad-vs-load race that corrupts engine ids.
 */
export interface KeyedSingleFlight<T> {
  /**
   * Run `fn` for `key`. If a call for `key` is already in flight, return that
   * same promise instead of starting a second one. The slot frees when the
   * in-flight call settles (resolve OR reject), so the next call runs fresh.
   */
  run(key: string, fn: () => Promise<T>): Promise<T>;
  /**
   * Like `run`, but the result is guaranteed to come from an execution of `fn`
   * that STARTED at or after this call. Use after a mutation: plain `run` can
   * hand back an in-flight operation that began BEFORE the mutation committed
   * (e.g. an engine load that never saw the just-added track). If a run is in
   * flight, exactly ONE follow-up is chained after it settles; concurrent
   * `runFresh` callers share that follow-up.
   */
  runFresh(key: string, fn: () => Promise<T>): Promise<T>;
  /** Number of keys currently in flight (for tests / diagnostics). */
  inFlightCount(): number;
}

export function createKeyedSingleFlight<T>(): KeyedSingleFlight<T> {
  const inFlight = new Map<string, Promise<T>>();
  const freshFollowUp = new Map<string, Promise<T>>();

  // Start fn now and own the in-flight slot until it settles (even on
  // rejection) so a later genuine re-trigger isn't permanently suppressed. The
  // identity check protects a chained follow-up's slot from being deleted by
  // its predecessor's cleanup.
  const start = (key: string, fn: () => Promise<T>): Promise<T> => {
    const p = (async () => fn())().finally(() => {
      if (inFlight.get(key) === p) inFlight.delete(key);
    });
    inFlight.set(key, p);
    return p;
  };

  return {
    run(key: string, fn: () => Promise<T>): Promise<T> {
      const existing = inFlight.get(key);
      if (existing) return existing;
      return start(key, fn);
    },
    runFresh(key: string, fn: () => Promise<T>): Promise<T> {
      const existing = inFlight.get(key);
      if (!existing) return start(key, fn);
      const pending = freshFollowUp.get(key);
      if (pending) return pending;
      const followUp = existing
        // The follow-up must start even when the current run failed — freshness
        // is about start time, not the predecessor's outcome.
        .then(() => undefined, () => undefined)
        .then(() => {
          freshFollowUp.delete(key);
          return start(key, fn);
        });
      freshFollowUp.set(key, followUp);
      return followUp;
    },
    inFlightCount(): number {
      return inFlight.size;
    },
  };
}
