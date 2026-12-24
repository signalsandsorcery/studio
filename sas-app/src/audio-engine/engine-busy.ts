/**
 * S-130 — "Engine busy" never refuses a Stop, and never drops a fader.
 *
 * After a ≥2 s engine message-thread stall (a project.save, a scene render, a
 * plugin load) the engine's StallPolicy refuses curated methods FAST with
 * ENGINE_BUSY_* (`retryable: true`). Steve pressed Stop during a save and the
 * audio kept playing; soloed a track and got an error. Newer engines stop
 * refusing stops (sas-engine's half); this is the app's half, for every engine:
 *
 * - STOPS (transport / deck / performance deck / arrangement) retry until
 *   they land, bounded and quiet — re-issuing a stop is always safe, so an
 *   RPC timeout retries too.
 * - MIX SETS (mute / solo / volume / pan) queue per track + property and
 *   re-send the LATEST value when the engine yields (last-write-wins). The
 *   caller hears "accepted": the value is the user's intent and lands in a
 *   moment — never an error toast for it.
 *
 * Methods the app retries on its own don't fire the "a plugin is loading —
 * try again" toast (AUTO_RETRIED_ENGINE_METHODS): there is nothing to retry.
 */
import { RENDER_IN_PROGRESS, RPC_TIMEOUT, type BridgeResult } from './bridge-interface';

/** Engine methods the app re-sends by itself when the engine is busy. */
export const AUTO_RETRIED_ENGINE_METHODS: ReadonlySet<string> = new Set([
  'transport.stop',
  'deck.stop',
  'deck.stopAll',
  'performanceDeck.stop',
  'performanceDeck.stopAndReset',
  'arrangement.stop',
  'track.setMute',
  'track.setSolo',
  'track.setVolume',
  'track.setPan',
  // S-477 (ADR 0008 App obligation 3): the core's arrangement document steps re-send ENGINE_BUSY_ARR_APPLY and
  // WRITER_BUSY themselves (arrangement-doc-client.ts). Forward cover only (red team N1): this set gates the
  // ENGINE_BUSY_PLUGIN_LOADING toast, which neither engine sends for these four today.
  'arrangement.applyOps',
  'arrangement.undo',
  'arrangement.redo',
  'arrangement.undoRemoteBatch',
]);

/** The engine refused a call because its message thread is stalled; the same call succeeds once it yields. */
export function isEngineBusy(result: BridgeResult<unknown>): boolean {
  return !result.ok && (result.retryable === true || (result.errorCode?.startsWith('ENGINE_BUSY') ?? false));
}

/**
 * S-675 (core S-672 / S-673, KI-75): the app's code for a start the engine core refused because a playback handoff
 * between the arrangement and the scenes was under way (`ENGINE_BUSY`, retryable, `details.why: "handoff"`). Not a
 * plugin loading: the same Play works once the handoff settles. The legacy engine never sent it (D-418).
 */
export const ENGINE_BUSY_HANDOFF = 'ENGINE_BUSY_HANDOFF';

/** S-675: what the user and agents are told for {@link ENGINE_BUSY_HANDOFF}. */
export const HANDOFF_BUSY_REFUSED_MESSAGE = 'Playback is switching between the arrangement and the scenes — press Play again in a moment';

/**
 * S-675: whether an error's details name the core's playback handoff. The core's typed error nests its details
 * (`data.details = {retryable, details: {why}}`), so `why` is read at either level.
 */
export function isHandoffBusyDetails(details: unknown): boolean {
  if (typeof details !== 'object' || details === null) return false;
  const d = details as Record<string, unknown>;
  if (d.why === 'handoff') return true;
  const inner = d.details;
  return typeof inner === 'object' && inner !== null && (inner as Record<string, unknown>).why === 'handoff';
}

/** S-675: the engine core refused a start because a playback handoff was under way (retry in a moment). */
export function isHandoffBusy(result: { ok: boolean; errorCode?: string; details?: unknown }): boolean {
  return !result.ok && (result.errorCode?.startsWith('ENGINE_BUSY') ?? false) && isHandoffBusyDetails(result.details);
}

/** What a start waits for that the engine refused for a moment: the app's code for it, and what is told. */
export interface StartWait {
  why: 'handoff' | 'soundsLoading' | 'notReady';
  code: string;
  /** To the person who pressed Play. */
  words: string;
  /** To an agent: what was in the way. */
  reason: string;
}

const HANDOFF: StartWait = {
  why: 'handoff',
  code: ENGINE_BUSY_HANDOFF,
  words: HANDOFF_BUSY_REFUSED_MESSAGE,
  reason: 'Playback was being handed between the arrangement and the scenes at that moment, so nothing started. Nothing was changed.',
};
const SOUNDS: StartWait = {
  why: 'soundsLoading',
  code: 'ENGINE_BUSY_SOUNDS_LOADING',
  words: 'The sounds of this song are still loading. Try again in a moment.',
  reason: 'The sounds of this song were still loading, so nothing started. Nothing was changed.',
};
export const NOT_READY: StartWait = {
  why: 'notReady',
  code: 'ENGINE_BUSY_NOT_READY',
  words: 'The song is not ready to play yet. Try again in a moment.',
  reason: 'The engine was not ready to play yet, so nothing started. Nothing was changed.',
};
export const START_WAITS: readonly StartWait[] = [HANDOFF, SOUNDS, NOT_READY];

/** What the engine core says a refused start waits for. Null: it names nothing, or it is no refusal of that kind. */
export function startWait(result: { ok: boolean; errorCode?: string; details?: unknown }): StartWait | null {
  if (isHandoffBusy(result)) return HANDOFF;
  if (result.ok || !result.errorCode?.startsWith('ENGINE_BUSY')) return null;
  // The engine puts `cause` beside its inner details, and `why` in them; each is read at either level.
  const outer = (result.details ?? {}) as { why?: unknown; cause?: unknown; details?: unknown };
  const inner = (outer.details ?? {}) as { why?: unknown; cause?: unknown };
  const why = outer.why ?? inner.why, cause = outer.cause ?? inner.cause;
  if (why === 'loading' && cause === 'soundsLoading') return SOUNDS;
  return why === 'loading' || why === 'notReady' ? NOT_READY : null;
}

/** S-333: the engine refused a START because a scene render runs (RENDER_IN_PROGRESS) — nothing started. */
export function isRenderRefusal(result: BridgeResult<unknown>): boolean {
  return !result.ok && result.errorCode === RENDER_IN_PROGRESS;
}

export interface BusyRetryOptions {
  /** Give up (returning the last refusal) after this long. */
  deadlineMs?: number;
  /** Waits between attempts; the last one repeats. */
  delaysMs?: readonly number[];
  /** Also retry an RPC timeout — only for calls that are safe to repeat. */
  alsoOnTimeout?: boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Stops: ~30 s outlasts the stalls seen (5 s saves, multi-second renders); the first retries are quick. */
export const STOP_RETRY: BusyRetryOptions = {
  deadlineMs: 30_000,
  delaysMs: [100, 200, 400, 800, 1000],
  alsoOnTimeout: true,
};

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Run `call`, re-running it while the engine answers busy (bounded). */
export async function retryWhileEngineBusy<T>(
  call: () => Promise<BridgeResult<T>>,
  opts: BusyRetryOptions = {}
): Promise<BridgeResult<T>> {
  const delays = opts.delaysMs ?? [100, 200, 400, 800, 1000];
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.deadlineMs ?? 30_000);
  let result = await call();
  for (let attempt = 0; ; attempt++) {
    const retry = isEngineBusy(result) || (opts.alsoOnTimeout === true && !result.ok && result.errorCode === RPC_TIMEOUT);
    if (!retry) return result;
    const wait = delays[Math.min(attempt, delays.length - 1)] ?? 1000;
    if (now() + wait > deadline) return result;
    await sleep(wait);
    result = await call();
  }
}

export interface LatestValueQueueOptions {
  /** Waits between re-sends of a queued value; the last one repeats. */
  delaysMs?: readonly number[];
  /** Drop a queued value that still hasn't landed after this long (the next user move re-sends). */
  deadlineMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface Pending {
  send: () => Promise<BridgeResult<void>>;
  since: number;
  attempt: number;
}

/**
 * Last-write-wins sets while the engine is busy: per key (track + property),
 * at most ONE value waits, and it is always the newest. While a key has a
 * waiting value, a new set replaces it instead of racing it to the engine —
 * so an older value can never land after a newer one.
 */
export class LatestValueQueue {
  private readonly pending = new Map<string, Pending>();
  /** key → the newest set's sequence number: an older set's late busy answer never queues over it. */
  private readonly seq = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly delays: readonly number[];
  private readonly deadlineMs: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(opts: LatestValueQueueOptions = {}) {
    this.delays = opts.delaysMs ?? [150, 300, 600, 1000];
    this.deadlineMs = opts.deadlineMs ?? 30_000;
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m: string): void => console.warn(m));
  }

  /** Send now, or queue behind the engine's stall; busy never reaches the caller. */
  async set(key: string, send: () => Promise<BridgeResult<void>>): Promise<BridgeResult<void>> {
    const mine = (this.seq.get(key) ?? 0) + 1;
    this.seq.set(key, mine);
    const waiting = this.pending.get(key);
    if (waiting) {
      this.pending.set(key, { send, since: waiting.since, attempt: waiting.attempt });
      return { ok: true };
    }
    const result = await send();
    if (!isEngineBusy(result)) return result;
    // A newer set started while this one was in flight: it owns the key (sent, or queued).
    if (this.seq.get(key) !== mine) return { ok: true };
    this.pending.set(key, { send, since: this.now(), attempt: 0 });
    this.schedule();
    return { ok: true };
  }

  /** Keys with a value still waiting for the engine (tests / diagnostics). */
  waiting(): string[] {
    return [...this.pending.keys()];
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
    this.seq.clear();
  }

  private schedule(): void {
    if (this.timer || this.pending.size === 0) return;
    const attempt = Math.min(...[...this.pending.values()].map((p: Pending): number => p.attempt));
    const wait = this.delays[Math.min(attempt, this.delays.length - 1)] ?? 1000;
    this.timer = setTimeout((): void => {
      this.timer = null;
      void this.flush();
    }, wait);
  }

  private async flush(): Promise<void> {
    for (const [key, entry] of [...this.pending]) {
      const result = await entry.send();
      const current = this.pending.get(key);
      if (current !== entry) {
        // Replaced while in flight: the newer value goes next (sooner).
        if (current) current.attempt = 0;
        continue;
      }
      if (!isEngineBusy(result)) {
        this.pending.delete(key);
        if (!result.ok) this.log(`[EngineBusy] ${key}: ${result.errorCode ?? result.error ?? 'failed'} after the engine yielded`);
        continue;
      }
      if (this.now() - entry.since > this.deadlineMs) {
        this.pending.delete(key);
        this.log(`[EngineBusy] ${key}: dropped — the engine stayed busy for ${this.deadlineMs} ms`);
        continue;
      }
      entry.attempt += 1;
    }
    this.schedule();
  }
}

const mixQueues = new WeakMap<object, LatestValueQueue>();

/** The engine instance's mix-set queue (one per EngineClient, created on first use). */
export function mixQueueOf(engine: object): LatestValueQueue {
  let queue = mixQueues.get(engine);
  if (!queue) {
    queue = new LatestValueQueue();
    mixQueues.set(engine, queue);
  }
  return queue;
}
