/**
 * RenderStateService — Phase 3 #3 scaffold.
 *
 * Single source of truth for "is this content's render NONE / RENDERING /
 * READY / STALE" — the answer that every play path needs before it can
 * load the WAV into SimpleLoopPlayer or unmute the legacy engine tracks.
 *
 * Today the deck:play handler in src/main/ipc.ts duplicates this lookup
 * for the loop-a vs loop-b paths with subtly different filters
 * (loop-a uses BPM-only; loop-b uses BPM AND length_bars). Centralizing
 * the lookup behind one service:
 *   1. Removes the duplication and drift risk.
 *   2. Lets us implement R6.4 (auto-render-then-play) once — the §F
 *      `it.todo` markers point at this service for the resolution.
 *   3. Provides a single push channel for render-status UI feedback.
 *
 * STATUS: Scaffold. The interface + state machine are pinned by tests.
 * The deck:play handler migration to consume this service (replacing
 * the inline render-service calls) is intentionally deferred — the
 * handler has 700+ lines of branching that wraps the lookup, and a
 * mid-handler swap risks more than it gains.
 *
 * The R6.4 auto-render-then-play behavior is exposed as
 * `ensureRenderReady()`, with a stub implementation that returns the
 * current state today (matching the existing "fail loudly when render
 * is missing" behavior). When consumers migrate, the stub gets replaced
 * with the actual render-trigger + wait sequence.
 */

export type RenderStatus = 'NONE' | 'RENDERING' | 'READY' | 'STALE';

export interface RenderStateLookup {
  status: RenderStatus;
  /** ID of the render row (only meaningful for READY/STALE). */
  renderId: string | null;
  /** WAV file path (only meaningful for READY). */
  filePath: string | null;
  /** BPM the render was made for (READY/STALE only). */
  bpm: number | null;
  /** Bar count the render was made for (READY/STALE only). */
  bars: number | null;
}

export interface RenderLookupCriteria {
  sourceId: string;
  sourceType: 'scene' | 'transition';
  /** Project BPM filter — required to disambiguate stale renders from a
   *  prior tempo. */
  bpm: number;
  /** Bar count filter — required for per-scene length_bars (Migration 061). */
  bars: number;
}

/**
 * Backend abstraction. The legacy RenderService over the music DB's renders
 * table is gone (#591 C, D-672). The interface lets tests swap a fake
 * without spinning up better-sqlite3.
 */
export interface RenderBackend {
  /** Look up a cached render. Returns null if none exists. */
  getRender(criteria: RenderLookupCriteria): {
    renderId: string;
    filePath: string;
    isStale: boolean;
    bpm: number;
    bars: number;
  } | null;

  /** True if a render for this sourceId is currently being produced. */
  isInProgress(sourceId: string): boolean;
}

export class RenderStateService {
  constructor(private readonly backend: RenderBackend) {}

  /**
   * Compute the current status for a source. This is the gate every
   * play path consults — never inspect render rows directly.
   */
  getStatus(criteria: RenderLookupCriteria): RenderStateLookup {
    if (this.backend.isInProgress(criteria.sourceId)) {
      return { status: 'RENDERING', renderId: null, filePath: null, bpm: null, bars: null };
    }

    const render = this.backend.getRender(criteria);
    if (!render) {
      return { status: 'NONE', renderId: null, filePath: null, bpm: null, bars: null };
    }
    return {
      status: render.isStale ? 'STALE' : 'READY',
      renderId: render.renderId,
      filePath: render.filePath,
      bpm: render.bpm,
      bars: render.bars,
    };
  }

  /**
   * R6.4 (NEW) — auto-render-then-play seam.
   *
   * Today this is a query-only stub: returns the current status without
   * triggering a render when status === 'NONE'. The migration from "play
   * fails when render missing" to "play triggers render and waits" lives
   * here once consumers (deck:play handler) opt in.
   *
   * The intentional shape: callers `await` this, then dispatch on the
   * returned status — `READY` and `STALE` proceed, `RENDERING` waits via
   * the existing waitForRender path, `NONE` will eventually trigger a
   * render and re-resolve as `READY`.
   */
  async ensureRenderReady(criteria: RenderLookupCriteria): Promise<RenderStateLookup> {
    return this.getStatus(criteria);
  }
}

let singleton: RenderStateService | null = null;

export function configureRenderStateService(backend: RenderBackend): RenderStateService {
  singleton = new RenderStateService(backend);
  return singleton;
}

export function getRenderStateService(): RenderStateService {
  if (!singleton) {
    throw new Error('RenderStateService not configured. Call configureRenderStateService at bootstrap.');
  }
  return singleton;
}

export function resetRenderStateServiceForTests(): void {
  singleton = null;
}
