/**
 * Render Lock (originally "Transition Render Lock" — phase 4 of the v1
 * transition generator). Now also used by per-scene re-renders that apply a
 * destructive mastering chain (gain + brick limiter); see
 * `scene-render-mastering-service.ts`. The semantics are unchanged — this
 * file keeps its historic name to avoid churning every callsite.
 *
 * Enforces the "stop-the-world" rule while a render is in progress:
 *   - Both decks are stopped BEFORE the critical section starts.
 *   - Every deck-starting IPC handler refuses to start while the lock is held
 *     (see Phase 5 IPC guards).
 *   - The lock is released in a `finally` block so a thrown error, subprocess
 *     crash, or validator rejection cannot leave playback permanently gated.
 *   - A broadcast fires on acquire and release so the renderer can disable
 *     play controls (Phase 6 wires the UI subscription). Scene re-renders
 *     pass `silent: true` to suppress these `transition:render-*`
 *     broadcasts — the scene UI uses its own per-card spinner instead.
 *
 * Design:
 *   - Implemented as a class + a module-scoped singleton. Tests reach the
 *     singleton via `getTransitionRenderLock()`; production wiring is done in
 *     main/index.ts via `configureTransitionRenderLock({ deckController })`.
 *   - The lock REJECTS concurrent acquisition (second caller throws) — the
 *     caller is responsible for presenting a "render already in progress"
 *     error to the user. This is defensive: if two concurrent generations
 *     ever race past the UI-level guard, we crash loudly rather than leak
 *     half-rendered artifacts.
 *   - Broadcast receivers are injected (not auto-wired) so tests can assert
 *     on broadcast contents without electron.
 */

export interface DeckController {
  /** Stop loop-a (cue deck). Must be safe to call even if loop-a is idle. */
  stopCueDeck(): Promise<void>;
  /** Stop loop-b (main/performance deck). Must be safe to call even if idle. */
  stopMainDeck(): Promise<void>;
  /**
   * Hold / release the engine's ARRANGEMENT render lock (`arrangement.
   * setRenderLock`, S-059): held stops the arrangement at once and makes
   * `arrangement.play` refuse until released. Counted per kind engine-side —
   * the lock pairs every held:true with exactly one held:false. Optional so
   * tests and older wiring keep working.
   */
  setArrangementRenderLock?(held: boolean, kind: RenderLockKind): Promise<void>;
}

/**
 * `kind` tags every broadcast with what KIND of render is holding the
 * lock. Transition renders surface per-stage progress in the transition
 * UI; scene renders (e.g. mastering) only need the start/finish so the
 * transition UI knows the engine is busy and can disable its action
 * buttons. Defaults to `'transition'` for back-compat.
 */
export type RenderLockKind =
  | 'transition'
  | 'scene-mastering'
  | 'ableton-export'
  | 'track-freeze'
  | 'track-bounce-export'
  | 'arranger-push'
  | 'anchor-mix'
  | 'arrangement-prep'
  | 'arrangement-export';

export type RenderLockBroadcast =
  | { type: 'transition:render-started'; transitionId?: string; stage?: string; kind?: RenderLockKind }
  | { type: 'transition:render-progress'; transitionId?: string; stage: string; detail?: string; kind?: RenderLockKind }
  | { type: 'transition:render-finished'; transitionId?: string; success: true; kind?: RenderLockKind }
  | { type: 'transition:render-finished'; transitionId?: string; success: false; error: string; kind?: RenderLockKind };

export type RenderLockBroadcaster = (event: RenderLockBroadcast) => void;

export interface TransitionRenderLockOptions {
  deckController: DeckController;
  broadcaster?: RenderLockBroadcaster;
}

export interface WithLockOptions {
  transitionId?: string;
  /** Fire a progress broadcast mid-critical-section — useful for long renders. */
  reportProgress?: (stage: string, detail?: string) => void;
  /**
   * Suppress per-stage `transition:render-progress` broadcasts so the
   * transition UI does not show stage labels (e.g. "render-wav") for
   * renders that aren't transitions. NOTE: as of the deduper rework, the
   * `render-started` and `render-finished` broadcasts ALWAYS fire
   * regardless of this flag — they are how the renderer learns that the
   * engine is busy, and suppressing them caused the regression where the
   * transition Regenerate button stayed enabled while the lock was held
   * by a silent scene-mastering re-render.
   */
  silent?: boolean;
  /**
   * Tag for what kind of work this lock acquisition represents. The
   * renderer uses it to decide whether to show per-stage progress for
   * the lock holder. Defaults to `'transition'`.
   */
  kind?: RenderLockKind;
  /**
   * Hard upper bound on how long `fn` may hold the lock. If exceeded, the
   * lock auto-releases and the call rejects with `RenderLockTimeoutError`.
   * Defense-in-depth against silent hangs in downstream stages (LLM call
   * with no network timeout, an engine RPC that lost its response, etc.)
   * — without this, the singleton lock would stay held forever and every
   * subsequent render would fast-fail with `ConcurrentTransitionRenderError`,
   * leaving the user no recourse but to restart the app.
   *
   * Default 5 minutes covers a long fill-synth + LLM transition with margin.
   */
  timeoutMs?: number;
  /**
   * BACKGROUND work (S-115, "the user always wins"): the holder steps aside
   * when the user needs the engine. `yieldToUser()` calls this — the holder
   * must stop at its next safe point (e.g. between layer renders) and
   * return; the waiting user action then proceeds. Absent = user-invoked
   * work (a freeze, an export): it is never interrupted.
   */
  onYieldRequest?: () => void;
  /**
   * S-190 (background work only): checked right before the lock is taken — before the decks are
   * stopped and the engine's arrangement lock (which STOPS arrangement playback) is set. True =
   * the user is playing (or a Play is starting): step aside with UserPlaybackActiveError and run
   * again after the stop, never interrupting what the user hears.
   */
  stepAsideIf?: () => boolean;
}

const DEFAULT_WITH_LOCK_TIMEOUT_MS = 5 * 60 * 1000;

/** S-190: background work found the user playing at acquire time — nothing was stopped; retry after the stop. */
export class UserPlaybackActiveError extends Error {
  constructor() {
    super('The user is playing — background work waits for the stop');
    this.name = 'UserPlaybackActiveError';
  }
}
/**
 * How long a user action waits for background work to step aside: the
 * render already in the engine finishes first (one layer — seconds).
 */
export const USER_YIELD_TIMEOUT_MS = 30_000;

export class ConcurrentTransitionRenderError extends Error {
  constructor(kind: RenderLockKind | null = null) {
    super(`${describeActiveRender(kind)}: try again when it has finished`);
    this.name = 'ConcurrentTransitionRenderError';
  }
}

export class RenderLockTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Render exceeded its ${Math.round(timeoutMs / 1000)}s timeout — the lock was force-released so other renders can proceed.`);
    this.name = 'RenderLockTimeoutError';
  }
}

export class TransitionRenderLock {
  private held = false;
  private heldBy: string | null = null;
  private heldSince: number | null = null;
  private lastReleasedAt: number | null = null;
  private activeKind: RenderLockKind | null = null;
  /** The holder's yield request (background work only); null for user-invoked renders. */
  private yieldRequest: (() => void) | null = null;
  /** Resolvers waiting for the next release. */
  private releaseWaiters: Array<() => void> = [];

  constructor(private readonly opts: TransitionRenderLockOptions) {}

  /** The current holder is background work that steps aside for the user (S-115). */
  isYieldable(): boolean {
    return this.held && this.yieldRequest !== null;
  }

  /**
   * The user needs the engine (S-115, "the user always wins"): ask a
   * BACKGROUND holder to step aside and wait — bounded — for the lock to
   * free. Returns true when the lock is free. A user-invoked holder (freeze,
   * export…) is never interrupted: false at once.
   */
  async yieldToUser(timeoutMs: number = USER_YIELD_TIMEOUT_MS): Promise<boolean> {
    if (!this.held) return true;
    const request = this.yieldRequest;
    if (!request) return false;
    console.log(`[TransitionRenderLock] YIELD kind=${this.activeKind ?? 'null'} — the user needs the engine`);
    const released = new Promise<void>((resolve) => this.releaseWaiters.push(resolve));
    try {
      request();
    } catch (err) {
      console.warn('[TransitionRenderLock] yield request threw:', err);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      released,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    return !this.held;
  }

  /**
   * S-176: resolves true once the lock is free (at once when it isn't held), false after
   * `timeoutMs` — a queued Play waits on it.
   */
  whenReleased(timeoutMs: number = 30 * 60 * 1000): Promise<boolean> {
    if (!this.held) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const timer = setTimeout((): void => {
        if (done) return;
        done = true;
        resolve(false);
      }, timeoutMs);
      this.releaseWaiters.push((): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** @returns true if a transition render is currently underway. */
  isHeld(): boolean {
    return this.held;
  }

  /**
   * @returns the KIND of the render currently holding the lock, or null when
   * free. Lets refusal messages ("…render in progress") name the actual
   * operation — the lock long ago outgrew transitions (mastering, exports,
   * track freezes all hold it) but the historical wording leaked to users.
   */
  getActiveKind(): RenderLockKind | null {
    return this.held ? this.activeKind : null;
  }

  /** @returns the transitionId that acquired the lock, or null. */
  getHolder(): string | null {
    return this.heldBy;
  }

  /**
   * @returns epoch-ms timestamp of when the lock was most recently
   * acquired, or null if the lock is not held. Consumers use the age
   * (Date.now() - getHeldSince()) to decide whether the lock looks
   * stuck and whether to surface a force-release affordance.
   */
  getHeldSince(): number | null {
    return this.held ? this.heldSince : null;
  }

  /**
   * @returns epoch-ms timestamp of the most recent `withLock` release
   * (success or failure), or null if the lock has never been held.
   *
   * Used by status-check paths (AudioEngineManager, ConnectionContext)
   * to grant a short grace window AFTER a render so post-render
   * engine recovery (file-handle close, message-loop settle, etc.)
   * doesn't show up as a spurious "engine not responding" in the UI.
   */
  getLastReleasedAt(): number | null {
    return this.lastReleasedAt;
  }

  /**
   * Run `fn` under the stop-the-world lock. Both decks are stopped before
   * entry; the lock is released after `fn` resolves or rejects. A concurrent
   * acquisition throws `ConcurrentTransitionRenderError` — the outer caller
   * must catch + surface it to the user.
   */
  async withLock<T>(fn: (ctx: { reportProgress: (stage: string, detail?: string) => void }) => Promise<T>, opts: WithLockOptions = {}): Promise<T> {
    // Background work steps aside for a user-invoked render (S-115); background never preempts background.
    if (this.held && this.yieldRequest && !opts.onYieldRequest) await this.yieldToUser();
    // The Arranger renders its layers by itself after an edit, mostly for a second or two: what the user asks for meanwhile follows.
    const until = Date.now() + USER_YIELD_TIMEOUT_MS;
    while (this.activeKind === 'arrangement-prep' && !opts.onYieldRequest && opts.kind !== 'arrangement-prep' && Date.now() < until) {
      await this.whenReleased(until - Date.now());
    }
    if (this.held) {
      console.warn(`[TransitionRenderLock] ACQUIRE_REJECT requested=${opts.transitionId ?? 'null'} heldBy=${this.heldBy ?? 'null'} heldForMs=${this.heldSince === null ? 'n/a' : Date.now() - this.heldSince} silent=${opts.silent ?? false}`);
      throw new ConcurrentTransitionRenderError(this.activeKind);
    }
    if (opts.stepAsideIf?.()) {
      console.log(`[TransitionRenderLock] STEP_ASIDE kind=${opts.kind ?? 'transition'} — the user is playing; nothing stopped, it runs after the stop`);
      throw new UserPlaybackActiveError();
    }
    this.held = true;
    this.heldBy = opts.transitionId ?? null;
    this.heldSince = Date.now();
    const kind: RenderLockKind = opts.kind ?? 'transition';
    this.activeKind = kind;
    this.yieldRequest = opts.onYieldRequest ?? null;
    console.log(`[TransitionRenderLock] ACQUIRE transitionId=${this.heldBy ?? 'null'} kind=${kind} silent=${opts.silent ?? false} timeoutMs=${opts.timeoutMs ?? 'default'}`);
    // Lifecycle broadcasts (start / finish) ALWAYS fire so the renderer
    // can keep its global "engine is busy" indicator accurate. Per-stage
    // progress is gated by `silent` so non-transition renders don't
    // pollute the transition UI's stage labels.
    const lifecycleBroadcaster = this.opts.broadcaster;
    const progressBroadcaster = opts.silent ? undefined : this.opts.broadcaster;
    const reportProgress = (stage: string, detail?: string): void => {
      progressBroadcaster?.({
        type: 'transition:render-progress',
        transitionId: opts.transitionId,
        stage, detail,
        kind,
      });
      opts.reportProgress?.(stage, detail);
    };

    // Stop both decks. Failures here are LOG-and-continue — if the stop
    // fails the render may be slightly contended but we still want to try,
    // and the decks will be re-startable after we release.
    try {
      await this.opts.deckController.stopCueDeck();
    } catch (err) {
      console.error('[TransitionRenderLock] stopCueDeck failed:', err);
    }
    try {
      await this.opts.deckController.stopMainDeck();
    } catch (err) {
      console.error('[TransitionRenderLock] stopMainDeck failed:', err);
    }
    // The arrangement is the third playback owner (D-039): hold its engine
    // lock for the render too. Released exactly once in `finally` below.
    const arrangementLock = this.opts.deckController.setArrangementRenderLock;
    let arrangementLockHeld = false;
    if (arrangementLock) {
      try {
        await arrangementLock.call(this.opts.deckController, true, kind);
        arrangementLockHeld = true;
      } catch (err) {
        console.error('[TransitionRenderLock] arrangement render lock acquire failed:', err);
      }
    }

    lifecycleBroadcaster?.({
      type: 'transition:render-started',
      transitionId: opts.transitionId,
      kind,
    });

    const timeoutMs = opts.timeoutMs ?? DEFAULT_WITH_LOCK_TIMEOUT_MS;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        reject(new RenderLockTimeoutError(timeoutMs));
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([fn({ reportProgress }), timeoutPromise]);
      lifecycleBroadcaster?.({
        type: 'transition:render-finished',
        transitionId: opts.transitionId,
        success: true,
        kind,
      });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lifecycleBroadcaster?.({
        type: 'transition:render-finished',
        transitionId: opts.transitionId,
        success: false,
        error: message,
        kind,
      });
      throw err;
    } finally {
      if (timeoutHandle !== null) clearTimeout(timeoutHandle);
      const releasedHolder = this.heldBy;
      const heldForMs = this.heldSince === null ? 0 : Date.now() - this.heldSince;
      this.held = false;
      this.heldBy = null;
      this.heldSince = null;
      this.activeKind = null;
      this.yieldRequest = null;
      this.notifyReleased();
      // Record release timestamp for the post-render grace window.
      // Set AFTER clearing `held` so any check racing with release sees
      // (not-held, recent release) in a consistent order.
      this.lastReleasedAt = Date.now();
      console.log(`[TransitionRenderLock] RELEASE transitionId=${releasedHolder ?? 'null'} heldForMs=${heldForMs}`);
      // Pair the engine's counted arrangement lock. Not awaited: a dead
      // engine must never wedge the release path (RPCs run in order, so a
      // later arrangement.play still arrives after this).
      if (arrangementLock && arrangementLockHeld) {
        arrangementLock.call(this.opts.deckController, false, kind).catch((err: unknown) => {
          console.error('[TransitionRenderLock] arrangement render lock release failed:', err);
        });
      }
    }
  }

  private notifyReleased(): void {
    const waiters = this.releaseWaiters;
    this.releaseWaiters = [];
    for (const resolve of waiters) resolve();
  }

  /**
   * Manually clear the lock without running a render. Used by the user-facing
   * "render appears stuck — reset" recovery path: when an in-flight render
   * hangs in a way the timeout can't catch (e.g. a thrown promise that the
   * race already saw, but the underlying work still runs detached), the next
   * regenerate would still see `held=true` and refuse to start. This lets
   * the renderer ask the main process to drop the flag.
   *
   * Note: this does NOT cancel the underlying `fn` running inside the prior
   * `withLock` call — JS has no general cancellation primitive. The detached
   * work continues until it naturally finishes; force-release just unblocks
   * the lock so a fresh render can start. Callers must accept that two
   * concurrent renders may briefly contend on the audio engine in this case.
   *
   * @returns metadata about the released holder (or null if the lock was
   *   already free), so the caller can log/audit who owned the stuck lock.
   */
  forceRelease(): { heldBy: string | null; heldForMs: number } | null {
    if (!this.held) return null;
    const heldBy = this.heldBy;
    const heldForMs = this.heldSince === null ? 0 : Date.now() - this.heldSince;
    this.held = false;
    this.heldBy = null;
    this.heldSince = null;
    this.activeKind = null;
    this.yieldRequest = null;
    this.notifyReleased();
    this.lastReleasedAt = Date.now();
    this.opts.broadcaster?.({
      type: 'transition:render-finished',
      transitionId: heldBy ?? undefined,
      success: false,
      error: 'Render lock was force-released by the user (render appeared stuck).',
    });
    return { heldBy, heldForMs };
  }
}

// -----------------------------------------------------------------------------
// Module-scoped singleton
// -----------------------------------------------------------------------------

let singleton: TransitionRenderLock | null = null;

/**
 * Configure the singleton lock with production dependencies. Call once at
 * app bootstrap (main/index.ts). Safe to call again in tests — overwrites
 * the prior instance.
 */
export function configureTransitionRenderLock(opts: TransitionRenderLockOptions): TransitionRenderLock {
  singleton = new TransitionRenderLock(opts);
  return singleton;
}

/**
 * Retrieve the configured lock. Throws if no configuration has happened yet —
 * code that calls this must ensure main bootstrap has run (production) or
 * that the test has called `configureTransitionRenderLock` (tests).
 */
export function getTransitionRenderLock(): TransitionRenderLock {
  if (!singleton) {
    throw new Error(
      'transition-render-lock not configured. Call configureTransitionRenderLock({ deckController }) at bootstrap.'
    );
  }
  return singleton;
}

/**
 * Exposed for tests/shutdown. Clears the singleton without stopping playback.
 */
export function resetTransitionRenderLockForTests(): void {
  singleton = null;
}

/**
 * Check `isHeld()` without throwing when the singleton isn't configured. Used
 * by the IPC deck-start guards, which must be safe to call early in bootstrap
 * before the lock has been wired up.
 */
/**
 * The user needs the engine (S-115): ask BACKGROUND work holding the lock
 * (arrangement prep) to step aside and wait for it — bounded. Resolves true
 * when the lock is free (or was never held / isn't configured); false while
 * a user-invoked render (a freeze, an export) holds it — that one is never
 * interrupted, and the caller says so calmly.
 */
export async function yieldBackgroundRender(timeoutMs: number = USER_YIELD_TIMEOUT_MS): Promise<boolean> {
  if (!singleton || !singleton.isHeld()) return true;
  return singleton.yieldToUser(timeoutMs);
}

/** Kind of the render currently holding the global lock, or null when free. */
export function getActiveRenderKind(): RenderLockKind | null {
  return getTransitionRenderLock().getActiveKind();
}

/**
 * Human wording for "a render holds the lock" refusals/toasts, by kind. The
 * lock (and its historical name) predates mastering/exports/freezes — user-
 * facing text must name the ACTUAL operation, not "transition" for
 * everything. The machine code stays TRANSITION_RENDER_IN_PROGRESS (a wire
 * contract; consumers match the code, never this string).
 */
export function describeActiveRender(kind: RenderLockKind | null): string {
  switch (kind) {
    case 'track-freeze':
      return 'Track freeze render in progress';
    case 'track-bounce-export':
      return 'Track bounce render in progress';
    case 'scene-mastering':
      return 'Scene mastering render in progress';
    case 'ableton-export':
      return 'Ableton export render in progress';
    case 'anchor-mix':
      return 'Anchor Mix measurement in progress';
    case 'arrangement-prep':
      return 'Arrangement stem render in progress';
    case 'arrangement-export':
      return 'Arrangement export in progress';
    default:
      return 'Transition render in progress';
  }
}

export function isTransitionRenderInProgress(): boolean {
  return singleton?.isHeld() === true;
}

/**
 * Safe accessor for the lock's last-released timestamp. Returns null if
 * the singleton isn't configured (early bootstrap) or if the lock has
 * never been held. Consumers compute `Date.now() - getLastReleasedAt()`
 * to decide whether they're inside the post-render grace window.
 */
export function getTransitionRenderLockLastReleasedAt(): number | null {
  return singleton?.getLastReleasedAt() ?? null;
}
