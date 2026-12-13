/**
 * Engine Load Coordinator
 *
 * Central registry for in-flight track-load operations (synth, audio, sample,
 * transition). Lets workflow gates wait for every track in a scene to finish
 * loading to the engine before proceeding, instead of racing track creation
 * against playback.
 *
 * See Section 8 gate table in docs-ai-planning/ai-orchestration-design.md —
 * this backs the `tracks_loaded` gate exposed by src/main/workflows/gates.ts.
 *
 * Lifecycle:
 *   - A load site calls `beginLoad(type)` when it starts and receives a token.
 *   - On completion (success OR failure) it calls `endLoad(token)`.
 *   - Callers needing readiness call `waitAll({ types, timeoutMs })`.
 *
 * The API is deliberately minimal; setup-handlers.ts and other existing
 * chokepoints can adopt it incrementally. Sites that don't register are
 * invisible to the coordinator — `waitAll` returns immediately if nothing
 * is currently tracked, which is safe: a gate's job is to block until known
 * in-flight loads settle, not to assert no load could ever start.
 */

export type EngineLoadType = 'synth' | 'audio' | 'sample' | 'transition';

interface PendingLoad {
  readonly type: EngineLoadType;
  readonly promise: Promise<void>;
  resolve: () => void;
}

/** Token returned by beginLoad — pass back to endLoad to settle the promise. */
export interface EngineLoadToken {
  readonly id: number;
}

class EngineLoadCoordinator {
  private nextId = 1;
  private readonly pending = new Map<number, PendingLoad>();

  /**
   * Register the start of a load. Must be paired with exactly one endLoad().
   */
  beginLoad(type: EngineLoadType): EngineLoadToken {
    const id = this.nextId++;
    let resolveFn: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });
    this.pending.set(id, { type, promise, resolve: resolveFn });
    return { id };
  }

  /**
   * Settle a previously-registered load. Safe to call multiple times / with
   * an unknown token — only the first call for a given id has any effect.
   */
  endLoad(token: EngineLoadToken): void {
    const entry = this.pending.get(token.id);
    if (!entry) return;
    this.pending.delete(token.id);
    entry.resolve();
  }

  /**
   * Wait for all currently-in-flight loads (optionally filtered by type) to
   * complete. Resolves true on success, false on timeout.
   *
   * If nothing is in-flight, resolves true immediately.
   */
  async waitAll(options?: {
    types?: readonly EngineLoadType[];
    timeoutMs?: number;
  }): Promise<boolean> {
    const typesFilter = options?.types ? new Set(options.types) : null;
    const snapshot = Array.from(this.pending.values()).filter((p) =>
      typesFilter ? typesFilter.has(p.type) : true,
    );

    if (snapshot.length === 0) return true;

    const timeoutMs = options?.timeoutMs ?? 10_000;
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      const allDone = Promise.all(snapshot.map((p) => p.promise)).then(() => true);
      return await Promise.race([allDone, timeout]);
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  /** Diagnostic — how many loads are currently in-flight. */
  inFlightCount(type?: EngineLoadType): number {
    if (!type) return this.pending.size;
    let n = 0;
    for (const p of this.pending.values()) if (p.type === type) n += 1;
    return n;
  }

  /** Test-only — drop all state. */
  _resetForTests(): void {
    for (const p of this.pending.values()) p.resolve();
    this.pending.clear();
    this.nextId = 1;
  }
}

export const engineLoadCoordinator = new EngineLoadCoordinator();
